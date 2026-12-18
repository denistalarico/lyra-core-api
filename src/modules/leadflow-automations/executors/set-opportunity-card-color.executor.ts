import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { RequestContext } from '../../../common/context/request-context.interface';
import { CrmService } from '../../crm/crm.service';
import { CrmOpportunityFieldCatalogService } from '../../crm/services/crm-opportunity-field-catalog.service';
import { CrmOpportunityCommandService } from '../../crm/services/crm-opportunity-command.service';
import { LEADFLOW_CARD_COLOR_PATTERN } from '../catalog/automation-recipes.catalog';
import { LeadFlowAutomationErrorClass } from '../enums/leadflow-automation-run.enums';
import { executorAvailability } from './automation-executors.registry';
import {
  matchesRule,
  operatorField,
  readOpportunityField,
  refusal,
  stringField,
} from './add-opportunity-tag.executor';
import type {
  AutomationEffectRequest,
  AutomationEffectResult,
  AutomationExecutor,
  AutomationExecutorAvailability,
} from './automation-executor.types';

interface ColorRule {
  field: string;
  operator: ReturnType<typeof operatorField> & string;
  value: string | null;
  color: string;
}

/**
 * Paints the opportunity card through the canonical CRM command (automation
 * actor, optimistic version). The rules are ordered and the card has a single
 * colour, so the first rule that still matches the current opportunity decides;
 * when none matches the effect is refused and the card keeps what it has — an
 * automation never clears a colour a person chose.
 */
@Injectable()
export class SetOpportunityCardColorExecutor implements AutomationExecutor {
  readonly actionKey = 'set_card_color';

  constructor(
    private readonly crm: CrmService,
    private readonly crmCommand: CrmOpportunityCommandService,
    private readonly fields: CrmOpportunityFieldCatalogService,
  ) {}

  availability(): AutomationExecutorAvailability {
    return executorAvailability(this.actionKey);
  }

  async execute(
    request: AutomationEffectRequest,
  ): Promise<AutomationEffectResult> {
    const opportunityId = stringField(request.payload.opportunityId);
    const rules = colorRuleList(request.payload.rules);

    if (!opportunityId || rules.length === 0) {
      return refusal(
        'color_rule_unconfigured',
        'A cor automática exige oportunidade e pelo menos uma regra com cor.',
      );
    }
    if (
      rules.some(
        (rule) =>
          !this.fields.isAddressable(rule.field) ||
          rule.field.startsWith('leadScore.'),
      )
    ) {
      return refusal(
        'color_rule_field_invalid',
        'Um dos campos configurados não pode ser usado por uma regra de cor.',
      );
    }

    const ctx = {
      tenantId: request.tenantId,
      workspaceId: request.workspaceId,
    } as RequestContext;

    try {
      const opportunity = await this.crm.getOpportunity(ctx, opportunityId);
      const record = opportunity as unknown as Record<string, unknown>;
      const matched = rules.find((rule) =>
        matchesRule(
          readOpportunityField(record, rule.field),
          rule.operator,
          rule.value,
        ),
      );
      if (!matched) {
        return refusal(
          'color_rule_not_matched',
          'A oportunidade não atende mais a nenhuma das regras configuradas.',
        );
      }

      const alreadyApplied =
        opportunity.cardColor?.toLowerCase() === matched.color.toLowerCase();
      if (!alreadyApplied) {
        opportunity.cardColor = matched.color;
        await this.crmCommand.updateOpportunity(ctx, opportunity, {
          actor: { type: 'automation' },
          expectedVersion: opportunity.rowVersion,
          idempotencyKey: request.idempotencyKey,
          correlationId: request.correlationId,
        });
      }

      return {
        status: 'confirmed',
        effectConfirmed: true,
        reference: opportunityId,
        details: {
          appliedColor: matched.color,
          matchedField: matched.field,
          evaluatedRules: rules.length,
          ...(alreadyApplied ? { alreadyApplied: true } : {}),
        },
      };
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof NotFoundException
      ) {
        return refusal(
          'color_assignment_refused',
          'A oportunidade não está disponível neste workspace.',
        );
      }
      return {
        status: 'failed',
        effectConfirmed: false,
        errorClass: LeadFlowAutomationErrorClass.Transient,
        errorCode:
          error instanceof ConflictException
            ? 'color_assignment_conflict'
            : 'color_assignment_failed',
        errorMessage: 'A aplicação da cor falhou por um erro transitório.',
        reference: null,
      };
    }
  }
}

/**
 * The rules the payload actually carries, in order. A malformed or unfinished
 * rule is dropped rather than failing the run: the others are still decisions
 * the automation was asked to carry out.
 */
function colorRuleList(value: unknown): ColorRule[] {
  if (!Array.isArray(value)) return [];

  const rules: ColorRule[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const raw = entry as Record<string, unknown>;
    const field = stringField(raw.field);
    const operator = operatorField(raw.operator);
    const color = stringField(raw.color);
    const ruleValue = stringField(raw.value);
    if (!field || !operator || !color) continue;
    if (!LEADFLOW_CARD_COLOR_PATTERN.test(color)) continue;
    if (operator !== 'is_present' && !ruleValue) continue;
    rules.push({ field, operator, value: ruleValue, color });
  }
  return rules;
}

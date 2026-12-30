import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { RequestContext } from '../../../common/context/request-context.interface';
import { CRM_OPPORTUNITY_FORM_FIELD_KEY } from '../../crm/catalog/crm-opportunity-field.catalog';
import { CrmService } from '../../crm/crm.service';
import { CrmOpportunityFieldCatalogService } from '../../crm/services/crm-opportunity-field-catalog.service';
import { LeadFlowAutomationErrorClass } from '../enums/leadflow-automation-run.enums';
import { executorAvailability } from './automation-executors.registry';
import type {
  AutomationEffectRequest,
  AutomationEffectResult,
  AutomationExecutor,
  AutomationExecutorAvailability,
} from './automation-executor.types';

type TagRuleOperator = 'equals' | 'not_equals' | 'contains' | 'is_present';

interface TagRule {
  field: string;
  operator: TagRuleOperator;
  value: string | null;
  tagIds: string[];
}

/**
 * Applies existing CRM tags to an opportunity through the canonical CRM
 * service. Every rule is re-evaluated against the current opportunity
 * immediately before any write, every tag is prevalidated in the same
 * tenant/workspace, and the CRM association itself is idempotent.
 *
 * The rules are independent: each one contributes its own tags, and one that no
 * longer matches contributes none. Only when *no* rule matches is the whole
 * effect refused, because that is the case where the opportunity has moved away
 * from everything the operator configured.
 */
@Injectable()
export class AddOpportunityTagExecutor implements AutomationExecutor {
  readonly actionKey = 'add_tag';

  constructor(
    private readonly crm: CrmService,
    private readonly fields: CrmOpportunityFieldCatalogService,
  ) {}

  availability(): AutomationExecutorAvailability {
    return executorAvailability(this.actionKey);
  }

  async execute(
    request: AutomationEffectRequest,
  ): Promise<AutomationEffectResult> {
    const opportunityId = stringField(request.payload.opportunityId);
    const rules = ruleList(request.payload.rules);

    if (!opportunityId || rules.length === 0) {
      return refusal(
        'tag_rule_unconfigured',
        'A tag automática exige oportunidade, regra e pelo menos uma tag do CRM.',
      );
    }

    if (rules.some((rule) => !isOpportunityRuleField(this.fields, rule.field))) {
      return refusal(
        'tag_rule_field_invalid',
        'Um dos campos configurados não pode ser usado por uma regra de tag.',
      );
    }

    const ctx = opportunityRuleContext(request);

    try {
      const opportunity = await this.crm.getOpportunity(ctx, opportunityId);
      const record = opportunity as unknown as Record<string, unknown>;
      const matched = rules.filter((rule) =>
        matchesOpportunityRule(record, rule),
      );
      if (matched.length === 0) {
        return refusal(
          'tag_rule_not_matched',
          'A oportunidade não atende mais a nenhuma das regras configuradas.',
        );
      }

      // Two rules may name the same tag; applying it once keeps the run's own
      // record of what it did honest.
      const tagIds = [...new Set(matched.flatMap((rule) => rule.tagIds))];

      // Each tag is checked on its own, not as an all-or-nothing batch: an
      // operator who deleted one tag from the CRM catalog after configuring
      // the rule should not silently lose the others it still names.
      const tagChecks = await Promise.allSettled(
        tagIds.map((tagId) => this.crm.getTag(ctx, tagId)),
      );
      const availableTagIds = tagIds.filter(
        (_, index) => tagChecks[index].status === 'fulfilled',
      );
      const missingTagIds = tagIds.filter(
        (_, index) => tagChecks[index].status !== 'fulfilled',
      );

      if (availableTagIds.length === 0) {
        return refusal(
          'tag_assignment_refused',
          'Nenhuma das tags configuradas está disponível neste workspace.',
        );
      }

      for (const tagId of availableTagIds) {
        await this.crm.assignOpportunityTag(ctx, opportunityId, {
          tagId,
          assignedByType: 'automation',
          metadata: {
            automationId: request.automationId,
            correlationId: request.correlationId,
          },
        });
      }

      return {
        status: 'confirmed',
        effectConfirmed: true,
        reference: opportunityId,
        details: {
          appliedTagIds: availableTagIds,
          matchedFields: matched.map((rule) => rule.field),
          evaluatedRules: rules.length,
          ...(missingTagIds.length > 0 ? { missingTagIds } : {}),
        },
      };
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof NotFoundException
      ) {
        return refusal(
          'tag_assignment_refused',
          'A oportunidade ou uma das tags configuradas não está disponível neste workspace.',
        );
      }
      return {
        status: 'failed',
        effectConfirmed: false,
        errorClass: LeadFlowAutomationErrorClass.Transient,
        errorCode: 'tag_assignment_failed',
        errorMessage: 'A aplicação da tag falhou por um erro transitório.',
        reference: null,
      };
    }
  }
}

export function refusal(code: string, message: string): AutomationEffectResult {
  return {
    status: 'refused',
    effectConfirmed: false,
    errorClass: LeadFlowAutomationErrorClass.Permanent,
    errorCode: code,
    errorMessage: message,
    reference: null,
  };
}

export function stringField(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? [
        ...new Set(
          value.filter((item): item is string => Boolean(stringField(item))),
        ),
      ]
    : [];
}

export function operatorField(value: unknown): TagRuleOperator | null {
  return ['equals', 'not_equals', 'contains', 'is_present'].includes(
    String(value),
  )
    ? (value as TagRuleOperator)
    : null;
}

/**
 * The rules the payload actually carries. A malformed or unfinished rule is
 * dropped rather than failing the run: the operator's other rules are still
 * decisions the automation was asked to carry out.
 */
function ruleList(value: unknown): TagRule[] {
  if (!Array.isArray(value)) return [];

  const rules: TagRule[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const raw = entry as Record<string, unknown>;
    const field = stringField(raw.field);
    const operator = operatorField(raw.operator);
    const tagIds = stringList(raw.tagIds);
    const ruleValue = stringField(raw.value);
    if (!field || !operator || tagIds.length === 0) continue;
    if (operator !== 'is_present' && !ruleValue) continue;
    rules.push({ field, operator, value: ruleValue, tagIds });
  }
  return rules;
}

export function isOpportunityRuleField(
  fields: CrmOpportunityFieldCatalogService,
  field: string,
): boolean {
  return (
    field === CRM_OPPORTUNITY_FORM_FIELD_KEY ||
    (fields.isAddressable(field) && !field.startsWith('leadScore.'))
  );
}

/** Company scope comes from the matched automation, via the effect builder. */
export function opportunityRuleContext(
  request: AutomationEffectRequest,
): RequestContext {
  const { tenantId, workspaceId, payload } = request;
  if (payload.contextType !== 'client') return { tenantId, workspaceId };
  return {
    tenantId,
    workspaceId,
    managedContext: {
      productKey: 'leadflow',
      operatingMode: 'client',
      clientId: stringField(payload.agencyClientId),
      companyContextId: stringField(payload.companyContextId),
      managedTenantId: null,
    },
  };
}

export function matchesOpportunityRule(
  opportunity: Record<string, unknown>,
  rule: Pick<TagRule, 'field' | 'operator' | 'value'>,
): boolean {
  if (rule.field === CRM_OPPORTUNITY_FORM_FIELD_KEY) {
    const metadata = opportunity.metadata as Record<string, unknown> | null;
    const formId = stringField(metadata?.formId);
    // An opportunity without a form must not match "is a different form".
    return (
      formId !== null &&
      rule.operator !== 'contains' &&
      matchesRule(formId, rule.operator, rule.value)
    );
  }
  return matchesRule(
    readOpportunityField(opportunity, rule.field),
    rule.operator,
    rule.value,
  );
}

function readOpportunityField(
  opportunity: Record<string, unknown>,
  field: string,
): unknown {
  if (field.startsWith('businessContext.')) {
    const context = opportunity.businessContext;
    return context && typeof context === 'object' && !Array.isArray(context)
      ? (context as Record<string, unknown>)[
          field.slice('businessContext.'.length)
        ]
      : undefined;
  }
  return opportunity[field];
}

export function matchesRule(
  current: unknown,
  operator: TagRuleOperator,
  expected: string | null,
): boolean {
  const present =
    current !== null &&
    current !== undefined &&
    (typeof current !== 'string' || current.trim() !== '') &&
    (!Array.isArray(current) || current.length > 0);
  if (operator === 'is_present') return present;

  const actual = normalizeComparableValue(current);
  const normalizedExpected = (expected ?? '').trim().toLocaleLowerCase('pt-BR');
  if (!normalizedExpected) return false;
  if (operator === 'equals') return actual === normalizedExpected;
  if (operator === 'not_equals') return actual !== normalizedExpected;
  return actual.includes(normalizedExpected);
}

function normalizeComparableValue(value: unknown): string {
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return String(value).trim().toLocaleLowerCase('pt-BR');
  }
  if (
    Array.isArray(value) &&
    value.every(
      (item) =>
        typeof item === 'string' ||
        typeof item === 'number' ||
        typeof item === 'boolean',
    )
  ) {
    return value.join(',').trim().toLocaleLowerCase('pt-BR');
  }
  return '';
}

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { resolveCompanyAwareScope } from '../../common/context/company-aware-scope';
import type { RequestContext } from '../../common/context/request-context.interface';
import type { LeadFlowActionAccess } from '../leadflow-agents/services/leadflow-operations-action-access.service';
import {
  LeadFlowOperationsActionService,
  type LeadFlowActionSurface,
} from '../leadflow-agents/services/leadflow-operations-action.service';
import { OrionConfigService } from '../orion/orion-config.service';
import type { OrionDraft, OrionProposal } from '../orion/orion.types';
import {
  OrionProposalService,
  toOrionProposal,
  type OrionProposalIntent,
} from '../orion/tools/orion-proposal.service';
import type { OrionAccess } from '../orion/tools/orion-tool-access.service';
import {
  forbiddenText,
  missingArgs,
  ORION_ACTIONS,
  parseAction,
  type OrionActionIntent,
  type OrionActionRequest,
} from './orion-actions';
import {
  DAILY_LIMIT_TEXT,
  greet,
  INACTIVE_TEXT,
  NOT_MY_AREA_TEXT,
  UNAVAILABLE_TEXT,
  type OrionLink,
} from './orion-assistant.answers';
import {
  OrionAssistantDataService,
  type OrionAgentScope,
} from './orion-assistant-data.service';
import { isWorkIntent, type OrionWorkIntent } from './orion-work-rules';
import { FIELD_NAMES, type OrionWorkRow } from './orion-work-view';
import { OrionWorkService, type OrionWorkProblem } from './orion-work.service';

export type OrionActionInput = {
  access: OrionAccess;
  ctx: RequestContext;
  surface: LeadFlowActionSurface;
  text: string;
  /** One proposal per request: a retry gets the same card. */
  requestKey: string;
  firstName: string | null;
  agent?: OrionAgentScope;
  /** The screen can show a card; refusals are answered either way. */
  supportsActions: boolean;
  /** F10 — the screen holds a file for a new piece; it never comes here. */
  hasAttachment?: boolean;
  /** What the classifier already read, when the rules did not know the order. */
  understood?: OrionActionRequest;
  /**
   * Layer 2, at most once per request: `null` when the model may not be used
   * (or already was), `'daily_limit'` at the ceiling.
   */
  classify: () => Promise<OrionActionRequest | null | 'daily_limit'>;
};

export type OrionActionReply = {
  text: string;
  proposal?: OrionProposal;
  intent?: OrionActionIntent;
  links?: OrionLink[];
  limit?: 'daily_limit';
};

/** Who releases what was refused. */
const WHO = {
  client_area: 'o responsável pela conta da sua empresa',
  agency: 'um administrador da agência',
} as const;

const TARGETS: Partial<Record<OrionActionIntent, OrionLink['target']>> = {
  create_task: 'tasks',
  complete_task: 'tasks',
  reschedule_appointment: 'appointments',
  create_content: 'planner',
  send_for_approval: 'planner',
  schedule_publication: 'planner',
  approve: 'approvals',
  request_changes: 'approvals',
  create_contact: 'crm',
  update_contact_fields: 'crm',
  move_opportunity: 'crm',
  create_appointment: 'appointments',
};

/**
 * F9 (D18–D20) — an order to the Orion becomes a card to confirm, the same in
 * the private conversation and in the Agentes room. Rules first, the cheap
 * model only to name what the rules missed, and the person's permission before
 * either a model or a record is touched. Nothing runs here.
 */
@Injectable()
export class OrionActionService {
  private readonly logger = new Logger(OrionActionService.name);

  constructor(
    private readonly data: OrionAssistantDataService,
    private readonly proposals: OrionProposalService,
    private readonly actions: LeadFlowOperationsActionService,
    private readonly config: OrionConfigService,
    private readonly work: OrionWorkService,
  ) {}

  /** `null`: not something this engine does; the screen's previous path. */
  async handle(input: OrionActionInput): Promise<OrionActionReply | null> {
    const { access, firstName } = input;
    let request =
      parseAction(input.text, {
        timeZone: this.config.timeZone,
        hasAttachment: input.hasAttachment,
      }) ??
      input.understood ??
      null;
    const say = (text: string, extra: Partial<OrionActionReply> = {}) => ({
      text,
      ...extra,
    });

    const refused = async (): Promise<OrionActionReply | null> => {
      if (request?.kind === 'forbidden')
        return say(forbiddenText(request.area, access.kind));
      if (request?.kind !== 'action') return null;
      const { intent } = request;
      // D24: of the F10 actions an agent only reschedules.
      if (
        input.agent &&
        isWorkIntent(intent) &&
        intent !== 'reschedule_appointment'
      )
        return say(NOT_MY_AREA_TEXT, { intent });
      const permission = await this.permission(access, input.ctx, intent);
      if (permission === 'unsupported')
        return say(
          greet(
            firstName,
            'aprovar e pedir alteração são decisões da empresa, na tela de Aprovações.',
          ),
          { intent, links: [{ target: 'approvals' }] },
        );
      if (permission === 'inactive') return say(INACTIVE_TEXT);
      return permission === 'denied'
        ? say(this.denied(firstName, request.intent, access.kind))
        : null;
    };

    const early = await refused();
    if (early) return early;
    if (request?.kind === 'later' || !input.supportsActions) return null;

    const key = `orion-action:${principalId(access)}:${input.requestKey}`;
    const made = await this.work.findByKey(input.ctx, access, key);
    if (made)
      return (await this.allowed(access, input.ctx, made.intent))
        ? this.card(firstName, this.work.view(made))
        : say(this.denied(firstName, made.intent, access.kind));
    let stored: Awaited<
      ReturnType<LeadFlowOperationsActionService['findByKey']>
    > = null;
    try {
      stored = await this.actions.findByKey(input.ctx, access, key);
    } catch (error) {
      // The card of this request exists and is no longer theirs to see.
      if (error instanceof ForbiddenException)
        return say(
          greet(
            firstName,
            `seu acesso não permite mais esta ação. Quem pode liberar é ${WHO[access.kind]}.`,
          ),
        );
      missingSettings(error);
    }
    if (stored) return this.card(firstName, toOrionProposal(stored));

    if (
      !request ||
      (request.kind === 'action' && missingArgs(request).length)
    ) {
      const read = await input.classify();
      if (read === 'daily_limit') {
        if (!request) return say(DAILY_LIMIT_TEXT, { limit: 'daily_limit' });
      } else if (read) {
        const unknown = !request;
        request = merge(request, read);
        if (unknown) {
          const now = await refused();
          if (now) return now;
        }
      }
    }
    if (request?.kind !== 'action') return null;

    if (isWorkIntent(request.intent))
      return this.proposeWork(input, request.intent, request.args, key);

    const { intent } = request as typeof request & {
      intent: OrionProposalIntent;
    };
    // "pausa" asked to an agent means itself.
    if (
      input.agent &&
      (intent === 'pause_agent' || intent === 'activate_agent') &&
      !request.args.agent
    )
      request = {
        ...request,
        args: { ...request.args, agent: input.agent.name },
      };
    if (missingArgs(request).length)
      return say(greet(firstName, ORION_ACTIONS[intent].ask), { intent });

    const outcome = await this.proposals
      .propose(intent, request.args, {
        ctx: input.ctx,
        access,
        requestText: input.text,
        idempotencyKey: key,
        agentId: input.agent?.id,
        surface: input.surface,
      })
      .catch((error: unknown) => {
        // Class name only: messages may carry data.
        this.logger.warn(
          `orion proposal failed intent=${intent} error=${(error as Error)?.constructor?.name ?? 'unknown'}`,
        );
        return null;
      });
    if (!outcome) return say(UNAVAILABLE_TEXT, { intent });
    if (outcome.proposal) return this.card(firstName, outcome.proposal);

    const { error, candidates = [] } = outcome.payload as {
      error: string;
      candidates?: string[];
    };
    return say(this.problem(input, intent, request.args, error, candidates), {
      intent,
    });
  }

  /** The caller's own proposal, to show it again. */
  async read(
    access: LeadFlowActionAccess,
    ctx: RequestContext,
    actionId: string,
  ): Promise<{ proposal: OrionProposal }> {
    const row = await this.ownWork(access, ctx, actionId);
    if (row) {
      if (!(await this.allowed(access, ctx, row.intent)))
        throw new ForbiddenException({
          code: 'orion_action_denied',
          message: 'Seu acesso não permite mais esta ação.',
        });
      return { proposal: this.work.view(row) };
    }
    const { action } = await this.own(access, ctx, actionId, access);
    return { proposal: toOrionProposal(action) };
  }

  /**
   * The click. The person's permission for the screen's route and the agent's
   * scope are checked again by the service that runs it.
   */
  async confirm(
    access: LeadFlowActionAccess,
    ctx: RequestContext,
    actionId: string,
    expectedRevision: number,
    draft?: OrionDraft,
  ): Promise<{ proposal: OrionProposal }> {
    const row = await this.ownWork(access, ctx, actionId);
    if (!row) await this.own(access, ctx, actionId);
    try {
      if (row)
        return {
          proposal: this.work.view(
            await this.work.confirm(
              access,
              ctx,
              actionId,
              expectedRevision,
              draft,
            ),
          ),
        };
      const action = await this.actions.confirm(
        ctx,
        actionId,
        { expectedRevision },
        access,
        { own: true },
      );
      return { proposal: toOrionProposal(action) };
    } catch (error) {
      throw confirmationError(error, access.kind);
    }
  }

  async cancel(
    access: LeadFlowActionAccess,
    ctx: RequestContext,
    actionId: string,
    expectedRevision: number,
  ): Promise<{ proposal: OrionProposal }> {
    const row = await this.ownWork(access, ctx, actionId);
    if (!row) await this.own(access, ctx, actionId);
    try {
      if (row)
        return {
          proposal: this.work.view(
            await this.work.cancel(access, ctx, actionId, expectedRevision),
          ),
        };
      const action = await this.actions.cancel(
        ctx,
        actionId,
        { expectedRevision },
        access,
        { own: true },
      );
      return { proposal: toOrionProposal(action) };
    } catch (error) {
      throw confirmationError(error, access.kind);
    }
  }

  /** The caller's cards among these ids, as they stand now. */
  async cards(
    access: LeadFlowActionAccess,
    ctx: RequestContext,
    ids: string[],
  ): Promise<Map<string, OrionProposal>> {
    const rows = await this.actions
      .listOwn(ctx, access, ids)
      .catch(missingSettings);
    const cards = new Map(
      (rows ?? []).map((row) => [row.id, toOrionProposal(row)] as const),
    );
    for (const row of await this.work.list(ctx, access, ids))
      if (await this.allowed(access, ctx, row.intent))
        cards.set(row.id, this.work.view(row));
    return cards;
  }

  /** Whether the person still may do what a stored card names. */
  async allowed(
    access: OrionAccess,
    ctx: RequestContext,
    intent: OrionActionIntent,
  ): Promise<boolean> {
    return (await this.permission(access, ctx, intent)) === 'ok';
  }

  private permission(
    access: OrionAccess,
    ctx: RequestContext,
    intent: OrionActionIntent,
  ) {
    if (isWorkIntent(intent)) return this.work.permission(access, ctx, intent);
    const company = resolveCompanyAwareScope(ctx).companyContextId !== null;
    return this.data.actionPermission(access, intent, company);
  }

  private async proposeWork(
    input: OrionActionInput,
    intent: OrionWorkIntent,
    args: Record<string, unknown>,
    requestKey: string,
  ): Promise<OrionActionReply> {
    const outcome = await this.work
      .propose(
        {
          access: input.access,
          ctx: input.ctx,
          surface: input.surface,
          agent: input.agent,
          requestText: input.text,
          requestKey,
        },
        intent,
        args,
      )
      .catch((error: unknown) => {
        // Class name only: messages may carry data.
        this.logger.warn(
          `orion work proposal failed intent=${intent} error=${(error as Error)?.constructor?.name ?? 'unknown'}`,
        );
        return null;
      });
    if (!outcome) return { text: UNAVAILABLE_TEXT, intent };
    return 'row' in outcome
      ? this.card(input.firstName, this.work.view(outcome.row))
      : { text: this.explain(input, intent, outcome.problem), intent };
  }

  private explain(
    input: OrionActionInput,
    intent: OrionWorkIntent,
    problem: OrionWorkProblem,
  ): string {
    switch (problem.kind) {
      case 'ask':
        return greet(input.firstName, ORION_ACTIONS[intent].ask);
      case 'text':
        return greet(input.firstName, problem.text);
      case 'denied':
        return this.denied(input.firstName, intent, input.access.kind);
      case 'not_my_area':
        return NOT_MY_AREA_TEXT;
      case 'ambiguous':
        return greet(
          input.firstName,
          `encontrei mais de um: ${problem.names.join(', ')}. Peça de novo com o nome completo.`,
        );
      case 'not_found':
        return notFoundText(problem.term, Boolean(input.agent));
    }
  }

  /** The caller's F10 card, behind the same screen gate as the others. */
  private async ownWork(
    access: LeadFlowActionAccess,
    ctx: RequestContext,
    actionId: string,
  ): Promise<OrionWorkRow | null> {
    const [row] = await this.work.list(ctx, access, [actionId]);
    if (row) assertScreen(access, row.surface);
    return row ?? null;
  }

  private async own(
    access: LeadFlowActionAccess,
    ctx: RequestContext,
    actionId: string,
    showTo?: LeadFlowActionAccess,
  ) {
    const found = await this.actions
      .findOwn(ctx, actionId, showTo)
      .catch(missingSettings);
    if (!found)
      throw new NotFoundException({
        code: 'orion_action_not_found',
        message: 'Não encontrei essa proposta.',
      });
    assertScreen(access, found.surface);
    return found;
  }

  private card(
    firstName: string | null,
    proposal: OrionProposal,
  ): OrionActionReply {
    const intent = proposal.intent as OrionActionIntent;
    const target = TARGETS[intent];
    const missing = proposal.missing?.map((field) => FIELD_NAMES[field]);
    return {
      text: greet(
        firstName,
        proposal.validationIssues.length
          ? `ainda não dá para confirmar. ${proposal.validationIssues.join(' ')} Peça de novo com os dados corrigidos.`
          : missing?.length
            ? `falta ${missing.join(' e ')}. Complete no cartão: ${proposal.summary}`
            : `confira e confirme no cartão: ${proposal.summary}`,
      ),
      proposal,
      intent,
      links: target ? [{ target }] : [],
    };
  }

  private denied(
    firstName: string | null,
    intent: OrionActionIntent,
    principal: OrionAccess['kind'],
  ): string {
    return greet(
      firstName,
      `seu acesso não permite ${ORION_ACTIONS[intent].label}, então não fiz nada. Quem pode liberar é ${WHO[principal]}.`,
    );
  }

  private problem(
    input: OrionActionInput,
    intent: OrionProposalIntent,
    args: Record<string, unknown>,
    error: string,
    candidates: string[],
  ): string {
    if (error === 'permission_denied')
      return this.denied(input.firstName, intent, input.access.kind);
    if (error === 'agent_scope_denied') return NOT_MY_AREA_TEXT;
    const kind = /^(agent|contact|opportunity|stage)_/.exec(error)?.[1] as
      | 'agent'
      | 'contact'
      | 'opportunity'
      | 'stage'
      | undefined;
    if (kind && error.endsWith('_ambiguous'))
      return greet(
        input.firstName,
        `encontrei mais de um: ${candidates.join(', ')}. Peça de novo com o nome completo.`,
      );
    if (kind && error.endsWith('_not_found')) {
      const term = typeof args[kind] === 'string' ? args[kind] : '';
      return notFoundText(term, Boolean(input.agent));
    }
    return UNAVAILABLE_TEXT;
  }
}

const principalId = (access: OrionAccess) =>
  access.kind === 'client_area'
    ? access.context.userId
    : access.permission.userId;

/** Outside the access (or the channels) reads as not existing. */
const notFoundText = (term: string, agent: boolean) =>
  agent
    ? `Não encontrei '${term}' nos meus canais. O Orion pode te ajudar.`
    : `Não encontrei '${term}' entre o que você pode ver. Pode me dizer o nome completo?`;

/** Each screen keeps its own gate, as for the analyses (F8). */
function assertScreen(access: LeadFlowActionAccess, surface: string): void {
  if (
    access.kind === 'client_area' &&
    !(surface === 'assistant'
      ? access.context.permissions.has('client_area.conversations.send')
      : access.context.memberAccess?.leadflow_agents?.available)
  )
    throw new ForbiddenException({
      code: 'client_area_permission_denied',
      message: 'Seu acesso não permite ver ou confirmar esta proposta.',
    });
}

/** A context without LeadFlow settings has no proposals yet. */
function missingSettings(error: unknown): null {
  if (error instanceof NotFoundException) return null;
  throw error;
}

/** The rules' words win; the model only fills what they did not get. */
function merge(
  rules: OrionActionRequest | null,
  model: OrionActionRequest,
): OrionActionRequest {
  if (!rules) return model;
  if (
    rules.kind !== 'action' ||
    model.kind !== 'action' ||
    rules.intent !== model.intent
  )
    return rules;
  const args = { ...model.args, ...rules.args };
  // Said and not understood stays asked unless the model did read it.
  const unclear = rules.unclear?.filter((key) => !model.args[key]);
  return {
    kind: 'action',
    intent: rules.intent,
    args,
    ...(unclear?.length ? { unclear } : {}),
  };
}

/**
 * Stable codes for the screen. Domain messages may be in English or carry
 * data, so only the proposal's own are repeated.
 */
function confirmationError(
  error: unknown,
  principal: OrionAccess['kind'],
): unknown {
  // Already in the screen's words (incomplete card, domain refusal).
  if (
    error instanceof BadRequestException &&
    (error.getResponse() as { code?: string }).code?.startsWith('orion_')
  )
    return error;
  if (error instanceof ForbiddenException)
    return new ForbiddenException({
      code: 'orion_action_denied',
      message: `Seu acesso não permite esta ação, então não fiz nada. Quem pode liberar é ${WHO[principal]}.`,
    });
  if (error instanceof NotFoundException)
    return new ConflictException({
      code: 'orion_action_record_unavailable',
      message: 'Não encontrei mais esse registro. Nada foi alterado.',
    });
  if (error instanceof ConflictException)
    return new ConflictException({
      code: 'orion_action_changed',
      message: 'Esta proposta mudou ou não está mais pendente.',
    });
  if (error instanceof BadRequestException) {
    const issues = (error.getResponse() as { validationIssues?: string[] })
      .validationIssues;
    return new BadRequestException({
      code: 'orion_action_rejected',
      message: 'Não consegui executar. Nada foi alterado.',
      ...(issues ? { validationIssues: issues } : {}),
    });
  }
  return error;
}

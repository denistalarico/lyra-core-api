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
import type { OrionProposal } from '../orion/orion.types';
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
  intent?: OrionProposalIntent;
  links?: OrionLink[];
  limit?: 'daily_limit';
};

/** Who releases what was refused. */
const WHO = {
  client_area: 'o responsável pela conta da sua empresa',
  agency: 'um administrador da agência',
} as const;

const TARGETS: Partial<Record<OrionProposalIntent, OrionLink['target']>> = {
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
  ) {}

  /** `null`: not something this engine does; the screen's previous path. */
  async handle(input: OrionActionInput): Promise<OrionActionReply | null> {
    const { access, firstName } = input;
    let request =
      parseAction(input.text, { timeZone: this.config.timeZone }) ??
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
      const company =
        resolveCompanyAwareScope(input.ctx).companyContextId !== null;
      const permission = await this.data.actionPermission(
        access,
        request.intent,
        company,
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

    const { intent } = request;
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
    const { action } = await this.own(access, ctx, actionId, access);
    return { proposal: toOrionProposal(action) };
  }

  /**
   * The click. The person's permission for the screen's route and the agent's
   * scope are checked again by the operations action service.
   */
  async confirm(
    access: LeadFlowActionAccess,
    ctx: RequestContext,
    actionId: string,
    expectedRevision: number,
  ): Promise<{ proposal: OrionProposal }> {
    await this.own(access, ctx, actionId);
    try {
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
    await this.own(access, ctx, actionId);
    try {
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
    return new Map(
      (rows ?? []).map((row) => [row.id, toOrionProposal(row)] as const),
    );
  }

  /** Whether the person still may do what a stored card names. */
  async allowed(
    access: OrionAccess,
    ctx: RequestContext,
    intent: OrionProposalIntent,
  ): Promise<boolean> {
    const company = resolveCompanyAwareScope(ctx).companyContextId !== null;
    return (await this.data.actionPermission(access, intent, company)) === 'ok';
  }

  /** Each screen keeps its own gate, as for the analyses (F8). */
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
    if (
      access.kind === 'client_area' &&
      !(found.surface === 'assistant'
        ? access.context.permissions.has('client_area.conversations.send')
        : access.context.memberAccess?.leadflow_agents?.available)
    )
      throw new ForbiddenException({
        code: 'client_area_permission_denied',
        message: 'Seu acesso não permite ver ou confirmar esta proposta.',
      });
    return found;
  }

  private card(
    firstName: string | null,
    proposal: OrionProposal,
  ): OrionActionReply {
    const intent = proposal.intent as OrionProposalIntent;
    const target = TARGETS[intent];
    return {
      text: greet(
        firstName,
        proposal.validationIssues.length
          ? `ainda não dá para confirmar. ${proposal.validationIssues.join(' ')} Peça de novo com os dados corrigidos.`
          : `confira e confirme no cartão: ${proposal.summary}`,
      ),
      proposal,
      intent,
      links: target ? [{ target }] : [],
    };
  }

  private denied(
    firstName: string | null,
    intent: OrionProposalIntent,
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
      // Outside the access (or the channels) reads as not existing.
      return input.agent
        ? `Não encontrei '${term}' nos meus canais. O Orion pode te ajudar.`
        : `Não encontrei '${term}' entre o que você pode ver. Pode me dizer o nome completo?`;
    }
    return UNAVAILABLE_TEXT;
  }
}

const principalId = (access: OrionAccess) =>
  access.kind === 'client_area'
    ? access.context.userId
    : access.permission.userId;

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

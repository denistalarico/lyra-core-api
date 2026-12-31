import { AiSpendDeniedError } from '../ai-costs/ai-spend-gate.service';
import { orionUsageSubject } from '../orion/orion.service';
import {
  ConflictException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { ClientAreaBridgeRegistry } from '../../common/client-area-bridge/client-area-bridge.registry';
import { resolveCompanyAwareScope } from '../../common/context/company-aware-scope';
import type { RequestContext } from '../../common/context/request-context.interface';
import { LeadFlowAgentService } from '../leadflow-agents/services/leadflow-agent.service';
import type { OrionTurnSurface } from '../orion/entities';
import {
  OrionBudgetService,
  type OrionReservation,
  type OrionTurnScope,
  type OrionUsage,
} from '../orion/orion-budget.service';
import { OrionConfigService } from '../orion/orion-config.service';
import { OrionLimitError, OrionProviderError } from '../orion/orion.errors';
import { OrionProvider } from '../orion/orion.provider';
import type { OrionPeriod } from '../orion/tools/orion-period';
import type { OrionAccess } from '../orion/tools/orion-tool-access.service';
import type { OrionProposal } from '../orion/orion.types';
import { OrionActionService } from './orion-action.service';
import type { OrionActionIntent, OrionActionRequest } from './orion-actions';
import {
  OrionAnalysisService,
  type OrionAnalysisCard,
} from './orion-analysis.service';
import {
  AGENCY_SUPPORT_TEXT,
  CHANNEL_SUPPORT_TEXT,
  CLIENT_SUPPORT_TEXT,
  ACTION_TEXT,
  ANALYSIS_TEXT,
  ANALYSIS_TOPIC_QUESTION,
  DAILY_LIMIT_TEXT,
  deniedText,
  examplesText,
  greet,
  greetingText,
  INACTIVE_TEXT,
  NOT_MY_AREA_TEXT,
  PRIVATE_ONLY_TEXT,
  UNAVAILABLE_TEXT,
  type OrionLink,
} from './orion-assistant.answers';
import {
  AGENT_INTENTS,
  OrionAssistantDataService,
  resolveAgentScope,
} from './orion-assistant-data.service';
import {
  ANALYSIS_TOPIC_INTENT,
  analysisPeriodOf,
  analysisTopicOf,
  interpretQuestion,
  isQueryIntent,
  ORION_CLASSIFIER_PROMPT,
  ORION_CLASSIFIER_PROMPT_VERSION,
  parseClassification,
  type OrionAssistantIntent,
  type OrionInterpretation,
} from './orion-assistant.intents';

/** Where the question was asked: the private chat, the room or the channel. */
export type OrionAskSurface = Extract<
  OrionTurnSurface,
  'assistant' | 'operations_room' | 'client_chat'
>;

export type OrionAskInput = {
  access: OrionAccess;
  ctx: RequestContext;
  surface: OrionAskSurface;
  text: string;
  /** Idempotency of the paid classification. */
  requestKey: string;
  /** Room only: an agent answers, limited to its channels (D24). */
  agentId?: string;
  /** F9 — the screen shows a proposal card and confirms it. */
  supportsActions?: boolean;
  /** F10 — a file for a new piece waits on the screen. */
  hasAttachment?: boolean;
};

export type OrionAskResult = {
  /**
   * False only in the room without an agent: the subject is not one of the
   * ready answers, so the screen keeps the free turn (`POST /orion/turns`).
   */
  handled: boolean;
  text: string;
  intent: OrionAssistantIntent;
  period: OrionPeriod;
  layer: 'rules' | 'classifier';
  links: OrionLink[];
  /** The text carries data of this subject, so access to it is re-checked. */
  fromData: boolean;
  limit: 'daily_limit' | null;
  /** F8 — present when an analysis waits for the confirmation of a credit. */
  analysis?: OrionAnalysisCard;
  /** F9 — a change waiting for the person's click; nothing was changed. */
  proposal?: OrionProposal;
  /** F9 — the action recognized, also when it was refused or incomplete. */
  action?: OrionActionIntent;
  responder:
    | { type: 'orion' }
    | { type: 'agent'; agentId: string; name: string };
};

/**
 * D13 — everyone in the conversation reads the channel: money, the contract,
 * changes and analyses (a credit) stay in the private chat.
 */
const PRIVATE_IN_CHANNEL: readonly OrionAssistantIntent[] = [
  'invoices',
  'contract',
  'action',
  'analysis',
  'unknown',
];
const MAX_QUESTION = 1000;

/**
 * F7 (D16) — one question to the Orion, in three steps: a rule recognizes it
 * and a ready text answers, without AI; if not, a cheap model only names the
 * subject and period; an analysis needs a confirmation and a credit (F8).
 *
 * The server decides what may be read after the subject is known, from the
 * authenticated person alone. The model never receives data and its answer is
 * reduced to two enums, so no wording of a question widens access.
 */
@Injectable()
export class OrionAssistantService {
  private readonly logger = new Logger(OrionAssistantService.name);

  constructor(
    private readonly data: OrionAssistantDataService,
    private readonly config: OrionConfigService,
    private readonly provider: OrionProvider,
    private readonly budget: OrionBudgetService,
    private readonly agents: LeadFlowAgentService,
    private readonly analyses: OrionAnalysisService,
    private readonly actions: OrionActionService,
    @InjectDataSource('agency') private readonly dataSource: DataSource,
    @Optional() private readonly clientArea?: ClientAreaBridgeRegistry,
  ) {}

  async ask(input: OrionAskInput): Promise<OrionAskResult> {
    const text = input.text.trim().slice(0, MAX_QUESTION);
    const agent = input.agentId
      ? await resolveAgentScope(this.agents, input.ctx, input.agentId)
      : undefined;
    const room = input.surface === 'operations_room';
    const channel = input.surface === 'client_chat';

    // With a file the person is asking for a piece, whatever the words.
    let understood: OrionInterpretation = input.hasAttachment
      ? { intent: 'action', period: 'today' }
      : interpretQuestion(text);
    let layer: OrionAskResult['layer'] = 'rules';
    let limited = false;
    // The company's AI cost switch covers the classifier; rules keep answering.
    const mayClassify =
      input.access.kind !== 'client_area' ||
      input.access.context.allowAiCostActions === true;
    const canClassify = Boolean(text) && mayClassify && this.config.available;
    let asked = false;
    if (understood.intent === 'unknown' && canClassify) {
      asked = true;
      const classified = await this.classify(input, text);
      if (classified === 'daily_limit') limited = true;
      else if (classified) {
        understood = classified;
        layer = 'classifier';
      }
    }

    const { intent, period } = understood;
    const reply = (
      message: string,
      extra: Partial<OrionAskResult> = {},
    ): OrionAskResult => ({
      handled: true,
      text: message,
      intent,
      period,
      layer,
      links: [],
      fromData: false,
      limit: null,
      responder: agent
        ? { type: 'agent', agentId: agent.id, name: agent.name }
        : { type: 'orion' },
      ...extra,
    });
    // The room keeps its free turn and its proposals for what is not ready.
    const passOn = () => reply('', { handled: false });

    if (limited) return reply(DAILY_LIMIT_TEXT, { limit: 'daily_limit' });
    if (channel && PRIVATE_IN_CHANNEL.includes(intent))
      return reply(PRIVATE_ONLY_TEXT);

    const firstName = await this.firstName(input).catch(() => null);

    if (intent === 'greeting') return reply(greetingText(firstName));
    if (intent === 'action') {
      const outcome = await this.actions.handle({
        access: input.access,
        ctx: input.ctx,
        surface: room ? 'operations_room' : 'assistant',
        text,
        requestKey: input.requestKey,
        firstName,
        agent,
        supportsActions: input.supportsActions === true,
        hasAttachment: input.hasAttachment,
        understood: understood.request,
        classify: () => this.readAction(input, text, canClassify && !asked),
      });
      if (outcome)
        return reply(outcome.text, {
          action: outcome.intent,
          proposal: outcome.proposal,
          links: outcome.links ?? [],
          fromData: Boolean(outcome.proposal),
          limit: outcome.limit ?? null,
        });
      // The room keeps its free turn and its operational rules.
      return room ? passOn() : reply(ACTION_TEXT);
    }
    if (intent === 'analysis') {
      // Nothing to offer here (provider off, or the agency's own people, who
      // have no quota): same answer as before, and the room keeps its turn.
      const unready = () => (room && !agent ? passOn() : reply(ANALYSIS_TEXT));
      if (input.access.kind !== 'client_area' || !this.config.available)
        return unready();
      // A client's analysis spends a credit: without a subject it is asked
      // for here, never handed to the room's free turn.
      const topic = analysisTopicOf(text);
      if (!topic) return reply(greet(firstName, ANALYSIS_TOPIC_QUESTION));
      if (agent && !AGENT_INTENTS.includes(ANALYSIS_TOPIC_INTENT[topic]))
        return reply(NOT_MY_AREA_TEXT);
      const proposal = await this.analyses.propose({
        context: input.access.context,
        surface: room ? 'operations_room' : 'assistant',
        requestKey: input.requestKey,
        topic,
        period: analysisPeriodOf(text, topic, period),
        agent,
        firstName,
      });
      return reply(proposal.text, {
        analysis: proposal.card ?? undefined,
      });
    }
    if (intent === 'help' || !isQueryIntent(intent)) {
      if (room && !agent) return passOn();
      if (intent === 'support')
        return reply(
          greet(
            firstName,
            channel
              ? CHANNEL_SUPPORT_TEXT
              : input.access.kind === 'client_area'
                ? CLIENT_SUPPORT_TEXT
                : AGENCY_SUPPORT_TEXT,
          ),
        );
      const lead = greet(
        firstName,
        intent === 'help'
          ? 'eu consulto o que você já pode ver no sistema.'
          : 'não entendi a pergunta.',
      );
      const allowed = await this.data.allowed(input.access, agent);
      return reply(
        examplesText(
          lead,
          channel
            ? allowed.filter((item) => !PRIVATE_IN_CHANNEL.includes(item))
            : allowed,
        ),
      );
    }

    if (agent && !AGENT_INTENTS.includes(intent))
      return reply(NOT_MY_AREA_TEXT);

    const permission = await this.data.permission(input.access, intent, agent);
    if (permission === 'unsupported')
      return room && !agent ? passOn() : reply(PRIVATE_ONLY_TEXT);
    if (permission === 'denied')
      return reply(deniedText(firstName, intent, input.access.kind));
    if (permission === 'inactive') return reply(INACTIVE_TEXT);

    const answer = await this.data
      .read({
        access: input.access,
        ctx: input.ctx,
        intent,
        period,
        firstName,
        agent,
        summaryOnly: channel,
      })
      .catch((error: unknown) => {
        // Class name only: messages may carry data.
        this.logger.warn(
          `orion answer failed intent=${intent} error=${(error as Error)?.constructor?.name ?? 'unknown'}`,
        );
        return null;
      });
    if (!answer) return reply(UNAVAILABLE_TEXT);
    return reply(answer.text, { links: answer.links, fromData: true });
  }

  /** Layer 2 for an order: which action and what was named, if anything. */
  private async readAction(
    input: OrionAskInput,
    text: string,
    may: boolean,
  ): Promise<OrionActionRequest | null | 'daily_limit'> {
    if (!may) return null;
    const read = await this.classify(input, text);
    return read === 'daily_limit' ? read : (read?.request ?? null);
  }

  /**
   * Layer 2. `null` keeps the rules' answer (provider down or another limit:
   * direct questions still work without AI).
   */
  private async classify(
    input: OrionAskInput,
    text: string,
  ): Promise<OrionInterpretation | 'daily_limit' | null> {
    const scope = turnScope(input);
    const idempotencyKey = `classify:${input.requestKey}`;
    let reservation: OrionReservation;
    try {
      reservation = await this.budget.reserve({
        scope,
        idempotencyKey,
        provider: this.provider.providerName,
        model: this.provider.classifierModelName,
        promptVersion: ORION_CLASSIFIER_PROMPT_VERSION,
      });
    } catch (error) {
      if (!(error instanceof OrionLimitError)) throw error;
      if (error.code === 'orion_turn_in_progress')
        throw new ConflictException({
          code: error.code,
          message: 'Esta pergunta já foi enviada.',
        });
      // A retry of a send that failed after the model answered: same result,
      // no second charge.
      if (error.code === 'orion_turn_replayed') {
        const stored = await this.budget.classificationOf(
          scope,
          idempotencyKey,
        );
        return stored ? parseClassification(JSON.stringify(stored)) : null;
      }
      return error.code === 'orion_daily_limit' ? 'daily_limit' : null;
    }

    const started = Date.now();
    let usage: OrionUsage = {};
    let attempts = 0;
    try {
      const completion = await this.provider.classify({
        usage: orionUsageSubject(reservation),
        // The date last, so the long part stays a cached prefix.
        system: `${ORION_CLASSIFIER_PROMPT}\n${today(this.config.timeZone)}`,
        user: text,
        idempotencyKey: reservation.id,
      });
      usage = completion.usage;
      attempts = completion.attempts;
      const classification = parseClassification(completion.content);
      await this.budget.succeed(reservation, {
        usage,
        rounds: 1,
        attempts,
        latencyMs: Date.now() - started,
        // The two enums only, so a retried send can reuse them.
        toolCalls: [
          {
            name: 'classify',
            outcome: 'ok',
            classification: {
              intent: classification.intent,
              period: classification.period,
              ...(classification.request?.kind === 'action'
                ? { action: classification.request.intent }
                : {}),
            },
          },
        ],
      });
      return classification;
    } catch (error) {
      await this.budget.fail(reservation, {
        errorCode:
          error instanceof OrionProviderError
            ? error.code
            : 'orion_internal_error',
        usage,
        rounds: 1,
        attempts:
          error instanceof OrionProviderError ? error.attempts : attempts,
        latencyMs: Date.now() - started,
        toolCalls: [],
      });
      if (
        error instanceof OrionProviderError ||
        error instanceof AiSpendDeniedError
      )
        return null;
      throw error;
    }
  }

  private async firstName(input: OrionAskInput): Promise<string | null> {
    let name: string | undefined;
    if (input.access.kind === 'client_area') {
      const { tenantId, userId } = input.access.context;
      const names = await this.clientArea?.resolveActorNames(tenantId, [
        userId,
      ]);
      name = names?.[userId];
    } else {
      const rows: Array<{ display_name: string }> = await this.dataSource.query(
        `SELECT display_name FROM user_profile WHERE tenant_id = $1 AND user_id = $2 LIMIT 1`,
        [input.ctx.tenantId, input.ctx.userId],
      );
      name = rows[0]?.display_name;
    }
    const first = name?.trim().split(/\s+/)[0];
    // The directory's placeholder is not somebody's name.
    return first && first !== 'Usuário' ? first.slice(0, 40) : null;
  }
}

/** What "amanhã" and "sexta" count from. */
function today(timeZone: string): string {
  const now = new Intl.DateTimeFormat('pt-BR', {
    timeZone,
    dateStyle: 'full',
    timeStyle: 'short',
  }).format(new Date());
  return `Agora é ${now}, fuso ${timeZone}.`;
}

/** The classification's scope, from the authenticated principal only. */
function turnScope(input: OrionAskInput): OrionTurnScope {
  const { access, ctx, surface } = input;
  if (access.kind === 'client_area') {
    const context = access.context;
    return {
      tenantId: context.tenantId,
      workspaceId: context.workspaceId,
      agencyClientId: context.agencyClientId,
      companyContextId: context.companyContextId,
      userId: context.userId,
      principal: 'client_area',
      surface,
    };
  }
  const company = resolveCompanyAwareScope(ctx);
  return {
    tenantId: company.tenantId,
    workspaceId: company.workspaceId,
    agencyClientId: company.agencyClientId,
    companyContextId: company.companyContextId,
    userId: access.permission.userId,
    principal: 'agency',
    surface,
  };
}

import { orionUsageSubject } from '../orion/orion.service';
import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, type EntityManager } from 'typeorm';
import { analyticsDomainContext } from '../client-area-analytics/client-area-sources.adapter';
import { toCompanyAwareScope } from '../client-area/client-area-scope';
import type {
  ClientAreaContext,
  ClientAreaModuleKey,
} from '../client-area/client-area.types';
import { LeadFlowAgentService } from '../leadflow-agents/services/leadflow-agent.service';
import {
  OrionBudgetService,
  type OrionReservation,
  type OrionUsage,
} from '../orion/orion-budget.service';
import { OrionConfigService } from '../orion/orion-config.service';
import { OrionLimitError, OrionProviderError } from '../orion/orion.errors';
import { OrionProvider } from '../orion/orion.provider';
import type { OrionPeriod } from '../orion/tools/orion-period';
import {
  deniedText,
  greet,
  INACTIVE_TEXT,
  NO_CREDITS_TEXT,
  periodLabel,
  type OrionLink,
} from './orion-assistant.answers';
import {
  OrionAssistantDataService,
  resolveAgentScope,
  type OrionAgentScope,
} from './orion-assistant-data.service';
import {
  ANALYSIS_TOPIC_INTENT,
  type OrionAnalysisTopic,
} from './orion-assistant.intents';

export type OrionAnalysisSurface = 'assistant' | 'operations_room';
export type OrionAnalysisStatus =
  | 'proposed'
  | 'running'
  | 'delivered'
  | 'cancelled';

/** "Usa 1 crédito (restam N)", as it stands now. */
export type OrionAnalysisCard = {
  id: string;
  topic: OrionAnalysisTopic;
  period: OrionPeriod;
  status: OrionAnalysisStatus;
  /** Analyses the company still has this month. */
  remaining: number;
  canConfirm: boolean;
};

export type OrionAnalysisRecord = {
  id: string;
  surface: OrionAnalysisSurface;
  topic: OrionAnalysisTopic;
  period: OrionPeriod;
  agentId: string | null;
  status: OrionAnalysisStatus;
  resultText: string | null;
};

/** Where a delivered analysis is written, in the transaction that debits it. */
export type OrionAnalysisDelivery = {
  transaction: <T>(work: (manager: EntityManager) => Promise<T>) => Promise<T>;
  write: (
    manager: EntityManager,
    text: string,
    links: OrionLink[],
  ) => Promise<void>;
};

type Gate = 'ok' | 'denied' | 'inactive' | 'cost_off' | 'not_manager';

export const ORION_ANALYSIS_PROMPT_VERSION = 'orion-analysis-v2';

const PROMPT = [
  'Você é o Orion, analista de uma plataforma de marketing e atendimento. Você recebe um JSON com números agregados de uma empresa.',
  'Escreva em português do Brasil, em texto simples, com no máximo 200 palavras: o que os números mostram, a comparação com o período anterior e até três recomendações práticas.',
  'Use somente os números recebidos. Não invente dados, nomes, causas nem metas. Se a base for pequena ou não houver comparação, diga isso.',
  'null é um dado que não temos, não é zero. Zero depois de um período com números pode ser queda ou falha de coleta: diga que vale conferir a conexão.',
].join('\n');

const LABEL: Record<OrionAnalysisTopic, string> = {
  service: 'o atendimento',
  sales: 'as vendas',
  social: 'as redes sociais',
};
const MODULE: Record<OrionAnalysisTopic, ClientAreaModuleKey> = {
  service: 'leadflow_inbox',
  sales: 'leadflow_crm',
  social: 'analytics',
};
const LINK: Record<OrionAnalysisTopic, OrionLink['target']> = {
  service: 'conversations',
  sales: 'crm',
  social: 'analytics',
};

const NO_CHARGE = 'Nenhum crédito foi usado.';
const MAX_TEXT = 4000;
/** A `running` row older than this was abandoned: it may be taken over. */
const STALE = `interval '5 minutes'`;

const COLUMNS = `id, surface, topic, period, agent_id AS "agentId",
  CASE WHEN status = 'running' AND started_at <= now() - ${STALE}
       THEN 'proposed' ELSE status END AS status,
  result_text AS "resultText"`;

/** Of the caller and their company only: `$1..$3`. */
const OWNED = `tenant_id = $1 AND company_context_id = $2 AND user_id = $3`;

/**
 * F8 (D17) — AI analyses paid with the company's monthly credits.
 *
 * `propose` only shows the card. `confirm` checks the person again, reads the
 * aggregates, takes the credit under a per-company lock (so two clicks or two
 * people cannot pass a quota only one fits) and debits it only when the text
 * is delivered: any failure puts the proposal back.
 */
@Injectable()
export class OrionAnalysisService {
  private readonly logger = new Logger(OrionAnalysisService.name);

  constructor(
    private readonly data: OrionAssistantDataService,
    private readonly config: OrionConfigService,
    private readonly provider: OrionProvider,
    private readonly budget: OrionBudgetService,
    private readonly agents: LeadFlowAgentService,
    @InjectDataSource('agency') private readonly dataSource: DataSource,
  ) {}

  /** The card, or why there is none. No model is called here. */
  async propose(input: {
    context: ClientAreaContext;
    surface: OrionAnalysisSurface;
    requestKey: string;
    topic: OrionAnalysisTopic;
    period: OrionPeriod;
    agent?: OrionAgentScope;
    firstName: string | null;
  }): Promise<{ text: string; card: OrionAnalysisCard | null }> {
    const { context, topic, firstName } = input;
    const refuse = (text: string) => ({ text, card: null });
    const gate = await this.gate(context, topic, input.agent);
    if (gate !== 'ok') return refuse(refusalText(gate, firstName, topic));
    const balance = await this.balance(context);
    if (!balance.quota) return refuse(INACTIVE_TEXT);
    if (!balance.remaining) return refuse(NO_CREDITS_TEXT);

    const key = [context.tenantId, context.companyContextId, context.userId];
    await this.dataSource.query(
      `INSERT INTO orion_analyses
         (tenant_id, company_context_id, user_id, request_key, workspace_id,
          agency_client_id, surface, topic, period, agent_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (tenant_id, company_context_id, user_id, request_key)
       DO NOTHING`,
      [
        ...key,
        input.requestKey,
        context.workspaceId,
        context.agencyClientId,
        input.surface,
        topic,
        input.period,
        input.agent?.id ?? null,
      ],
    );
    const [row] = await this.dataSource.query<OrionAnalysisRecord[]>(
      `SELECT ${COLUMNS} FROM orion_analyses WHERE ${OWNED} AND request_key = $4`,
      [...key, input.requestKey],
    );
    const when =
      row.topic === 'social' ? '' : ` ${periodLabel(row.period).toLowerCase()}`;
    const where = row.agentId ? ', nos meus canais' : '';
    return {
      text: greet(
        firstName,
        `posso analisar ${LABEL[row.topic]}${when}${where}. A análise usa 1 crédito (restam ${balance.remaining}).`,
      ),
      card: this.card(row, balance.remaining, true),
    };
  }

  async find(
    context: ClientAreaContext,
    analysisId: string,
  ): Promise<OrionAnalysisRecord> {
    const [row] = await this.dataSource.query<OrionAnalysisRecord[]>(
      `SELECT ${COLUMNS} FROM orion_analyses WHERE ${OWNED} AND id = $4`,
      [context.tenantId, context.companyContextId, context.userId, analysisId],
    );
    if (!row)
      throw new NotFoundException({
        code: 'orion_analysis_not_found',
        message: 'Análise não encontrada.',
      });
    return row;
  }

  /** The cards of a page of history. */
  async cards(
    context: ClientAreaContext,
    ids: string[],
  ): Promise<Map<string, OrionAnalysisCard>> {
    if (!ids.length) return new Map();
    const rows = await this.dataSource.query<OrionAnalysisRecord[]>(
      `SELECT ${COLUMNS} FROM orion_analyses
        WHERE ${OWNED} AND id = ANY($4::uuid[])`,
      [context.tenantId, context.companyContextId, context.userId, ids],
    );
    const { remaining } = await this.balance(context);
    return new Map(
      await Promise.all(
        rows.map(async (row) => {
          const allowed = (await this.gate(context, row.topic)) === 'ok';
          return [row.id, this.card(row, remaining, allowed)] as const;
        }),
      ),
    );
  }

  /**
   * Where an analysis stands, with its answer when it was already paid: for a
   * screen that lost the reply. Never calls the model nor takes a credit.
   */
  async read(
    context: ClientAreaContext,
    analysis: OrionAnalysisRecord,
  ): Promise<{
    analysis: OrionAnalysisCard;
    text: string | null;
    links: OrionLink[];
  }> {
    const agent = await this.agentOf(context, analysis);
    if (analysis.status === 'delivered')
      return this.again(context, analysis, agent);
    const gate = await this.gate(context, analysis.topic, agent);
    const { remaining } = await this.balance(context);
    return {
      analysis: this.card(analysis, remaining, gate === 'ok'),
      text: null,
      links: [],
    };
  }

  async confirm(
    context: ClientAreaContext,
    analysis: OrionAnalysisRecord,
    delivery: OrionAnalysisDelivery,
  ): Promise<{
    analysis: OrionAnalysisCard;
    text: string;
    links: OrionLink[];
  }> {
    const { topic } = analysis;
    const links = [{ target: LINK[topic] }];
    const done = (text: string | null) => this.paid(context, analysis, text);
    const agent = await this.agentOf(context, analysis);

    if (analysis.status === 'delivered')
      return this.again(context, analysis, agent);
    if (analysis.status === 'cancelled') throw gone();

    const gate = await this.gate(context, topic, agent);
    if (gate !== 'ok') throw refused(gate, topic);
    if (!this.config.available)
      throw new ServiceUnavailableException({
        code: 'orion_analysis_disabled',
        message: `Análises com IA não estão disponíveis agora. ${NO_CHARGE}`,
      });

    const aggregates = await this.data
      .aggregates({ context, topic, period: analysis.period, agent })
      .catch((error: unknown) => {
        this.warn('read', topic, error);
        throw failed();
      });
    if (!aggregates)
      throw new ConflictException({
        code: 'orion_analysis_no_data',
        message: `Ainda não há dados suficientes para analisar. ${NO_CHARGE}`,
      });

    const attempt = await this.claim(context, analysis.id);
    if (attempt === 'delivered')
      return done((await this.find(context, analysis.id)).resultText);

    const release = () =>
      this.dataSource.query(
        `UPDATE orion_analyses SET status = 'proposed', started_at = NULL
          WHERE id = $1 AND status = 'running' AND attempts = $2`,
        [analysis.id, attempt],
      );
    try {
      const text = await this.generate(context, analysis, aggregates, attempt);
      const delivered = await delivery.transaction(async (manager) => {
        const [rows]: [unknown[], number] = await manager.query(
          `UPDATE orion_analyses
              SET status = 'delivered', result_text = $3, delivered_at = now()
            WHERE id = $1 AND status = 'running' AND attempts = $2
            RETURNING id`,
          [analysis.id, attempt, text],
        );
        // Erased while it was being written: nothing to deliver, no debit.
        if (!rows.length) return false;
        await delivery.write(manager, text, links);
        return true;
      });
      if (!delivered) throw gone();
      return await done(text);
    } catch (error) {
      await release();
      throw error;
    }
  }

  /** Reading a paid answer takes the data permission, not a new credit. */
  private async again(
    context: ClientAreaContext,
    analysis: OrionAnalysisRecord,
    agent?: OrionAgentScope,
  ) {
    const permission = await this.data.permission(
      { kind: 'client_area', context },
      ANALYSIS_TOPIC_INTENT[analysis.topic],
      agent,
    );
    if (permission !== 'ok') throw refused(permission, analysis.topic);
    return this.paid(context, analysis, analysis.resultText);
  }

  private async paid(
    context: ClientAreaContext,
    analysis: OrionAnalysisRecord,
    text: string | null,
  ) {
    // Erased with the history or expired; the credit stays spent.
    if (text === null) throw gone();
    const { remaining } = await this.balance(context);
    return {
      analysis: this.card(
        { ...analysis, status: 'delivered' },
        remaining,
        false,
      ),
      text,
      links: [{ target: LINK[analysis.topic] }],
    };
  }

  private async agentOf(
    context: ClientAreaContext,
    analysis: OrionAnalysisRecord,
  ): Promise<OrionAgentScope | undefined> {
    if (!analysis.agentId) return undefined;
    return resolveAgentScope(
      this.agents,
      analyticsDomainContext(
        {
          scope: toCompanyAwareScope(context),
          userId: context.userId,
          context,
          query: {},
        },
        'leadflow',
      ),
      analysis.agentId,
    );
  }

  /** With the history: the text goes, a spent credit stays counted. */
  async erase(
    context: ClientAreaContext,
    manager: EntityManager,
  ): Promise<void> {
    await manager.query(
      `UPDATE orion_analyses
          SET status = CASE WHEN status = 'delivered' THEN status ELSE 'cancelled' END,
              result_text = NULL
        WHERE ${OWNED} AND surface = 'assistant'`,
      [context.tenantId, context.companyContextId, context.userId],
    );
  }

  /** Retention of the answers, of both surfaces. */
  async purge(cutoff: Date): Promise<void> {
    await this.dataSource.query(
      `UPDATE orion_analyses SET result_text = NULL
        WHERE result_text IS NOT NULL AND delivered_at < $1`,
      [cutoff],
    );
  }

  /**
   * The data permission of the subject, the company's AI cost switch and the
   * module's Manager level (the Owner has it).
   */
  private async gate(
    context: ClientAreaContext,
    topic: OrionAnalysisTopic,
    agent?: OrionAgentScope,
  ): Promise<Gate> {
    const permission = await this.data.permission(
      { kind: 'client_area', context },
      ANALYSIS_TOPIC_INTENT[topic],
      agent,
    );
    if (permission === 'denied') return 'denied';
    if (permission !== 'ok') return 'inactive';
    // AI-ECO-E2, temporary until E3/E4: a paid analysis of the social networks
    // is Social AI, which clients do not run yet.
    if (context.allowAiCostActions !== true || topic === 'social')
      return 'cost_off';
    return (context.accountRole ?? context.role) === 'client_owner' ||
      context.memberAccess?.[MODULE[topic]]?.level === 'manager'
      ? 'ok'
      : 'not_manager';
  }

  private async balance(
    context: ClientAreaContext,
    excluding: string | null = null,
    manager: EntityManager = this.dataSource.manager,
  ): Promise<{ quota: number; remaining: number }> {
    const [row]: Array<{ quota: number; used: number }> = await manager.query(
      `SELECT COALESCE((SELECT ai_analyses_per_month FROM client_area_company_settings
                         WHERE tenant_id = $1 AND workspace_id = $3
                           AND agency_client_id = $4 AND company_context_id = $2), 0) AS quota,
              (SELECT count(*)::int FROM orion_analyses
                WHERE tenant_id = $1 AND company_context_id = $2
                  AND id IS DISTINCT FROM $5::uuid
                  AND ((status = 'delivered'
                        AND delivered_at >= (date_trunc('month', now() AT TIME ZONE $6) AT TIME ZONE $6))
                    OR (status = 'running' AND started_at > now() - ${STALE}))) AS used`,
      [
        context.tenantId,
        context.companyContextId,
        context.workspaceId,
        context.agencyClientId,
        excluding,
        this.config.timeZone,
      ],
    );
    return {
      quota: row.quota,
      remaining: Math.max(0, row.quota - row.used),
    };
  }

  /** Holds one credit for this attempt; `delivered` when another one won. */
  private claim(
    context: ClientAreaContext,
    analysisId: string,
  ): Promise<number | 'delivered'> {
    return this.dataSource.transaction(async (manager) => {
      await manager.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        `orion-analysis:${context.companyContextId}`,
      ]);
      const [row]: Array<{ status: string; fresh: boolean }> =
        await manager.query(
          `SELECT status, COALESCE(started_at > now() - ${STALE}, false) AS fresh
             FROM orion_analyses WHERE id = $1 FOR UPDATE`,
          [analysisId],
        );
      if (row.status === 'delivered') return 'delivered';
      if (row.status === 'cancelled') throw gone();
      if (row.status === 'running' && row.fresh)
        throw new ConflictException({
          code: 'orion_analysis_in_progress',
          message: 'Esta análise já está sendo gerada.',
        });
      const balance = await this.balance(context, analysisId, manager);
      if (!balance.quota) throw refused('inactive');
      if (!balance.remaining)
        throw new ConflictException({
          code: 'orion_analysis_no_credits',
          message: NO_CREDITS_TEXT,
        });
      const [rows]: [Array<{ attempts: number }>, number] = await manager.query(
        `UPDATE orion_analyses
            SET status = 'running', attempts = attempts + 1, started_at = now()
          WHERE id = $1 RETURNING attempts`,
        [analysisId],
      );
      return rows[0].attempts;
    });
  }

  /** One provider call, inside the Orion's budget and limits. */
  private async generate(
    context: ClientAreaContext,
    analysis: OrionAnalysisRecord,
    aggregates: Record<string, unknown>,
    attempt: number,
  ): Promise<string> {
    let reservation: OrionReservation;
    try {
      reservation = await this.budget.reserve({
        scope: {
          tenantId: context.tenantId,
          workspaceId: context.workspaceId,
          agencyClientId: context.agencyClientId,
          companyContextId: context.companyContextId,
          userId: context.userId,
          principal: 'client_area',
          surface: analysis.surface,
        },
        idempotencyKey: `analysis:${analysis.id}:${attempt}`,
        provider: this.provider.providerName,
        model: this.provider.modelName,
        promptVersion: ORION_ANALYSIS_PROMPT_VERSION,
        analysisId: analysis.id,
      });
    } catch (error) {
      if (!(error instanceof OrionLimitError)) throw error;
      throw new ConflictException({
        code: 'orion_analysis_limit',
        message:
          error.code === 'orion_daily_limit'
            ? `Por hoje cheguei ao limite. Volte amanhã. ${NO_CHARGE}`
            : `Não consigo gerar análises agora. ${NO_CHARGE}`,
      });
    }

    const started = Date.now();
    let usage: OrionUsage = {};
    let attempts = 0;
    try {
      const completion = await this.provider.analyze({
        usage: orionUsageSubject(reservation),
        system: PROMPT,
        user: JSON.stringify({
          assunto: analysis.topic,
          periodo: analysis.period,
          dados: aggregates,
        }),
        idempotencyKey: reservation.id,
      });
      usage = completion.usage;
      attempts = completion.attempts;
      await this.budget.succeed(reservation, {
        usage,
        rounds: 1,
        attempts,
        latencyMs: Date.now() - started,
        toolCalls: [],
      });
      return completion.content.slice(0, MAX_TEXT);
    } catch (error) {
      const known = error instanceof OrionProviderError;
      await this.budget.fail(reservation, {
        errorCode: known ? error.code : 'orion_internal_error',
        usage,
        rounds: 1,
        attempts: known ? error.attempts : attempts,
        latencyMs: Date.now() - started,
        toolCalls: [],
      });
      this.warn('generate', analysis.topic, error);
      throw failed();
    }
  }

  private card(
    row: OrionAnalysisRecord,
    remaining: number,
    allowed: boolean,
  ): OrionAnalysisCard {
    return {
      id: row.id,
      topic: row.topic,
      period: row.period,
      status: row.status,
      remaining,
      canConfirm:
        allowed &&
        row.status === 'proposed' &&
        remaining > 0 &&
        this.config.available,
    };
  }

  /** Class name only: messages may carry data. */
  private warn(step: string, topic: string, error: unknown): void {
    this.logger.warn(
      `orion analysis failed step=${step} topic=${topic} error=${(error as Error)?.constructor?.name ?? 'unknown'}`,
    );
  }
}

function refusalText(
  gate: Exclude<Gate, 'ok'>,
  firstName: string | null,
  topic: OrionAnalysisTopic,
): string {
  if (gate === 'denied')
    return deniedText(firstName, ANALYSIS_TOPIC_INTENT[topic], 'client_area');
  if (gate === 'not_manager')
    return greet(
      firstName,
      `seu acesso não permite pedir análises sobre ${LABEL[topic]}, então não usei nenhum crédito. Quem pode liberar é o responsável pela conta da sua empresa.`,
    );
  return INACTIVE_TEXT;
}

/** The same refusals as errors of the confirmation. */
function refused(
  gate: Exclude<Gate, 'ok'> | 'unsupported',
  topic: OrionAnalysisTopic = 'service',
) {
  if (gate === 'denied' || gate === 'not_manager')
    return new ForbiddenException({
      code: 'client_area_permission_denied',
      message: refusalText(gate, null, topic),
    });
  return new ForbiddenException({
    code:
      gate === 'cost_off'
        ? 'client_area_cost_action_disabled'
        : 'client_area_module_unavailable',
    message: INACTIVE_TEXT,
  });
}

function gone() {
  return new ConflictException({
    code: 'orion_analysis_unavailable',
    message: 'Essa análise não está mais disponível. Peça uma nova.',
  });
}

function failed() {
  return new ServiceUnavailableException({
    code: 'orion_analysis_failed',
    message: `Não consegui gerar a análise agora. ${NO_CHARGE} Tente de novo.`,
  });
}

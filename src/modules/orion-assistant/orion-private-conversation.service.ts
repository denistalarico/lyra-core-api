import { ForbiddenException, Injectable } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { analyticsDomainContext } from '../client-area-analytics/client-area-sources.adapter';
import { toCompanyAwareScope } from '../client-area/client-area-scope';
import {
  CLIENT_AREA_ACTOR_ROLE,
  type ClientAreaContext,
} from '../client-area/client-area.types';
import { ClientConversationMessageEntity } from '../client-conversations/entities/client-conversation-message.entity';
import { ClientConversationEntity } from '../client-conversations/entities/client-conversation.entity';
import { messageIdForDedupeKey } from '../client-conversations/services/client-conversations.service';
import { OrionConfigService } from '../orion/orion-config.service';
import type { OrionDraft, OrionProposal } from '../orion/orion.types';
import { OrionActionService } from './orion-action.service';
import type { OrionActionIntent } from './orion-actions';
import {
  OrionAnalysisService,
  type OrionAnalysisCard,
} from './orion-analysis.service';
import type { OrionLink } from './orion-assistant.answers';
import { OrionAssistantDataService } from './orion-assistant-data.service';
import {
  ANALYSIS_TOPIC_INTENT,
  isQueryIntent,
  type OrionAnalysisTopic,
  type OrionAssistantIntent,
} from './orion-assistant.intents';
import { OrionAssistantService } from './orion-assistant.service';

const AGENCY_CONNECTION = 'agency';
const PAGE = 30;
const MAX_PAGE = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const REDACTED_TEXT =
  'Essa resposta não está mais disponível para o seu acesso.';

export type OrionPrivateMessage = {
  id: string;
  role: 'user' | 'orion';
  text: string;
  createdAt: string;
  intent: OrionAssistantIntent | null;
  links: OrionLink[];
  /** F8 — the card of a proposal, as it stands now. */
  analysis?: OrionAnalysisCard;
  /** F9 — the card of a change, as it stands now. */
  proposal?: OrionProposal;
};

type StoredAnswer = {
  intent?: OrionAssistantIntent;
  links?: OrionLink[];
  fromData?: boolean;
  /** A proposal's card. */
  analysisId?: string;
  /** F9 — a change's card and the action it names. */
  proposalId?: string;
  action?: OrionActionIntent;
  /** A delivered analysis: its data permission is the topic's. */
  topic?: OrionAnalysisTopic;
};

/**
 * F7 (D13) — each client user's private conversation with the Orion: a
 * `client_conversations` row of kind `assistant`, found only by its owner.
 * No participant seat, socket or notification exists for it, and every other
 * conversation route refuses the kind (`findAccessible`), so the agency has no
 * path to these messages.
 */
@Injectable()
export class OrionPrivateConversationService {
  constructor(
    @InjectRepository(ClientConversationEntity, AGENCY_CONNECTION)
    private readonly conversations: Repository<ClientConversationEntity>,
    @InjectRepository(ClientConversationMessageEntity, AGENCY_CONNECTION)
    private readonly messages: Repository<ClientConversationMessageEntity>,
    private readonly assistant: OrionAssistantService,
    private readonly data: OrionAssistantDataService,
    private readonly config: OrionConfigService,
    private readonly analyses: OrionAnalysisService,
    private readonly actions: OrionActionService,
  ) {}

  /** Newest page first in the query, oldest first in the response. */
  async list(
    context: ClientAreaContext,
    query: { before?: string; limit?: string } = {},
  ): Promise<{
    messages: OrionPrivateMessage[];
    nextCursor: string | null;
    retentionDays: number;
  }> {
    const retentionDays = this.config.assistantRetentionDays;
    const conversation = await this.find(context);
    if (!conversation) return { messages: [], nextCursor: null, retentionDays };
    const limit = Math.min(
      MAX_PAGE,
      Math.max(1, Math.trunc(Number(query.limit)) || PAGE),
    );
    const builder = this.messages
      .createQueryBuilder('m')
      .where('m.conversation_id = :conversationId', {
        conversationId: conversation.id,
      })
      .andWhere('m.created_at >= :cutoff', { cutoff: this.cutoff() });
    if (query.before && UUID.test(query.before))
      builder.andWhere(
        `(m.created_at, m.id) < (SELECT b.created_at, b.id
           FROM client_conversation_messages b
          WHERE b.id = :before AND b.conversation_id = :conversationId)`,
        { before: query.before },
      );
    const rows = await builder
      .orderBy('m.createdAt', 'DESC')
      .addOrderBy('m.id', 'DESC')
      .take(limit + 1)
      .getMany();
    const page = rows.slice(0, limit).reverse();
    return {
      messages: await this.project(context, page),
      nextCursor: rows.length > limit ? page[0].id : null,
      retentionDays,
    };
  }

  /**
   * Stores the question, answers it and stores the answer. Retry-safe. Returns
   * no message when the person erased the history while the answer was coming.
   */
  async send(
    context: ClientAreaContext,
    input: {
      text: string;
      clientMessageId: string;
      supportsActions?: boolean;
      hasAttachment?: boolean;
    },
  ): Promise<{ messages: OrionPrivateMessage[] }> {
    const conversation = await this.ensure(context);
    const key = `orion-private:${conversation.id}:${input.clientMessageId}`;
    const question = await this.save(conversation, {
      id: messageIdForDedupeKey(key),
      senderSurface: 'client_area',
      senderUserId: context.userId,
      body: input.text.trim(),
      metadata: { dedupeKey: key },
    });
    const answerId = messageIdForDedupeKey(`${key}:answer`);
    let answer = await this.messages.findOne({
      where: { id: answerId, conversationId: conversation.id },
    });
    if (!answer) {
      const result = await this.assistant.ask({
        access: { kind: 'client_area', context },
        ctx: domainContext(context),
        supportsActions: input.supportsActions,
        hasAttachment: input.hasAttachment,
        surface: 'assistant',
        text: question.body,
        requestKey: question.id,
      });
      answer = await this.saveAnswer(conversation, question.id, {
        id: answerId,
        // Authorless, like the Orion's reply in the channel.
        senderSurface: 'agency',
        senderUserId: null,
        body: result.text,
        metadata: {
          assistant: 'orion',
          replyToMessageId: question.id,
          orion: {
            intent: result.intent,
            links: result.links,
            fromData: result.fromData,
            analysisId: result.analysis?.id,
            proposalId: result.proposal?.id,
            action: result.proposal ? result.action : undefined,
          },
        },
      });
      if (!answer) return { messages: [] };
    }
    return { messages: await this.project(context, [question, answer]) };
  }

  /**
   * F8 — confirms an analysis of this person and, when it was asked here,
   * stores its answer in the private conversation. Repeating it returns the
   * same answer without a second credit.
   */
  async confirmAnalysis(context: ClientAreaContext, analysisId: string) {
    const analysis = await this.ownAnalysis(context, analysisId);
    const chat = analysis.surface === 'assistant';
    const conversation = chat ? await this.ensure(context) : null;
    const messageId = messageIdForDedupeKey(`orion-analysis:${analysis.id}`);
    const result = await this.analyses.confirm(context, analysis, {
      transaction: (work) =>
        conversation
          ? this.locked(conversation.id, work)
          : this.conversations.manager.transaction(work),
      write: async (manager, text, links) => {
        if (!conversation) return;
        const stored = await this.save(
          conversation,
          {
            id: messageId,
            senderSurface: 'agency',
            senderUserId: null,
            body: text,
            metadata: {
              assistant: 'orion',
              orion: {
                intent: 'analysis',
                topic: analysis.topic,
                links,
                fromData: true,
              },
            },
          },
          manager.getRepository(ClientConversationMessageEntity),
        );
        await manager.update(
          ClientConversationEntity,
          { id: conversation.id },
          { lastMessageAt: stored.createdAt },
        );
      },
    });
    const message = conversation
      ? await this.messages.findOne({
          where: { id: messageId, conversationId: conversation.id },
        })
      : null;
    return {
      ...result,
      messages: message ? await this.project(context, [message]) : [],
    };
  }

  /** F9 — the person's own proposal, to show it again. */
  readAction(context: ClientAreaContext, actionId: string) {
    return this.actions.read(
      { kind: 'client_area', context },
      domainContext(context),
      actionId,
    );
  }

  /** F9 — the click: runs the change with this person's permission. */
  confirmAction(
    context: ClientAreaContext,
    actionId: string,
    expectedRevision: number,
    draft?: OrionDraft,
  ) {
    return this.actions.confirm(
      { kind: 'client_area', context },
      domainContext(context),
      actionId,
      expectedRevision,
      draft,
    );
  }

  cancelAction(
    context: ClientAreaContext,
    actionId: string,
    expectedRevision: number,
  ) {
    return this.actions.cancel(
      { kind: 'client_area', context },
      domainContext(context),
      actionId,
      expectedRevision,
    );
  }

  /** The same analysis, to recover it: no credit and no model. */
  async readAnalysis(context: ClientAreaContext, analysisId: string) {
    return this.analyses.read(
      context,
      await this.ownAnalysis(context, analysisId),
    );
  }

  /** The route has no module: each surface keeps its own. */
  private async ownAnalysis(context: ClientAreaContext, analysisId: string) {
    const analysis = await this.analyses.find(context, analysisId);
    if (
      analysis.surface === 'assistant'
        ? !context.permissions.has('client_area.conversations.send')
        : !context.memberAccess?.leadflow_agents?.available
    )
      throw new ForbiddenException({
        code: 'client_area_permission_denied',
        message: 'Seu acesso não permite ver ou confirmar esta análise.',
      });
    return analysis;
  }

  /** The person erases their own history; nothing is recoverable. */
  async clear(context: ClientAreaContext): Promise<{ deleted: number }> {
    const conversation = await this.find(context);
    if (!conversation) return { deleted: 0 };
    const result = await this.locked(conversation.id, async (manager) => {
      await this.analyses.erase(context, manager);
      await forgetPrivateProposals(manager, { context });
      return manager.delete(ClientConversationMessageEntity, {
        conversationId: conversation.id,
      });
    });
    return { deleted: result.affected ?? 0 };
  }

  /**
   * Erasing and writing an answer take the same row lock, so a `DELETE` either
   * removes the answer too or leaves nothing for it to answer.
   */
  private locked<T>(
    conversationId: string,
    work: (manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    return this.conversations.manager.transaction(async (manager) => {
      await manager.findOne(ClientConversationEntity, {
        where: { id: conversationId },
        lock: { mode: 'pessimistic_write' },
      });
      return work(manager);
    });
  }

  /** Null when the question was erased in the meantime. */
  private saveAnswer(
    conversation: ClientConversationEntity,
    questionId: string,
    message: Parameters<OrionPrivateConversationService['save']>[1],
  ): Promise<ClientConversationMessageEntity | null> {
    return this.locked(conversation.id, async (manager) => {
      const messages = manager.getRepository(ClientConversationMessageEntity);
      const asked = await messages.findOne({
        where: { id: questionId, conversationId: conversation.id },
      });
      if (!asked) {
        // Proposed while the history was being erased: forgotten as well.
        const proposalId = (message.metadata?.orion as StoredAnswer | undefined)
          ?.proposalId;
        if (proposalId) await forgetPrivateProposals(manager, { proposalId });
        return null;
      }
      const answer = await this.save(conversation, message, messages);
      await manager.update(
        ClientConversationEntity,
        { id: conversation.id },
        { lastMessageAt: answer.createdAt },
      );
      return answer;
    });
  }

  private where(context: ClientAreaContext) {
    return {
      tenantId: context.tenantId,
      workspaceId: context.workspaceId,
      agencyClientId: context.agencyClientId,
      companyContextId: context.companyContextId,
      kind: 'assistant' as const,
      ownerUserId: context.userId,
      status: 'active' as const,
    };
  }

  private find(context: ClientAreaContext) {
    return this.conversations.findOne({ where: this.where(context) });
  }

  private async ensure(context: ClientAreaContext) {
    const existing = await this.find(context);
    if (existing) return existing;
    // The partial unique index settles two first messages at once.
    await this.conversations
      .createQueryBuilder()
      .insert()
      .values(this.where(context))
      .orIgnore()
      .execute();
    const created = await this.find(context);
    if (!created) throw new Error('orion_private_conversation_missing');
    return created;
  }

  /** Insert once: a repeated id returns the row already stored. */
  private async save(
    conversation: ClientConversationEntity,
    message: Pick<
      ClientConversationMessageEntity,
      'id' | 'senderSurface' | 'senderUserId' | 'body' | 'metadata'
    >,
    messages: Repository<ClientConversationMessageEntity> = this.messages,
  ): Promise<ClientConversationMessageEntity> {
    const find = () =>
      messages.findOne({
        where: { id: message.id, conversationId: conversation.id },
      });
    const existing = await find();
    if (existing) return existing;
    try {
      await messages.insert({
        ...message,
        metadata: message.metadata as never,
        tenantId: conversation.tenantId,
        workspaceId: conversation.workspaceId,
        agencyClientId: conversation.agencyClientId,
        companyContextId: conversation.companyContextId,
        conversationId: conversation.id,
        kind: 'text',
      });
    } catch (error) {
      if ((error as { code?: string }).code !== '23505') throw error;
    }
    const stored = await find();
    if (!stored) throw new Error('orion_private_message_missing');
    return stored;
  }

  /**
   * An old answer is checked against today's access: someone who lost
   * Financeiro does not keep reading invoice values in the history.
   */
  private async project(
    context: ClientAreaContext,
    rows: ClientConversationMessageEntity[],
  ): Promise<OrionPrivateMessage[]> {
    const access = { kind: 'client_area' as const, context };
    const checks = new Map<string, Promise<boolean>>();
    const readable = (intent: OrionAssistantIntent | undefined) => {
      if (!intent || !isQueryIntent(intent)) return Promise.resolve(true);
      let check = checks.get(intent);
      if (!check) {
        check = this.data
          .permission(access, intent)
          .then((permission) => permission === 'ok');
        checks.set(intent, check);
      }
      return check;
    };
    const stored = (row: ClientConversationMessageEntity) =>
      (row.metadata?.orion ?? {}) as StoredAnswer;
    const cards = await this.analyses.cards(
      context,
      rows.flatMap((row) => stored(row).analysisId ?? []),
    );
    const ctx = domainContext(context);
    const proposals = await this.actions.cards(
      access,
      ctx,
      rows.flatMap((row) => stored(row).proposalId ?? []),
    );
    return Promise.all(
      rows.map(async (row) => {
        const user = row.senderSurface === 'client_area';
        const answer = stored(row);
        // Refusals and ready texts carry no data: nothing to hide.
        const subject = answer.topic
          ? ANALYSIS_TOPIC_INTENT[answer.topic]
          : answer.intent;
        const allowed =
          user ||
          !answer.fromData ||
          (answer.action
            ? // The text names the change: the record counts too.
              (!answer.proposalId || proposals.has(answer.proposalId)) &&
              (await this.actions.allowed(access, ctx, answer.action))
            : await readable(subject));
        return {
          id: row.id,
          role: user ? ('user' as const) : ('orion' as const),
          text: allowed ? row.body : REDACTED_TEXT,
          createdAt: row.createdAt.toISOString(),
          intent: user ? null : (answer.intent ?? null),
          links: allowed && !user ? (answer.links ?? []) : [],
          analysis: answer.analysisId
            ? cards.get(answer.analysisId)
            : undefined,
          proposal:
            allowed && answer.proposalId
              ? proposals.get(answer.proposalId)
              : undefined,
        };
      }),
    );
  }

  private cutoff(): Date {
    return new Date(
      Date.now() - this.config.assistantRetentionDays * 86_400_000,
    );
  }

  /** Retention, hourly and independent of anybody using the conversation. */
  @Cron('23 * * * *')
  async purgeExpired(): Promise<void> {
    await this.messages.query(
      `DELETE FROM client_conversation_messages m
        USING client_conversations c
        WHERE c.id = m.conversation_id AND c.kind = 'assistant'
          AND m.created_at < $1`,
      [this.cutoff()],
    );
    await this.analyses.purge(this.cutoff());
    await forgetPrivateProposals(this.messages.manager, {
      before: this.cutoff(),
    });
  }
}

/** The LeadFlow services' context of a client, as the bridge would build it. */
function domainContext(context: ClientAreaContext) {
  return {
    ...analyticsDomainContext(
      {
        scope: toCompanyAwareScope(context),
        userId: context.userId,
        context,
        query: {},
      },
      'leadflow',
    ),
    role: CLIENT_AREA_ACTOR_ROLE,
  };
}

/** F10 — the same for `orion_work_actions`: the person's words leave it. */
async function forgetWorkActions(
  manager: EntityManager,
  only:
    | { context: ClientAreaContext }
    | { before: Date }
    | { proposalId: string },
): Promise<void> {
  const [filter, params]: [string, unknown[]] =
    'context' in only
      ? [
          `tenant_id = $1 AND workspace_id = $2 AND user_id = $3
             AND company_context_id = $4`,
          [
            only.context.tenantId,
            only.context.workspaceId,
            only.context.userId,
            only.context.companyContextId,
          ],
        ]
      : 'before' in only
        ? [`created_at < $1`, [only.before]]
        : [`id = $1`, [only.proposalId]];
  await manager.query(
    `UPDATE orion_work_actions SET
       request_text = '(apagado)',
       payload = payload #- '{draft,caption}' #- '{draft,comment}',
       cancelled_at = CASE WHEN status = 'pending_confirmation'
         THEN now() ELSE cancelled_at END,
       status = CASE WHEN status = 'pending_confirmation'
         THEN 'cancelled' ELSE status END
     WHERE surface = 'assistant' AND ${filter} AND request_text <> '(apagado)'`,
    params,
  );
}

/**
 * F9 — erasing or expiring the private conversation also takes the words the
 * proposals were asked with, and cancels the pending ones. Who changed what
 * and when stays.
 */
async function forgetPrivateProposals(
  manager: EntityManager,
  only:
    | { context: ClientAreaContext }
    | { before: Date }
    | { proposalId: string },
): Promise<void> {
  const [filter, params]: [string, unknown[]] =
    'context' in only
      ? [
          `a.tenant_id = $1 AND a.workspace_id = $2 AND a.created_by_id = $3
             AND a.settings_id IN (SELECT s.id FROM leadflow_client_settings s
                  WHERE s.tenant_id = $1 AND s.company_context_id = $4)`,
          [
            only.context.tenantId,
            only.context.workspaceId,
            only.context.userId,
            only.context.companyContextId,
          ],
        ]
      : 'before' in only
        ? [`a.created_at < $1`, [only.before]]
        : [`a.id = $1`, [only.proposalId]];
  const chat = `a.preview->>'surface' = 'assistant' AND ${filter}`;
  await forgetWorkActions(manager, only);
  await manager.query(
    `INSERT INTO leadflow_operations_action_events
       (action_id, tenant_id, workspace_id, event_type, actor_id, snapshot)
     SELECT a.id, a.tenant_id, a.workspace_id, 'cancelled', NULL,
            jsonb_build_object('status', 'cancelled', 'intent', a.intent,
              'reason', 'conversation_erased')
       FROM leadflow_operations_actions a
      WHERE ${chat} AND a.status = 'pending_confirmation'`,
    params,
  );
  await manager.query(
    `UPDATE leadflow_operations_actions a SET
       request_text = '(apagado)',
       cancelled_at = CASE WHEN a.status = 'pending_confirmation'
         THEN now() ELSE a.cancelled_at END,
       status = CASE WHEN a.status = 'pending_confirmation'
         THEN 'cancelled' ELSE a.status END,
       updated_at = now()
     WHERE ${chat} AND a.request_text <> '(apagado)'`,
    params,
  );
}

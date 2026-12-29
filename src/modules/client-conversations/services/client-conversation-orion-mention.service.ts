import { Injectable, Logger } from '@nestjs/common';
import { analyticsDomainContext } from '../../client-area-analytics/client-area-sources.adapter';
import { toCompanyAwareScope } from '../../client-area/client-area-scope';
import { OrionAssistantDataService } from '../../orion-assistant/orion-assistant-data.service';
import { interpretQuestion } from '../../orion-assistant/orion-assistant.intents';
import { OrionAssistantService } from '../../orion-assistant/orion-assistant.service';
import { OrionConfigService } from '../../orion/orion-config.service';
import {
  hasVisibleOrionMention,
  type ClientConversationMention,
  type ClientConversationMentionAuthor,
} from '../client-conversation-assistant.port';
import { AgencyClientConversationsGateway } from '../gateways/agency-client-conversations.gateway';
import { ClientConversationsGateway } from '../gateways/client-conversations.gateway';
import { AgencyClientConversationAccessService } from './agency-client-conversation-access.service';
import type { ClientConversationScope } from './client-conversation-access';
import { ClientConversationsService } from './client-conversations.service';

type OrionMentionInput = ClientConversationMention;

export const CHANNEL_DETAILS_TEXT =
  'Os detalhes eu te passo na nossa conversa privada.';
export const CHANNEL_AGENCY_TEXT =
  'No canal eu respondo só sobre prazos, tarefas e aprovações. Tarefas eu informo a quem é da empresa.';

/**
 * OR7 — `@Orion` in the agency↔client chat. Registered into
 * `ClientConversationAssistantRegistry` by `ClientConversationOrionModule`.
 *
 * F7 (D13) — everyone in the conversation reads the answer, so here the Orion
 * only speaks of deadlines, tasks and approvals, in numbers and dates, never
 * titles; the rest goes to the private conversation. No history is read and no
 * data reaches a model.
 *
 * - client author: their own access, exactly as in the private conversation;
 * - agency author: only the company's pending approvals, already shown as
 *   cards in this channel. Agency tasks include internal ones.
 */
@Injectable()
export class ClientConversationOrionMentionService {
  private readonly logger = new Logger(
    ClientConversationOrionMentionService.name,
  );

  constructor(
    private readonly conversations: ClientConversationsService,
    private readonly agencyAccess: AgencyClientConversationAccessService,
    private readonly assistant: OrionAssistantService,
    private readonly data: OrionAssistantDataService,
    private readonly config: OrionConfigService,
    private readonly clientRealtime: ClientConversationsGateway,
    private readonly agencyRealtime: AgencyClientConversationsGateway,
  ) {}

  schedule(input: OrionMentionInput): void {
    if (!this.shouldRespond(input)) return;
    void this.respondToMention(input).catch((error: unknown) => {
      const reason =
        error instanceof Error ? error.constructor.name : 'UnknownError';
      this.logger.warn(
        `Orion client chat mention failed: messageId=${input.message.id} reason=${reason}`,
      );
    });
  }

  async respondToMention(input: OrionMentionInput): Promise<void> {
    if (!this.shouldRespond(input)) return;
    const { author, message } = input;

    // Re-proved when the async work starts: access lost after sending must
    // not leave a queued read of the conversation.
    const scope =
      author.surface === 'agency'
        ? await this.agencyAccess.resolveScope(
            author.user,
            input.scope.companyContextId,
          )
        : input.scope;
    if (!sameScope(scope, input.scope)) return;
    await this.conversations.detail(
      scope,
      author.surface === 'agency'
        ? { surface: 'agency', userId: author.user.userId }
        : {
            surface: 'client_area',
            userId: author.context.userId,
            membershipId: author.context.membershipId,
          },
      message.conversationId,
    );

    const body = await this.answerFor(author, scope, message);

    const reply = await this.conversations.publishAssistantReply(
      scope,
      message.conversationId,
      {
        body,
        replyToMessageId: message.id,
        dedupeKey: `orion:client-chat:${message.id}`,
      },
    );
    if (reply.status !== 'posted') return;

    const payload = {
      tenantId: scope.tenantId,
      companyContextId: scope.companyContextId,
      conversationId: message.conversationId,
      message: reply.message,
    };
    this.clientRealtime.broadcastMessageCreated(payload);
    this.agencyRealtime.broadcastMessageCreated(payload);
  }

  private async answerFor(
    author: ClientConversationMentionAuthor,
    scope: ClientConversationScope,
    message: OrionMentionInput['message'],
  ): Promise<string> {
    if (author.surface === 'agency') {
      const { intent } = interpretQuestion(message.body);
      if (intent === 'approvals') return this.data.companyApprovals(scope);
      return CHANNEL_AGENCY_TEXT;
    }
    const context = author.context;
    const result = await this.assistant.ask({
      access: { kind: 'client_area', context },
      ctx: analyticsDomainContext(
        {
          scope: toCompanyAwareScope(context),
          userId: context.userId,
          context,
          query: {},
        },
        'leadflow',
      ),
      surface: 'client_chat',
      text: message.body,
      requestKey: message.id,
    });
    return result.fromData
      ? `${result.text} ${CHANNEL_DETAILS_TEXT}`
      : result.text;
  }

  private shouldRespond(input: OrionMentionInput): boolean {
    const authorId =
      input.author.surface === 'agency'
        ? input.author.user.userId
        : input.author.context.userId;
    return (
      this.config.clientChatEnabled &&
      input.message.senderSurface === input.author.surface &&
      input.message.senderUserId === authorId &&
      hasVisibleOrionMention(input.message.body) &&
      input.message.metadata?.assistantMention === 'orion'
    );
  }
}

function sameScope(
  a: ClientConversationScope,
  b: ClientConversationScope,
): boolean {
  return (
    a.tenantId === b.tenantId &&
    a.workspaceId === b.workspaceId &&
    a.agencyClientId === b.agencyClientId &&
    a.companyContextId === b.companyContextId
  );
}

import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { NotificationRecipientSurface } from '../../notifications/enums';
import { PlatformPermissionService } from '../../permissions/services/platform-permission.service';
import {
  TeamChatMeetingAccessMode,
  TeamChatMeetingStatus,
} from '../../team-chat/enums';
import { TeamChatMeetingsService } from '../../team-chat/services/team-chat-meetings.service';
import { CLIENT_CONVERSATION_ERROR_CODES } from '../client-conversation.types';
import type { CreateClientConversationMeetingDto } from '../dto/client-conversation.dto';
import { AgencyClientConversationsGateway } from '../gateways/agency-client-conversations.gateway';
import { ClientConversationsGateway } from '../gateways/client-conversations.gateway';
import { AgencyClientConversationAccessService } from './agency-client-conversation-access.service';
import { ClientConversationNotificationPublisher } from './client-conversation-notification.publisher';
import {
  ClientConversationsService,
  type ConversationMessageView,
} from './client-conversations.service';

/** The keys of the Team Chat buttons: listing rooms and creating one. */
const ROOM_VIEW_PERMISSION = 'agency.chat.channels.view.assigned';
const ROOM_CREATE_PERMISSION = 'agency.chat.channels.create.department';

type AgencyActor = {
  tenantId: string;
  workspaceId: string;
  userId: string;
  role: string;
};

/**
 * F6 (D14) — "Convidar para reunião": picks or creates a room and publishes its
 * guest link as a card in the client channel. Independent of the Agendamentos
 * add-on: no appointment is created.
 */
@Injectable()
export class ClientConversationMeetingService {
  constructor(
    private readonly access: AgencyClientConversationAccessService,
    private readonly conversations: ClientConversationsService,
    private readonly meetings: TeamChatMeetingsService,
    private readonly permissions: PlatformPermissionService,
    private readonly notifications: ClientConversationNotificationPublisher,
    private readonly clientRealtime: ClientConversationsGateway,
    private readonly agencyRealtime: AgencyClientConversationsGateway,
  ) {}

  async invite(
    actor: AgencyActor,
    companyContextId: string,
    conversationId: string,
    input: CreateClientConversationMeetingDto,
  ): Promise<{ message: ConversationMessageView }> {
    const scope = await this.access.resolveScope(actor, companyContextId);
    // A live seat, then an active channel: the same proof a send needs.
    await this.conversations.detail(
      scope,
      { surface: 'agency', userId: actor.userId },
      conversationId,
    );
    const conversation = await this.conversations.findAccessible(
      scope,
      conversationId,
      { requireActive: true },
    );

    const title = input.title?.trim();
    if (Boolean(input.meetingRoomId) === Boolean(title)) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        message: 'Choose an existing room or name a new one.',
        code: CLIENT_CONVERSATION_ERROR_CODES.meetingInputInvalid,
      });
    }
    await this.permissions.assertAny(
      actor,
      [input.meetingRoomId ? ROOM_VIEW_PERMISSION : ROOM_CREATE_PERMISSION],
      {
        method: 'POST',
        routePath:
          '/agency/client-conversations/companies/:companyContextId/conversations/:conversationId/meetings',
        params: {},
        query: {},
        body: null,
      },
    );

    const dedupeKey = `client_conversation.meeting:${conversation.id}:${input.requestId}`;
    // Checked before the room, so a retry does not leave a second one behind.
    const sent = await this.conversations.findPlatformLine(
      conversation.id,
      dedupeKey,
    );
    if (sent) return { message: sent };

    const room = input.meetingRoomId
      ? await this.meetings.get(actor, input.meetingRoomId)
      : await this.meetings.create(actor, {
          title: title as string,
          startsAt: input.startsAt,
        });
    if (room.accessMode !== TeamChatMeetingAccessMode.PUBLIC_LINK) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: 'This room does not accept external guests.',
        code: CLIENT_CONVERSATION_ERROR_CODES.meetingNoGuestLink,
      });
    }
    if (
      room.status === TeamChatMeetingStatus.ENDED ||
      room.status === TeamChatMeetingStatus.CANCELED
    ) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: 'This meeting has already ended.',
        code: CLIENT_CONVERSATION_ERROR_CODES.meetingClosed,
      });
    }

    const result = await this.conversations.publishCard(
      scope,
      {
        kind: 'meeting_card',
        meetingRoomId: room.id,
        title: room.title,
        publicPath: `/meet/${room.publicSlug}`,
        startsAt: room.startsAt?.toISOString() ?? null,
      },
      dedupeKey,
    );
    const message =
      result.message ??
      (await this.conversations.findPlatformLine(conversation.id, dedupeKey));
    if (!message) throw new ConflictException('The invitation was not sent.');
    if (result.status !== 'posted') return { message };

    const base = {
      tenantId: scope.tenantId,
      companyContextId: scope.companyContextId,
      conversationId: conversation.id,
      message,
    };
    this.clientRealtime.broadcastMessageCreated(base);
    this.agencyRealtime.broadcastMessageCreated(base);
    // Never fails the invitation: the publisher swallows its own errors.
    await this.notifications.publishMessageCreated({
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      companyContextId: scope.companyContextId,
      conversationId: conversation.id,
      messageId: message.id,
      authorSurface: NotificationRecipientSurface.AGENCY,
      authorUserId: actor.userId,
      createdAt: new Date(message.createdAt),
    });
    return { message };
  }
}

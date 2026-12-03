import {
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { FilesService } from '../../../common/files/files.service';
import {
  ClientAreaContextData,
  RequireClientAreaModule,
  RequireClientAreaPermission,
} from '../../client-area/client-area.decorators';
import { toCompanyAwareScope } from '../../client-area/client-area-scope';
import type { ClientAreaContext } from '../../client-area/client-area.types';
import {
  ClientAreaAuthGuard,
  ClientAreaEnabledGuard,
  ClientAreaMembershipGuard,
} from '../../client-area/guards/client-area.guards';
import { ClientConversationAttachmentsService } from '../services/client-conversation-attachments.service';
import {
  clientSeatAvatarUrl,
  ClientConversationsService,
  type ConversationMessageView,
} from '../services/client-conversations.service';
import { CLIENT_CONVERSATION_ERROR_CODES } from '../client-conversation.types';
import { ClientConversationTimelineService } from '../services/client-conversation-timeline.service';
import { toConversationScope } from '../services/client-conversation-access';
import { ClientConversationsGateway } from '../gateways/client-conversations.gateway';
import { AgencyClientConversationsGateway } from '../gateways/agency-client-conversations.gateway';
import {
  PinClientConversationMessageDto,
  ReactClientConversationMessageDto,
  SendClientConversationMessageDto,
  UpdateClientConversationDetailsDto,
  UpdateClientConversationNotificationsDto,
} from '../dto/client-conversation.dto';
import { NotificationRecipientSurface } from '../../notifications/enums';
import { ClientConversationNotificationPublisher } from '../services/client-conversation-notification.publisher';
import {
  ClientConversationAssistantRegistry,
  orionMentionMetadata,
} from '../client-conversation-assistant.port';

/**
 * CCOM1 — the Client Area conversations boundary (§22–§24).
 *
 * AUTHORIZATION, IN THIS ORDER, ON EVERY ROUTE
 * --------------------------------------------
 *   ClientAreaEnabledGuard        surface flag; off ⇒ 404, not a hidden button
 *   ClientAreaAuthGuard           Client Area JWT + live session + not operator
 *   ClientAreaMembershipGuard     membership, company, org, client, CRM chain
 *   @RequireClientAreaModule      `conversations` enabled for this company
 *   @RequireClientAreaPermission  the role preset's key (view vs send)
 *
 * The company always comes from the path and becomes authoritative only after
 * a membership matches it; no body or header is ever consulted (§24). The scope
 * handed to the domain is `toCompanyAwareScope(ClientAreaContext)` — the single
 * permitted bridge — never `resolveCompanyAwareScope(RequestContext)`, which
 * carries Agency operator and managed-context semantics.
 *
 * The actor of every write is `context.userId`, the real person; `membershipId`
 * travels as evidence of authorization and is never an actor (CA0 §S).
 */
@Controller('client-area/companies/:companyContextId/conversations')
@UseGuards(
  ClientAreaEnabledGuard,
  ClientAreaAuthGuard,
  ClientAreaMembershipGuard,
)
@RequireClientAreaModule('conversations')
export class ClientAreaConversationsController {
  constructor(
    private readonly conversations: ClientConversationsService,
    private readonly timelineService: ClientConversationTimelineService,
    private readonly attachments: ClientConversationAttachmentsService,
    private readonly files: FilesService,
    private readonly clientRealtime: ClientConversationsGateway,
    private readonly agencyRealtime: AgencyClientConversationsGateway,
    private readonly notificationPublisher: ClientConversationNotificationPublisher,
    private readonly assistants: ClientConversationAssistantRegistry,
  ) {}

  private scope(context: ClientAreaContext) {
    return toConversationScope(toCompanyAwareScope(context));
  }

  private actor(context: ClientAreaContext) {
    return {
      surface: 'client_area' as const,
      userId: context.userId,
      membershipId: context.membershipId,
    };
  }

  @Get()
  @RequireClientAreaPermission('client_area.conversations.view')
  async list(@ClientAreaContextData() context: ClientAreaContext) {
    return {
      conversations: await this.conversations.list(
        this.scope(context),
        this.actor(context),
        context.companyDisplayName,
      ),
    };
  }

  @Get(':conversationId')
  @RequireClientAreaPermission('client_area.conversations.view')
  async detail(
    @ClientAreaContextData() context: ClientAreaContext,
    @Param('conversationId') conversationId: string,
  ) {
    return {
      conversation: await this.conversations.detail(
        this.scope(context),
        this.actor(context),
        conversationId,
        context.companyDisplayName,
      ),
    };
  }

  /**
   * TC-CL1 — who is in the conversation, for the composer's `@` list. Display
   * names only: no e-mail, no user id of the Agency side beyond the opaque
   * seat id. Requires the reader's own live seat (via `detail`).
   *
   * F9 (D-11) — the same list feeds "Participantes": every live seat of both
   * sides with its avatar (a facade URL by seat id), the reader included and
   * marked `isReader` so the `@` list can leave them out.
   */
  @Get(':conversationId/members')
  @RequireClientAreaPermission('client_area.conversations.view')
  async members(
    @ClientAreaContextData() context: ClientAreaContext,
    @Param('conversationId') conversationId: string,
  ) {
    const scope = this.scope(context);
    await this.conversations.detail(scope, this.actor(context), conversationId);
    const members = await this.conversations.listParticipants(
      scope,
      conversationId,
    );
    return {
      members: members.map((member) => ({
        id: member.id,
        displayName: member.displayName,
        surface: member.surface,
        avatarUrl: member.avatarVersion
          ? clientSeatAvatarUrl(
              scope,
              conversationId,
              member.id,
              member.avatarVersion,
            )
          : null,
        isReader:
          member.surface === 'client_area' && member.userId === context.userId,
      })),
    };
  }

  /**
   * F9 (D-11) — a seat's avatar bytes. Any seat of this conversation, inside
   * the company the membership proved; the reader must hold a live seat.
   */
  @Get(':conversationId/participants/:participantId/avatar')
  @RequireClientAreaPermission('client_area.conversations.view')
  async participantAvatar(
    @ClientAreaContextData() context: ClientAreaContext,
    @Param('conversationId') conversationId: string,
    @Param('participantId') participantId: string,
    @Res() response: Response,
  ) {
    const scope = this.scope(context);
    await this.conversations.detail(scope, this.actor(context), conversationId);
    const key = await this.conversations.seatAvatarKey(
      scope,
      conversationId,
      participantId,
    );
    const file = await this.files.getAsset(key);
    response.setHeader('Content-Type', file.contentType);
    response.setHeader('Cache-Control', 'private, max-age=300');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; sandbox",
    );
    file.body.pipe(response);
  }

  /**
   * F9 (D-09) — "Editar canal": name, description and avatar, Client Owner
   * only. Guarded by `view` (not a new key) so a Member forcing the route gets
   * a stable 409 instead of a 403 from the façade (§0.2 invariant 2).
   */
  @Patch(':conversationId')
  @RequireClientAreaPermission('client_area.conversations.view')
  async updateDetails(
    @ClientAreaContextData() context: ClientAreaContext,
    @Param('conversationId') conversationId: string,
    @Body() dto: UpdateClientConversationDetailsDto,
  ) {
    const scope = this.scope(context);
    await this.conversations.detail(scope, this.actor(context), conversationId);
    if (context.role !== 'client_owner') {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: 'Only the company owner can edit this conversation.',
        code: CLIENT_CONVERSATION_ERROR_CODES.editRequiresOwner,
      });
    }
    const row = await this.conversations.updateDetails(
      scope,
      conversationId,
      dto,
    );
    return {
      title: row.title,
      description: row.description,
      avatarUrl: row.avatarUrl,
    };
  }

  /** F9 (D-09) — "Editar notificações": the reader's own mute. */
  @Patch(':conversationId/notifications')
  @RequireClientAreaPermission('client_area.conversations.view')
  notifications(
    @ClientAreaContextData() context: ClientAreaContext,
    @Param('conversationId') conversationId: string,
    @Body() dto: UpdateClientConversationNotificationsDto,
  ) {
    return this.conversations.setMuted(
      this.scope(context),
      this.actor(context),
      conversationId,
      dto.mutedUntil ? new Date(dto.mutedUntil) : null,
    );
  }

  /** F9 (D-08) — "Limpar canal" só para mim. Deletes nothing. */
  @Post(':conversationId/clear')
  @HttpCode(200)
  @RequireClientAreaPermission('client_area.conversations.view')
  clear(
    @ClientAreaContextData() context: ClientAreaContext,
    @Param('conversationId') conversationId: string,
  ) {
    return this.conversations.clearForMe(
      this.scope(context),
      this.actor(context),
      conversationId,
    );
  }

  @Get(':conversationId/messages')
  @RequireClientAreaPermission('client_area.conversations.view')
  messages(
    @ClientAreaContextData() context: ClientAreaContext,
    @Param('conversationId') conversationId: string,
    @Query('limit') limit?: string,
    @Query('before') before?: string,
  ) {
    return this.conversations.listMessages(
      this.scope(context),
      this.actor(context),
      conversationId,
      { limit, before },
    );
  }

  /**
   * CCOM2 §18 — the cross-source timeline: this conversation's messages (cards
   * included) merged with the client-visible comments of its company's
   * approvals.
   *
   * A route of its own rather than a widening of `/messages`, for one concrete
   * reason: `/messages` returns `{ messages, nextCursor }` and its cursor is a
   * message keyset, which open clients still hold. The timeline returns a
   * discriminated union and a three-part cursor. Serving both from one path
   * would mean a response shape that depends on a query flag — and a client
   * that guessed wrong would silently render half a conversation.
   *
   * Authorization is unchanged and not re-derived: the same guard chain, the
   * same `conversations.view` key, the same company from the path. The
   * approvals permissions travel into the page only as the reader's *current*
   * ability to act on a card (§13) — they gate actions, never visibility of
   * the conversation.
   */
  @Get(':conversationId/timeline')
  @RequireClientAreaPermission('client_area.conversations.view')
  async timeline(
    @ClientAreaContextData() context: ClientAreaContext,
    @Param('conversationId') conversationId: string,
    @Query('limit') limit?: string,
    @Query('before') before?: string,
  ) {
    const scope = this.scope(context);
    // Re-proves the conversation against the company and seats the actor, the
    // same way `/messages` does — the timeline must not be a path that reads
    // without the access check its sibling performs.
    const conversation = await this.conversations.detail(
      scope,
      this.actor(context),
      conversationId,
      context.companyDisplayName,
    );

    return this.timelineService.page(
      scope,
      conversation.id,
      {
        userId: context.userId,
        /**
         * §14 — the **approvals** module decides whether a card is actionable,
         * not the conversations module this route lives under. A client with
         * conversations on and approvals off still sees the card as a record of
         * what was sent, with no action that would 403 on click.
         */
        approvalsModuleEnabled: context.modules.approvals,
        permissions: {
          comment: context.permissions.has('client_area.approvals.comment'),
          decide: context.permissions.has('client_area.approvals.decide'),
        },
        surface: 'client_area',
        clearedBeforeAt: conversation.clearedBeforeAt,
      },
      { limit, before },
    );
  }

  @Post(':conversationId/messages')
  @RequireClientAreaPermission('client_area.conversations.send')
  async send(
    @ClientAreaContextData() context: ClientAreaContext,
    @Param('conversationId') conversationId: string,
    @Body() dto: SendClientConversationMessageDto,
  ) {
    const scope = this.scope(context);
    const message = await this.conversations.createMessage(
      scope,
      this.actor(context),
      conversationId,
      {
        body: dto.body,
        attachmentIds: dto.attachmentIds,
        metadata: orionMentionMetadata(dto),
        replyToMessageId: dto.replyToMessageId,
      },
    );

    // Both surfaces watching this conversation learn about it; the rooms are
    // separate, so this is two explicit emits rather than one shared room.
    // F9 — each room receives the author shaped for its own surface.
    const forClient = await this.broadcast(
      scope,
      message.conversationId,
      message,
    );

    // OR7 — asynchronous; never delays or fails the send.
    this.assistants.schedule({
      author: { surface: 'client_area', context },
      scope,
      message,
    });

    // NTF-C1 §40 — the mirror direction: a client message notifies the
    // conversation's Agency participants, through the same publisher and the
    // same event, resolved on the Agency surface. Published after persistence
    // and broadcast, and never allowed to fail the send (§70).
    await this.notificationPublisher.publishMessageCreated({
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      companyContextId: scope.companyContextId,
      conversationId: message.conversationId,
      messageId: message.id,
      authorSurface: NotificationRecipientSurface.CLIENT_AREA,
      authorUserId: context.userId,
      createdAt: new Date(message.createdAt),
    });

    return {
      message: {
        ...forClient,
        sender: forClient.sender
          ? { ...forClient.sender, isReader: true }
          : null,
      },
    };
  }

  @Post(':conversationId/read')
  @RequireClientAreaPermission('client_area.conversations.view')
  async read(
    @ClientAreaContextData() context: ClientAreaContext,
    @Param('conversationId') conversationId: string,
  ) {
    const scope = this.scope(context);
    const state = await this.conversations.markRead(
      scope,
      this.actor(context),
      conversationId,
    );

    const payload = {
      tenantId: scope.tenantId,
      companyContextId: scope.companyContextId,
      conversationId,
      surface: 'client_area',
      userId: context.userId,
      lastReadAt: state.lastReadAt,
    };
    this.clientRealtime.broadcastReadUpdated(payload);
    this.agencyRealtime.broadcastReadUpdated(payload);

    return state;
  }

  /** 2026-12-03 — the reader's reaction (toggle); both rooms are updated. */
  @Post(':conversationId/messages/:messageId/reactions')
  @HttpCode(200)
  @RequireClientAreaPermission('client_area.conversations.send')
  async react(
    @ClientAreaContextData() context: ClientAreaContext,
    @Param('conversationId') conversationId: string,
    @Param('messageId') messageId: string,
    @Body() dto: ReactClientConversationMessageDto,
  ) {
    const scope = this.scope(context);
    const message = await this.conversations.reactToMessage(
      scope,
      this.actor(context),
      conversationId,
      messageId,
      dto.emoji,
    );
    return { message: await this.broadcastUpdated(scope, message, context) };
  }

  /** 2026-12-03 — pins/unpins a message for everyone in the conversation. */
  @Post(':conversationId/messages/:messageId/pin')
  @HttpCode(200)
  @RequireClientAreaPermission('client_area.conversations.send')
  async pin(
    @ClientAreaContextData() context: ClientAreaContext,
    @Param('conversationId') conversationId: string,
    @Param('messageId') messageId: string,
    @Body() dto: PinClientConversationMessageDto,
  ) {
    const scope = this.scope(context);
    const message = await this.conversations.pinMessage(
      scope,
      this.actor(context),
      conversationId,
      messageId,
      dto.pinned,
    );
    return { message: await this.broadcastUpdated(scope, message, context) };
  }

  /** 2026-12-03 — "Marcar como não lido" from this message (own seat only). */
  @Post(':conversationId/messages/:messageId/unread')
  @HttpCode(200)
  @RequireClientAreaPermission('client_area.conversations.view')
  markUnread(
    @ClientAreaContextData() context: ClientAreaContext,
    @Param('conversationId') conversationId: string,
    @Param('messageId') messageId: string,
  ) {
    return this.conversations.markUnreadFrom(
      this.scope(context),
      this.actor(context),
      conversationId,
      messageId,
    );
  }

  /** 2026-12-03 — the pinned messages, for the "Detalhes" column. */
  @Get(':conversationId/pinned')
  @RequireClientAreaPermission('client_area.conversations.view')
  async pinned(
    @ClientAreaContextData() context: ClientAreaContext,
    @Param('conversationId') conversationId: string,
  ) {
    return {
      messages: await this.conversations.listPinned(
        this.scope(context),
        this.actor(context),
        conversationId,
      ),
    };
  }

  /**
   * Uploads a file and returns only its opaque ref (§14/§15).
   *
   * `sendMessage` then cites that ref. Nothing in the response names a bucket,
   * a host or a storage key, so there is no URL to leak and no link that
   * outlives the session — the AP3 property this domain is built to inherit.
   */
  @Post(':conversationId/attachments')
  @RequireClientAreaPermission('client_area.conversations.send')
  @UseInterceptors(FileInterceptor('file'))
  async upload(
    @ClientAreaContextData() context: ClientAreaContext,
    @Param('conversationId') conversationId: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return {
      attachment: await this.attachments.upload(
        this.scope(context),
        this.actor(context),
        conversationId,
        file,
      ),
    };
  }

  /**
   * Streams bytes for an opaque ref. The storage path is re-derived from the
   * row after the row's own conversation is re-proved against this request's
   * company, so a ref from another company answers 404 (§16/§53).
   */
  @Get(':conversationId/attachments/:attachmentId')
  @RequireClientAreaPermission('client_area.conversations.view')
  async stream(
    @ClientAreaContextData() context: ClientAreaContext,
    @Param('attachmentId') attachmentId: string,
    @Res() response: Response,
  ) {
    const resolved = await this.attachments.resolveForStream(
      this.scope(context),
      this.actor(context),
      attachmentId,
    );

    const file = await this.files.getPrivateAsset(resolved.storageKey);
    response.setHeader('Content-Type', resolved.mimeType);
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    // Never inline: an uploaded document rendered in-origin would be an XSS
    // vector, which is why Team Chat sets the same header on its own assets.
    response.setHeader('Content-Disposition', 'attachment');
    file.body.pipe(response);
  }

  /**
   * 2026-12-03 — a changed message to both rooms (each shaped for its
   * surface), and the reader's own projection as the response.
   */
  private async broadcastUpdated(
    scope: ReturnType<ClientAreaConversationsController['scope']>,
    message: ConversationMessageView,
    context: ClientAreaContext,
  ): Promise<ConversationMessageView> {
    const { forClient, forAgency } = await this.conversations.projectForRooms(
      scope,
      message,
    );
    const base = {
      tenantId: scope.tenantId,
      companyContextId: scope.companyContextId,
      conversationId: message.conversationId,
    };
    this.clientRealtime.broadcastMessageUpdated({
      ...base,
      message: forClient,
    });
    this.agencyRealtime.broadcastMessageUpdated({
      ...base,
      message: forAgency,
    });
    const [forReader] = await this.conversations.withSenders(
      scope,
      message.conversationId,
      [message],
      { surface: 'client_area', userId: context.userId },
    );
    return forReader;
  }

  /**
   * Emits to both rooms, each with the author projected for its surface
   * (F9/D-11). `isReader` is false in a broadcast: the payload is shared by
   * everyone in the room, and the author's own echo is aligned by the
   * response. Returns the Client Area projection.
   */
  private async broadcast(
    scope: ReturnType<ClientAreaConversationsController['scope']>,
    conversationId: string,
    message: ConversationMessageView,
  ): Promise<ConversationMessageView> {
    const [forClient] = await this.conversations.withSenders(
      scope,
      conversationId,
      [message],
      { surface: 'client_area', userId: '' },
    );
    const [forAgency] = await this.conversations.withSenders(
      scope,
      conversationId,
      [message],
      { surface: 'agency', userId: '' },
    );
    const base = {
      tenantId: scope.tenantId,
      companyContextId: scope.companyContextId,
      conversationId,
    };
    this.clientRealtime.broadcastMessageCreated({
      ...base,
      message: forClient,
    });
    this.agencyRealtime.broadcastMessageCreated({
      ...base,
      message: forAgency,
    });
    return forClient;
  }
}

import { ClientAreaExposed } from '../client-area/client-area.decorators';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { RequestContextData } from '../../common/context/request-context.decorator';
import type { RequestContext } from '../../common/context/request-context.interface';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import {
  DangerousAction,
  PermissionsGuard,
  RequireAnyPermission,
  RequirePermission,
  RequireProductEntitlement,
} from '../permissions';
import { CreateInboxChannelDto } from './dto/create-inbox-channel.dto';
import { CreateInboxConversationDto } from './dto/create-inbox-conversation.dto';
import { CreateInboxMessageDto } from './dto/create-inbox-message.dto';
import {
  InboxChannelLifecycleDto,
  PatchInboxChannelDto,
} from './dto/patch-inbox-channel.dto';
import { PatchInboxConversationDto } from './dto/patch-inbox-conversation.dto';
import { InboxService, InboxConversationFilters } from './inbox.service';
import { ConversationOwnershipService } from './services/conversation-ownership.service';
import { InboxAgentRuntimeService } from './services/inbox-agent-runtime.service';
import { InboxChannelLifecycleService } from './services/inbox-channel-lifecycle.service';

type MessageReactionBody = {
  emoji?: string;
};

type OwnershipActionBody = { reason?: string };
type DecisionApprovalBody = { actionKeys?: string[]; expectedVersion?: string };

const INBOX_ATTACHMENT_UPLOAD_OPTIONS = {
  storage: memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
};
import { InboxContactBlockService } from './services/inbox-contact-block.service';

@Controller('inbox')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequireProductEntitlement('leadflow')
export class InboxController {
  constructor(
    private readonly inboxService: InboxService,
    private readonly ownershipService: ConversationOwnershipService,
    private readonly agentRuntimeService: InboxAgentRuntimeService,
    private readonly channelLifecycleService: InboxChannelLifecycleService,
    private readonly contactBlockService: InboxContactBlockService,
  ) {}

  @ClientAreaExposed('leadflow_inbox')
  @Get('channels')
  @RequirePermission('leadflow.channels.channel.view.client')
  listChannels(@RequestContextData() ctx: RequestContext) {
    return this.inboxService.listChannels(ctx);
  }

  @Get('forward-targets')
  @RequirePermission('leadflow.inbox.conversation.assign.client')
  listForwardTargets(@RequestContextData() ctx: RequestContext) {
    return this.inboxService.listForwardTargets(ctx);
  }

  @Post('attachments')
  @RequireAnyPermission(
    'leadflow.inbox.conversation.reply.assigned',
    'leadflow.inbox.conversation.reply.client',
  )
  @UseInterceptors(FileInterceptor('file', INBOX_ATTACHMENT_UPLOAD_OPTIONS))
  uploadAttachment(
    @RequestContextData() ctx: RequestContext,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return this.inboxService.uploadAttachment(ctx, file);
  }

  @Post('channels')
  @RequirePermission('leadflow.channels.channel.create.admin')
  createChannel(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: CreateInboxChannelDto,
  ) {
    return this.inboxService.createChannel(ctx, dto);
  }

  @Patch('channels/:id')
  @RequirePermission('leadflow.channels.channel.update.admin')
  patchChannel(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: PatchInboxChannelDto,
  ) {
    return this.inboxService.patchChannel(ctx, id, dto);
  }

  @Post('channels/:id/pause')
  @RequirePermission('leadflow.channels.channel.update.admin')
  pauseChannel(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body() dto: InboxChannelLifecycleDto,
  ) {
    return this.channelLifecycleService.execute(
      ctx,
      id,
      'pause',
      key,
      dto.reason,
    );
  }

  @Post('channels/:id/resume')
  @RequirePermission('leadflow.channels.channel.update.admin')
  resumeChannel(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body() dto: InboxChannelLifecycleDto,
  ) {
    return this.channelLifecycleService.execute(
      ctx,
      id,
      'resume',
      key,
      dto.reason,
    );
  }

  @Post('channels/:id/disconnect')
  @RequirePermission('leadflow.channels.channel.disconnect.owner_or_explicit')
  @DangerousAction()
  disconnectChannel(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body() dto: InboxChannelLifecycleDto,
  ) {
    return this.channelLifecycleService.execute(
      ctx,
      id,
      'disconnect',
      key,
      dto.reason,
    );
  }

  @ClientAreaExposed('leadflow_inbox')
  @Get('conversations')
  @RequireAnyPermission(
    'leadflow.inbox.conversation.view.assigned',
    'leadflow.inbox.conversation.view.client',
    'leadflow.inbox.conversation.view.all',
  )
  listConversations(
    @RequestContextData() ctx: RequestContext,
    @Query('status') status?: string,
    @Query('priority') priority?: string,
    @Query('channelId') channelId?: string,
    @Query('contactId') contactId?: string,
    @Query('assignedUserId') assignedUserId?: string,
    @Query('q') q?: string,
    @Query('view') view?: string,
  ) {
    const filters: InboxConversationFilters = {
      status,
      priority,
      channelId,
      contactId,
      assignedUserId,
      q,
      view,
    };

    return this.inboxService.listConversations(ctx, filters);
  }

  @ClientAreaExposed('leadflow_inbox')
  @Post('conversations')
  @RequirePermission('leadflow.inbox.conversation.reply.client')
  createConversation(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: CreateInboxConversationDto,
  ) {
    return this.inboxService.createConversation(ctx, dto);
  }

  @ClientAreaExposed('leadflow_inbox')
  @Get('conversations/:id')
  @RequireAnyPermission(
    'leadflow.inbox.conversation.view.assigned',
    'leadflow.inbox.conversation.view.client',
    'leadflow.inbox.conversation.view.all',
  )
  getConversation(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
  ) {
    return this.contactBlockService.describe(ctx, id);
  }

  @ClientAreaExposed('leadflow_inbox')
  @Patch('conversations/:id')
  @RequirePermission('leadflow.inbox.conversation.assign.client')
  patchConversation(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: PatchInboxConversationDto,
  ) {
    return this.inboxService.patchConversation(ctx, id, dto);
  }

  @ClientAreaExposed('leadflow_inbox')
  @Post('conversations/:id/mark-read')
  @RequireAnyPermission(
    'leadflow.inbox.conversation.view.assigned',
    'leadflow.inbox.conversation.view.client',
  )
  markConversationRead(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
  ) {
    return this.inboxService.markConversationRead(ctx, id);
  }

  @ClientAreaExposed('leadflow_inbox')
  @Post('conversations/:id/mark-unread')
  @RequireAnyPermission(
    'leadflow.inbox.conversation.view.assigned',
    'leadflow.inbox.conversation.view.client',
  )
  markConversationUnread(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
  ) {
    return this.inboxService.markConversationUnread(ctx, id);
  }

  @ClientAreaExposed('leadflow_inbox')
  @Post('conversations/:id/archive')
  @RequireAnyPermission(
    'leadflow.inbox.conversation.close.assigned',
    'leadflow.inbox.conversation.close.client',
  )
  archiveConversation(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
  ) {
    return this.inboxService.archiveConversation(ctx, id);
  }

  @ClientAreaExposed('leadflow_inbox')
  @Post('conversations/:id/unarchive')
  @RequireAnyPermission(
    'leadflow.inbox.conversation.close.assigned',
    'leadflow.inbox.conversation.close.client',
  )
  unarchiveConversation(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
  ) {
    return this.inboxService.unarchiveConversation(ctx, id);
  }

  @ClientAreaExposed('leadflow_inbox')
  @Post('conversations/:id/pin')
  @RequirePermission('leadflow.inbox.conversation.assign.client')
  toggleConversationPin(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
  ) {
    return this.inboxService.toggleConversationFlag(ctx, id, 'pinned');
  }

  @ClientAreaExposed('leadflow_inbox')
  @Post('conversations/:id/favorite')
  @RequireAnyPermission(
    'leadflow.inbox.conversation.view.assigned',
    'leadflow.inbox.conversation.view.client',
  )
  toggleConversationFavorite(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
  ) {
    return this.inboxService.toggleConversationFlag(ctx, id, 'favorite');
  }

  @ClientAreaExposed('leadflow_inbox')
  @Post('conversations/:id/mute')
  @RequirePermission('leadflow.inbox.conversation.assign.client')
  toggleConversationMute(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
  ) {
    return this.inboxService.toggleConversationFlag(ctx, id, 'muted');
  }

  // §8B.4, D23: whoever may answer the conversation may hide, block and undo.
  @ClientAreaExposed('leadflow_inbox')
  @Post('conversations/:id/block')
  @RequireAnyPermission(
    'leadflow.inbox.conversation.reply.assigned',
    'leadflow.inbox.conversation.reply.client',
  )
  blockConversationContact(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
  ) {
    return this.contactBlockService.block(ctx, id);
  }

  @ClientAreaExposed('leadflow_inbox')
  @Post('conversations/:id/unblock')
  @RequireAnyPermission(
    'leadflow.inbox.conversation.reply.assigned',
    'leadflow.inbox.conversation.reply.client',
  )
  unblockConversationContact(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
  ) {
    return this.contactBlockService.unblock(ctx, id);
  }

  @ClientAreaExposed('leadflow_inbox')
  @Post('conversations/:id/hide')
  @RequireAnyPermission(
    'leadflow.inbox.conversation.reply.assigned',
    'leadflow.inbox.conversation.reply.client',
  )
  hideConversation(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
  ) {
    return this.contactBlockService.hide(ctx, id);
  }

  @ClientAreaExposed('leadflow_inbox')
  @Post('conversations/:id/unhide')
  @RequireAnyPermission(
    'leadflow.inbox.conversation.reply.assigned',
    'leadflow.inbox.conversation.reply.client',
  )
  unhideConversation(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
  ) {
    return this.contactBlockService.unhide(ctx, id);
  }

  @ClientAreaExposed('leadflow_inbox')
  @Post('conversations/:id/not-spam')
  @RequireAnyPermission(
    'leadflow.inbox.conversation.reply.assigned',
    'leadflow.inbox.conversation.reply.client',
  )
  confirmConversationNotSpam(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
  ) {
    return this.inboxService.confirmConversationNotSpam(ctx, id);
  }

  @ClientAreaExposed('leadflow_inbox')
  @Post('conversations/:id/assume')
  @RequirePermission('leadflow.inbox.conversation.assign.client')
  assumeConversation(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
  ) {
    return this.inboxService.assumeConversation(ctx, id);
  }

  @ClientAreaExposed('leadflow_inbox')
  @Post('conversations/:id/handoff')
  @RequirePermission('leadflow.inbox.conversation.assign.client')
  requestHandoff(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
    @Body() body: OwnershipActionBody,
  ) {
    return this.ownershipService.requestHandoff(ctx, id, body.reason);
  }

  @ClientAreaExposed('leadflow_inbox')
  @Post('conversations/:id/pause-ai')
  @RequirePermission('leadflow.inbox.conversation.assign.client')
  pauseAi(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
    @Body() body: OwnershipActionBody,
  ) {
    return this.ownershipService.transition(ctx, id, 'pause', body.reason);
  }

  @ClientAreaExposed('leadflow_inbox')
  @Post('conversations/:id/return-ai')
  @RequirePermission('leadflow.inbox.conversation.assign.client')
  returnAi(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
    @Body() body: OwnershipActionBody,
  ) {
    return this.ownershipService.transition(ctx, id, 'return_ai', body.reason);
  }

  @ClientAreaExposed('leadflow_inbox')
  @Post('conversations/:id/close')
  @RequireAnyPermission(
    'leadflow.inbox.conversation.close.assigned',
    'leadflow.inbox.conversation.close.client',
  )
  close(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
    @Body() body: OwnershipActionBody,
  ) {
    return this.ownershipService.transition(ctx, id, 'close', body.reason);
  }

  @ClientAreaExposed('leadflow_inbox')
  @Post('conversations/:id/reopen')
  @RequireAnyPermission(
    'leadflow.inbox.conversation.close.assigned',
    'leadflow.inbox.conversation.close.client',
  )
  reopen(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
  ) {
    return this.ownershipService.transition(ctx, id, 'reopen');
  }

  @Get('conversations/:id/agent-decisions')
  @RequireAnyPermission(
    'leadflow.inbox.conversation.view.assigned',
    'leadflow.inbox.conversation.view.client',
    'leadflow.inbox.conversation.view.all',
  )
  listAgentDecisions(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
  ) {
    return this.agentRuntimeService.list(ctx, id);
  }

  @Post('conversations/:id/agent-decisions/trigger')
  @RequireAnyPermission(
    'leadflow.inbox.conversation.reply.assigned',
    'leadflow.inbox.conversation.reply.client',
  )
  triggerAgentDecision(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
  ) {
    return this.agentRuntimeService.triggerManual(ctx, id);
  }

  @Post('conversations/:id/agent-decisions/:decisionId/approve')
  @RequireAnyPermission(
    'leadflow.crm.records.update.assigned',
    'leadflow.crm.records.update.client',
  )
  approveAgentDecision(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
    @Param('decisionId') decisionId: string,
    @Body() body: DecisionApprovalBody,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    if (!idempotencyKey?.trim()) {
      throw new BadRequestException('Idempotency-Key header is required.');
    }
    if (!body.expectedVersion?.trim()) {
      throw new BadRequestException('Decision preview version is required.');
    }
    return this.agentRuntimeService.review(
      ctx,
      id,
      decisionId,
      true,
      Array.isArray(body.actionKeys)
        ? body.actionKeys.filter(
            (item): item is string => typeof item === 'string',
          )
        : [],
      'actions',
      idempotencyKey,
      body.expectedVersion,
    );
  }

  @Post('conversations/:id/agent-decisions/:decisionId/preview')
  @RequireAnyPermission(
    'leadflow.inbox.conversation.view.assigned',
    'leadflow.inbox.conversation.view.client',
    'leadflow.inbox.conversation.view.all',
  )
  previewAgentDecision(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
    @Param('decisionId') decisionId: string,
    @Body() body: DecisionApprovalBody,
  ) {
    return this.agentRuntimeService.previewReview(
      ctx,
      id,
      decisionId,
      Array.isArray(body.actionKeys)
        ? body.actionKeys.filter(
            (item): item is string => typeof item === 'string',
          )
        : [],
    );
  }

  @Post('conversations/:id/agent-decisions/:decisionId/approve-analysis')
  @RequireAnyPermission(
    'leadflow.inbox.conversation.reply.assigned',
    'leadflow.inbox.conversation.reply.client',
  )
  approveAgentDecisionAnalysis(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
    @Param('decisionId') decisionId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    if (!idempotencyKey?.trim()) {
      throw new BadRequestException('Idempotency-Key header is required.');
    }
    return this.agentRuntimeService.review(
      ctx,
      id,
      decisionId,
      true,
      [],
      'analysis',
      idempotencyKey,
    );
  }

  @Post('conversations/:id/agent-decisions/:decisionId/reject')
  @RequireAnyPermission(
    'leadflow.inbox.conversation.reply.assigned',
    'leadflow.inbox.conversation.reply.client',
  )
  rejectAgentDecision(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
    @Param('decisionId') decisionId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    if (!idempotencyKey?.trim()) {
      throw new BadRequestException('Idempotency-Key header is required.');
    }
    return this.agentRuntimeService.review(
      ctx,
      id,
      decisionId,
      false,
      [],
      'analysis',
      idempotencyKey,
    );
  }

  @Post('conversations/:id/clear')
  @RequirePermission('leadflow.inbox.conversation.delete.owner_only')
  @DangerousAction()
  clearConversation(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
  ) {
    return this.inboxService.clearConversation(ctx, id);
  }

  @Delete('conversations/:id')
  @RequirePermission('leadflow.inbox.conversation.delete.owner_only')
  @DangerousAction()
  deleteConversation(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
  ) {
    return this.inboxService.deleteConversation(ctx, id);
  }

  @ClientAreaExposed('leadflow_inbox')
  @Get('conversations/:id/messages')
  @RequireAnyPermission(
    'leadflow.inbox.conversation.view.assigned',
    'leadflow.inbox.conversation.view.client',
    'leadflow.inbox.conversation.view.all',
  )
  listMessages(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
  ) {
    return this.inboxService.listMessages(ctx, id);
  }

  @ClientAreaExposed('leadflow_inbox')
  @Post('conversations/:id/messages')
  @RequireAnyPermission(
    'leadflow.inbox.conversation.reply.assigned',
    'leadflow.inbox.conversation.reply.client',
  )
  createMessage(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: CreateInboxMessageDto,
  ) {
    return this.inboxService.createMessage(ctx, id, dto);
  }

  @ClientAreaExposed('leadflow_inbox')
  @Post('conversations/:id/messages/:messageId/reaction')
  @RequireAnyPermission(
    'leadflow.inbox.conversation.reply.assigned',
    'leadflow.inbox.conversation.reply.client',
  )
  reactToMessage(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
    @Param('messageId') messageId: string,
    @Body() body: MessageReactionBody,
  ) {
    return this.inboxService.reactToMessage(ctx, id, messageId, body.emoji);
  }

  @ClientAreaExposed('leadflow_inbox')
  @Post('conversations/:id/messages/:messageId/pin')
  @RequirePermission('leadflow.inbox.conversation.assign.client')
  toggleMessagePin(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
    @Param('messageId') messageId: string,
  ) {
    return this.inboxService.toggleMessageFlag(ctx, id, messageId, 'pinned');
  }

  @ClientAreaExposed('leadflow_inbox')
  @Post('conversations/:id/messages/:messageId/favorite')
  @RequireAnyPermission(
    'leadflow.inbox.conversation.view.assigned',
    'leadflow.inbox.conversation.view.client',
  )
  toggleMessageFavorite(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
    @Param('messageId') messageId: string,
  ) {
    return this.inboxService.toggleMessageFlag(ctx, id, messageId, 'favorite');
  }

  @Delete('conversations/:id/messages/:messageId')
  @RequirePermission('leadflow.inbox.conversation.delete.owner_only')
  @DangerousAction()
  deleteMessage(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
    @Param('messageId') messageId: string,
  ) {
    return this.inboxService.deleteMessage(ctx, id, messageId);
  }

  @Get('conversations/:id/events')
  @RequireAnyPermission(
    'leadflow.inbox.conversation.view.assigned',
    'leadflow.inbox.conversation.view.client',
    'leadflow.inbox.conversation.view.all',
  )
  listEvents(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
  ) {
    return this.inboxService.listEvents(ctx, id);
  }
}

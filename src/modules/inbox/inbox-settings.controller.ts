import { ClientAreaExposed } from '../client-area/client-area.decorators';
import {
  Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, UseGuards,
} from '@nestjs/common';
import { IsIn, IsString, Matches, MaxLength } from 'class-validator';
import { RequestContextData } from '../../common/context/request-context.decorator';
import type { RequestContext } from '../../common/context/request-context.interface';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import {
  PermissionsGuard,
  RequireAnyPermission,
  RequirePermission,
  RequireProductEntitlement,
} from '../permissions';
import { PatchInboxSettingsDto } from './dto/patch-inbox-settings.dto';
import { InboxSettingsService } from './inbox-settings.service';
import { InboxService } from './inbox.service';
import { InboxContactBlockService } from './services/inbox-contact-block.service';
import { ignoredInboxPhoneChannels } from './services/ignored-inbox-contacts';

class IgnoreInboxPhoneDto {
  @IsIn(ignoredInboxPhoneChannels)
  channel!: (typeof ignoredInboxPhoneChannels)[number];

  @IsString()
  @MaxLength(40)
  @Matches(/^\s*\+?[0-9(). -]+\s*$/, {
    message: 'Informe um número com código do país e DDD.',
  })
  number!: string;
}

@Controller('inbox/settings')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequireProductEntitlement('leadflow')
export class InboxSettingsController {
  constructor(
    private readonly inboxSettingsService: InboxSettingsService,
    private readonly inboxService: InboxService,
    private readonly contactBlockService: InboxContactBlockService,
  ) {}

  @Get('ignored-contacts')
  @RequirePermission('leadflow.settings.general.view.admin')
  listIgnoredContacts(@RequestContextData() ctx: RequestContext) {
    return this.inboxSettingsService.listIgnoredContacts(ctx);
  }

  @Post('ignored-contacts')
  @RequirePermission('leadflow.settings.general.update.admin')
  ignorePhoneContact(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: IgnoreInboxPhoneDto,
  ) {
    return this.contactBlockService.blockContact(ctx, dto.channel, dto.number);
  }

  @Post('ignored-contacts/conversation/:id')
  @RequirePermission('leadflow.settings.general.update.admin')
  @RequireAnyPermission(
    'leadflow.inbox.conversation.view.assigned',
    'leadflow.inbox.conversation.view.client',
    'leadflow.inbox.conversation.view.all',
  )
  async ignoreConversationContact(
    @RequestContextData() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    const conversation = await this.inboxService.getConversation(ctx, id, { enrichProfile: false });
    const username = conversation.metadata?.username;
    return this.contactBlockService.blockContact(
      ctx,
      conversation.source,
      conversation.externalThreadId,
      typeof username === 'string' && username.trim()
        ? `@${username.trim().replace(/^@/, '')}`
        : conversation.title,
    );
  }

  @Delete('ignored-contacts/:key')
  @RequirePermission('leadflow.settings.general.update.admin')
  removeIgnoredContact(
    @RequestContextData() ctx: RequestContext,
    @Param('key') key: string,
  ) {
    return this.contactBlockService.unblockContact(ctx, key);
  }

  @ClientAreaExposed('leadflow_inbox')
  @Get()
  // Admins manage settings, but Inbox operators (managers/members) also need to
  // read active channels/tags/quick replies to run the Inbox itself.
  @RequireAnyPermission(
    'leadflow.settings.general.view.admin',
    'leadflow.inbox.conversation.view.assigned',
    'leadflow.inbox.conversation.view.client',
    'leadflow.inbox.conversation.view.all',
  )
  getSettings(@RequestContextData() ctx: RequestContext) {
    return this.inboxSettingsService.getSettings(ctx);
  }

  @ClientAreaExposed('leadflow_inbox')
  @Patch()
  @RequirePermission('leadflow.settings.general.update.admin')
  patchSettings(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: PatchInboxSettingsDto,
  ) {
    return this.inboxSettingsService.patchSettings(ctx, dto);
  }
}

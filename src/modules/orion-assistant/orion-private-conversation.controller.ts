import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ClientAreaContextData,
  RequireClientAreaModule,
  RequireClientAreaPermission,
} from '../client-area/client-area.decorators';
import type { ClientAreaContext } from '../client-area/client-area.types';
import {
  ClientAreaAuthGuard,
  ClientAreaEnabledGuard,
  ClientAreaMembershipGuard,
} from '../client-area/guards/client-area.guards';
import { SendOrionMessageDto } from './dto/orion-assistant.dto';
import { OrionPrivateConversationService } from './orion-private-conversation.service';

/**
 * F7 (D13) — "Orion" inside Conversas, Client Area only. Always the caller's
 * own conversation: no route takes a conversation or user id, and there is no
 * Agency counterpart.
 */
@Controller('client-area/companies/:companyContextId/orion')
@UseGuards(
  ClientAreaEnabledGuard,
  ClientAreaAuthGuard,
  ClientAreaMembershipGuard,
)
@RequireClientAreaModule('conversations')
export class OrionPrivateConversationController {
  constructor(private readonly orion: OrionPrivateConversationService) {}

  @Get()
  @RequireClientAreaPermission('client_area.conversations.view')
  list(
    @ClientAreaContextData() context: ClientAreaContext,
    @Query('before') before?: string,
    @Query('limit') limit?: string,
  ) {
    return this.orion.list(context, { before, limit });
  }

  @Post('messages')
  @RequireClientAreaPermission('client_area.conversations.send')
  send(
    @ClientAreaContextData() context: ClientAreaContext,
    @Body() dto: SendOrionMessageDto,
  ) {
    return this.orion.send(context, dto);
  }

  @Delete('messages')
  @HttpCode(200)
  @RequireClientAreaPermission('client_area.conversations.view')
  clear(@ClientAreaContextData() context: ClientAreaContext) {
    return this.orion.clear(context);
  }
}

import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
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
import { ConfirmLeadFlowOperationsActionDto } from '../leadflow-agents/dto';
import {
  SendOrionMessageDto,
  ConfirmOrionActionDto,
} from './dto/orion-assistant.dto';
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

/**
 * F8 (D17) — the confirmation of an analysis, asked in the private
 * conversation or in the Agentes room. No module or permission on the route:
 * both depend on the analysis and are checked by the service.
 */
@Controller('client-area/companies/:companyContextId/orion/analyses')
@UseGuards(
  ClientAreaEnabledGuard,
  ClientAreaAuthGuard,
  ClientAreaMembershipGuard,
)
export class OrionAnalysisController {
  constructor(private readonly orion: OrionPrivateConversationService) {}

  @Get(':analysisId')
  read(
    @ClientAreaContextData() context: ClientAreaContext,
    @Param('analysisId', ParseUUIDPipe) analysisId: string,
  ) {
    return this.orion.readAnalysis(context, analysisId);
  }

  @Post(':analysisId/confirm')
  @HttpCode(200)
  confirm(
    @ClientAreaContextData() context: ClientAreaContext,
    @Param('analysisId', ParseUUIDPipe) analysisId: string,
  ) {
    return this.orion.confirmAnalysis(context, analysisId);
  }
}

/**
 * F9 (D18) — the click on a proposal, asked in the private conversation or in
 * the Agentes room of the Client Area. Only the person who asked reaches it;
 * the action's permission is checked by the service, again.
 */
@Controller('client-area/companies/:companyContextId/orion/actions')
@UseGuards(
  ClientAreaEnabledGuard,
  ClientAreaAuthGuard,
  ClientAreaMembershipGuard,
)
export class OrionPrivateActionController {
  constructor(private readonly orion: OrionPrivateConversationService) {}

  @Get(':actionId')
  read(
    @ClientAreaContextData() context: ClientAreaContext,
    @Param('actionId', ParseUUIDPipe) actionId: string,
  ) {
    return this.orion.readAction(context, actionId);
  }

  @Post(':actionId/confirm')
  @HttpCode(200)
  confirm(
    @ClientAreaContextData() context: ClientAreaContext,
    @Param('actionId', ParseUUIDPipe) actionId: string,
    @Body() dto: ConfirmOrionActionDto,
  ) {
    return this.orion.confirmAction(
      context,
      actionId,
      dto.expectedRevision,
      dto.draft,
    );
  }

  @Post(':actionId/cancel')
  @HttpCode(200)
  cancel(
    @ClientAreaContextData() context: ClientAreaContext,
    @Param('actionId', ParseUUIDPipe) actionId: string,
    @Body() dto: ConfirmLeadFlowOperationsActionDto,
  ) {
    return this.orion.cancelAction(context, actionId, dto.expectedRevision);
  }
}

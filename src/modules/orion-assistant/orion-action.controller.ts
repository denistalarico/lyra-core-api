import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { RequestContextData } from '../../common/context/request-context.decorator';
import type { RequestContext } from '../../common/context/request-context.interface';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import type { AuthenticatedRequest } from '../auth/types/authenticated-request.type';
import type { ClientAreaRequest } from '../client-area/client-area.types';
import { ConfirmLeadFlowOperationsActionDto } from '../leadflow-agents/dto';
import { ConfirmOrionActionDto } from './dto/orion-assistant.dto';
import {
  PermissionsGuard,
  RequirePermission,
  RequireProductEntitlement,
} from '../permissions';
import { OrionActionService } from './orion-action.service';
import { accessOf } from './orion-assistant.controller';

/**
 * F9 — the Agency's click on a proposal of the Orion (the Client Area has its
 * own routes). The key only opens the Orion: each action asks for the
 * permission of the screen's button, inside the service.
 */
@Controller('orion/actions')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequireProductEntitlement('leadflow')
export class OrionActionController {
  constructor(private readonly actions: OrionActionService) {}

  @Get(':actionId')
  @RequirePermission('leadflow.agents.agent.use.client')
  read(
    @RequestContextData() ctx: RequestContext,
    @Req() request: AuthenticatedRequest & ClientAreaRequest,
    @Param('actionId', ParseUUIDPipe) actionId: string,
  ) {
    return this.actions.read(accessOf(request), ctx, actionId);
  }

  @Post(':actionId/confirm')
  @HttpCode(200)
  @RequirePermission('leadflow.agents.agent.use.client')
  confirm(
    @RequestContextData() ctx: RequestContext,
    @Req() request: AuthenticatedRequest & ClientAreaRequest,
    @Param('actionId', ParseUUIDPipe) actionId: string,
    @Body() dto: ConfirmOrionActionDto,
  ) {
    return this.actions.confirm(
      accessOf(request),
      ctx,
      actionId,
      dto.expectedRevision,
      dto.draft,
    );
  }

  @Post(':actionId/cancel')
  @HttpCode(200)
  @RequirePermission('leadflow.agents.agent.use.client')
  cancel(
    @RequestContextData() ctx: RequestContext,
    @Req() request: AuthenticatedRequest & ClientAreaRequest,
    @Param('actionId', ParseUUIDPipe) actionId: string,
    @Body() dto: ConfirmLeadFlowOperationsActionDto,
  ) {
    return this.actions.cancel(
      accessOf(request),
      ctx,
      actionId,
      dto.expectedRevision,
    );
  }
}

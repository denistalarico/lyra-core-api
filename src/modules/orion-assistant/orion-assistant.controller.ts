import { randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  ForbiddenException,
  HttpCode,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { RequestContextData } from '../../common/context/request-context.decorator';
import type { RequestContext } from '../../common/context/request-context.interface';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import type { AuthenticatedRequest } from '../auth/types/authenticated-request.type';
import { ClientAreaExposed } from '../client-area/client-area.decorators';
import type { ClientAreaRequest } from '../client-area/client-area.types';
import type { OrionAccess } from '../orion/tools/orion-tool-access.service';
import {
  PermissionsGuard,
  RequirePermission,
  RequireProductEntitlement,
} from '../permissions';
import { AskOrionDto } from './dto/orion-assistant.dto';
import {
  OrionAssistantService,
  type OrionAskResult,
} from './orion-assistant.service';

/**
 * F7 (D24) — the ready answers in the Operations Room, the same engine as the
 * private conversation. Same guards and key as `POST /orion/turns`. With
 * `agentId` the agent answers, limited to its channels.
 */
@Controller('orion')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequireProductEntitlement('leadflow')
export class OrionAssistantController {
  constructor(private readonly assistant: OrionAssistantService) {}

  @ClientAreaExposed('leadflow_agents')
  @Post('ask')
  @HttpCode(200)
  @RequirePermission('leadflow.agents.agent.use.client')
  ask(
    @RequestContextData() ctx: RequestContext,
    @Req() request: AuthenticatedRequest & ClientAreaRequest,
    @Body() dto: AskOrionDto,
  ): Promise<OrionAskResult> {
    return this.assistant.ask({
      access: accessOf(request),
      ctx,
      surface: 'operations_room',
      text: dto.text,
      agentId: dto.agentId,
      supportsActions: dto.supportsActions,
      hasAttachment: dto.hasAttachment,
      requestKey: dto.clientTurnId ?? randomUUID(),
    });
  }
}

export function accessOf(
  request: AuthenticatedRequest & ClientAreaRequest,
): OrionAccess {
  const user = request.user;
  if (user?.surface === 'client_area') {
    if (!request.clientAreaContext)
      throw new ForbiddenException('Client Area action is not allowed.');
    return { kind: 'client_area', context: request.clientAreaContext };
  }
  return {
    kind: 'agency',
    permission: {
      tenantId: user.tenantId,
      workspaceId: user.workspaceId,
      userId: user.sub,
      role: user.role,
    },
  };
}

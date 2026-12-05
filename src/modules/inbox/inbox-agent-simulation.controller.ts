import {
  Body,
  Controller,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { RequestContextData } from '../../common/context/request-context.decorator';
import type { RequestContext } from '../../common/context/request-context.interface';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { LEADFLOW_AGENTS_PERMISSIONS } from '../leadflow-agents/leadflow-agents.permissions';
import {
  PermissionsGuard,
  RequirePermission,
  RequireProductEntitlement,
} from '../permissions';
import { SimulateAgentDecisionDto } from './dto/simulate-agent-decision.dto';
import { InboxAgentSimulationService } from './services/inbox-agent-simulation.service';

/**
 * Lives in the Inbox module because the decision runtime does; the route sits
 * under the agent it simulates. Same permission as the runtime-config preview:
 * an admin reading what the agent would do, with no effect on any conversation.
 */
@Controller('leadflow/agents')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequireProductEntitlement('leadflow')
export class InboxAgentSimulationController {
  constructor(private readonly simulation: InboxAgentSimulationService) {}

  @Post(':id/simulate')
  @HttpCode(200)
  @RequirePermission(LEADFLOW_AGENTS_PERMISSIONS.runtimePreview)
  simulate(
    @RequestContextData() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SimulateAgentDecisionDto,
  ) {
    return this.simulation.simulate(ctx, id, dto);
  }
}

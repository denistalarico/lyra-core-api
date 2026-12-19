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
import { AnalyzeAgentAttendanceDto } from './dto/analyze-agent-attendance.dto';
import { DraftAgentAttendanceFlowDto } from './dto/draft-agent-attendance-flow.dto';
import { SimulateAgentDecisionDto } from './dto/simulate-agent-decision.dto';
import { InboxAgentSimulationService } from './services/inbox-agent-simulation.service';
import { InboxAttendanceAnalysisService } from './services/inbox-attendance-analysis.service';

/**
 * Lives in the Inbox module because the decision runtime does; the route sits
 * under the agent it simulates. Same permission as the runtime-config preview:
 * an admin reading what the agent would do, with no effect on any conversation.
 */
@Controller('leadflow/agents')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequireProductEntitlement('leadflow')
export class InboxAgentSimulationController {
  constructor(
    private readonly simulation: InboxAgentSimulationService,
    private readonly attendanceAnalysis: InboxAttendanceAnalysisService,
  ) {}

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

  /** Paid model call over the text being edited, hence `manage`. */
  @Post(':id/attendance/analyze')
  @HttpCode(200)
  @RequirePermission(LEADFLOW_AGENTS_PERMISSIONS.manage)
  analyzeAttendance(
    @RequestContextData() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AnalyzeAgentAttendanceDto,
  ) {
    return this.attendanceAnalysis.analyze(ctx, id, dto);
  }

  /** Paid model call: proposes a flow from the description; stores nothing. */
  @Post(':id/attendance/flow-draft')
  @HttpCode(200)
  @RequirePermission(LEADFLOW_AGENTS_PERMISSIONS.manage)
  draftAttendanceFlow(
    @RequestContextData() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DraftAgentAttendanceFlowDto,
  ) {
    return this.attendanceAnalysis.draftFlow(ctx, id, dto);
  }
}

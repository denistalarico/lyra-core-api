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
import { ClientAreaExposed } from '../client-area/client-area.decorators';
import type { ClientAreaRequest } from '../client-area/client-area.types';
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
import { InboxFlowTestService } from './services/inbox-flow-test.service';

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
    private readonly flowTest: InboxFlowTestService,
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

  /**
   * "Antes de ativar": the static verification of the saved flow (no model, no
   * cost) and what is left of today's test allowances.
   */
  @ClientAreaExposed('leadflow_agents')
  @Get(':id/flow-test')
  @RequirePermission(LEADFLOW_AGENTS_PERMISSIONS.runtimePreview)
  flowTestOverview(
    @RequestContextData() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.flowTest.overview(ctx, id);
  }

  /** One message of the "Testar fluxo" chat: a simulation on the test allowance. */
  @ClientAreaExposed('leadflow_agents')
  @Post(':id/flow-test/message')
  @HttpCode(200)
  @RequirePermission(LEADFLOW_AGENTS_PERMISSIONS.runtimePreview)
  async flowTestMessage(
    @RequestContextData() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SimulateAgentDecisionDto,
    @Req() request: ClientAreaRequest,
  ) {
    const result = await this.flowTest.message(ctx, id, dto);
    if (!request.clientAreaContext || !('decision' in result)) return result;
    const decision = result.decision;
    return {
      flow: result.flow,
      scope: { redirected: result.scope.redirected },
      disposition: { outOfScopeStreak: result.disposition.outOfScopeStreak },
      inboundClassification: {
        screeningOpen: result.inboundClassification.screeningOpen,
      },
      decision: decision && {
        reply: decision.reply,
        handoff: decision.handoff,
        handoff_reason: decision.handoff_reason,
        agent_summary: decision.agent_summary,
        flow: decision.flow,
        close_reason: decision.close_reason,
      },
      quota: result.quota,
    };
  }

  /** Starts "testar todos os caminhos"; poll the run for the result. */
  @ClientAreaExposed('leadflow_agents')
  @Post(':id/flow-test/paths')
  @HttpCode(202)
  @RequirePermission(LEADFLOW_AGENTS_PERMISSIONS.runtimePreview)
  startFlowTest(
    @RequestContextData() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.flowTest.startRun(ctx, id);
  }

  @ClientAreaExposed('leadflow_agents')
  @Get(':id/flow-test/paths/:runId')
  @RequirePermission(LEADFLOW_AGENTS_PERMISSIONS.runtimePreview)
  flowTestRun(
    @RequestContextData() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('runId') runId: string,
  ) {
    return this.flowTest.getRun(ctx, id, runId);
  }
}

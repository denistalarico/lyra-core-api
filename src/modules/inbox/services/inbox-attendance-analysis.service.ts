import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import type { RequestContext } from '../../../common/context/request-context.interface';
import { readAgentAttendance } from '../../leadflow-agents/catalog/agent-attendance.catalog';
import { attendanceTextHash } from '../../leadflow-agents/catalog/agent-attendance-review';
import { resolveAgentRolePolicy } from '../../leadflow-agents/catalog/agent-role-policy.catalog';
import { LeadFlowAgentService } from '../../leadflow-agents/services/leadflow-agent.service';
import { isCustomBusinessMode } from '../../leadflow-agents/catalog/agent-presets.catalog';
import { scopeCompanyContext } from '../../leadflow-agents/catalog/agent-attendance.catalog';
import type { AnalyzeAgentAttendanceDto } from '../dto/analyze-agent-attendance.dto';
import type { DraftAgentAttendanceFlowDto } from '../dto/draft-agent-attendance-flow.dto';
import {
  ATTENDANCE_FLOW_DRAFT_MOCK,
  ATTENDANCE_FLOW_DRAFT_SCHEMA,
  buildAttendanceFlowDraftPrompt,
  parseAttendanceFlowDraft,
} from '../runtime/attendance-flow-draft';
import {
  buildAttendanceAnalysisPrompt,
  parseAttendanceAnalysis,
} from '../runtime/attendance-analysis';
import { InboxProviderService } from '../runtime/inbox-provider.service';
import { InboxProviderError } from '../runtime/inbox-runtime.contracts';

export const ATTENDANCE_ANALYSIS_DAILY_LIMIT = 20;

/**
 * Lives in the Inbox module with the provider and its budget. It writes nothing
 * but the usage ledger row, where `correlation_id` identifies the analyses of
 * an agent (the ledger's `operation` column only accepts the runtime's three).
 */
@Injectable()
export class InboxAttendanceAnalysisService {
  constructor(
    @InjectDataSource('agency') private readonly dataSource: DataSource,
    private readonly agents: LeadFlowAgentService,
    private readonly provider: InboxProviderService,
  ) {}

  async analyze(
    ctx: RequestContext,
    agentId: string,
    dto: AnalyzeAgentAttendanceDto,
  ) {
    const workspaceId = ctx.workspaceId;
    if (!workspaceId)
      throw new BadRequestException('Workspace context is required.');

    const { agent, settings } = await this.agents.getSimulationSubject(
      ctx,
      agentId,
    );
    const attendance = readAgentAttendance(agent.behaviorConfig?.attendance);
    const instructions = (dto.text ?? attendance?.instructions ?? '').trim();
    if (!instructions)
      throw new BadRequestException(
        'Escreva as instruções antes de pedir a revisão.',
      );

    const correlationId = `attendance-analysis:${agent.id}`;
    const used = await this.usedToday(ctx.tenantId, workspaceId, correlationId);
    if (used >= ATTENDANCE_ANALYSIS_DAILY_LIMIT)
      throw new HttpException(
        `Limite de ${ATTENDANCE_ANALYSIS_DAILY_LIMIT} revisões por dia para este agente. Tente amanhã.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );

    const prompt = buildAttendanceAnalysisPrompt({
      businessMode: settings?.businessModeKey ?? agent.businessModeKey,
      role: resolveAgentRolePolicy(agent.type),
      companyContext: settings?.companyContextPublished ?? {},
      attendance,
      instructions,
    });

    let result: Awaited<ReturnType<InboxProviderService['analyzeAttendance']>>;
    try {
      result = await this.provider.analyzeAttendance({
        usage: {
          feature: 'leadflow.attendance_review',
          tenantId: ctx.tenantId,
          workspaceId,
          agencyClientId: agent.agencyClientId ?? null,
          companyContextId: agent.companyContextId ?? null,
          logicalId: randomUUID(),
          executorUserId: ctx.userId,
          metadata: { agentId: agent.id },
        },
        tenantId: ctx.tenantId,
        workspaceId,
        correlationId,
        idempotencyKey: `${correlationId}:${randomUUID()}`,
        ...prompt,
      });
    } catch (error) {
      if (error instanceof InboxProviderError)
        throw new ServiceUnavailableException({
          message: 'O Orion não conseguiu revisar agora. Tente novamente.',
          code: error.code,
        });
      throw error;
    }

    const analysis = parseAttendanceAnalysis(result.output, instructions);
    if (!analysis)
      throw new ServiceUnavailableException({
        message: 'O Orion não conseguiu revisar agora. Tente novamente.',
        code: 'analysis_schema_invalid',
      });

    return {
      analysis,
      textHash: attendanceTextHash(instructions),
      model: result.model,
      remainingToday: ATTENDANCE_ANALYSIS_DAILY_LIMIT - used - 1,
    };
  }

  /**
   * "Revisar com IA" for the flow: the description becomes a proposed flow plus
   * the review the analysis already gives. Nothing is saved. The answer is
   * checked with the rules of a save and, if refused, goes back to the model
   * once with the reason. It shares the day's counter with the analysis.
   */
  async draftFlow(
    ctx: RequestContext,
    agentId: string,
    dto: DraftAgentAttendanceFlowDto,
  ) {
    const workspaceId = ctx.workspaceId;
    if (!workspaceId)
      throw new BadRequestException('Workspace context is required.');
    const instructions = dto.text.trim();
    if (!instructions)
      throw new BadRequestException('Descreva como o agente deve atender.');

    const { agent, settings } = await this.agents.getSimulationSubject(
      ctx,
      agentId,
    );
    const attendance = readAgentAttendance(agent.behaviorConfig?.attendance);
    const mode = settings?.businessModeKey ?? agent.businessModeKey;
    const businessMode = isCustomBusinessMode(mode) ? null : mode;
    const correlationId = `attendance-analysis:${agent.id}`;
    const used = await this.usedToday(ctx.tenantId, workspaceId, correlationId);
    if (used >= ATTENDANCE_ANALYSIS_DAILY_LIMIT)
      throw new HttpException(
        `Limite de ${ATTENDANCE_ANALYSIS_DAILY_LIMIT} revisões por dia para este agente. Tente amanhã.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    const unavailable = new ServiceUnavailableException({
      message: 'O Orion não conseguiu montar o fluxo agora. Tente novamente.',
      code: 'flow_draft_unavailable',
    });

    let repair: string | undefined;
    let calls = 0;
    // The draft and its correction are one operation.
    const draftId = randomUUID();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const prompt = buildAttendanceFlowDraftPrompt({
        businessMode,
        role: resolveAgentRolePolicy(agent.type),
        companyContext: scopeCompanyContext(
          settings?.companyContextPublished ?? {},
          attendance,
        ),
        attendance,
        instructions,
        repair,
      });
      let result: Awaited<
        ReturnType<InboxProviderService['analyzeAttendance']>
      >;
      try {
        calls += 1;
        result = await this.provider.analyzeAttendance({
          usage: {
            feature: 'leadflow.flow_draft',
            tenantId: ctx.tenantId,
            workspaceId,
            agencyClientId: agent.agencyClientId ?? null,
            companyContextId: agent.companyContextId ?? null,
            logicalId: draftId,
            executorUserId: ctx.userId,
            metadata: { agentId: agent.id },
          },
          tenantId: ctx.tenantId,
          workspaceId,
          correlationId,
          idempotencyKey: `${correlationId}:${randomUUID()}`,
          ...prompt,
          schema: {
            name: 'attendance_flow_draft_v1',
            schema: ATTENDANCE_FLOW_DRAFT_SCHEMA,
            mockOutput: ATTENDANCE_FLOW_DRAFT_MOCK,
          },
        });
      } catch (error) {
        if (error instanceof InboxProviderError)
          throw new ServiceUnavailableException({
            message:
              'O Orion não conseguiu montar o fluxo agora. Tente novamente.',
            code: error.code,
          });
        throw error;
      }
      const parsed = parseAttendanceFlowDraft(result.output, {
        instructions,
        businessMode,
      });
      if (parsed.ok)
        return {
          flow: parsed.draft.flow,
          analysis: parsed.draft.analysis,
          unmappedRules: parsed.draft.unmappedRules,
          textHash: attendanceTextHash(instructions),
          model: result.model,
          remainingToday: Math.max(
            ATTENDANCE_ANALYSIS_DAILY_LIMIT - used - calls,
            0,
          ),
        };
      repair = parsed.reason;
    }
    throw unavailable;
  }

  /** Failed calls do not count: the person got nothing for them. */
  private async usedToday(
    tenantId: string,
    workspaceId: string,
    correlationId: string,
  ): Promise<number> {
    const rows: Array<{ total: number }> = await this.dataSource.query(
      `SELECT COUNT(*)::int AS total
       FROM inbox_provider_usage_ledger
       WHERE tenant_id = $1 AND workspace_id = $2 AND correlation_id = $3
         AND status <> 'failed' AND created_at >= date_trunc('day', now())`,
      [tenantId, workspaceId, correlationId],
    );
    return Number(rows[0]?.total ?? 0);
  }
}

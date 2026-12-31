import { LeadFlowAgentType } from '../../leadflow-agents/enums/leadflow-agent-type.enum';
import {
  registeredOffers,
  scopeCompanyContext,
} from '../../leadflow-agents/catalog/agent-attendance.catalog';
import {
  BadRequestException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import type { RequestContext } from '../../../common/context/request-context.interface';
import { LeadFlowOperationsActionEntity } from '../../leadflow-agents/entities/leadflow-operations-action.entity';
import { LeadFlowAgentService } from '../../leadflow-agents/services/leadflow-agent.service';
import { projectLeadFlowOperationalRules } from '../../leadflow-agents/services/leadflow-operations-runtime-projection';
import { LeadFlowBusinessModeTemplateEntity } from '../../leadflow-settings/entities/leadflow-business-mode-template.entity';
import type { SimulateAgentDecisionDto } from '../dto/simulate-agent-decision.dto';
import {
  atScheduleStep,
  agendaFlowFor,
  attendanceFlowFor,
  businessModeInstructionFor,
  resolveDecisionActions,
  playbookWithAddons,
  selectConversationPlaybook,
} from '../runtime/agent-decision-inputs';
import { customerHistoryPromptContext } from '../runtime/agent-customer-history';
import { isCustomerHistoryEnabled } from '../../leadflow-history/catalog/customer-history-policy.catalog';
import { buildRelationshipProfile } from '../../leadflow-history/relationship-profile';
import { resolveFlowState } from '../../leadflow-agents/catalog/attendance-flow.graph';
import { flowFieldValueText } from '../../leadflow-agents/catalog/attendance-flow.rule';
import { readFormsAddonEnabled } from '../../forms/forms-addon.state';
import { readAppointmentsAddonEnabled } from '../../appointments/appointments-addon.state';
import {
  AgentDecisionPromptBuilder,
  AgentDecisionV1Service,
  BusinessModeActionPlanner,
} from '../runtime/agent-decision-v1.service';
import { agentPromptProfileFrom } from '../runtime/agent-prompt-profile';
import {
  applyScopeOutcome,
  forceScopeHandoff,
  resolveAgentScope,
  type ScopeRedirects,
} from '../runtime/agent-scope';
import { isAgentIntent } from '../../leadflow-agents/catalog/agent-scope.catalog';
import { flowTestIdempotencyKey } from '../flow-test/flow-test.limits';
import {
  applySupportOutcome,
  nextSupportCounters,
  resolveSupportOutcome,
  type SupportOutcome,
} from '../runtime/agent-support';
import { resolveSupportSettings } from '../../leadflow-agents/catalog/agent-support.catalog';
import {
  applyDispositionOutcome,
  farewellLanguageOf,
  dispositionAudit,
  resolveAgentDisposition,
  resolveDispositionCloseMode,
  type DispositionOutcome,
} from '../runtime/agent-disposition';
import {
  applyInboundClassification,
  inboundHoldsBack,
  inboundSuppresses,
  resolveInboundClassification,
  resolveInboundClassifyMode,
  type InboundClassification,
  type InboundClassificationContext,
} from '../runtime/inbound-classification';
import { resolveInboundFilterSettings } from '../../leadflow-agents/catalog/agent-inbound-filter.catalog';
import {
  ConversationPlaybookDecisionError,
  ConversationPlaybookStateService,
  knownFlowFieldsFrom,
  type ConversationPlaybookDecisionErrorDetails,
  type ConversationPlaybookProgress,
} from '../runtime/conversation-playbook-state.service';
import {
  agendaSlotsForPrompt,
  type AgendaSlotsLayer,
} from '../../appointments/agent-appointment-booking';
import { InboxProviderService } from '../runtime/inbox-provider.service';
import {
  applyHandoffMinimum,
  askedByText,
  channelReach,
  handoffFlowFields,
  handoffContactData,
  type HandoffMinimumOutcome,
  resolveHandoffMinimum,
} from '../runtime/agent-handoff-minimum';
import {
  InboxProviderError,
  type AgentDecisionResult,
  type AgentDecisionV1,
} from '../runtime/inbox-runtime.contracts';
import {
  canonicalConversationFacts,
  companyClosureNote,
  decisionRepairInstruction,
  isAppointmentHandoffMode,
  outOfHoursNoticeFor,
} from './inbox-agent-runtime.service';

/** The made-up purchases, read exactly as the live profile reads won cards. */
function simulatedHistory(
  businessMode: string,
  entries: NonNullable<SimulateAgentDecisionDto['history']>,
  companyContext: Record<string, unknown> | null | undefined,
) {
  const cards = entries.map((entry) => {
    const at = new Date(Date.now() - (entry.daysAgo ?? 30) * 86_400_000);
    return {
      status: 'won',
      wonAt: at,
      createdAt: at,
      businessContext: entry.fields,
    };
  });
  const dates = cards.map((card) => card.wonAt.getTime());
  const identity = companyContext?.identity as
    | { timezone?: unknown }
    | undefined;
  return customerHistoryPromptContext(
    buildRelationshipProfile({
      businessMode,
      linkedClient: false,
      conversations: {
        count: 1,
        firstAt: new Date(Math.min(...dates)),
        lastAt: new Date(),
      },
      opportunities: cards,
      appointments: { nextAt: null, lastAttendedAt: null },
    }),
    identity?.timezone,
  );
}

/**
 * Dry run of one agent decision over a made-up conversation.
 *
 * It compiles the same prompt the live runtime would compile for this agent
 * (same helpers, same builder, same validation and repair), calls the model and
 * returns the decision with its action plan. It writes nothing but the
 * provider usage ledger row — no message, conversation, CRM change or handoff —
 * so an operator can test an agent without a real contact. The configuration
 * tested is the agent's current one, published or not.
 */
/** The value a simulated field travelled with; empty when none was sent. */
function simulatedFieldValue(
  values: Record<string, unknown> | undefined,
  key: string,
): string {
  const value = values?.[key];
  return typeof value === 'string' ? value.slice(0, 200) : '';
}

@Injectable()
export class InboxAgentSimulationService {
  constructor(
    @InjectDataSource('agency') private readonly dataSource: DataSource,
    private readonly agents: LeadFlowAgentService,
    private readonly provider: InboxProviderService,
    private readonly promptBuilder: AgentDecisionPromptBuilder,
    private readonly schema: AgentDecisionV1Service,
    private readonly actionPlanner: BusinessModeActionPlanner,
    private readonly playbookState: ConversationPlaybookStateService,
  ) {}

  /**
   * `options.flowTest` marks the calls as a "Testar fluxo" test: the ledger
   * rows get the `flow_test:` key, which the live budget does not count (see
   * `flow-test.limits.ts`). Only server code passes it, never a request.
   */
  async simulate(
    ctx: RequestContext,
    agentId: string,
    dto: SimulateAgentDecisionDto,
    options: { flowTest?: { scope: string } } = {},
  ) {
    const workspaceId = ctx.workspaceId;
    if (!workspaceId)
      throw new BadRequestException('Workspace context is required.');
    if (dto.messages[dto.messages.length - 1]?.from !== 'lead')
      throw new BadRequestException(
        'A última mensagem da simulação precisa ser do lead.',
      );

    const { agent, settings, contract } =
      await this.agents.getSimulationSubject(ctx, agentId);
    const template = settings?.businessModeTemplateId
      ? await this.dataSource
          .getRepository(LeadFlowBusinessModeTemplateEntity)
          .createQueryBuilder('template')
          .where('template.id = :id', { id: settings.businessModeTemplateId })
          .andWhere(
            '(template.tenant_id IS NULL OR template.tenant_id = :tenantId)',
            { tenantId: ctx.tenantId },
          )
          .getOne()
      : null;
    const businessMode = settings?.businessModeKey ?? agent.businessModeKey;
    const configuredProfile = agentPromptProfileFrom({
      snapshot: contract,
      agent,
    });
    const configuredFlow = configuredProfile.attendance?.flow;
    const sentState = configuredFlow
      ? resolveFlowState(configuredFlow, dto.flowState)
      : null;
    // The simulation keeps no conversation: the flow state and the fields
    // already collected travel in the request, as the live runtime reads them
    // from the conversation.
    const previous = sentState
      ? ({
          flow: sentState,
          facts: Object.fromEntries(
            (dto.flowState?.knownFields ?? []).map((key) => [
              key,
              {
                value: simulatedFieldValue(dto.flowState?.knownValues, key),
                evidenceRefs: [],
                confidence: 1,
                requiresConfirmation: false,
                decisionId: 'simulation',
              },
            ]),
          ),
        } as unknown as ConversationPlaybookProgress)
      : null;
    const playbook = await playbookWithAddons(
      selectConversationPlaybook(
        template,
        businessMode,
        agent.type,
        configuredProfile.attendance,
        sentState,
      ),
      () =>
        readFormsAddonEnabled(this.dataSource, {
          tenantId: ctx.tenantId,
          workspaceId,
        }),
    );
    const { flow: attendanceFlow, profile: agentProfile } = attendanceFlowFor(
      configuredProfile,
      playbook,
    );
    const operationalRules = settings
      ? projectLeadFlowOperationalRules(
          await this.dataSource
            .getRepository(LeadFlowOperationsActionEntity)
            .find({
              where: {
                tenantId: ctx.tenantId,
                workspaceId,
                settingsId: settings.id,
                status: 'confirmed',
              },
              order: { confirmedAt: 'ASC' },
              take: 100,
            }),
        )
      : [];
    const channelType = dto.channelType ?? 'whatsapp';
    const reach = channelReach(channelType);
    const canonicalFacts = canonicalConversationFacts({
      conversationTitle: dto.leadName ?? null,
      reach,
    });
    const leadName =
      typeof canonicalFacts.lead_name?.value === 'string'
        ? canonicalFacts.lead_name.value
        : null;
    // No opportunity exists in a simulation, so no stage transition catalog.
    // Read-only: the real agenda of the company, so the test shows what the
    // contact would be offered. Nothing is booked in a simulation.
    let agendaSlots: AgendaSlotsLayer | null = null;
    if (
      settings &&
      resolveDecisionActions(agent.type, false, attendanceFlow, true)
        .appointmentSchedule
    ) {
      try {
        agendaSlots = await agendaSlotsForPrompt(this.dataSource.manager, {
          settingsMetadata: settings.metadata,
          companyContext: settings.companyContextPublished,
          scope: {
            tenantId: ctx.tenantId,
            workspaceId,
            agencyClientId: settings.agencyClientId ?? null,
            companyContextId: settings.companyContextId ?? null,
            scopeKind: settings.companyContextId ? 'company' : 'agency',
          },
        });
      } catch {
        agendaSlots = null;
      }
    }
    const {
      rolePolicy,
      roleAllows,
      allowedActions,
      appointmentRequest,
      appointmentSchedule,
      supportSignals,
    } = resolveDecisionActions(
      agent.type,
      false,
      await agendaFlowFor(attendanceFlow, async () =>
        settings
          ? readAppointmentsAddonEnabled(this.dataSource.manager, {
              tenantId: ctx.tenantId,
              workspaceId,
              agencyClientId: settings.agencyClientId,
              companyContextId: settings.companyContextId,
            })
          : true,
      ),
      agendaSlots !== null,
    );
    const startedAt = Date.now() - dto.messages.length * 60_000;
    const messages = dto.messages.map((message, index) => {
      const id = `sim-${index + 1}`;
      return {
        id,
        evidenceRef: `message:${id}`,
        direction: message.from === 'lead' ? 'inbound' : 'outbound',
        senderType: message.from === 'lead' ? 'contact' : 'agent',
        type: 'text',
        content: message.text,
        occurredAt: new Date(startedAt + index * 60_000).toISOString(),
        providerSequence: null,
        media: [],
      };
    });
    const priorAgentReplies = messages.filter(
      (message) => message.senderType === 'agent',
    ).length;
    const agentScope = configuredProfile.attendance?.scope;
    const scopeRedirected: ScopeRedirects = Object.fromEntries(
      (dto.scopeRedirected ?? [])
        .filter(isAgentIntent)
        .map((intent) => [
          intent,
          { mode: 'handoff_team', at: 'simulation', decisionId: 'simulation' },
        ]),
    );
    // The company's switch applies here too, so a preview never shows what the
    // live agent would not receive.
    const historyEnabled =
      Boolean(dto.history?.length) &&
      settings !== null &&
      isCustomerHistoryEnabled(settings.metadata, businessMode);
    const customerHistory = historyEnabled
      ? simulatedHistory(
          businessMode,
          dto.history ?? [],
          settings?.companyContextPublished,
        )
      : null;
    const ownership = { state: 'ai_active', version: 1 };
    const contact = { id: null, displayName: leadName };
    // Same switch and counter the live runtime reads, so the preview shows the
    // goodbye only when the company would send one.
    const dispositionMode =
      dto.dispositionMode ??
      resolveDispositionCloseMode(process.env.LEADFLOW_DISPOSITION_CLOSE_MODE);
    const outOfScopeStreak = dto.outOfScopeStreak ?? 0;
    const agentContext = scopeCompanyContext(
      settings?.companyContextPublished ?? {},
      agentProfile.attendance,
    );
    const prompt = this.promptBuilder.build({
      businessMode,
      ownership,
      allowedActions,
      workspaceConfig: {
        clientPromptConfig: settings?.clientPromptConfig ?? {},
        businessModeOverrides: settings?.businessModeOverrides ?? {},
      },
      contact,
      opportunity: null,
      messages,
      transcriptions: [],
      images: [],
      businessModeInstruction: businessModeInstructionFor(
        template,
        businessMode,
        playbook,
      ),
      businessModeVersion: template?.version ?? 1,
      firstAgentReply: priorAgentReplies === 0,
      channel: { type: channelType, ...reach },
      appointmentHandoffMode:
        rolePolicy.appointmentHandoff && isAppointmentHandoffMode(template),
      appointmentRequest,
      appointmentSchedule,
      supportSignals,
      agendaSlots: appointmentSchedule ? agendaSlots : null,
      conversationProgress: {
        canonicalFacts,
        scopeRedirects: Object.keys(scopeRedirected),
        ...(supportSignals
          ? {
              support: {
                solutionAttempts: dto.supportState?.solutionAttempts ?? 0,
                noBasisStreak: dto.supportState?.noBasisStreak ?? 0,
              },
            }
          : {}),
      },
      flowState: attendanceFlow ? sentState : null,
      knownFields: knownFlowFieldsFrom(previous, canonicalFacts),
      agent: agentProfile,
      agentProfileVersion: 0,
      farewellOnClose: dispositionMode === 'live' ? { outOfScopeStreak } : null,
      companyContext: agentContext,
      companyContextVersion: settings?.companyContextPublishedVersion ?? 0,
      companyContextHash: settings?.companyContextPublishedHash ?? null,
      operationalRules,
      stageTransitionCatalog: null,
      customerHistory,
      closureNote: companyClosureNote(settings),
    });

    const summary = {
      simulation: true as const,
      sideEffects: 'none' as const,
      agent: {
        id: agent.id,
        name: agent.name,
        type: agent.type,
        status: agent.status,
        configuration: 'current' as const,
      },
      businessMode,
      companyContextVersion: settings?.companyContextPublishedVersion ?? 0,
      allowedActions,
      promptVersion: prompt.promptVersion,
      promptHash: prompt.promptHash,
      layers: prompt.layers,
      budget: prompt.budget,
      ...(dto.history?.length
        ? {
            customerHistory: historyEnabled
              ? { applied: true as const, context: customerHistory }
              : { applied: false as const, reason: 'disabled' as const },
          }
        : {}),
      ...(dto.includePrompt || dto.promptOnly
        ? {
            prompt: {
              systemPolicy: prompt.systemPolicy,
              untrustedData: prompt.untrustedData,
            },
          }
        : {}),
    };
    if (dto.promptOnly) return summary;

    // The simulation has no sender to look up: it is screened as an unknown one.
    const inboundFilterSettings = resolveInboundFilterSettings(
      configuredProfile.attendance?.inboundFilter,
    );
    const inboundContext: InboundClassificationContext = {
      mode:
        dto.inboundMode ??
        resolveInboundClassifyMode(process.env.LEADFLOW_INBOUND_CLASSIFY_MODE),
      enabled: inboundFilterSettings.enabled,
      sensitivity: inboundFilterSettings.sensitivity,
      screening: dto.inboundScreening ?? priorAgentReplies === 0,
      inboundRefs: messages
        .filter((message) => message.direction === 'inbound')
        .map((message) => message.evidenceRef),
      refusalReviewPending: false,
    };

    const allowedEvidenceRefs = messages.map((message) => message.evidenceRef);
    const correlationId = randomUUID();
    const attempts: Array<{
      attempt: number;
      outcome: string;
      reason?: string;
    }> = [];
    let result: AgentDecisionResult | null = null;
    let decision: AgentDecisionV1 | null = null;
    let repairReason: string | null = null;
    let repairDetails: ConversationPlaybookDecisionErrorDetails = {};
    let scopeForced = false;
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        result = await this.provider.decide({
          usage: {
            feature: options.flowTest
              ? 'leadflow.flow_test'
              : 'leadflow.agent_simulation',
            tenantId: ctx.tenantId,
            workspaceId,
            agencyClientId: agent.agencyClientId ?? null,
            companyContextId: agent.companyContextId ?? null,
            logicalId: correlationId,
            executorUserId: ctx.userId,
          },
          tenantId: ctx.tenantId,
          workspaceId,
          correlationId,
          idempotencyKey: options.flowTest
            ? flowTestIdempotencyKey(
                agent.id,
                options.flowTest.scope,
                correlationId,
                attempt > 0,
              )
            : `simulation:${correlationId}:decision${attempt ? ':repair' : ''}`,
          agent: { id: agent.id, versionId: null, snapshot: contract },
          businessMode,
          workspaceConfig: settings?.agentConfig ?? {},
          contact,
          opportunity: null,
          ownership,
          allowedActions,
          allowedEvidenceRefs,
          flow: attendanceFlow
            ? {
                nodeIds: attendanceFlow.nodes.map((node) => node.id),
                branchIds: attendanceFlow.nodes.flatMap((node) =>
                  (node.branches ?? []).map((branch) => branch.id),
                ),
              }
            : null,
          handoffRouteIds: agentProfile.handoffRoutes?.map((route) => route.id),
          appointmentRequest,
          appointmentSchedule,
          supportSignals,
          systemPolicy: repairReason
            ? `${prompt.systemPolicy}\n${decisionRepairInstruction(
                repairReason,
                allowedEvidenceRefs,
                repairDetails,
              )}`
            : prompt.systemPolicy,
          untrustedData: prompt.untrustedData,
          promptVersion: prompt.promptVersion,
          promptHash: prompt.promptHash,
          images: [],
          repairAttempt: attempt === 1,
        });
        try {
          this.schema.assert(result.decision);
          this.schema.assertEvidenceRefs(result.decision, allowedEvidenceRefs);
          this.schema.assertReplyScript(
            result.decision,
            messages
              .filter((message) => message.direction === 'inbound')
              .map((message) => message.content),
          );
          // Same as the live runtime: nothing of a flagged decision is kept.
          if (
            inboundSuppresses(
              resolveInboundClassification(result.decision, inboundContext),
            )
          ) {
            decision = result.decision;
            attempts.push({ attempt, outcome: 'valid' });
            break;
          }
          if (playbook)
            this.playbookState.assertDecision({
              previous,
              playbook,
              decision: result.decision,
              priorAgentReplies,
              canonicalFacts,
            });
          if (attendanceFlow)
            this.playbookState.assertFlowDecision({
              flow: attendanceFlow,
              previous,
              decision: result.decision,
              playbook,
              canonicalFacts,
              offers: registeredOffers(agentContext),
            });
          this.playbookState.assertScopeDecision({
            decision: result.decision,
            outcome: resolveAgentScope({
              agentType: agent.type,
              scope: agentScope,
              intent: result.decision.intent,
              redirected: scopeRedirected,
              followsFlow: Boolean(attendanceFlow),
            }),
          });
          decision = result.decision;
          attempts.push({ attempt, outcome: 'valid' });
          break;
        } catch (error) {
          const reason =
            error instanceof Error && /^[a-z0-9_]{1,80}$/.test(error.message)
              ? error.message
              : 'decision_schema_invalid';
          attempts.push({ attempt, outcome: 'rejected', reason });
          repairReason = reason;
          repairDetails =
            error instanceof ConversationPlaybookDecisionError
              ? error.details
              : {};
          // Same last resort as the live runtime: a person takes over.
          if (
            attempt === 1 &&
            reason === 'decision_scope_violation' &&
            result
          ) {
            decision = forceScopeHandoff(
              result.decision as AgentDecisionV1,
              'scope_violation',
            );
            scopeForced = true;
            attempts.push({ attempt, outcome: 'forced_handoff', reason });
          }
        }
      }
    } catch (error) {
      if (error instanceof InboxProviderError)
        throw new ServiceUnavailableException({
          message: 'O provedor de IA recusou a simulação.',
          code: error.code,
        });
      throw error;
    }

    const inboundOutcome: InboundClassification =
      decision && !scopeForced
        ? resolveInboundClassification(decision, inboundContext)
        : { kind: 'none', inboundKind: null, reason: 'not_screening' };
    const inboundKind = decision?.inbound_kind ?? null;
    const inboundModelReply = decision?.reply ?? null;
    if (decision)
      decision = applyInboundClassification(decision, inboundOutcome);
    const modelReply = decision?.reply ?? null;
    const scopeOutcome = resolveAgentScope({
      agentType: agent.type,
      scope: agentScope,
      intent: decision?.intent,
      redirected: scopeRedirected,
      followsFlow: Boolean(attendanceFlow),
    });
    if (decision && !scopeForced)
      decision = applyScopeOutcome(
        decision,
        scopeOutcome,
        attendanceFlow && sentState
          ? { node_id: sentState.nodeId, transition: 'stay', branch_id: null }
          : null,
      );
    // The same rules the live runtime applies (§8A.3), under the company-wide
    // mode unless the request previews another one. The simulation keeps no
    // conversation, so it only reports what would be closed, never closes.
    const lastLead = [...messages]
      .reverse()
      .find((message) => message.direction === 'inbound');
    const lastAgent = [...messages]
      .reverse()
      .find((message) => message.direction === 'outbound');
    const dispositionOutcome: DispositionOutcome = !decision
      ? { kind: 'none', disposition: null, reason: 'unclassified' }
      : scopeOutcome.kind === 'in_scope' && !scopeForced
        ? resolveAgentDisposition(decision, {
            mode: dispositionMode,
            sells: roleAllows.has('close'),
            latestInboundRef: lastLead?.evidenceRef ?? null,
            latestInboundText: lastLead?.content ?? '',
            previousOutboundAsked: lastAgent?.content.includes('?') ?? false,
            outOfScopeStreak,
            refusalReviewPending: false,
          })
        : {
            kind: 'none',
            disposition: decision.disposition ?? null,
            reason: 'scope',
          };
    const dispositionModelReply = decision?.reply ?? null;
    if (decision)
      decision = applyDispositionOutcome(
        decision,
        dispositionOutcome,
        dispositionMode === 'live'
          ? { language: farewellLanguageOf(agentProfile) }
          : undefined,
      );
    // Support only (AG9): the same closed list of transfers and ceilings the
    // live runtime applies. The simulation counts the replies it was given.
    const supportCounters = {
      solutionAttempts: dto.supportState?.solutionAttempts ?? 0,
      noBasisStreak: dto.supportState?.noBasisStreak ?? 0,
    };
    const supportOutcome: SupportOutcome =
      decision &&
      supportSignals &&
      scopeOutcome.kind === 'in_scope' &&
      !scopeForced &&
      !inboundSuppresses(inboundOutcome)
        ? resolveSupportOutcome(decision, {
            isSupport: true,
            sensitiveTopics: resolveSupportSettings(
              configuredProfile.attendance,
            ).sensitiveTopics,
            counters: supportCounters,
            agentReplies: priorAgentReplies,
            agentRepliesToday: null,
            contactTexts: messages
              .filter((message) => message.direction === 'inbound')
              .map((message) => message.content),
            disposition: dispositionOutcome,
          })
        : { kind: 'none', reason: 'not_support' };
    const supportModelReply = decision?.reply ?? null;
    if (decision)
      decision = applySupportOutcome(
        decision,
        supportOutcome,
        farewellLanguageOf(agentProfile),
      );
    // D11, as the live runtime: the channel of the simulated contact says
    // whether the phone is known, and the server's question in the last reply
    // is what says the transfer is waiting.
    const asked = askedByText(
      lastAgent?.content ?? '',
      (attendanceFlow?.nodes ?? []).flatMap((node) => node.collects ?? []),
    );
    const handoffOutcome: HandoffMinimumOutcome =
      !decision || inboundSuppresses(inboundOutcome)
        ? { kind: 'none' }
        : resolveHandoffMinimum(decision, {
            data: handoffContactData({
              channelType,
              names: [dto.leadName, dto.flowState?.knownValues?.lead_name],
              contacts: [],
              inboundTexts: [],
              facts: decision.extracted_facts
                .filter((fact) => fact.evidence_refs.length > 0)
                .map((fact) => ({ key: fact.field_key, value: fact.value })),
            }),
            pending: asked
              ? {
                  missing: asked,
                  reason: null,
                  routeId: null,
                  inboundRef: null,
                  ownershipVersion: ownership.version,
                }
              : null,
            inboundRef: lastLead?.evidenceRef ?? null,
            ownershipVersion: ownership.version,
            disposition: dispositionOutcome,
            ...(attendanceFlow && agent.type === LeadFlowAgentType.Reception
              ? {
                  required: handoffFlowFields({
                    flow: attendanceFlow,
                    state: sentState,
                    known: knownFlowFieldsFrom(previous, canonicalFacts),
                    facts: decision.extracted_facts,
                  }),
                }
              : {}),
          });
    if (decision)
      decision = applyHandoffMinimum(
        decision,
        handoffOutcome,
        farewellLanguageOf(agentProfile),
      );
    // As the live runtime: a transfer outside the company's hours says so.
    if (decision?.handoff && decision.reply) {
      const hoursNotice = outOfHoursNoticeFor(
        settings,
        farewellLanguageOf(agentProfile),
      );
      if (hoursNotice)
        decision = {
          ...decision,
          reply: `${decision.reply}\n\n${hoursNotice}`,
        };
    }
    const actionPlan =
      decision && !inboundSuppresses(inboundOutcome)
        ? await this.actionPlanner.plan({
            tenantId: ctx.tenantId,
            workspaceId,
            businessMode,
            opportunity: null,
            decision,
            playbook,
            transitionCatalog: null,
            opportunityWillBeEnsured: !inboundHoldsBack(inboundOutcome),
            allowedServices: registeredOffers(agentContext),
            allowedDecisionActions: roleAllows,
            appointmentRequestAvailable:
              appointmentRequest &&
              atScheduleStep(
                attendanceFlow,
                sentState?.nodeId,
                decision.flow?.node_id,
              ),
            scheduleAppointmentAvailable:
              appointmentSchedule &&
              atScheduleStep(
                attendanceFlow,
                sentState?.nodeId,
                decision.flow?.node_id,
              ),
            offeredSlotIds: new Set(
              (agendaSlots?.slots ?? []).map((slot) => slot.id),
            ),
            allowedCloseReasons: rolePolicy.closeReasons
              ? new Set<string>(rolePolicy.closeReasons)
              : undefined,
          })
        : [];

    // Where the conversation would stand after this reply, for the next turn.
    const nextProgress =
      decision &&
      attendanceFlow &&
      playbook &&
      !inboundSuppresses(inboundOutcome) &&
      !inboundHoldsBack(inboundOutcome)
        ? this.playbookState.apply({
            previous,
            playbook,
            decision,
            decisionId: 'simulation',
            conversionKey: 'simulation',
            contactId: null,
            opportunityId: null,
            canonicalFacts,
            flow: attendanceFlow,
          })
        : null;

    return {
      ...summary,
      ...(attendanceFlow
        ? {
            flow: {
              state: nextProgress?.flow
                ? {
                    ...nextProgress.flow,
                    knownFields: Object.entries(nextProgress.facts)
                      .filter(([, fact]) => !fact.requiresConfirmation)
                      .map(([key]) => key),
                    knownValues: Object.fromEntries(
                      Object.entries(nextProgress.facts)
                        .filter(([, fact]) => !fact.requiresConfirmation)
                        .flatMap(([key, fact]) => {
                          const value = flowFieldValueText(fact.value);
                          return value === null ? [] : [[key, value]];
                        }),
                    ),
                  }
                : null,
            },
          }
        : {}),
      scope: {
        intent: decision?.intent ?? null,
        outcome: scopeForced ? 'forced_handoff' : scopeOutcome.kind,
        ...(scopeOutcome.kind === 'redirect'
          ? { mode: scopeOutcome.plan.mode }
          : {}),
        // The reply the model wrote, when the server replaced it.
        ...(decision && modelReply !== decision.reply ? { modelReply } : {}),
        // Send this back as `scopeRedirected` to continue the conversation.
        redirected:
          // A held transfer (D11) has not happened yet, as in the runtime.
          scopeOutcome.kind === 'in_scope' || handoffOutcome.kind === 'hold'
            ? Object.keys(scopeRedirected)
            : [
                ...new Set([
                  ...Object.keys(scopeRedirected),
                  scopeOutcome.intent,
                ]),
              ],
      },
      inboundClassification: {
        value: inboundKind,
        mode: inboundContext.mode,
        outcome: inboundOutcome.kind,
        ...(inboundOutcome.kind === 'none'
          ? { ignored: inboundOutcome.reason }
          : {}),
        // In shadow nothing is applied; the verdict is only recorded.
        ...(inboundOutcome.kind === 'flag' || inboundOutcome.kind === 'unclear'
          ? { applied: inboundOutcome.live }
          : {}),
        // The reply the model wrote, when the server dropped it.
        ...(decision && inboundModelReply !== modelReply
          ? { modelReply: inboundModelReply }
          : {}),
        // Send this back as `inboundScreening` to continue the conversation.
        screeningOpen:
          inboundContext.screening &&
          (inboundOutcome.kind === 'unclear' ||
            (inboundOutcome.kind === 'none' &&
              inboundOutcome.reason !== 'low_confidence')),
      },
      disposition: {
        value: decision?.disposition ?? null,
        mode: dispositionMode,
        outcome: dispositionOutcome.kind,
        ...(dispositionOutcome.kind === 'none'
          ? { ignored: dispositionOutcome.reason }
          : {}),
        ...(dispositionOutcome.kind === 'close'
          ? {
              closure: dispositionOutcome.closure,
              lossReason: dispositionOutcome.lossReason,
              // In shadow nothing would be closed; the close is only recorded.
              wouldClose: dispositionOutcome.live,
            }
          : {}),
        audit: decision ? dispositionAudit(decision, dispositionOutcome) : null,
        // The reply the model wrote, when the server dropped it.
        ...(decision && dispositionModelReply !== decision.reply
          ? { modelReply: dispositionModelReply }
          : {}),
        // Send this back as `outOfScopeStreak` to continue the conversation.
        outOfScopeStreak:
          dispositionOutcome.kind !== 'none' &&
          dispositionOutcome.kind !== 'acknowledgement' &&
          dispositionOutcome.disposition === 'out_of_scope_topic'
            ? outOfScopeStreak + 1
            : 0,
      },
      ...(supportSignals
        ? {
            support: {
              turn: decision?.support?.turn ?? null,
              sensitiveTopic: decision?.support?.sensitive_topic ?? null,
              outcome: supportOutcome.kind,
              ...(supportOutcome.kind === 'none'
                ? { ignored: supportOutcome.reason }
                : {}),
              ...(supportOutcome.kind === 'handoff'
                ? {
                    cause: supportOutcome.cause,
                    handoffReason: supportOutcome.handoffReason,
                  }
                : {}),
              // The reply the model wrote, when the server replaced it.
              ...(decision && supportModelReply !== decision.reply
                ? { modelReply: supportModelReply }
                : {}),
              // Send this back as `supportState` to continue the conversation.
              state:
                decision && scopeOutcome.kind === 'in_scope' && !scopeForced
                  ? nextSupportCounters(
                      supportCounters,
                      decision,
                      supportOutcome,
                    )
                  : supportCounters,
            },
          }
        : {}),
      provider: result?.provider ?? null,
      model: result?.model ?? null,
      usage: result?.usage ?? null,
      latencyMs: result?.latencyMs ?? null,
      attempts,
      decision,
      // Unvalidated output is returned only when both attempts were rejected,
      // so the operator can see what the model tried to do.
      rejectedDecision: decision ? null : (result?.decision ?? null),
      actionPlan,
    };
  }
}

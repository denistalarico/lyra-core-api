import { closeConversationRecord } from './close-conversation-record';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { createHash, randomUUID } from 'crypto';
import { Readable } from 'stream';
import { DataSource, EntityManager, IsNull, Not } from 'typeorm';
import { FilesService } from '../../../common/files/files.service';
import { agentServesCompany } from '../inbox-company-scope';
import type { RequestContext } from '../../../common/context/request-context.interface';
import { AgencyWorkspaceUserEntity } from '../../agency/entities/agency-settings.entities';
import { CrmOpportunityEntity } from '../../crm/entities/crm-opportunity.entity';
import { CrmOpportunityCommandService } from '../../crm/services/crm-opportunity-command.service';
import {
  readOpportunityFollowUp,
  releaseConversationOpportunityFollowUp,
  stopConversationOpportunityFollowUp,
  writeOpportunityFollowUp,
} from '../../crm/services/crm-opportunity-follow-up';
import {
  clearLeadFlowOutreachStopped,
  readLeadFlowOutreachStopped,
  recordLeadFlowOutreachStopped,
  resolveLeadFlowOutreachStop,
  resolveLeadFlowRefusalReview,
  type LeadFlowOutreachStoppedState,
  type LeadFlowRefusalReview,
} from './leadflow-outreach-stop';
import {
  previousLeadFlowCycleContext,
  readLeadFlowCycle,
} from './leadflow-service-cycle';
import { ContactRelationshipProfileService } from '../../leadflow-history/contact-relationship-profile.service';
import { loadCustomerHistory } from '../runtime/agent-customer-history';
import { hasProtectedLeadCommitment } from '../../crm/services/crm-lead-commitment';
import {
  isExplicitLeadFlowCommercialRefusal,
  LEADFLOW_COMMERCIAL_REFUSAL_REASON,
} from './leadflow-contact-opt-out';
import {
  CrmAiStageTransitionCatalog,
  CrmStageTransitionPolicyService,
} from '../../crm/services/crm-stage-transition-policy.service';
import { LeadFlowAgentEntity } from '../../leadflow-agents/entities/leadflow-agent.entity';
import { LeadFlowAgentChannelBindingEntity } from '../../leadflow-agents/entities/leadflow-agent-channel-binding.entity';
import { LeadFlowAgentType } from '../../leadflow-agents/enums/leadflow-agent-type.enum';
import { LeadFlowAgentVersionEntity } from '../../leadflow-agents/entities/leadflow-agent-version.entity';
import { LeadFlowOperationsActionEntity } from '../../leadflow-agents/entities/leadflow-operations-action.entity';
import {
  RoomAgentOperationalStatus,
  RoomOperationalSource,
} from '../../leadflow-agents/enums/room-operational.enums';
import { OperationsRoomStateService } from '../../leadflow-agents/services/operations-room-state.service';
import { projectLeadFlowOperationalRules } from '../../leadflow-agents/services/leadflow-operations-runtime-projection';
import { LeadFlowClientSettingsEntity } from '../../leadflow-settings/entities/leadflow-client-settings.entity';
import { LeadFlowBusinessModeTemplateEntity } from '../../leadflow-settings/entities/leadflow-business-mode-template.entity';
import { LeadFlowSettingsContextType } from '../../leadflow-settings/enums/leadflow-settings-context-type.enum';
import {
  atScheduleStep,
  agendaFlowFor,
  attendanceFlowFor,
  businessModeInstructionFor,
  resolveDecisionActions,
  playbookWithAddons,
  selectConversationPlaybook,
} from '../runtime/agent-decision-inputs';
import { resolveFlowState } from '../../leadflow-agents/catalog/attendance-flow.graph';
import { createAgentAppointmentRequest } from '../../appointments/agent-appointment-request';
import { readAppointmentsAddonEnabled } from '../../appointments/appointments-addon.state';
import {
  agendaSlotsForPrompt,
  scopeOfConversation,
  type AgendaSlotsLayer,
} from '../../appointments/agent-appointment-booking';
import { readFormsAddonEnabled } from '../../forms/forms-addon.state';
import {
  registeredOffers,
  scopeCompanyContext,
} from '../../leadflow-agents/catalog/agent-attendance.catalog';
import { agentPromptProfileFrom } from '../runtime/agent-prompt-profile';
import {
  applyDispositionOutcome,
  dispositionAudit,
  dispositionLossNote,
  dispositionStopsOutreach,
  farewellLanguageOf,
  outOfScopeStreakBefore,
  readDispositionState,
  recordDispositionState,
  resolveAgentDisposition,
  resolveDispositionCloseMode,
  resolveFarewell,
  type DispositionLossReason,
  type DispositionOutcome,
} from '../runtime/agent-disposition';
import { cancelPendingInboxBatches } from './inbox-debounce';
import {
  applyInboundClassification,
  inboundClassificationAudit,
  inboundHoldsBack,
  inboundSuppresses,
  resolveInboundClassification,
  resolveInboundClassifyMode,
  type InboundClassification,
  type InboundClassificationContext,
} from '../runtime/inbound-classification';
import { resolveInboundFilterSettings } from '../../leadflow-agents/catalog/agent-inbound-filter.catalog';
import { LEADFLOW_SOLICITATION_CATALOG_VERSION } from './inbound-solicitation.catalog';
import {
  closeInboundScreening,
  isInboundScreeningOpen,
  readInboundFilter,
  recordInboundFlag,
  recordInboundUnclear,
} from './inbound-solicitation.state';
import {
  applyScopeOutcome,
  forceScopeHandoff,
  readScopeRedirects,
  recordScopeRedirect,
  resolveAgentScope,
  type ScopeOutcome,
} from '../runtime/agent-scope';
import {
  applySupportOutcome,
  readSupportState,
  recordSupportState,
  resolveSupportOutcome,
  supportAudit,
  supportCountersBefore,
  type SupportOutcome,
} from '../runtime/agent-support';
import { resolveSupportSettings } from '../../leadflow-agents/catalog/agent-support.catalog';
import { InboxAgentDecisionEntity } from '../entities/inbox-agent-decision.entity';
import type { InboxAgentDecisionReviewOutcome } from '../entities/inbox-agent-decision.entity';
import { InboxChannelEntity } from '../entities/inbox-channel.entity';
import { InboxConversationEntity } from '../entities/inbox-conversation.entity';
import { InboxConversationEventEntity } from '../entities/inbox-conversation-event.entity';
import { recordQualificationTransition } from './qualification-transition.recorder';
import { InboxMediaAssetEntity } from '../entities/inbox-media-asset.entity';
import { InboxMediaDerivativeEntity } from '../entities/inbox-media-derivative.entity';
import { InboxMessageEntity } from '../entities/inbox-message.entity';
import { InboxProcessingBatchEntity } from '../entities/inbox-processing-batch.entity';
import { InboxDomainOutboxEntity } from '../entities/inbox-domain-outbox.entity';
import { InboxGovernedActionEntity } from '../entities/inbox-governed-action.entity';
import {
  AgentDecisionPromptBuilder,
  AgentDecisionV1Service,
  BusinessModeActionPlanner,
} from '../runtime/agent-decision-v1.service';
import {
  INBOX_DOCUMENT_PROCESSOR_VERSION,
  InboxProviderService,
} from '../runtime/inbox-provider.service';
import { InboxRuntimeConfigService } from '../runtime/inbox-runtime-config.service';
import {
  AgentDecisionV1,
  AgentDecisionResult,
  InboxProviderError,
} from '../runtime/inbox-runtime.contracts';
import { resolveRoutedCrmTarget } from '../runtime/inbox-crm-target-resolver';
import {
  InboxGovernedActionType,
  InboxGovernedAutonomyPolicyService,
  INBOX_AUTONOMY_POLICY_VERSION,
} from '../runtime/inbox-governed-autonomy-policy.service';
import { InboxPilotOutboundPolicyService } from '../channels/whatsapp/services/inbox-pilot-outbound-policy.service';
import { ConversationOwnershipService } from './conversation-ownership.service';
import {
  type CanonicalConversationFact,
  ConversationPlaybookDecisionError,
  type ConversationPlaybookDecisionErrorDetails,
  ConversationPlaybookStateService,
  knownFlowFieldsFrom,
  PLAYBOOK_PROGRESS_METADATA_KEY,
} from '../runtime/conversation-playbook-state.service';
import {
  applyHandoffMinimum,
  channelReach,
  handoffFlowFields,
  handoffContactData,
  type HandoffMinimumOutcome,
  personName,
  readHandoffMinimum,
  recordHandoffMinimum,
  resolveHandoffMinimum,
} from '../runtime/agent-handoff-minimum';
import { companyClosuresOf } from '../../appointments/company-closures';
import { closureNote, outOfHoursNotice } from '../runtime/agent-handoff-hours';

export type AgentDecisionProposal = AgentDecisionV1;

export function canonicalConversationFacts(input: {
  conversationTitle?: string | null;
  opportunityContactName?: string | null;
  /** Ways to reach the contact the channel or their record already gives. */
  reach?: { phone: boolean; email: boolean };
}): Record<string, CanonicalConversationFact> {
  const candidate = personName(
    input.opportunityContactName ?? input.conversationTitle,
  );
  // A marker, not the number: the model only needs to know it is there.
  const known = {
    value: 'já registrado neste atendimento',
    evidenceRefs: ['channel:identity'],
    confidence: 1,
  };
  return {
    ...(candidate
      ? {
          lead_name: {
            value: candidate.slice(0, 160),
            evidenceRefs: ['channel:profile_name'],
            confidence: 1,
          },
        }
      : {}),
    ...(input.reach?.phone ? { phone: known } : {}),
    ...(input.reach?.email ? { email: known } : {}),
  };
}

export function resolveDecisionReviewOutcome(
  actionPlan: Array<Record<string, unknown>>,
  approvalKind: 'analysis' | 'actions',
  actionKeys: string[],
): InboxAgentDecisionReviewOutcome {
  if (approvalKind === 'analysis') return 'analysis_approved';
  const allowedCount = actionPlan.filter(
    (item) => item.allowed === true,
  ).length;
  return actionKeys.length < allowedCount
    ? 'actions_partially_approved'
    : 'actions_applied';
}

export function sameReviewActionKeys(
  left: string[] | null | undefined,
  right: string[],
) {
  const normalizedLeft = [...new Set(left ?? [])].sort();
  const normalizedRight = [...new Set(right)].sort();
  return (
    normalizedLeft.length === normalizedRight.length &&
    normalizedLeft.every((key, index) => key === normalizedRight[index])
  );
}

export function decisionRepairInstruction(
  reason: string,
  allowedEvidenceRefs: string[],
  playbookDetails: ConversationPlaybookDecisionErrorDetails = {},
) {
  const refs = [...new Set(allowedEvidenceRefs)].sort();
  const instruction = [
    `REPAIR_ERROR: ${reason}`,
    `ALLOWED_EVIDENCE_REFS: ${JSON.stringify(refs)}`,
    'Corrija a decisão estruturada inteira e devolva somente JSON válido. Em evidence_refs/evidenceRefs, use exclusivamente valores de ALLOWED_EVIDENCE_REFS.',
  ];

  switch (reason) {
    case 'decision_playbook_too_many_questions':
      instruction.push(
        `REPAIR_RULE: reply deve conter no máximo ${playbookDetails.maxQuestions ?? 2} perguntas. Una ou remova as perguntas excedentes.`,
      );
      break;
    case 'decision_playbook_phase_invalid':
      instruction.push(
        `REPAIR_RULE: proposed_phase deve ser null ou um valor de ALLOWED_PHASES: ${JSON.stringify(playbookDetails.allowedPhases ?? [])}.`,
      );
      break;
    case 'decision_playbook_cta_invalid':
      instruction.push(
        `REPAIR_RULE: recommended_cta deve ser null ou usar uma chave de ALLOWED_CTAS: ${JSON.stringify(playbookDetails.allowedCtas ?? [])}.`,
      );
      break;
    case 'decision_playbook_cta_context_missing':
      instruction.push(
        `REPAIR_RULE: não apresente nem aceite CTA enquanto faltar contexto obrigatório. MISSING_CONTEXT_FIELDS: ${JSON.stringify(playbookDetails.missingContextFields ?? [])}. REQUIRED_CONTEXT_FIELDS: ${JSON.stringify(playbookDetails.requiredContextFields ?? [])}.`,
        'Se as mensagens atuais comprovarem um campo ausente, registre-o em extracted_facts com evidence_refs válidas, confidence >= 0.65 e requires_confirmation=false. Caso contrário, use recommended_cta=null (ou status=pending) e pergunte apenas pelo próximo campo ausente.',
      );
      if (
        playbookDetails.priorAgentReplies !== undefined &&
        playbookDetails.maxAgentRepliesWithoutCta != null &&
        playbookDetails.priorAgentReplies >=
          playbookDetails.maxAgentRepliesWithoutCta
      ) {
        instruction.push(
          `REPAIR_RULE: ao registrar todos os campos ausentes comprovados, inclua também recommended_cta na mesma decisão porque o limite de respostas já foi atingido (${playbookDetails.priorAgentReplies}/${playbookDetails.maxAgentRepliesWithoutCta}). Use uma chave de ALLOWED_CTAS: ${JSON.stringify(playbookDetails.allowedCtas ?? [])}.`,
        );
      }
      break;
    case 'decision_playbook_cta_required':
      instruction.push(
        `REPAIR_RULE: o contexto já está pronto e o limite de respostas foi atingido (${playbookDetails.priorAgentReplies ?? 0}/${playbookDetails.maxAgentRepliesWithoutCta ?? 0}). Inclua recommended_cta com status diferente de pending e uma chave de ALLOWED_CTAS: ${JSON.stringify(playbookDetails.allowedCtas ?? [])}.`,
      );
      break;
    case 'decision_flow_invalid_node':
      instruction.push(
        `REPAIR_RULE: flow.node_id deve ser uma das etapas permitidas a partir de ${JSON.stringify(playbookDetails.currentNodeId ?? 'início do fluxo')}: ${JSON.stringify(playbookDetails.allowedNodeIds ?? [])}, na transição escolhida. Use um movimento da lista "Movimentos permitidos" e conduza a reply para essa etapa.`,
      );
      break;
    case 'decision_flow_invalid_transition':
      instruction.push(
        `REPAIR_RULE: flow.transition deve ser uma de ${JSON.stringify(playbookDetails.allowedTransitions ?? [])}. handoff=true só com transition "handoff", e transition "handoff" exige handoff=true com handoff_reason.`,
      );
      break;
    case 'decision_flow_invalid_branch':
      instruction.push(
        `REPAIR_RULE: com transition "branch", flow.branch_id deve ser um de ${JSON.stringify(playbookDetails.allowedBranchIds ?? [])} e flow.node_id o destino desse ramo.`,
      );
      break;
    case 'decision_flow_stuck':
      instruction.push(
        `REPAIR_RULE: a etapa atual já teve ${playbookDetails.turnsInNode ?? 0} respostas (limite ${playbookDetails.maxTurnsInNode ?? 4}) sem avançar. Não fique nela: avance se o contato já deu o que ela pede, ou chame uma pessoa (handoff=true, handoff_reason="flow_stuck", flow.transition "handoff").`,
      );
      break;
    case 'decision_flow_offer_invalid':
      instruction.push(
        `REPAIR_RULE: o campo ${JSON.stringify(playbookDetails.offerField ?? '')} só aceita um item do cadastro, escrito como na lista ALLOWED_OFFERS: ${JSON.stringify(playbookDetails.allowedOffers ?? [])}. Se o contato pediu algo fora da lista (ou a lista está vazia), não registre o campo (value=null), diga com educação que não tem essa opção e mostre as da lista; sem lista, chame uma pessoa (handoff=true, flow.transition "handoff"). Nunca prometa disponibilidade.`,
      );
      break;
    case 'decision_reply_foreign_script':
      instruction.push(
        'REPAIR_RULE: a reply trouxe caracteres de outro alfabeto que o contato não usou. Reescreva a reply inteira somente no idioma da conversa, com o alfabeto latino.',
      );
      break;
    case 'decision_scope_violation':
      instruction.push(
        `REPAIR_RULE: o assunto desta mensagem (intent="${playbookDetails.scopeIntent ?? ''}") não é do seu papel e precisa de uma pessoa. Devolva handoff=true com handoff_reason=${JSON.stringify(playbookDetails.scopeHandoffReason ?? 'scope_violation')}, sem recommended_cta, etapa, serviço nem follow-ups, e uma reply que apenas avise que uma pessoa da equipe continuará neste mesmo canal, sem tratar do assunto. Com fluxo, use flow.transition "handoff".`,
      );
      break;
    default:
      instruction.push(
        'REPAIR_RULE: preserve somente campos válidos do schema e remova qualquer valor que não possa ser sustentado pelas evidências permitidas.',
      );
  }

  return instruction.join('\n');
}

export function orderContextMessages(messages: InboxMessageEntity[]) {
  return [...messages].sort((left, right) => {
    const time = left.occurredAt.getTime() - right.occurredAt.getTime();
    if (time !== 0) return time;
    const leftSequence =
      left.providerSequence === null ? null : BigInt(left.providerSequence);
    const rightSequence =
      right.providerSequence === null ? null : BigInt(right.providerSequence);
    if (
      leftSequence !== null &&
      rightSequence !== null &&
      leftSequence !== rightSequence
    ) {
      return leftSequence < rightSequence ? -1 : 1;
    }
    if (leftSequence !== null && rightSequence === null) return -1;
    if (leftSequence === null && rightSequence !== null) return 1;
    return left.id.localeCompare(right.id);
  });
}

type DispositionApplied = {
  closure: 'lost' | 'resolved';
  lossReason: string;
  opportunityMarked: boolean;
};

/** What closing by disposition would do, decided with the same guards in both modes. */
type DispositionClosure =
  | { closure: 'resolved'; lossReason: DispositionLossReason }
  | {
      closure: 'lost';
      lossReason: DispositionLossReason;
      message: InboxMessageEntity;
    };

/** Ends the conversation: no more AI, and a new message opens a fresh cycle. */
export function projectConversationEvidence(
  messages: InboxMessageEntity[],
  media: InboxMediaAssetEntity[],
  derivatives: InboxMediaDerivativeEntity[],
) {
  const mediaById = new Map(media.map((asset) => [asset.id, asset]));
  const transcriptions = derivatives
    .filter(
      (item) => item.kind === 'transcription' && item.status === 'available',
    )
    .flatMap((item) => {
      const asset = mediaById.get(item.mediaAssetId);
      if (!asset) return [];
      return [
        {
          assetId: item.mediaAssetId,
          messageId: asset.messageId,
          messageEvidenceRef: `message:${asset.messageId}`,
          evidenceRef: `transcription:${item.mediaAssetId}`,
          kind: 'transcription',
          outcome: item.outcome,
          text: item.content?.slice(0, 4_000) ?? '',
          language: item.language,
        },
      ];
    });
  const transcriptionByAssetId = new Map(
    transcriptions.map((item) => [item.assetId, item]),
  );
  const assetsByMessageId = new Map<string, InboxMediaAssetEntity[]>();
  for (const asset of media) {
    const current = assetsByMessageId.get(asset.messageId) ?? [];
    current.push(asset);
    assetsByMessageId.set(asset.messageId, current);
  }

  return {
    messages: messages.map((message) => ({
      id: message.id,
      evidenceRef: `message:${message.id}`,
      direction: message.direction,
      senderType: message.senderType,
      type: message.messageType,
      content: message.content.slice(0, 2_000),
      occurredAt: message.occurredAt.toISOString(),
      providerSequence: message.providerSequence,
      media: (assetsByMessageId.get(message.id) ?? []).map((asset) => ({
        assetId: asset.id,
        kind: asset.kind,
        status: asset.status,
        transcription: transcriptionByAssetId.get(asset.id) ?? null,
      })),
    })),
    transcriptions,
  };
}

export function isAppointmentHandoffMode(
  template: LeadFlowBusinessModeTemplateEntity | null,
) {
  if (!template) return false;
  const recommendsAppointments = template.recommendedApps.some(
    (item) => item.key === 'appointments' && item.recommended !== false,
  );
  if (recommendsAppointments) return true;
  return /agend|reuni|diagn[oó]stic|or[cç]amento/i.test(
    JSON.stringify(template.conversionGoals),
  );
}

/** Attribution of a paid reading of one file the lead sent. */
function mediaUsage(
  asset: InboxMediaAssetEntity,
  client: Pick<InboxConversationEntity, 'agencyClientId' | 'companyContextId'>,
) {
  return {
    tenantId: asset.tenantId,
    workspaceId: asset.workspaceId,
    agencyClientId: client.agencyClientId ?? null,
    companyContextId: client.companyContextId ?? null,
    logicalId: asset.id,
  };
}

@Injectable()
export class InboxAgentRuntimeService {
  private readonly logger = new Logger(InboxAgentRuntimeService.name);

  constructor(
    @InjectDataSource('agency') private readonly dataSource: DataSource,
    private readonly files: FilesService,
    private readonly provider: InboxProviderService,
    private readonly config: InboxRuntimeConfigService,
    private readonly promptBuilder: AgentDecisionPromptBuilder,
    private readonly schema: AgentDecisionV1Service,
    private readonly actionPlanner: BusinessModeActionPlanner,
    @Optional()
    private readonly operationsRoomState?: OperationsRoomStateService,
    @Optional()
    private readonly autonomyPolicy?: InboxGovernedAutonomyPolicyService,
    @Optional()
    private readonly pilotOutboundPolicy?: InboxPilotOutboundPolicyService,
    @Optional()
    private readonly playbookState?: ConversationPlaybookStateService,
    @Optional()
    private readonly opportunityCommands?: CrmOpportunityCommandService,
    @Optional()
    private readonly transitionPolicies?: CrmStageTransitionPolicyService,
    @Optional()
    private readonly ownership?: ConversationOwnershipService,
    @Optional()
    private readonly customerHistory?: ContactRelationshipProfileService,
  ) {}

  async claimAndProcess(workerId: string) {
    const batchId = await this.dataSource.transaction(async (manager) => {
      const rows = (await manager.query(
        `SELECT id FROM inbox_processing_batches
         WHERE attempt_count < 3 AND (
           (status = 'pending' AND due_at <= now())
           OR (status = 'processing' AND claimed_at < now() - interval '2 minutes')
         )
         ORDER BY due_at, id FOR UPDATE SKIP LOCKED LIMIT 1`,
      )) as unknown as Array<{ id: string }>;
      if (!rows[0]) return null;
      await manager
        .getRepository(InboxProcessingBatchEntity)
        .update(rows[0].id, {
          status: 'processing',
          claimedAt: new Date(),
          claimedBy: workerId,
          attemptCount: () => 'attempt_count + 1',
        });
      return rows[0].id;
    });
    if (!batchId) return null;
    return this.processBatch(batchId);
  }

  async triggerManual(ctx: RequestContext, conversationId: string) {
    if (!ctx.workspaceId || !ctx.userId) {
      throw new NotFoundException('Processing batch not found.');
    }
    const batchId = await this.dataSource.transaction(async (manager) => {
      const rows = await manager.query<Array<{ id: string }>>(
        `SELECT batch.id
           FROM inbox_processing_batches batch
           JOIN inbox_conversations conversation
             ON conversation.id = batch.conversation_id
            AND conversation.tenant_id = batch.tenant_id
            AND conversation.workspace_id = batch.workspace_id
          WHERE batch.tenant_id = $1 AND batch.workspace_id = $2
            AND batch.conversation_id = $3 AND batch.status = 'pending'
            AND batch.due_at <= now() AND batch.attempt_count < 3
            AND conversation.ownership_state = 'ai_active'
            AND conversation.ai_enabled = true
          ORDER BY batch.due_at, batch.id
          FOR UPDATE OF batch SKIP LOCKED LIMIT 1`,
        [ctx.tenantId, ctx.workspaceId, conversationId],
      );
      if (!rows[0]) return null;
      await manager
        .getRepository(InboxProcessingBatchEntity)
        .update(rows[0].id, {
          status: 'processing',
          claimedAt: new Date(),
          claimedBy: `manual:${ctx.userId}`,
          attemptCount: () => 'attempt_count + 1',
        });
      return rows[0].id;
    });
    if (!batchId) throw new NotFoundException('Processing batch not found.');
    return this.processBatch(batchId);
  }

  async processBatch(batchId: string) {
    const batch = await this.dataSource
      .getRepository(InboxProcessingBatchEntity)
      .findOneBy({ id: batchId });
    if (!batch) throw new NotFoundException('Processing batch not found.');
    const conversation = await this.dataSource
      .getRepository(InboxConversationEntity)
      .findOneBy({
        id: batch.conversationId,
        tenantId: batch.tenantId,
        workspaceId: batch.workspaceId,
      });
    const channel = await this.dataSource
      .getRepository(InboxChannelEntity)
      .findOneBy({
        id: batch.channelId,
        tenantId: batch.tenantId,
        workspaceId: batch.workspaceId,
      });
    if (
      !conversation ||
      conversation.ownershipState !== 'ai_active' ||
      !conversation.aiEnabled ||
      !channel ||
      channel.status !== 'active' ||
      channel.connectionStatus !== 'connected' ||
      !channel.aiEnabled
    ) {
      await this.dataSource
        .getRepository(InboxProcessingBatchEntity)
        .update(batch.id, {
          status: 'cancelled',
          errorCode:
            channel && channel.connectionStatus === 'connected'
              ? 'ai_not_owner'
              : 'channel_unavailable',
          completedAt: new Date(),
        });
      return null;
    }
    const existingDecision = await this.dataSource
      .getRepository(InboxAgentDecisionEntity)
      .findOneBy({
        tenantId: batch.tenantId,
        workspaceId: batch.workspaceId,
        idempotencyKey: `batch:${batch.id}:decision:v1`,
      });
    if (existingDecision) return existingDecision;
    // §8A.6: after a service ended, the agent reads only the current cycle.
    const cycle = readLeadFlowCycle(conversation.metadata);
    const messageQuery = this.dataSource
      .getRepository(InboxMessageEntity)
      .createQueryBuilder('message')
      .where(
        'message.tenant_id = :tenantId AND message.workspace_id = :workspaceId AND message.conversation_id = :conversationId',
        batch,
      );
    if (cycle) {
      messageQuery.andWhere('message.occurred_at >= :cycleStartedAt', {
        cycleStartedAt: cycle.startedAt,
      });
    }
    const messages = await messageQuery
      .orderBy('message.occurred_at', 'DESC')
      .addOrderBy('message.provider_sequence', 'DESC', 'NULLS FIRST')
      .addOrderBy('message.id', 'DESC')
      .take(50)
      .getMany();
    const orderedMessages = orderContextMessages(messages);
    const conversationMedia = await this.dataSource
      .getRepository(InboxMediaAssetEntity)
      .find({
        where: {
          tenantId: batch.tenantId,
          workspaceId: batch.workspaceId,
          conversationId: batch.conversationId,
        },
      });
    const cycleMessageIds = new Set(orderedMessages.map(({ id }) => id));
    const media = cycle
      ? conversationMedia.filter((asset) =>
          cycleMessageIds.has(asset.messageId),
        )
      : conversationMedia;
    const derivatives = media.length
      ? await this.dataSource
          .getRepository(InboxMediaDerivativeEntity)
          .createQueryBuilder('derivative')
          .where(
            'derivative.tenant_id = :tenantId AND derivative.workspace_id = :workspaceId',
            batch,
          )
          .andWhere('derivative.media_asset_id IN (:...ids)', {
            ids: media.map((item) => item.id),
          })
          .getMany()
      : [];
    const activeOpportunities = await this.dataSource
      .getRepository(CrmOpportunityEntity)
      .find({
        where: {
          inboxConversationId: conversation.id,
          tenantId: batch.tenantId,
          workspaceId: batch.workspaceId,
          status: 'open',
          deletedAt: IsNull(),
        },
        take: 2,
      });
    if (activeOpportunities.length > 1) {
      await this.dataSource
        .getRepository(InboxProcessingBatchEntity)
        .update(batch.id, {
          status: 'cancelled',
          errorCode: 'multiple_active_opportunities',
          completedAt: new Date(),
        });
      return null;
    }
    const activeOpportunityCandidate = activeOpportunities[0] ?? null;
    const agent = await this.resolveAgent(batch, conversation);
    const version = agent?.publishedVersionId
      ? await this.dataSource
          .getRepository(LeadFlowAgentVersionEntity)
          .findOneBy({ id: agent.publishedVersionId, tenantId: batch.tenantId })
      : null;
    if (!agent || !version) {
      await this.dataSource
        .getRepository(InboxProcessingBatchEntity)
        .update(batch.id, {
          status: 'cancelled',
          errorCode: 'agent_unavailable',
          completedAt: new Date(),
        });
      return null;
    }
    await this.publishOperationalStatus(
      batch,
      agent.id,
      RoomAgentOperationalStatus.HandlingConversation,
      'processing_started',
    );

    try {
      const settings = await this.dataSource
        .getRepository(LeadFlowClientSettingsEntity)
        .findOne({
          where: agent?.settingsId
            ? {
                id: agent.settingsId,
                tenantId: batch.tenantId,
                workspaceId: batch.workspaceId,
              }
            : {
                tenantId: batch.tenantId,
                workspaceId: batch.workspaceId,
                contextType: LeadFlowSettingsContextType.Agency,
                agencyClientId: IsNull(),
              },
        });
      const businessModeTemplate = settings?.businessModeTemplateId
        ? await this.dataSource
            .getRepository(LeadFlowBusinessModeTemplateEntity)
            .createQueryBuilder('template')
            .where('template.id = :id', { id: settings.businessModeTemplateId })
            .andWhere(
              '(template.tenant_id IS NULL OR template.tenant_id = :tenantId)',
              {
                tenantId: batch.tenantId,
              },
            )
            .getOne()
        : null;
      const effectiveBusinessMode =
        settings?.businessModeKey ?? conversation.businessMode;
      const incompatibleActiveOpportunity = Boolean(
        activeOpportunityCandidate &&
        activeOpportunityCandidate.businessMode !== effectiveBusinessMode,
      );
      const opportunity = incompatibleActiveOpportunity
        ? null
        : activeOpportunityCandidate;
      const configuredProfile = agentPromptProfileFrom({
        snapshot: version?.snapshot,
        agent,
      });
      const progressReader =
        this.playbookState ?? new ConversationPlaybookStateService();
      const currentProgress = progressReader.read(conversation.metadata);
      const configuredFlow = configuredProfile.attendance?.flow;
      const conversationPlaybook = await playbookWithAddons(
        selectConversationPlaybook(
          businessModeTemplate,
          effectiveBusinessMode,
          agent.type,
          configuredProfile.attendance,
          configuredFlow
            ? resolveFlowState(configuredFlow, currentProgress?.flow)
            : null,
        ),
        () => readFormsAddonEnabled(this.dataSource, batch),
      );
      const { flow: attendanceFlow, profile: agentProfile } = attendanceFlowFor(
        configuredProfile,
        conversationPlaybook,
      );
      const flowState = attendanceFlow
        ? resolveFlowState(attendanceFlow, currentProgress?.flow)
        : null;
      const reach = channelReach(conversation.source, conversation.metadata);
      const canonicalFacts = canonicalConversationFacts({
        conversationTitle: conversation.title,
        opportunityContactName: opportunity?.contactName,
        // A phone or e-mail the contact gave is not overwritten by the marker.
        reach: {
          phone: reach.phone && !currentProgress?.facts.phone,
          email: reach.email && !currentProgress?.facts.email,
        },
      });
      const canonicalLeadName =
        typeof canonicalFacts.lead_name?.value === 'string'
          ? canonicalFacts.lead_name.value
          : null;
      // The company context as this agent sees it: only the offers it serves.
      const publishedContext = settings?.companyContextPublished ?? {};
      const agentContext = scopeCompanyContext(
        publishedContext,
        agentProfile.attendance,
      );
      const allowedServices = registeredOffers(agentContext);
      const operationalRules = settings
        ? projectLeadFlowOperationalRules(
            await this.dataSource
              .getRepository(LeadFlowOperationsActionEntity)
              .find({
                where: {
                  tenantId: batch.tenantId,
                  workspaceId: batch.workspaceId,
                  settingsId: settings.id,
                  status: 'confirmed',
                },
                order: { confirmedAt: 'ASC' },
                take: 100,
              }),
          )
        : [];
      const stageTransitionCatalog =
        opportunity && this.transitionPolicies
          ? await this.transitionPolicies.getAiTransitionCatalog(
              {
                tenantId: batch.tenantId,
                workspaceId: batch.workspaceId,
              },
              opportunity,
            )
          : null;
      // The roles that book only do so with free slots to offer; otherwise the
      // "Agendar" step falls back to the request for the team.
      const agendaSlots = await this.offerAgendaSlots(
        settings,
        conversation,
        agent.type,
        attendanceFlow,
      );
      const {
        rolePolicy,
        roleAllows,
        allowedActions,
        appointmentRequest,
        appointmentSchedule,
        supportSignals,
      } = resolveDecisionActions(
        agent.type,
        Boolean(stageTransitionCatalog?.capabilities.canProposeStageTransition),
        await agendaFlowFor(attendanceFlow, () =>
          readAppointmentsAddonEnabled(this.dataSource.manager, conversation),
        ),
        agendaSlots !== null,
      );
      const agentScope = configuredProfile.attendance?.scope;
      const scopeRedirected = readScopeRedirects(conversation.metadata);
      const projectedEvidence = projectConversationEvidence(
        orderedMessages,
        media,
        derivatives,
      );
      const messageProjection = projectedEvidence.messages;
      // The attempts so far, as of the contact's last message: the model is
      // told them (a Support agent cannot count what it cannot see) and the
      // server judges the turn against the same numbers.
      const supportInboundRef =
        [...messageProjection]
          .reverse()
          .find((message) => message.direction === 'inbound')?.evidenceRef ??
        null;
      const supportCountersSnapshot = supportCountersBefore(
        readSupportState(conversation.metadata),
        supportInboundRef,
      );
      const transcriptionProjection: Array<Record<string, unknown>> = [
        ...projectedEvidence.transcriptions,
      ];
      if (
        !this.provider.supportsMultimodal() &&
        this.config.visionFallbackEnabled
      ) {
        transcriptionProjection.push(
          ...(await this.loadVisionFallback(media, derivatives, conversation)),
        );
      }
      if (this.provider.supportsMultimodal()) {
        transcriptionProjection.push(
          ...(await this.loadDocumentReadings(
            media,
            derivatives,
            conversation,
          )),
        );
      }
      const images = this.provider.supportsMultimodal()
        ? await this.loadImages(media)
        : [];
      // The refusal this prompt asks the agent to judge. One recorded after the
      // conversation was read is not in it, so this decision cannot lift it.
      const pendingStop = readLeadFlowOutreachStopped(conversation);
      const reviewedRefusalMessageId = pendingStop?.awaitingAgent
        ? pendingStop.sourceMessageId
        : undefined;
      const prompt = this.promptBuilder.build({
        businessMode: effectiveBusinessMode,
        ownership: {
          state: conversation.ownershipState,
          version: conversation.ownershipVersion,
        },
        allowedActions,
        workspaceConfig: {
          clientPromptConfig: settings?.clientPromptConfig ?? {},
          businessModeOverrides: settings?.businessModeOverrides ?? {},
        },
        contact: {
          id: conversation.contactId,
          displayName: canonicalLeadName,
        },
        opportunity: opportunity
          ? {
              id: opportunity.id,
              pipelineId: opportunity.pipelineId,
              stageId: opportunity.stageId,
              businessMode: opportunity.businessMode,
              status: opportunity.status,
              businessContext: opportunity.businessContext,
            }
          : null,
        messages: messageProjection,
        transcriptions: transcriptionProjection,
        images: images.map(({ assetId, evidenceRef, mimeType }) => ({
          assetId,
          evidenceRef,
          mimeType,
        })),
        businessModeInstruction: businessModeInstructionFor(
          businessModeTemplate,
          effectiveBusinessMode,
          conversationPlaybook,
        ),
        businessModeVersion: businessModeTemplate?.version ?? 1,
        firstAgentReply: !messageProjection.some(
          (message) =>
            message.direction === 'outbound' && message.senderType === 'agent',
        ),
        appointmentHandoffMode:
          rolePolicy.appointmentHandoff &&
          isAppointmentHandoffMode(businessModeTemplate),
        appointmentRequest,
        appointmentSchedule,
        supportSignals,
        agendaSlots: appointmentSchedule ? agendaSlots : null,
        channel: { type: conversation.source, ...reach },
        conversationProgress: {
          ...(currentProgress ?? {}),
          canonicalFacts,
          scopeRedirects: Object.keys(scopeRedirected),
          ...(supportSignals ? { support: supportCountersSnapshot } : {}),
        },
        flowState,
        knownFields: knownFlowFieldsFrom(currentProgress, canonicalFacts),
        agent: agentProfile,
        agentProfileVersion: version?.version ?? 0,
        companyContext: agentContext,
        companyContextVersion: settings?.companyContextPublishedVersion ?? 0,
        companyContextHash:
          agentContext === publishedContext
            ? (settings?.companyContextPublishedHash ?? null)
            : createHash('sha256')
                .update(
                  `${settings?.companyContextPublishedHash ?? ''}\n${JSON.stringify(agentContext.offers)}`,
                )
                .digest('hex'),
        farewellOnClose:
          resolveDispositionCloseMode(this.config.dispositionCloseMode) ===
          'live'
            ? {
                outOfScopeStreak: outOfScopeStreakBefore(
                  readDispositionState(conversation.metadata),
                  [...messageProjection]
                    .reverse()
                    .find((message) => message.direction === 'inbound')
                    ?.evidenceRef ?? null,
                ),
              }
            : null,
        operationalRules,
        stageTransitionCatalog,
        refusalReview: Boolean(pendingStop?.awaitingAgent),
        refusalMessageId: pendingStop?.sourceMessageId,
        closureNote: companyClosureNote(settings),
        previousCycle: previousLeadFlowCycleContext(
          conversation.metadata,
          effectiveBusinessMode,
          allowedServices,
        ),
        customerHistory: await loadCustomerHistory(this.customerHistory, {
          conversation,
          settings,
          currentOpportunityId: activeOpportunityCandidate?.id,
          onError: () =>
            this.logger.warn(
              `Customer history unavailable on batch ${batch.id}.`,
            ),
        }),
      });
      const correlationId = randomUUID();
      let providerResult: AgentDecisionResult | null = null;
      let proposal: AgentDecisionV1 | null = null;
      let repairReason: string | null = null;
      let repairPlaybookDetails: ConversationPlaybookDecisionErrorDetails = {};
      let scopeForced = false;
      // The model's marketing/spam filter (§8B.3): only a first contact the
      // ingestion left open, never a thread a person wrote in or with a card.
      const inboundFilterSettings = resolveInboundFilterSettings(
        configuredProfile.attendance?.inboundFilter,
      );
      const inboundContext: InboundClassificationContext = {
        mode: resolveInboundClassifyMode(this.config.inboundClassifyMode),
        enabled: inboundFilterSettings.enabled,
        sensitivity: inboundFilterSettings.sensitivity,
        screening:
          isInboundScreeningOpen(conversation) &&
          // Another agent than the one that screened it has other settings.
          (readInboundFilter(conversation)?.screeningAgentId ?? agent.id) ===
            agent.id &&
          conversation.qualificationStatus === 'qualified' &&
          !activeOpportunityCandidate &&
          !messageProjection.some(
            (message) =>
              message.direction === 'outbound' &&
              (message.senderType === 'user' ||
                message.senderType === 'external'),
          ),
        inboundRefs: messageProjection
          .filter((message) => message.direction === 'inbound')
          .map((message) => message.evidenceRef),
        refusalReviewPending: Boolean(pendingStop?.awaitingAgent),
      };
      const allowedEvidenceRefs = [
        ...messageProjection.map((item) => item.evidenceRef),
        ...transcriptionProjection
          .map((item) => item.evidenceRef)
          .filter((item): item is string => typeof item === 'string'),
        ...images.map((item) => item.evidenceRef),
      ];
      try {
        for (let repairAttempt = 0; repairAttempt < 2; repairAttempt += 1) {
          providerResult = await this.provider.decide({
            usage: {
              feature: 'leadflow.agent_decision',
              tenantId: batch.tenantId,
              workspaceId: batch.workspaceId,
              agencyClientId: conversation.agencyClientId ?? null,
              companyContextId: conversation.companyContextId ?? null,
              logicalId: batch.id,
            },
            tenantId: batch.tenantId,
            workspaceId: batch.workspaceId,
            correlationId,
            idempotencyKey: `batch:${batch.id}:decision:v1${repairAttempt ? ':repair' : ''}`,
            agent: {
              id: agent?.id ?? null,
              versionId: version?.id ?? null,
              snapshot: version?.snapshot ?? {},
            },
            businessMode: effectiveBusinessMode,
            workspaceConfig: settings?.agentConfig ?? {},
            contact: {
              id: conversation.contactId,
              displayName: canonicalLeadName,
            },
            opportunity: opportunity
              ? {
                  id: opportunity.id,
                  pipelineId: opportunity.pipelineId,
                  stageId: opportunity.stageId,
                  status: opportunity.status,
                }
              : null,
            ownership: {
              state: conversation.ownershipState,
              version: conversation.ownershipVersion,
            },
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
            handoffRouteIds: agentProfile.handoffRoutes?.map(
              (route) => route.id,
            ),
            appointmentRequest,
            appointmentSchedule,
            supportSignals,
            systemPolicy: repairReason
              ? `${prompt.systemPolicy}\n${decisionRepairInstruction(
                  repairReason,
                  allowedEvidenceRefs,
                  repairPlaybookDetails,
                )}`
              : prompt.systemPolicy,
            untrustedData: prompt.untrustedData,
            promptVersion: prompt.promptVersion,
            promptHash: prompt.promptHash,
            images,
            repairAttempt: repairAttempt === 1,
          });
          try {
            this.schema.assert(providerResult.decision);
            this.schema.assertEvidenceRefs(
              providerResult.decision,
              allowedEvidenceRefs,
            );
            this.schema.assertReplyScript(
              providerResult.decision,
              messageProjection
                .filter((message) => message.direction === 'inbound')
                .map((message) => String(message.content ?? '')),
            );
            // Nothing of a decision about spam is kept, so the conversation
            // rules below do not apply to it (a repair could force a handoff).
            if (
              inboundSuppresses(
                resolveInboundClassification(
                  providerResult.decision,
                  inboundContext,
                ),
              )
            ) {
              proposal = providerResult.decision;
              break;
            }
            if (conversationPlaybook) {
              progressReader.assertDecision({
                previous: currentProgress,
                playbook: conversationPlaybook,
                decision: providerResult.decision,
                priorAgentReplies: messageProjection.filter(
                  (message) =>
                    message.direction === 'outbound' &&
                    message.senderType === 'agent',
                ).length,
                canonicalFacts,
              });
              if (attendanceFlow)
                progressReader.assertFlowDecision({
                  flow: attendanceFlow,
                  previous: currentProgress,
                  decision: providerResult.decision,
                  playbook: conversationPlaybook,
                  canonicalFacts,
                  offers: registeredOffers(agentContext),
                });
            }
            progressReader.assertScopeDecision({
              decision: providerResult.decision,
              outcome: resolveAgentScope({
                agentType: agent.type,
                scope: agentScope,
                intent: providerResult.decision.intent,
                redirected: scopeRedirected,
                followsFlow: Boolean(attendanceFlow),
              }),
            });
            proposal = providerResult.decision;
            break;
          } catch (validationError) {
            // The reason names the specific field that failed (e.g.
            // decision_schema_invalid_urgency) instead of a generic
            // "invalid" — logged and surfaced as the batch's errorCode so a
            // failure is diagnosable without ever logging the raw decision,
            // which can carry real conversation content.
            const reason =
              validationError instanceof Error &&
              /^[a-z0-9_]{1,80}$/.test(validationError.message)
                ? validationError.message
                : 'decision_schema_invalid';
            this.logger.warn(
              `Agent decision failed validation (${reason}) on batch ${batch.id}, repair attempt ${repairAttempt}.`,
            );
            repairReason = reason;
            repairPlaybookDetails =
              validationError instanceof ConversationPlaybookDecisionError
                ? validationError.details
                : {};
            if (repairAttempt === 1) {
              // A decision that still breaks the scope after the repair does
              // not fail the batch: a person takes over, so the contact is
              // never left without an answer and nothing commercial is kept.
              if (reason === 'decision_scope_violation') {
                proposal = forceScopeHandoff(
                  providerResult.decision as AgentDecisionV1,
                  'scope_violation',
                );
                scopeForced = true;
                break;
              }
              throw new InboxProviderError(reason, false);
            }
          }
        }
      } catch (error) {
        await this.recordBatchFailure(
          batch,
          error,
          conversation.ownershipVersion,
        );
        return null;
      }
      if (!providerResult || !proposal) return null;
      // Kept before the server's rules run: a reply that differs from it at
      // the end is one of the server's texts.
      const modelReply = (providerResult.decision as AgentDecisionV1).reply;
      const inboundOutcome: InboundClassification = scopeForced
        ? { kind: 'none', inboundKind: null, reason: 'not_screening' }
        : resolveInboundClassification(proposal, inboundContext);
      proposal = applyInboundClassification(proposal, inboundOutcome);
      const suppressed = inboundSuppresses(inboundOutcome);
      // The scope is applied to the validated decision: the channel text comes
      // from the registry, the commercial moves are dropped, and the flow stays
      // where it was. A forced handoff is already final.
      const scopeOutcome: ScopeOutcome = resolveAgentScope({
        agentType: agent.type,
        scope: agentScope,
        intent: proposal.intent,
        redirected: scopeRedirected,
        followsFlow: Boolean(attendanceFlow),
      });
      if (!scopeForced)
        proposal = applyScopeOutcome(
          proposal,
          scopeOutcome,
          flowState
            ? {
                node_id: flowState.nodeId,
                transition: 'stay',
                branch_id: null,
              }
            : null,
        );
      const scopeRedirectedIntent =
        scopeOutcome.kind === 'in_scope' ? null : scopeOutcome.intent;
      // How the conversation ends (§8A.3). A subject the scope already
      // redirected is not also a disposition, and a refusal the agent has to
      // judge (D25) keeps its own verdict.
      const lastInboundMessage = [...messageProjection]
        .reverse()
        .find((message) => message.direction === 'inbound');
      const lastOutboundMessage = [...messageProjection]
        .reverse()
        .find((message) => message.direction === 'outbound');
      const dispositionMode = resolveDispositionCloseMode(
        this.config.dispositionCloseMode,
      );
      const dispositionStateBefore = readDispositionState(
        conversation.metadata,
      );
      const dispositionOutcome: DispositionOutcome =
        scopeOutcome.kind === 'in_scope' && !scopeForced
          ? resolveAgentDisposition(proposal, {
              mode: dispositionMode,
              sells: roleAllows.has('close'),
              latestInboundRef: lastInboundMessage?.evidenceRef ?? null,
              latestInboundText: lastInboundMessage?.content ?? '',
              previousOutboundAsked:
                lastOutboundMessage?.content.includes('?') ?? false,
              outOfScopeStreak: outOfScopeStreakBefore(
                dispositionStateBefore,
                lastInboundMessage?.evidenceRef ?? null,
              ),
              refusalReviewPending: Boolean(pendingStop?.awaitingAgent),
            })
          : {
              kind: 'none',
              disposition: proposal.disposition ?? null,
              reason: 'scope',
            };
      // Live mode only: ending the conversation says goodbye (§8A.3 follow-up).
      const farewell =
        dispositionMode === 'live'
          ? { language: farewellLanguageOf(agentProfile) }
          : undefined;
      proposal = applyDispositionOutcome(
        proposal,
        dispositionOutcome,
        farewell,
      );
      // Support only (AG9): the closed list of transfers and the platform's
      // reply ceilings. A subject the scope redirected, a flagged message and
      // every other role are left alone.
      const supportApplies =
        supportSignals &&
        scopeOutcome.kind === 'in_scope' &&
        !scopeForced &&
        !suppressed;
      const supportReplies = supportApplies
        ? await this.supportReplyCounts(conversation, cycle?.startedAt ?? null)
        : { conversation: 0, contactToday: null };
      const supportOutcome: SupportOutcome = supportApplies
        ? resolveSupportOutcome(proposal, {
            isSupport: true,
            sensitiveTopics: resolveSupportSettings(
              configuredProfile.attendance,
            ).sensitiveTopics,
            counters: supportCountersSnapshot,
            agentReplies: supportReplies.conversation,
            agentRepliesToday: supportReplies.contactToday,
            contactTexts: messageProjection
              .filter((message) => message.direction === 'inbound')
              .map((message) => message.content),
            disposition: dispositionOutcome,
          })
        : { kind: 'none', reason: 'not_support' };
      proposal = applySupportOutcome(
        proposal,
        supportOutcome,
        farewellLanguageOf(agentProfile),
      );
      // D11: no transfer without a name and a way to reach the contact. Runs
      // last, so every transfer the agent or the server asked for is covered.
      const handoffState = readHandoffMinimum(conversation.metadata);
      const inboundTexts = [
        ...messageProjection
          .filter((message) => message.direction === 'inbound')
          .map((message) => String(message.content ?? '')),
        ...projectedEvidence.transcriptions.map((item) => String(item.text)),
      ];
      const handoffData = handoffContactData({
        channelType: conversation.source,
        names: [
          conversation.title,
          opportunity?.contactName,
          conversation.metadata?.contactName,
          currentProgress?.facts.lead_name?.value,
        ],
        contacts: [
          conversation.metadata?.contactPhone,
          conversation.metadata?.contactEmail,
          currentProgress?.facts.phone?.value,
          currentProgress?.facts.email?.value,
          ...(proposal.handoff || handoffState.pending
            ? await this.contactReachValues(conversation)
            : []),
        ],
        inboundTexts,
        facts: proposal.extracted_facts
          .filter((fact) => fact.evidence_refs.length > 0)
          .map((fact) => ({ key: fact.field_key, value: fact.value })),
        stored: handoffState.have,
      });
      let handoffOutcome: HandoffMinimumOutcome = suppressed
        ? { kind: 'none' }
        : resolveHandoffMinimum(proposal, {
            data: handoffData,
            pending: handoffState.pending,
            inboundRef: lastInboundMessage?.evidenceRef ?? null,
            ownershipVersion: conversation.ownershipVersion,
            disposition: dispositionOutcome,
            ...(attendanceFlow && agent.type === LeadFlowAgentType.Reception
              ? {
                  required: handoffFlowFields({
                    flow: attendanceFlow,
                    state: flowState,
                    known: knownFlowFieldsFrom(currentProgress, canonicalFacts),
                    facts: proposal.extracted_facts,
                  }),
                }
              : {}),
          });
      // A question that could not be sent would leave the contact with neither
      // an answer nor a person: then the transfer goes on as it is.
      if (
        handoffOutcome.kind === 'hold' &&
        (detectsSensitiveTopic(lastInboundMessage?.content ?? '') ||
          detectsPromptInjection(lastInboundMessage?.content ?? '') ||
          (!this.config.autoReplyEnabled && this.config.autoHandoffEnabled))
      )
        handoffOutcome = { kind: 'none' };
      const modelHandoff = {
        handoff_reason: proposal.handoff_reason,
        handoff_route_id: proposal.handoff_route_id,
      };
      proposal = applyHandoffMinimum(
        proposal,
        handoffOutcome,
        farewellLanguageOf(agentProfile),
      );
      // A transfer made while the company is closed says when the team is back.
      const spokenReply = proposal.reply;
      const hoursNotice =
        proposal.handoff && spokenReply
          ? outOfHoursNoticeFor(settings, farewellLanguageOf(agentProfile))
          : null;
      if (hoursNotice)
        proposal = { ...proposal, reply: `${spokenReply}\n\n${hoursNotice}` };
      const holdsBack = inboundHoldsBack(inboundOutcome);
      const atAgendar = atScheduleStep(
        attendanceFlow,
        flowState?.nodeId,
        proposal.flow?.node_id,
      );
      const actionPlan = suppressed
        ? []
        : await this.actionPlanner.plan({
            tenantId: batch.tenantId,
            workspaceId: batch.workspaceId,
            businessMode: effectiveBusinessMode,
            opportunity,
            decision: proposal,
            playbook: conversationPlaybook,
            opportunityWillBeEnsured:
              !holdsBack &&
              conversation.qualificationStatus === 'qualified' &&
              !incompatibleActiveOpportunity,
            allowedServices,
            transitionCatalog: stageTransitionCatalog,
            allowedDecisionActions: roleAllows,
            appointmentRequestAvailable: appointmentRequest && atAgendar,
            scheduleAppointmentAvailable: appointmentSchedule && atAgendar,
            offeredSlotIds: new Set(
              (agendaSlots?.slots ?? []).map((slot) => slot.id),
            ),
            allowedCloseReasons: rolePolicy.closeReasons
              ? new Set<string>(rolePolicy.closeReasons)
              : undefined,
          });
      // The server writes the confirmation, so it needs the agent's language.
      for (const item of actionPlan)
        if (item.type === 'schedule_appointment' && item.schedule)
          item.schedule = {
            ...item.schedule,
            language: farewellLanguageOf(agentProfile),
          };
      return await this.dataSource.transaction(async (manager) => {
        const lockedConversation = await manager
          .getRepository(InboxConversationEntity)
          .findOne({
            where: {
              id: conversation.id,
              tenantId: batch.tenantId,
              workspaceId: batch.workspaceId,
            },
            lock: { mode: 'pessimistic_write' },
          });
        const lockedBatch = await manager
          .getRepository(InboxProcessingBatchEntity)
          .findOne({
            where: {
              id: batch.id,
              tenantId: batch.tenantId,
              workspaceId: batch.workspaceId,
            },
            lock: { mode: 'pessimistic_write' },
          });
        if (
          !lockedBatch ||
          !lockedConversation ||
          lockedConversation.ownershipState !== 'ai_active' ||
          lockedConversation.ownershipVersion !== conversation.ownershipVersion
        ) {
          if (lockedBatch) {
            lockedBatch.status = 'cancelled';
            lockedBatch.errorCode = 'ownership_changed';
            lockedBatch.completedAt = new Date();
            await manager
              .getRepository(InboxProcessingBatchEntity)
              .save(lockedBatch);
          }
          return null;
        }
        const latestInbound = await manager
          .getRepository(InboxMessageEntity)
          .findOne({
            where: {
              tenantId: batch.tenantId,
              workspaceId: batch.workspaceId,
              conversationId: batch.conversationId,
              direction: 'inbound',
            },
            // Same order as orderContextMessages, or a tie in time would make
            // the context look stale and drop the decision's follow-up.
            order: {
              occurredAt: 'DESC',
              providerSequence: { direction: 'DESC', nulls: 'FIRST' },
              id: 'DESC',
            },
          });
        const contextInbound = [...messageProjection]
          .reverse()
          .find((message) => message.direction === 'inbound');
        const routedCrmTarget = await resolveRoutedCrmTarget(manager, {
          tenantId: batch.tenantId,
          workspaceId: batch.workspaceId,
          channelId: lockedConversation.channelId,
          businessMode: effectiveBusinessMode,
        });
        const defaultPipeline = routedCrmTarget.ok
          ? routedCrmTarget.pipeline
          : null;
        const initialStage = routedCrmTarget.ok
          ? routedCrmTarget.initialStage
          : null;
        const identityDigits = lockedConversation.externalThreadId?.replace(
          /\D/g,
          '',
        );
        const identityMatches = identityDigits
          ? await manager.query<Array<{ id: string; status: string }>>(
              `SELECT DISTINCT contact.id, contact.status
                 FROM contacts contact
                 JOIN contact_methods method
                   ON method.contact_id = contact.id
                  AND method.tenant_id = contact.tenant_id
                  AND method.workspace_id = contact.workspace_id
                WHERE contact.tenant_id = $1 AND contact.workspace_id = $2
                  AND method.type IN ('phone', 'whatsapp')
                  AND regexp_replace(method.value, '\\D', '', 'g') = $3`,
              [batch.tenantId, batch.workspaceId, identityDigits],
            )
          : [];
        const activeOwners = await manager
          .getRepository(AgencyWorkspaceUserEntity)
          .find({
            where: {
              tenantId: batch.tenantId,
              workspaceId: batch.workspaceId,
              role: 'owner',
              status: 'active',
            },
            take: 2,
          });
        const decisionId = randomUUID();
        await manager.query(
          `INSERT INTO inbox_autonomy_controls
             (tenant_id,workspace_id,agency_client_id,company_context_id,scope_kind)
           VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT DO NOTHING`,
          [
            batch.tenantId,
            batch.workspaceId,
            lockedConversation.agencyClientId,
            lockedConversation.companyContextId,
            lockedConversation.scopeKind,
          ],
        );
        if (lockedConversation.businessMode !== effectiveBusinessMode) {
          lockedConversation.businessMode = effectiveBusinessMode;
        }
        const latestContext = Boolean(
          latestInbound &&
          contextInbound &&
          latestInbound.id === contextInbound.id,
        );
        // Stale: a newer message may show a customer, so the next turn judges.
        const classification: InboundClassification =
          inboundOutcome.kind !== 'none' && !latestContext
            ? {
                kind: 'none',
                inboundKind: proposal.inbound_kind ?? null,
                reason: 'stale_context',
              }
            : inboundOutcome;
        // A card or a person may have shown up while the model was deciding. The
        // decision was already stripped, so it is redone with every rule.
        if (
          (inboundSuppresses(classification) ||
            inboundHoldsBack(classification)) &&
          (await this.lostInboundScreening(
            manager,
            lockedConversation,
            conversation.contactId,
          ))
        ) {
          if (isInboundScreeningOpen(lockedConversation)) {
            lockedConversation.metadata = closeInboundScreening(
              lockedConversation.metadata,
            );
            await manager
              .getRepository(InboxConversationEntity)
              .save(lockedConversation);
          }
          lockedBatch.status = 'pending';
          lockedBatch.dueAt = new Date();
          lockedBatch.claimedAt = null;
          lockedBatch.claimedBy = null;
          lockedBatch.errorCode = 'inbound_screening_changed';
          // Not a failed attempt: it must still be claimable.
          lockedBatch.attemptCount = Math.max(0, lockedBatch.attemptCount - 1);
          await manager
            .getRepository(InboxProcessingBatchEntity)
            .save(lockedBatch);
          return null;
        }
        if (latestContext && isInboundScreeningOpen(lockedConversation)) {
          // Outside `live`, one turn ends the screening whatever the verdict
          // was, so shadow changes nothing that depends on it. Turning the
          // filter off, or losing eligibility, also lifts the follow-up hold.
          if (
            !inboundContext.screening ||
            !inboundContext.enabled ||
            inboundContext.mode !== 'live'
          ) {
            lockedConversation.metadata = closeInboundScreening(
              lockedConversation.metadata,
            );
          } else {
            await this.recordInboundClassification(
              manager,
              lockedConversation,
              classification,
            );
          }
        }
        if (conversationPlaybook && !suppressed && !holdsBack) {
          const nextProgress = progressReader.apply({
            previous: progressReader.read(lockedConversation.metadata),
            playbook: conversationPlaybook,
            decision: proposal,
            decisionId,
            conversionKey: `conversation:${lockedConversation.id}:generation:${batch.generation}`,
            contactId: lockedConversation.contactId,
            opportunityId: opportunity?.id ?? null,
            canonicalFacts,
            flow: attendanceFlow,
          });
          lockedConversation.metadata = {
            ...lockedConversation.metadata,
            [PLAYBOOK_PROGRESS_METADATA_KEY]: nextProgress,
          };
        }
        // A transfer the server is holding (D11) has not happened: recording it
        // would make the contact's answer look like insisting on the subject.
        if (
          latestContext &&
          scopeRedirectedIntent &&
          handoffOutcome.kind !== 'hold'
        ) {
          lockedConversation.metadata = recordScopeRedirect(
            lockedConversation.metadata,
            scopeRedirectedIntent,
            scopeForced
              ? 'violation'
              : scopeOutcome.kind === 'insisting'
                ? 'insisting'
                : scopeOutcome.kind === 'redirect'
                  ? scopeOutcome.plan.mode
                  : 'handoff_team',
            decisionId,
          );
        }
        let refusalReview: LeadFlowRefusalReview | null = null;
        // The outcome was resolved before this lock from a snapshot of the
        // conversation. If another batch moved the disposition state meanwhile,
        // the outcome is stale: the contact is still stopped (always safe), but
        // nothing is closed on it.
        const inboundRef = lastInboundMessage?.evidenceRef ?? null;
        const dispositionStateChanged =
          outOfScopeStreakBefore(
            readDispositionState(lockedConversation.metadata),
            inboundRef,
          ) !== outOfScopeStreakBefore(dispositionStateBefore, inboundRef);
        const closeAllowed = latestContext && !dispositionStateChanged;
        if (latestContext && !suppressed) {
          refusalReview = await this.persistDecisionFollowUp(
            manager,
            lockedConversation,
            opportunity,
            proposal,
            decisionId,
            reviewedRefusalMessageId,
            dispositionStopsOutreach(dispositionOutcome),
          );
          lockedConversation.metadata = recordDispositionState(
            lockedConversation.metadata,
            proposal,
            dispositionOutcome,
            decisionId,
            inboundRef,
          );
          lockedConversation.metadata = recordSupportState(
            lockedConversation.metadata,
            proposal,
            supportOutcome,
            decisionId,
            inboundRef,
          );
          lockedConversation.metadata = recordHandoffMinimum(
            lockedConversation.metadata,
            {
              data: handoffData,
              outcome: handoffOutcome,
              original: modelHandoff,
              inboundRef,
              ownershipVersion: conversation.ownershipVersion,
            },
          );
        }
        const refusalConfirmed = refusalReview === 'confirmed';
        const refusalClosed = refusalConfirmed;
        if (refusalClosed) {
          await this.closeConfirmedRefusal(
            manager,
            lockedConversation,
            proposal,
            // The roles that can propose a close are the ones that sell.
            { sells: roleAllows.has('close') },
            decisionId,
          );
        }
        // The agent ended the conversation by itself and the company let it
        // (live mode): the server closes it, as it does for a confirmed refusal.
        // In shadow the same guards run and only the result is recorded.
        let dispositionApplied: DispositionApplied | undefined;
        let dispositionWould: DispositionClosure | undefined;
        if (
          closeAllowed &&
          !refusalReview &&
          dispositionOutcome.kind === 'close'
        ) {
          const closure = await this.resolveDispositionClosure(
            manager,
            lockedConversation,
            dispositionOutcome,
          );
          if (dispositionOutcome.live) {
            dispositionApplied = await this.closeByDisposition(
              manager,
              lockedConversation,
              closure,
              dispositionOutcome,
              decisionId,
            );
          } else dispositionWould = closure;
        }
        await manager
          .getRepository(InboxConversationEntity)
          .save(lockedConversation);
        // The server has just closed the conversation: there is nothing left to
        // create or queue for review. In live mode the only thing that still
        // goes out is the goodbye, a single `reply` sent as the last word.
        const closedNow = refusalConfirmed || Boolean(dispositionApplied);
        if (refusalConfirmed && farewell)
          proposal.reply = resolveFarewell(
            proposal.reply,
            'declined',
            farewell.language,
          );
        // A live close that did not happen (stale context, state changed) is
        // silent, as before: the goodbye belongs to a conversation that ended.
        else if (
          dispositionOutcome.kind === 'close' &&
          dispositionOutcome.live &&
          !dispositionApplied
        )
          proposal.reply = null;
        const sendsFarewell =
          closedNow && Boolean(farewell) && proposal.reply !== null;
        const policyActions =
          suppressed || (closedNow && !sendsFarewell)
            ? []
            : this.evaluateGovernedActions({
                replyOnly: closedNow,
                serverReply:
                  handoffOutcome.kind !== 'none' ||
                  isServerWrittenReply(spokenReply, modelReply),
                serverNotice: hoursNotice,
                decisionId,
                batch,
                conversation: lockedConversation,
                channel,
                agentId: agent.id,
                agentVersionId: version.id,
                proposal,
                actionPlan,
                promptVersion: prompt.promptVersion,
                modelVersion: providerResult.model,
                companyContextPublished:
                  Boolean(settings?.companyContextPublishedVersion) &&
                  Boolean(settings?.companyContextPublishedHash),
                companyContext: {
                  ...agentContext,
                  operationalRules,
                  // The times the server listed are facts the reply may cite.
                  ...(appointmentSchedule && agendaSlots
                    ? { agendaSlots: agendaSlots.slots.map((s) => s.label) }
                    : {}),
                },
                companyContextHash:
                  settings?.companyContextPublishedHash ?? null,
                latestContext,
                latestInbound,
                // No card until an unclear contact says what it wants.
                holdOpportunity: holdsBack,
                // The E.164 recipient check only applies to WhatsApp — Instagram and
                // Messenger thread ids (`instagram:...`, `facebook_messenger:...`)
                // are never phone numbers, so isAuthorized() would reject them by
                // format alone. There is no equivalent recipient restriction for
                // those channels, so they are simply not subject to this check.
                recipientAllowed:
                  channel.type === 'whatsapp'
                    ? (
                        this.pilotOutboundPolicy ??
                        new InboxPilotOutboundPolicyService()
                      ).isAuthorized(lockedConversation.externalThreadId)
                    : true,
                humanRouteConfigured: Boolean(
                  channel.defaultAssignedUserId ||
                  (settings?.handoffOverrides &&
                    Object.keys(settings.handoffOverrides).length) ||
                  (activeOwners.length === 1 && activeOwners[0].userId),
                ),
                opportunityDefaultsResolved: Boolean(
                  defaultPipeline &&
                  initialStage &&
                  !incompatibleActiveOpportunity,
                ),
                defaultPipelineId: defaultPipeline?.id ?? null,
                initialStageId: initialStage?.id ?? null,
                canonicalIdentityResolved: Boolean(
                  identityDigits &&
                  identityMatches.length <= 1 &&
                  identityMatches[0]?.status !== 'archived',
                ),
                activeOpportunityResolved: Boolean(opportunity),
              });
        // What the audit says it was: a decision a newer message made stale or
        // another batch overtook is recorded as such, never as a would-be close.
        const auditedOutcome: DispositionOutcome =
          dispositionOutcome.kind !== 'none' && !latestContext
            ? {
                kind: 'none',
                disposition: proposal.disposition ?? null,
                reason: 'stale_context',
              }
            : dispositionOutcome.kind === 'close' && !closeAllowed
              ? {
                  kind: 'none',
                  disposition: proposal.disposition ?? null,
                  reason: 'state_changed',
                }
              : dispositionOutcome;
        const dispositionAuditRecord = dispositionAudit(
          proposal,
          auditedOutcome,
          dispositionApplied ??
            (dispositionWould
              ? { closure: dispositionWould.closure }
              : undefined),
        );
        const inboundAudit = inboundClassificationAudit(
          proposal,
          classification,
        );
        const supportAuditRecord = supportAudit(proposal, supportOutcome);
        const decision = await manager
          .getRepository(InboxAgentDecisionEntity)
          .save({
            id: decisionId,
            tenantId: batch.tenantId,
            workspaceId: batch.workspaceId,
            conversationId: batch.conversationId,
            batchId: batch.id,
            agentId: agent?.id ?? conversation.assignedAgentId,
            agentVersionId: version?.id ?? null,
            ownershipVersion: conversation.ownershipVersion,
            schemaVersion: 1,
            idempotencyKey: `batch:${batch.id}:decision:v1`,
            correlationId,
            status: 'proposed',
            proposal,
            policyResult: {
              mode: 'governed',
              policyVersion: INBOX_AUTONOMY_POLICY_VERSION,
              automaticEffectsAllowed:
                this.config.autoReplyEnabled ||
                this.config.autoCrmEnabled ||
                this.config.autoHandoffEnabled,
              automaticReplyAllowed: this.config.autoReplyEnabled,
              automaticCrmAllowed: this.config.autoCrmEnabled,
              automaticHandoffAllowed: this.config.autoHandoffEnabled,
              actions: policyActions,
              ...(refusalReview ? { refusalReview } : {}),
              ...(refusalClosed ? { refusalClosed: true } : {}),
              ...(sendsFarewell ? { farewell: true } : {}),
              ...(inboundAudit ? { inboundClassification: inboundAudit } : {}),
              ...(dispositionAuditRecord
                ? { disposition: dispositionAuditRecord }
                : {}),
              ...(supportAuditRecord ? { support: supportAuditRecord } : {}),
              ...(handoffOutcome.kind !== 'none'
                ? { handoffMinimum: handoffOutcome.kind }
                : {}),
              ...(scopeRedirectedIntent
                ? {
                    scope: {
                      intent: scopeRedirectedIntent,
                      outcome: scopeForced
                        ? 'forced_handoff'
                        : scopeOutcome.kind,
                      ...(scopeOutcome.kind === 'redirect'
                        ? { mode: scopeOutcome.plan.mode }
                        : {}),
                    },
                  }
                : {}),
              mediaContext: this.mediaPolicy(media, derivatives),
            },
            contextSnapshot: {
              conversationId: conversation.id,
              opportunityId: opportunity?.id ?? null,
              businessMode: effectiveBusinessMode,
              businessModeVersion: businessModeTemplate?.version ?? 1,
              playbookVersion: conversationPlaybook?.version ?? null,
              playbookPhase:
                progressReader.read(lockedConversation.metadata)?.phase ?? null,
              messageRefs: messageProjection.map(({ id, occurredAt }) => ({
                id,
                occurredAt,
              })),
              latestInboundId: contextInbound?.id ?? null,
              mediaRefs: media.map(({ id, kind, status }) => ({
                id,
                kind,
                status,
              })),
              allowedEvidenceRefs,
              stageTransitionCatalog: this.transitionCatalogSnapshot(
                stageTransitionCatalog,
              ),
              companyContextVersion:
                settings?.companyContextPublishedVersion ?? 0,
              companyContextHash: settings?.companyContextPublishedHash ?? null,
            },
            errorCode: null,
            provider: providerResult.provider,
            model: providerResult.model,
            promptVersion: prompt.promptVersion,
            promptHash: prompt.promptHash,
            contextVersion: settings?.companyContextPublishedVersion ?? 0,
            contextHash: settings?.companyContextPublishedHash ?? null,
            promptLayers: prompt.layers,
            usage: providerResult.usage,
            latencyMs: providerResult.latencyMs,
            actionPlan,
            appliedActions: refusalClosed
              ? [{ type: 'close', value: proposal.close_reason }]
              : dispositionApplied
                ? [{ type: 'close', value: dispositionApplied.lossReason }]
                : [],
            appliedAt: refusalClosed || dispositionApplied ? new Date() : null,
            reviewedBy: null,
            reviewedAt: null,
          });
        await manager.getRepository(InboxGovernedActionEntity).save(
          policyActions.map((action) => ({
            tenantId: action.tenantId,
            workspaceId: action.workspaceId,
            conversationId: action.conversationId,
            decisionId: action.decisionId,
            ownershipVersion: action.ownershipVersion,
            policyVersion: action.policyVersion,
            actionType: action.actionType,
            actionKey: action.actionKey,
            policyOutcome: action.outcome,
            reasonCode: action.reasonCode,
            idempotencyKey: action.idempotencyKey,
            intentHash: createHash('sha256')
              .update(
                JSON.stringify({
                  decisionId: action.decisionId,
                  actionType: action.actionType,
                  actionKey: action.actionKey,
                  promptHash: prompt.promptHash,
                  contextVersion: settings?.companyContextPublishedVersion ?? 0,
                }),
              )
              .digest('hex'),
            auditRef: action.auditRef,
            status: action.outcome === 'allowed' ? 'planned' : action.outcome,
            canonicalRefs: action.canonicalRefs,
            applicationResult: {},
            attempts: 0,
            claimedAt: null,
            claimedBy: null,
            appliedAt: null,
            failedAt: null,
            errorCode: null,
          })),
        );
        lockedBatch.status = 'completed';
        lockedBatch.completedAt = new Date();
        lockedBatch.errorCode = null;
        await manager
          .getRepository(InboxProcessingBatchEntity)
          .save(lockedBatch);
        await manager.getRepository(InboxDomainOutboxEntity).save({
          tenantId: batch.tenantId,
          workspaceId: batch.workspaceId,
          aggregateType: 'inbox_agent_decision',
          aggregateId: decision.id,
          eventName: 'leadflow.inbox.agent_decision.updated',
          eventVersion: 1,
          idempotencyKey: `decision:${decision.id}:proposed`,
          payload: {
            conversationId: conversation.id,
            decisionId: decision.id,
            status: decision.status,
            ownershipVersion: decision.ownershipVersion,
          },
          publishedAt: null,
          status: 'pending',
          attempts: 0,
          availableAt: new Date(),
          lockedAt: null,
          lockedBy: null,
          lastError: null,
          deadLetteredAt: null,
          updatedAt: new Date(),
        });
        return decision;
      });
    } finally {
      await this.publishOperationalStatus(
        batch,
        agent.id,
        RoomAgentOperationalStatus.Available,
        'processing_finished',
      );
    }
  }

  /** Phones and e-mails the CRM already has for the conversation's contact. */
  private async contactReachValues(
    conversation: InboxConversationEntity,
  ): Promise<string[]> {
    if (!conversation.contactId) return [];
    const rows = await this.dataSource.query<Array<{ value: string }>>(
      `SELECT value FROM contact_methods
        WHERE tenant_id = $1 AND workspace_id = $2 AND contact_id = $3
          AND type IN ('phone', 'whatsapp', 'email')
        LIMIT 1`,
      [conversation.tenantId, conversation.workspaceId, conversation.contactId],
    );
    return (rows ?? []).map((row) => row.value);
  }

  /**
   * The free slots the agent may offer in this turn, or null when it cannot
   * book: the role or the flow does not allow it, the company has no structured
   * availability, nothing is free, or the agenda could not be read. Null always
   * means "fall back to the request for the team", never an error: a broken
   * agenda read must not take the conversation down with it.
   */
  private async offerAgendaSlots(
    settings: LeadFlowClientSettingsEntity | null,
    conversation: InboxConversationEntity,
    agentType: string | null | undefined,
    flow: Parameters<typeof resolveDecisionActions>[2],
  ): Promise<AgendaSlotsLayer | null> {
    if (
      !resolveDecisionActions(agentType, false, flow, true).appointmentSchedule
    )
      return null;
    try {
      return await agendaSlotsForPrompt(this.dataSource.manager, {
        settingsMetadata: settings?.metadata,
        companyContext: settings?.companyContextPublished,
        scope: scopeOfConversation(conversation),
        preferredAssigneeId: conversation.assignedUserId ?? null,
      });
    } catch (error) {
      this.logger.warn(
        `Agenda availability unavailable: ${error instanceof Error ? error.message : 'unknown'}`,
      );
      return null;
    }
  }

  /**
   * What the agent already said in this attendance and to this contact in the
   * last 24 hours, for the platform's reply ceilings (AG9). A failed send is not
   * a reply. A read that fails counts as zero: the ceiling is a brake, and it
   * must never take the conversation down.
   */
  private async supportReplyCounts(
    conversation: InboxConversationEntity,
    cycleStartedAt: string | null,
  ): Promise<{ conversation: number; contactToday: number | null }> {
    const base = () =>
      this.dataSource
        .getRepository(InboxMessageEntity)
        .createQueryBuilder('message')
        .where(
          'message.tenant_id = :tenantId AND message.workspace_id = :workspaceId',
          {
            tenantId: conversation.tenantId,
            workspaceId: conversation.workspaceId,
          },
        )
        .andWhere(
          "message.direction = 'outbound' AND message.sender_type = 'agent' AND message.status <> 'failed'",
        );
    try {
      const inConversation = base().andWhere(
        'message.conversation_id = :conversationId',
        { conversationId: conversation.id },
      );
      if (cycleStartedAt)
        inConversation.andWhere('message.occurred_at >= :cycleStartedAt', {
          cycleStartedAt,
        });
      const contactToday = conversation.contactId
        ? await base()
            .andWhere('message.contact_id = :contactId', {
              contactId: conversation.contactId,
            })
            .andWhere("message.occurred_at >= now() - interval '24 hours'")
            .getCount()
        : null;
      return { conversation: await inConversation.getCount(), contactToday };
    } catch (error) {
      this.logger.warn(
        `Support reply count unavailable: ${error instanceof Error ? error.message : 'unknown'}`,
      );
      return { conversation: 0, contactToday: null };
    }
  }

  private async lostInboundScreening(
    manager: EntityManager,
    conversation: InboxConversationEntity,
    contactIdBefore: string | null,
  ): Promise<boolean> {
    if (
      !isInboundScreeningOpen(conversation) ||
      conversation.qualificationStatus !== 'qualified' ||
      conversation.contactId !== contactIdBefore
    ) {
      return true;
    }
    const scope = {
      tenantId: conversation.tenantId,
      workspaceId: conversation.workspaceId,
    };
    const card = await manager.getRepository(CrmOpportunityEntity).findOne({
      select: { id: true },
      where: {
        ...scope,
        inboxConversationId: conversation.id,
        status: 'open',
        deletedAt: IsNull(),
      },
    });
    if (card) return true;
    const person = await manager.getRepository(InboxMessageEntity).findOne({
      select: { id: true },
      where: (['user', 'external'] as const).map((senderType) => ({
        ...scope,
        conversationId: conversation.id,
        direction: 'outbound' as const,
        senderType,
      })),
    });
    return Boolean(person);
  }

  /**
   * What the screening concluded, on the locked conversation. A live flag has
   * the same effect as the deterministic rules (§8B.3): kept and visible,
   * never answered, until a person says "not spam".
   */
  private async recordInboundClassification(
    manager: EntityManager,
    conversation: InboxConversationEntity,
    outcome: InboundClassification,
  ): Promise<void> {
    const occurredAt = new Date();
    if (outcome.kind === 'unclear') {
      if (outcome.live)
        conversation.metadata = recordInboundUnclear(
          conversation.metadata,
          occurredAt,
        );
      return;
    }
    // Only "no verdict yet" keeps the first contact open.
    if (outcome.kind === 'none' && outcome.reason !== 'low_confidence') return;
    if (outcome.kind !== 'flag' || !outcome.live) {
      conversation.metadata = closeInboundScreening(conversation.metadata);
      return;
    }
    const reason = `inbound_${outcome.inboundKind}`;
    await recordQualificationTransition(manager, {
      conversation,
      previousStatus: conversation.qualificationStatus,
      newStatus: 'non_lead',
      reason,
      actor: { type: 'system' },
      occurredAt,
    });
    conversation.qualificationStatus = 'non_lead';
    conversation.qualificationReason = reason;
    conversation.ownershipState = 'paused';
    conversation.ownershipVersion += 1;
    conversation.ownershipChangedAt = occurredAt;
    conversation.ownershipReason = reason;
    conversation.aiEnabled = false;
    conversation.metadata = recordInboundFlag(conversation.metadata, {
      flaggedAt: occurredAt.toISOString(),
      kind: outcome.inboundKind,
      signal: 'model_classification',
      catalogVersion: LEADFLOW_SOLICITATION_CATALOG_VERSION,
      sourceMessageId: outcome.evidenceRef.replace(/^message:/, ''),
    });
    await cancelPendingInboxBatches(manager, conversation, 'inbound_filtered');
  }

  private async persistDecisionFollowUp(
    manager: EntityManager,
    conversation: InboxConversationEntity,
    opportunity: CrmOpportunityEntity | null,
    proposal: AgentDecisionV1,
    decisionId: string,
    reviewedRefusalMessageId: string | undefined,
    dispositionStops = false,
  ): Promise<LeadFlowRefusalReview | null> {
    const pending = readLeadFlowOutreachStopped(conversation);
    const review = !pending?.awaitingAgent
      ? null
      : pending.sourceMessageId !== reviewedRefusalMessageId
        ? 'suspended'
        : resolveLeadFlowRefusalReview({
            handoff: proposal.handoff,
            closeReason: proposal.close_reason,
            evidenceRefs: proposal.evidence_refs,
            sourceMessageId: pending.sourceMessageId,
          });
    // No usable verdict: the suspension stays provisional for the next turn.
    if (review === 'suspended' && !proposal.handoff) return review;
    if (review === 'released') {
      conversation.metadata = clearLeadFlowOutreachStopped(
        conversation.metadata,
      );
      const released = await releaseConversationOpportunityFollowUp(
        manager,
        conversation,
      );
      await this.saveFollowUpDrafts(
        manager,
        released.find((item) => item.id === opportunity?.id) ?? released[0],
        proposal,
      );
      return review;
    }
    const source = resolveLeadFlowOutreachStop({
      handoff: proposal.handoff,
      closeReason: proposal.close_reason,
      disposition: dispositionStops,
    });
    if (source) {
      // A refusal keeps its own evidence; only the verdict is added to it.
      const stop: LeadFlowOutreachStoppedState = {
        ...(pending?.awaitingAgent
          ? pending
          : { at: new Date().toISOString(), source }),
        ...(source === 'handoff' ? { source } : {}),
        awaitingAgent: false,
        decisionId,
        closeReason: proposal.close_reason ?? null,
      };
      conversation.metadata = recordLeadFlowOutreachStopped(
        conversation.metadata,
        stop,
      );
      await stopConversationOpportunityFollowUp(manager, conversation, stop);
    } else if (!pending) {
      await this.saveFollowUpDrafts(manager, opportunity, proposal);
    }
    return review;
  }

  /**
   * The agent agreed that the lead refused: close the conversation. A role that
   * does not sell ends it as resolved, never as a loss. A selling role
   * disqualifies it and marks the card lost only for the exact refusal phrases,
   * as before the agent was asked; other wordings leave the card to a person.
   */
  private async closeConfirmedRefusal(
    manager: EntityManager,
    conversation: InboxConversationEntity,
    proposal: AgentDecisionV1,
    { sells }: { sells: boolean },
    decisionId: string,
  ): Promise<void> {
    const occurredAt = new Date();
    const close = (status: 'closed' | 'resolved', reason: string) =>
      closeConversationRecord(conversation, status, reason, occurredAt);
    if (!sells) {
      close('resolved', 'resolved');
      return;
    }
    // A lead with something on the agenda or already handed to a person is not
    // lost by a refusal: end the service and leave the card to a person.
    if (await hasProtectedLeadCommitment(manager, conversation)) {
      close('resolved', 'resolved');
      return;
    }
    const stop = readLeadFlowOutreachStopped(conversation);
    const message = stop?.sourceMessageId
      ? await manager.getRepository(InboxMessageEntity).findOne({
          where: {
            id: stop.sourceMessageId,
            tenantId: conversation.tenantId,
            workspaceId: conversation.workspaceId,
            conversationId: conversation.id,
          },
        })
      : null;
    const exact = Boolean(
      message && isExplicitLeadFlowCommercialRefusal(message.content),
    );
    const reason = exact
      ? LEADFLOW_COMMERCIAL_REFUSAL_REASON
      : (proposal.close_reason as string);
    const previousStatus = conversation.qualificationStatus;

    if (
      exact &&
      message &&
      (previousStatus === 'qualified' || conversation.opportunityId) &&
      this.config.autoCrmEnabled !== false
    ) {
      await this.opportunityCommands?.recordCommercialRefusalWithinTransaction(
        manager,
        conversation,
        message,
        decisionId,
      );
    }
    await recordQualificationTransition(manager, {
      conversation,
      previousStatus,
      newStatus: 'disqualified',
      reason,
      actor: { type: 'system' },
      occurredAt,
    });
    conversation.qualificationStatus = 'disqualified';
    conversation.qualificationReason = reason;
    close('closed', reason);
  }

  /**
   * What ending on a disposition means for this conversation (§8A.3, §11.3),
   * decided the same way in shadow and live so the sombra measures what live
   * would do. A role that does not sell, a lead with something on the agenda or
   * already handed to a person, an internal contact and an evidence message that
   * is gone end as resolved and never lost (D20).
   */
  private async resolveDispositionClosure(
    manager: EntityManager,
    conversation: InboxConversationEntity,
    outcome: Extract<DispositionOutcome, { kind: 'close' }>,
  ): Promise<DispositionClosure> {
    const { lossReason } = outcome;
    const resolved = { closure: 'resolved', lossReason } as const;
    if (outcome.closure === 'resolved') return resolved;
    if (
      conversation.qualificationStatus === 'internal' ||
      (await hasProtectedLeadCommitment(manager, conversation))
    )
      return resolved;
    const message = await manager.getRepository(InboxMessageEntity).findOne({
      where: {
        id: outcome.evidenceRef.replace(/^message:/, ''),
        tenantId: conversation.tenantId,
        workspaceId: conversation.workspaceId,
        conversationId: conversation.id,
        direction: 'inbound',
      },
    });
    // The evidence was checked against the conversation before this point; a
    // message that is gone now leaves nothing to quote, so nothing is lost.
    return message ? { closure: 'lost', lossReason, message } : resolved;
  }

  /**
   * The agent ended the conversation on a disposition and the company runs in
   * live mode. When the closure is a loss, the contact is disqualified with the
   * catalog reason and the card is marked lost with a note that quotes the
   * message that justified it. No farewell is sent: the conversation closes in
   * the same transaction that would queue it, as for a confirmed refusal.
   */
  private async closeByDisposition(
    manager: EntityManager,
    conversation: InboxConversationEntity,
    closure: DispositionClosure,
    outcome: Extract<DispositionOutcome, { kind: 'close' }>,
    decisionId: string,
  ): Promise<DispositionApplied> {
    const occurredAt = new Date();
    const { lossReason } = closure;
    if (closure.closure === 'resolved') {
      closeConversationRecord(conversation, 'resolved', 'resolved', occurredAt);
      return { closure: 'resolved', lossReason, opportunityMarked: false };
    }
    const messageId = closure.message.id;
    let opportunityMarked = false;
    if (this.config.autoCrmEnabled !== false) {
      const marked =
        (await this.opportunityCommands?.recordAgentDispositionLossWithinTransaction(
          manager,
          conversation,
          {
            messageId,
            reason: lossReason,
            note: dispositionLossNote({
              lossReason,
              excerpt: closure.message.content,
              messageId,
            }),
            decisionId,
            disposition: outcome.disposition,
          },
        )) ?? 'unmarked';
      // The card was won, or changed under us, between the decision and this
      // lock: the sale is not undone by a message. End the service only.
      if (marked === 'protected') {
        closeConversationRecord(
          conversation,
          'resolved',
          'resolved',
          occurredAt,
        );
        return { closure: 'resolved', lossReason, opportunityMarked: false };
      }
      opportunityMarked = marked === 'marked';
    }
    const previousStatus = conversation.qualificationStatus;
    await recordQualificationTransition(manager, {
      conversation,
      previousStatus,
      newStatus: 'disqualified',
      reason: lossReason,
      actor: { type: 'system' },
      occurredAt,
    });
    conversation.qualificationStatus = 'disqualified';
    conversation.qualificationReason = lossReason;
    closeConversationRecord(conversation, 'closed', lossReason, occurredAt);
    return { closure: 'lost', lossReason, opportunityMarked };
  }

  /**
   * Keeps the follow-up drafts the agent wrote on the opportunity.
   *
   * This is not an effect and does not go through the governed-action review:
   * nothing is sent, and what is stored is a draft the card shows and a person
   * can rewrite. It is saved at decision time because that is when the agent
   * has the conversation in front of it — by the time the cadence comes due,
   * days later, the reason it knew what to say is gone.
   *
   * Only an automatic card is written to. On a manual card the texts belong to
   * whoever configured the follow-up there, and a proposal would overwrite them.
   */
  private async saveFollowUpDrafts(
    manager: EntityManager,
    opportunity: CrmOpportunityEntity | null | undefined,
    proposal: AgentDecisionV1,
  ): Promise<void> {
    if (!opportunity) return;
    const sameDay = draftText(proposal.follow_text);
    const nextDay = draftText(proposal.follow_text_next_day);
    if (!sameDay && !nextDay) return;
    if (readOpportunityFollowUp(opportunity).mode !== 'automatic') return;

    writeOpportunityFollowUp(opportunity, {
      texts: { d0: sameDay, d1: nextDay },
      textsSource: 'agent',
    });
    await manager.getRepository(CrmOpportunityEntity).update(
      {
        id: opportunity.id,
        tenantId: opportunity.tenantId,
        workspaceId: opportunity.workspaceId,
      },
      {
        followMessage: opportunity.followMessage,
        // TypeORM's deep-partial type cannot express an open jsonb bag; the
        // value is the entity's own column, already merged by the writer above.
        metadata: opportunity.metadata as never,
      },
    );
  }

  private evaluateGovernedActions(input: {
    decisionId: string;
    batch: InboxProcessingBatchEntity;
    conversation: InboxConversationEntity;
    channel: InboxChannelEntity;
    agentId: string;
    agentVersionId: string;
    proposal: AgentDecisionV1;
    actionPlan: Array<Record<string, unknown>>;
    promptVersion: string;
    modelVersion: string;
    companyContextPublished: boolean;
    companyContext: Record<string, unknown>;
    companyContextHash: string | null;
    latestContext: boolean;
    latestInbound: InboxMessageEntity | null;
    recipientAllowed: boolean;
    humanRouteConfigured: boolean;
    opportunityDefaultsResolved: boolean;
    defaultPipelineId: string | null;
    initialStageId: string | null;
    canonicalIdentityResolved: boolean;
    activeOpportunityResolved: boolean;
    holdOpportunity?: boolean;
    /** The conversation just ended: only the goodbye `reply` may go out. */
    replyOnly?: boolean;
    /** The server wrote the reply (fixed or configured): nothing to fact-check. */
    serverReply?: boolean;
    /** Server text added after the reply: left out of the fact check. */
    serverNotice?: string | null;
  }) {
    const actions: Array<{
      type: InboxGovernedActionType;
      key: string;
      value?: string | null;
      resolved: boolean;
      refs?: string[];
      canonicalRefs?: string[];
    }> = [];
    actions.push({
      type: 'ensure_contact',
      key: 'contact',
      value: null,
      resolved: Boolean(
        input.conversation.contactId || input.canonicalIdentityResolved,
      ),
    });
    if (
      input.conversation.qualificationStatus === 'qualified' &&
      !input.activeOpportunityResolved &&
      !input.holdOpportunity
    ) {
      actions.push({
        type: 'ensure_opportunity',
        key: 'opportunity',
        value: null,
        resolved:
          input.opportunityDefaultsResolved &&
          Boolean(
            input.conversation.contactId || input.canonicalIdentityResolved,
          ),
      });
    }
    // A booking turn has no reply of the model's: the server answers with the
    // outcome. The action still exists so that answer has a slot to go out in.
    const booking = input.actionPlan.some(
      (action) =>
        action.type === 'schedule_appointment' && action.allowed === true,
    );
    if (input.proposal.reply !== null || booking) {
      actions.push({
        type: 'reply',
        key: 'reply',
        value: booking ? SCHEDULE_PLACEHOLDER_REPLY : input.proposal.reply,
        resolved: true,
      });
    }
    for (const action of input.actionPlan) {
      if (!isGovernedActionType(action.type)) continue;
      actions.push({
        type: action.type,
        key: recordString(action.key),
        value: typeof action.value === 'string' ? action.value : null,
        resolved: action.allowed === true,
        refs: Array.isArray(action.evidenceRefs)
          ? action.evidenceRefs.filter(
              (ref): ref is string => typeof ref === 'string',
            )
          : [],
        canonicalRefs:
          action.type === 'set_stage'
            ? [
                ...(typeof action.opportunityId === 'string'
                  ? [`opportunity:${action.opportunityId}`]
                  : []),
                ...(typeof action.fromStageId === 'string'
                  ? [`stage:${action.fromStageId}`]
                  : []),
                ...(typeof action.stageId === 'string'
                  ? [`stage:${action.stageId}`]
                  : []),
                ...(typeof action.transitionPolicyId === 'string' &&
                typeof action.transitionPolicyVersion === 'number'
                  ? [
                      `transition-policy:${action.transitionPolicyId}:v${action.transitionPolicyVersion}`,
                    ]
                  : []),
              ]
            : [],
      });
    }
    const inboundText = input.latestInbound?.content ?? '';
    const contextText = stableLowercase(input.companyContext);
    return (
      input.replyOnly
        ? actions.filter((action) => action.type === 'reply')
        : actions
    ).map((action) =>
      (
        this.autonomyPolicy ?? new InboxGovernedAutonomyPolicyService()
      ).evaluate({
        tenantId: input.batch.tenantId,
        workspaceId: input.batch.workspaceId,
        conversationId: input.conversation.id,
        ownershipVersion: input.conversation.ownershipVersion,
        currentOwnershipVersion: input.conversation.ownershipVersion,
        // The goodbye is sent for a conversation the server closed in this very
        // transaction; the ownership version it carries is the closed one.
        ownershipState: input.replyOnly
          ? 'ai_active'
          : input.conversation.ownershipState,
        decisionId: input.decisionId,
        decisionSchemaVersion: 1,
        promptVersion: input.promptVersion,
        modelVersion: input.modelVersion,
        actionType: action.type,
        actionKey: action.key,
        actionValue: action.value,
        canonicalRefs: [
          `channel:${input.channel.id}`,
          `agent:${input.agentId}`,
          `agent-version:${input.agentVersionId}`,
          ...(input.companyContextHash
            ? [`company-context:${input.companyContextHash}`]
            : []),
          ...(action.type === 'ensure_opportunity' && input.defaultPipelineId
            ? [`pipeline:${input.defaultPipelineId}`]
            : []),
          ...(action.type === 'ensure_opportunity' && input.initialStageId
            ? [`stage:${input.initialStageId}`]
            : []),
          ...(input.latestInbound ? [`message:${input.latestInbound.id}`] : []),
          ...(action.refs ?? []),
          ...(action.canonicalRefs ?? []),
        ],
        auditRef: randomUUID(),
        pilotMode: this.config.pilotMode,
        effectEnabled:
          action.type === 'reply'
            ? this.config.autoReplyEnabled
            : action.type === 'handoff'
              ? this.config.autoHandoffEnabled
              : this.config.autoCrmEnabled,
        recipientAllowed: input.recipientAllowed,
        // Not WhatsApp-specific: any connected, AI-enabled channel qualifies.
        // A hardcoded `type === 'whatsapp'` here used to block every other
        // channel outright, regardless of aiEnabled/binding — the same class
        // of bug as the old recipient-allowlist check.
        channelEligible:
          input.channel.status === 'active' &&
          input.channel.connectionStatus === 'connected' &&
          input.channel.aiEnabled,
        agentPublished: Boolean(input.agentVersionId),
        companyContextPublished: input.companyContextPublished,
        latestContext: input.latestContext,
        schemaValid: true,
        idempotencyAvailable: true,
        budgetAvailable: true,
        channelWindowOpen: Boolean(
          input.latestInbound &&
          Date.now() - input.latestInbound.occurredAt.getTime() <=
            24 * 60 * 60 * 1_000,
        ),
        promptInjectionDetected: detectsPromptInjection(inboundText),
        sensitiveTopicDetected: detectsSensitiveTopic(inboundText),
        factualClaimsSupported:
          action.type !== 'reply' ||
          input.serverReply ||
          factualReplyIsSupported(
            (action.value ?? '').replace(input.serverNotice ?? '', '').trim(),
            contextText,
          ),
        canonicalTargetResolved: action.resolved,
        transitionAllowed:
          action.type !== 'set_stage' || action.resolved === true,
        humanRouteConfigured: input.humanRouteConfigured,
        leadEligible: input.conversation.qualificationStatus === 'qualified',
      }),
    );
  }

  private transitionCatalogSnapshot(
    catalog: CrmAiStageTransitionCatalog | null,
  ): Record<string, unknown> | null {
    if (!catalog) return null;
    return {
      opportunityId: catalog.opportunityId,
      opportunityRowVersion: catalog.opportunityRowVersion,
      pipelineId: catalog.pipelineId,
      currentStageId: catalog.currentStageId,
      lifecycleStatus: catalog.lifecycleStatus,
      capabilities: catalog.capabilities,
      destinations: catalog.destinations.map((destination) => ({
        toStageId: destination.toStageId,
        transitionPolicyId: destination.transitionPolicyId,
        transitionPolicyVersion: destination.transitionPolicyVersion,
        reasonCodes: destination.reasonCodes,
        requiredFields: destination.requiredFields,
        missingFields: destination.missingFields,
        conditionsMet: destination.conditionsMet,
        currentlyEligible: destination.currentlyEligible,
      })),
    };
  }

  private async publishOperationalStatus(
    batch: InboxProcessingBatchEntity,
    agentId: string,
    nextStatus: RoomAgentOperationalStatus,
    phase: string,
  ) {
    if (!this.operationsRoomState) return;
    try {
      await this.operationsRoomState.recordTransition({
        tenantId: batch.tenantId,
        workspaceId: batch.workspaceId,
        agentId,
        nextStatus,
        occurredAt: new Date(),
        source: RoomOperationalSource.AgentRuntime,
        sourceEventId: `inbox-batch:${batch.id}:attempt:${batch.attemptCount}:${phase}`,
        reasonCode: `inbox_${phase}`,
        correlationId: batch.id,
      });
    } catch (error) {
      this.logger.warn(
        `Falha ao publicar telemetria ${phase} do agente ${agentId}: ${runtimeTelemetryErrorCode(error)}`,
      );
    }
  }

  async list(ctx: RequestContext, conversationId: string) {
    if (!ctx.workspaceId) return [];
    return this.dataSource.getRepository(InboxAgentDecisionEntity).find({
      where: {
        tenantId: ctx.tenantId,
        workspaceId: ctx.workspaceId,
        conversationId,
      },
      order: { createdAt: 'DESC' },
      take: 20,
    });
  }

  async previewReview(
    ctx: RequestContext,
    conversationId: string,
    decisionId: string,
    actionKeys: string[] = [],
  ) {
    if (!ctx.workspaceId) throw new NotFoundException('Decision not found.');
    const decision = await this.dataSource
      .getRepository(InboxAgentDecisionEntity)
      .findOneBy({
        id: decisionId,
        tenantId: ctx.tenantId,
        workspaceId: ctx.workspaceId,
        conversationId,
      });
    const conversation = await this.dataSource
      .getRepository(InboxConversationEntity)
      .findOneBy({
        id: conversationId,
        tenantId: ctx.tenantId,
        workspaceId: ctx.workspaceId,
      });
    if (!decision || !conversation) {
      throw new NotFoundException('Decision not found.');
    }
    const opportunity = await this.dataSource
      .getRepository(CrmOpportunityEntity)
      .findOneBy(
        conversation.opportunityId
          ? {
              id: conversation.opportunityId,
              tenantId: ctx.tenantId,
              workspaceId: ctx.workspaceId,
            }
          : {
              inboxConversationId: conversation.id,
              tenantId: ctx.tenantId,
              workspaceId: ctx.workspaceId,
            },
      );
    const tags = opportunity
      ? await this.dataSource.query<Array<{ slug: string }>>(
          `SELECT tag.slug
             FROM crm_opportunity_tags link
             JOIN crm_tags tag ON tag.id = link.tag_id
              AND tag.tenant_id = link.tenant_id
              AND tag.workspace_id = link.workspace_id
            WHERE link.tenant_id = $1 AND link.workspace_id = $2
              AND link.opportunity_id = $3 AND tag.deleted_at IS NULL
            ORDER BY tag.slug`,
          [ctx.tenantId, ctx.workspaceId, opportunity.id],
        )
      : [];
    const current = canonicalOpportunityState(
      opportunity,
      tags.map((item) => item.slug),
      conversation.ownershipState,
    );
    const expectedVersion = previewVersion(
      decision.id,
      decision.ownershipVersion,
      current,
    );
    const selected = new Set(actionKeys);
    const plan = Array.isArray(decision.actionPlan) ? decision.actionPlan : [];
    return {
      decisionId: decision.id,
      status: decision.status,
      reviewable:
        decision.status === 'proposed' &&
        decision.ownershipVersion === conversation.ownershipVersion &&
        conversation.ownershipState === 'ai_active',
      ownership: {
        currentVersion: conversation.ownershipVersion,
        decisionVersion: decision.ownershipVersion,
        state: conversation.ownershipState,
      },
      current,
      expectedVersion,
      proposed: plan.map((action) => {
        const type = recordString(action.type);
        return {
          key: recordString(action.key),
          type,
          current: currentValueForAction(type, current),
          proposed:
            type === 'set_stage' && typeof action.stageId === 'string'
              ? action.stageId
              : typeof action.value === 'string'
                ? action.value
                : null,
          selected: selected.has(recordString(action.key)),
          allowed: action.allowed === true,
          rejectionReason:
            typeof action.reason === 'string' ? action.reason : null,
          effectType:
            action.type === 'handoff' || action.type === 'close'
              ? 'ownership'
              : 'crm',
          idempotencyKey: `decision:${decision.id}:action:${recordString(action.key)}`,
          expectedVersion,
        };
      }),
      rejectedByPolicy: plan
        .filter((action) => action.allowed !== true)
        .map((action) => ({
          key: recordString(action.key),
          reason:
            typeof action.reason === 'string'
              ? action.reason
              : 'policy_rejected',
        })),
      externalEffects: [],
    };
  }

  async review(
    ctx: RequestContext,
    conversationId: string,
    decisionId: string,
    approve: boolean,
    actionKeys: string[] = [],
    approvalKind: 'analysis' | 'actions' = actionKeys.length
      ? 'actions'
      : 'analysis',
    idempotencyKey?: string,
    expectedVersion?: string,
  ) {
    if (!ctx.workspaceId || !ctx.userId)
      throw new NotFoundException('Decision not found.');
    const reviewerUserId = ctx.userId;
    return this.dataSource.transaction(async (manager) => {
      const decision = await manager
        .getRepository(InboxAgentDecisionEntity)
        .findOne({
          where: {
            id: decisionId,
            tenantId: ctx.tenantId,
            workspaceId: ctx.workspaceId!,
            conversationId,
          },
          lock: { mode: 'pessimistic_write' },
        });
      if (!decision) throw new NotFoundException('Decision not found.');
      const uniqueKeys = [...new Set(actionKeys)].slice(0, 30);
      const reviewKey =
        idempotencyKey?.trim() ||
        `decision-review:${decision.id}:${approve ? approvalKind : 'reject'}`;
      await manager.query(
        `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
        [`${ctx.tenantId}:${ctx.workspaceId}:decision-review:${reviewKey}`],
      );
      const intentHash = createHash('sha256')
        .update(
          JSON.stringify({
            conversationId,
            decisionId,
            approve,
            approvalKind,
            actionKeys: [...uniqueKeys].sort(),
            ownershipVersion: decision.ownershipVersion,
            expectedVersion: expectedVersion ?? null,
          }),
        )
        .digest('hex');
      const reused = await manager
        .getRepository(InboxAgentDecisionEntity)
        .findOneBy({
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId!,
          reviewIdempotencyKey: reviewKey,
        });
      if (reused && reused.id !== decision.id) {
        throw new ConflictException(
          'Review idempotency key was reused for another resource.',
        );
      }
      if (decision.reviewIdempotencyKey) {
        if (
          decision.reviewIdempotencyKey !== reviewKey ||
          decision.reviewIntentHash !== intentHash ||
          !decision.reviewResponseSnapshot
        ) {
          throw new ConflictException('Review retry intent changed.');
        }
        const replayConversation = await manager
          .getRepository(InboxConversationEntity)
          .findOneBy({
            id: conversationId,
            tenantId: ctx.tenantId,
            workspaceId: ctx.workspaceId!,
          });
        if (
          !replayConversation ||
          replayConversation.ownershipVersion !==
            decision.reviewResponseSnapshot.resultingOwnershipVersion
        ) {
          throw new ConflictException('Review ownership changed after apply.');
        }
        return publicReviewSnapshot(
          decision.reviewResponseSnapshot,
          'replayed',
        );
      }
      if (approve && approvalKind === 'actions' && uniqueKeys.length === 0) {
        throw new BadRequestException(
          'Select at least one action or approve the analysis without actions.',
        );
      }
      const requestedOutcome = approve
        ? resolveDecisionReviewOutcome(
            Array.isArray(decision.actionPlan) ? decision.actionPlan : [],
            approvalKind,
            uniqueKeys,
          )
        : 'decision_rejected';
      if (
        decision.status === 'approved' &&
        requestedOutcome === 'analysis_approved' &&
        decision.reviewOutcome === requestedOutcome &&
        sameReviewActionKeys(decision.reviewedActionKeys, uniqueKeys)
      )
        return decision;
      if (
        decision.status === 'approved' &&
        decision.reviewOutcome !== 'analysis_approved'
      ) {
        throw new ConflictException('Decision actions were already applied.');
      }
      if (decision.status !== 'proposed')
        throw new ConflictException('Decision is no longer pending review.');
      const conversation = await manager
        .getRepository(InboxConversationEntity)
        .findOneBy({
          id: conversationId,
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId!,
        });
      if (
        !conversation ||
        conversation.ownershipVersion !== decision.ownershipVersion ||
        conversation.ownershipState !== 'ai_active'
      ) {
        throw new ConflictException(
          'Decision ownership changed and must be regenerated.',
        );
      }

      if (approve && approvalKind === 'actions' && expectedVersion) {
        const opportunity = await manager
          .getRepository(CrmOpportunityEntity)
          .findOne({
            where: conversation.opportunityId
              ? {
                  id: conversation.opportunityId,
                  tenantId: conversation.tenantId,
                  workspaceId: conversation.workspaceId,
                }
              : {
                  inboxConversationId: conversation.id,
                  tenantId: conversation.tenantId,
                  workspaceId: conversation.workspaceId,
                },
            lock: { mode: 'pessimistic_write' },
          });
        const tags = opportunity
          ? await manager.query<Array<{ slug: string }>>(
              `SELECT tag.slug
                 FROM crm_opportunity_tags link
                 JOIN crm_tags tag ON tag.id = link.tag_id
                  AND tag.tenant_id = link.tenant_id
                  AND tag.workspace_id = link.workspace_id
                WHERE link.tenant_id = $1 AND link.workspace_id = $2
                  AND link.opportunity_id = $3 AND tag.deleted_at IS NULL
                ORDER BY tag.slug`,
              [conversation.tenantId, conversation.workspaceId, opportunity.id],
            )
          : [];
        const actualVersion = previewVersion(
          decision.id,
          decision.ownershipVersion,
          canonicalOpportunityState(
            opportunity,
            tags.map((item) => item.slug),
            conversation.ownershipState,
          ),
        );
        if (actualVersion !== expectedVersion) {
          throw new ConflictException(
            'Decision preview is stale and must be refreshed.',
          );
        }
      }

      decision.status = approve ? 'approved' : 'rejected';
      decision.reviewOutcome = requestedOutcome;
      decision.reviewedActionKeys = uniqueKeys;
      if (approve) {
        const plan = Array.isArray(decision.actionPlan)
          ? decision.actionPlan
          : [];
        const selected = uniqueKeys.map((key) =>
          plan.find((item) => item.key === key),
        );
        if (selected.some((item) => !item || item.allowed !== true)) {
          throw new ConflictException(
            'One or more actions are no longer allowed.',
          );
        }
        await this.applyApprovedActions(
          manager,
          ctx,
          conversation,
          decision,
          selected as Array<Record<string, unknown>>,
        );
        decision.appliedActions = selected as Array<Record<string, unknown>>;
        decision.appliedAt = uniqueKeys.length ? new Date() : null;
      }
      decision.reviewedBy = reviewerUserId;
      decision.reviewedAt = new Date();
      decision.reviewIdempotencyKey = reviewKey;
      decision.reviewIntentHash = intentHash;
      decision.reviewExpectedVersion = expectedVersion ?? null;
      decision.reviewAuditRef = randomUUID();
      decision.reviewResponseSnapshot = {
        status: 'applied',
        outcome: decision.reviewOutcome,
        appliedActionIds: [...decision.reviewedActionKeys],
        originalAppliedAt: (
          decision.appliedAt ?? decision.reviewedAt
        ).toISOString(),
        auditRef: decision.reviewAuditRef,
        resultingOwnershipVersion: conversation.ownershipVersion,
      };
      const saved = await manager
        .getRepository(InboxAgentDecisionEntity)
        .save(decision);
      await manager.getRepository(InboxConversationEventEntity).save({
        id: saved.reviewAuditRef!,
        tenantId: saved.tenantId,
        workspaceId: saved.workspaceId,
        conversationId: saved.conversationId,
        eventType: 'agent_decision_reviewed',
        actorType: 'user',
        actorUserId: reviewerUserId,
        payload: {
          decisionId: saved.id,
          outcome: saved.reviewOutcome,
          selectedActionCount: saved.reviewedActionKeys.length,
          ownershipVersion: saved.ownershipVersion,
        },
      });
      await manager.getRepository(InboxDomainOutboxEntity).save({
        tenantId: saved.tenantId,
        workspaceId: saved.workspaceId,
        aggregateType: 'inbox_agent_decision',
        aggregateId: saved.id,
        eventName: 'leadflow.inbox.agent_decision.updated',
        eventVersion: 1,
        idempotencyKey: `decision:${saved.id}:review:${saved.reviewOutcome}`,
        payload: {
          conversationId: saved.conversationId,
          decisionId: saved.id,
          status: saved.status,
          reviewOutcome: saved.reviewOutcome,
          selectedActionCount: saved.reviewedActionKeys.length,
          ownershipVersion: saved.ownershipVersion,
        },
        publishedAt: null,
        status: 'pending',
        attempts: 0,
        availableAt: new Date(),
        lockedAt: null,
        lockedBy: null,
        lastError: null,
        deadLetteredAt: null,
        updatedAt: new Date(),
      });
      return publicReviewSnapshot(saved.reviewResponseSnapshot!, 'applied');
    });
  }

  private async applyApprovedActions(
    manager: import('typeorm').EntityManager,
    ctx: RequestContext,
    conversation: InboxConversationEntity,
    decision: InboxAgentDecisionEntity,
    actions: Array<Record<string, unknown>>,
  ) {
    const opportunity = await manager
      .getRepository(CrmOpportunityEntity)
      .findOne({
        where: conversation.opportunityId
          ? {
              id: conversation.opportunityId,
              tenantId: conversation.tenantId,
              workspaceId: conversation.workspaceId,
            }
          : {
              inboxConversationId: conversation.id,
              tenantId: conversation.tenantId,
              workspaceId: conversation.workspaceId,
            },
        lock: { mode: 'pessimistic_write' },
      });
    for (const [actionIndex, action] of actions.entries()) {
      const type = action.type;
      if (
        type === 'set_stage' &&
        opportunity &&
        typeof action.stageId === 'string'
      ) {
        const proposedOpportunityId = recordString(action.opportunityId);
        const proposedFromStageId = recordString(action.fromStageId);
        if (
          proposedOpportunityId !== opportunity.id ||
          proposedFromStageId !== opportunity.stageId
        ) {
          throw new ConflictException({
            code: 'CRM_STAGE_TRANSITION_STALE',
            reasonCode: 'stage_transition_proposal_stale',
            message:
              'The reviewed stage proposal no longer matches the canonical opportunity.',
          });
        }
        if (this.opportunityCommands) {
          const moved =
            await this.opportunityCommands.moveStageWithinTransaction(
              manager,
              ctx,
              opportunity.id,
              action.stageId,
              {
                actor: { type: 'user', userId: ctx.userId ?? null },
                expectedTransitionPolicyId:
                  recordString(action.transitionPolicyId) || undefined,
                expectedTransitionPolicyVersion: Number.isInteger(
                  Number(action.transitionPolicyVersion),
                )
                  ? Number(action.transitionPolicyVersion)
                  : undefined,
                idempotencyKey: `review:${decision.id}:stage:${actionIndex}`,
                correlationId: decision.id,
                causationId: decision.id,
                reason:
                  recordString(action.reasonCode) || 'approved_agent_decision',
                metadata: { reviewDecisionId: decision.id },
              },
            );
          Object.assign(opportunity, moved.opportunity);
        } else {
          throw new Error('CRM opportunity command authority unavailable.');
        }
      } else if (
        type === 'set_summary' &&
        opportunity &&
        typeof action.value === 'string'
      ) {
        opportunity.businessContext = {
          ...opportunity.businessContext,
          agentSummary: action.value,
        };
      } else if (
        type === 'add_tag' &&
        opportunity &&
        typeof action.value === 'string'
      ) {
        await manager.query(
          `INSERT INTO crm_opportunity_tags (tenant_id, workspace_id, opportunity_id, tag_id, assigned_by_type, assigned_by_user_id, metadata)
           SELECT $1, $2, $3, tag.id, 'user', $4, jsonb_build_object('agentDecisionId', $5)
           FROM crm_tags tag
           WHERE tag.tenant_id = $1 AND tag.workspace_id = $2 AND tag.slug = $6 AND tag.deleted_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM crm_opportunity_tags link WHERE link.tenant_id = $1 AND link.workspace_id = $2 AND link.opportunity_id = $3 AND link.tag_id = tag.id)`,
          [
            conversation.tenantId,
            conversation.workspaceId,
            opportunity.id,
            ctx.userId,
            decision.id,
            slugValue(action.value),
          ],
        );
      } else if (
        type === 'set_service' &&
        opportunity &&
        typeof action.value === 'string'
      ) {
        opportunity.businessContext = {
          ...opportunity.businessContext,
          service: action.value,
        };
      } else if (
        type === 'set_urgency' &&
        opportunity &&
        typeof action.value === 'string' &&
        ['low', 'normal', 'high', 'urgent'].includes(action.value)
      ) {
        opportunity.priority = action.value;
        opportunity.businessContext = {
          ...opportunity.businessContext,
          urgency: action.value,
        };
      } else if (type === 'close' && typeof action.value === 'string') {
        // An approved agent decision closed this conversation. The actor is the
        // operator who approved it, not the agent that proposed it — the write
        // only happens because a human said yes.
        await recordQualificationTransition(manager, {
          conversation,
          previousStatus: conversation.qualificationStatus,
          newStatus: 'disqualified',
          reason: action.value,
          actor: { type: 'user', userId: ctx.userId ?? null },
          occurredAt: new Date(),
        });
        conversation.qualificationStatus = 'disqualified';
        conversation.qualificationReason = action.value;
        conversation.status =
          action.value === 'archived' ? 'archived' : 'closed';
        conversation.ownershipState = 'closed';
        conversation.aiEnabled = false;
        conversation.ownershipVersion += 1;
        conversation.closedAt = new Date();
        if (action.value === 'archived') conversation.archivedAt = new Date();
        if (opportunity) {
          if (action.value === 'lost') {
            if (!this.opportunityCommands) {
              throw new Error('CRM opportunity command authority unavailable.');
            }
            const changed =
              await this.opportunityCommands.changeStatusWithinTransaction(
                manager,
                ctx,
                opportunity.id,
                'lost',
                action.value,
                {
                  actor: { type: 'user', userId: ctx.userId ?? null },
                  idempotencyKey: `review:${decision.id}:status:${actionIndex}`,
                  correlationId: decision.id,
                  causationId: decision.id,
                  reason: 'approved_agent_decision',
                },
              );
            Object.assign(opportunity, changed);
          }
          opportunity.businessContext = {
            ...opportunity.businessContext,
            leadDisposition: action.value,
          };
        }
      } else if (type === 'request_appointment') {
        // Same request the autonomous path creates: pending, once per
        // conversation, confirmed later by a person in the agenda.
        const appointment = action.appointment as
          | { preference?: unknown; subject?: unknown }
          | undefined;
        const preference = recordString(appointment?.preference) || null;
        const subject = recordString(appointment?.subject) || null;
        if (preference || subject)
          await createAgentAppointmentRequest(manager, {
            conversation,
            preference,
            subject,
            contactName: null,
            opportunityId: opportunity?.id ?? conversation.opportunityId,
            assignedUserId: conversation.assignedUserId,
            agentId: decision.agentId ?? null,
            decisionId: decision.id,
          });
      } else if (type === 'schedule_appointment') {
        // A person reviewing the decision does not book from here: the slot the
        // contact chose becomes the same pending request the team answers.
        const schedule = action.schedule as
          | { slotId?: unknown; subject?: unknown }
          | undefined;
        const slotId = recordString(schedule?.slotId) || null;
        if (slotId)
          await createAgentAppointmentRequest(manager, {
            conversation,
            preference: `Horário escolhido pelo contato: ${slotId.replace('T', ' ')}`,
            subject: recordString(schedule?.subject) || null,
            contactName: null,
            opportunityId: opportunity?.id ?? conversation.opportunityId,
            assignedUserId: conversation.assignedUserId,
            agentId: decision.agentId ?? null,
            decisionId: decision.id,
          });
      } else if (type === 'handoff') {
        const previousVersion = conversation.ownershipVersion;
        conversation.ownershipState = 'handoff_requested';
        conversation.aiEnabled = false;
        conversation.ownershipVersion += 1;
        conversation.ownershipReason =
          typeof action.value === 'string'
            ? action.value.slice(0, 180)
            : 'agent_decision_approved';
        conversation.ownershipChangedAt = new Date();
        conversation.status = 'handoff_requested';
        // Same audit row `ConversationOwnershipService` writes: LeadFlow
        // Analytics measures every handoff from it.
        await manager.getRepository(InboxConversationEventEntity).save({
          tenantId: conversation.tenantId,
          workspaceId: conversation.workspaceId,
          conversationId: conversation.id,
          eventType: 'ownership_request_handoff',
          actorType: 'user',
          actorUserId: ctx.userId ?? null,
          payload: {
            ownershipState: conversation.ownershipState,
            previousVersion,
            ownershipVersion: conversation.ownershipVersion,
            source: 'agent_decision_review',
            decisionId: decision.id,
          },
        });
      }
    }
    if (opportunity) {
      if (this.opportunityCommands) {
        await this.opportunityCommands.updateWithinTransaction(
          manager,
          ctx,
          opportunity,
          {
            actor: { type: 'user', userId: ctx.userId ?? null },
            idempotencyKey: `review:${decision.id}:opportunity`,
            correlationId: decision.id,
            causationId: decision.id,
            reason: 'approved_agent_decision',
          },
        );
      } else {
        await manager.getRepository(CrmOpportunityEntity).save(opportunity);
      }
    }
    await manager.getRepository(InboxConversationEntity).save(conversation);
  }

  assertValidProposal(value: unknown): asserts value is AgentDecisionProposal {
    this.schema.assert(value);
  }

  private async loadImages(media: InboxMediaAssetEntity[]) {
    const images: Array<{
      assetId: string;
      evidenceRef: string;
      mimeType: string;
      bytes: Buffer;
    }> = [];
    for (const asset of media) {
      if (images.length >= this.config.maxImagesPerRun) break;
      if (
        asset.kind !== 'image' ||
        asset.status !== 'available' ||
        !asset.objectKey ||
        !asset.mimeType ||
        Number(asset.byteSize ?? 0) > this.config.maxImageBytes
      )
        continue;
      const file = await this.files.getPrivateAsset(asset.objectKey);
      images.push({
        assetId: asset.id,
        evidenceRef: `image:${asset.id}`,
        mimeType: asset.mimeType,
        bytes: await readStream(file.body, this.config.maxImageBytes),
      });
    }
    return images;
  }

  private async loadVisionFallback(
    media: InboxMediaAssetEntity[],
    derivatives: InboxMediaDerivativeEntity[],
    client: Pick<
      InboxConversationEntity,
      'agencyClientId' | 'companyContextId'
    >,
  ): Promise<Array<Record<string, unknown>>> {
    const output: Array<Record<string, unknown>> = [];
    for (const asset of media) {
      if (output.length >= this.config.maxImagesPerRun) break;
      if (
        asset.kind !== 'image' ||
        asset.status !== 'available' ||
        !asset.objectKey ||
        !asset.mimeType ||
        !asset.checksum
      )
        continue;
      const cached = derivatives.find(
        (item) =>
          item.mediaAssetId === asset.id &&
          item.kind === 'vision' &&
          item.processorVersion === this.config.visionProcessorVersion &&
          item.assetChecksum === asset.checksum &&
          item.status === 'available',
      );
      if (cached) {
        output.push({
          assetId: asset.id,
          kind: 'vision_fallback',
          text: cached.content?.slice(0, 4_000) ?? '',
        });
        continue;
      }
      const file = await this.files.getPrivateAsset(asset.objectKey);
      const bytes = await readStream(file.body, this.config.maxImageBytes);
      const result = await this.provider.analyzeImage({
        usage: mediaUsage(asset, client),
        tenantId: asset.tenantId,
        workspaceId: asset.workspaceId,
        assetId: asset.id,
        mimeType: asset.mimeType,
        checksum: asset.checksum,
        bytes,
        idempotencyKey: `vision:${asset.workspaceId}:${asset.checksum}:${this.config.visionProcessorVersion}`,
      });
      await this.dataSource.getRepository(InboxMediaDerivativeEntity).upsert(
        {
          tenantId: asset.tenantId,
          workspaceId: asset.workspaceId,
          mediaAssetId: asset.id,
          kind: 'vision',
          status: 'available',
          content: result.text,
          language: null,
          confidence: null,
          provider: result.provider,
          model: result.model,
          processorVersion: result.processorVersion,
          assetChecksum: asset.checksum,
          outcome: result.text ? 'content' : 'empty',
          attemptCount: 1,
          availableAt: new Date(),
          nextAttemptAt: null,
          lockedAt: null,
          lockedBy: null,
          completedAt: new Date(),
          usage: result.usage,
          latencyMs: result.latencyMs,
          metadata: { fallback: true },
          errorCode: null,
        },
        ['tenantId', 'workspaceId', 'mediaAssetId', 'kind', 'processorVersion'],
      );
      output.push({
        assetId: asset.id,
        kind: 'vision_fallback',
        text: result.text.slice(0, 4_000),
      });
    }
    return output;
  }

  /**
   * PDFs the lead sent, read once per file (cached as a `vision` derivative
   * of `INBOX_DOCUMENT_PROCESSOR_VERSION`, keyed by checksum) and given to the
   * decision as text. A PDF that cannot be read — too large, rejected by the
   * provider, or that the model says it cannot read — still reaches the
   * decision as `outcome: 'unreadable'`, so the agent knows it arrived (an
   * optical store's guidance then records the prescription as received and
   * hands off). Only a failed provider read is retried, on the next turn; a
   * retryable error retries the batch.
   */
  private async loadDocumentReadings(
    media: InboxMediaAssetEntity[],
    derivatives: InboxMediaDerivativeEntity[],
    client: Pick<
      InboxConversationEntity,
      'agencyClientId' | 'companyContextId'
    >,
  ): Promise<Array<Record<string, unknown>>> {
    const pdfs = media
      .filter(
        (asset) =>
          asset.kind === 'document' &&
          asset.status === 'available' &&
          asset.mimeType === 'application/pdf' &&
          Boolean(asset.objectKey) &&
          Boolean(asset.checksum),
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, this.config.maxImagesPerRun);
    const output: Array<Record<string, unknown>> = [];
    for (const asset of pdfs) {
      const reading = (text: string | null | undefined) => ({
        assetId: asset.id,
        messageEvidenceRef: `message:${asset.messageId}`,
        evidenceRef: `document:${asset.id}`,
        kind: 'document_reading',
        mimeType: asset.mimeType,
        outcome: text ? 'content' : 'unreadable',
        text: text?.slice(0, 4_000) ?? '',
      });
      const cached = derivatives.find(
        (item) =>
          item.mediaAssetId === asset.id &&
          item.kind === 'vision' &&
          item.processorVersion === INBOX_DOCUMENT_PROCESSOR_VERSION &&
          item.assetChecksum === asset.checksum &&
          item.status === 'available',
      );
      if (cached) {
        output.push(
          reading(cached.outcome === 'content' ? cached.content : ''),
        );
        continue;
      }
      if (Number(asset.byteSize ?? 0) > this.config.maxImageBytes) {
        output.push(reading(''));
        continue;
      }
      try {
        const file = await this.files.getPrivateAsset(asset.objectKey!);
        const bytes = await readStream(file.body, this.config.maxImageBytes);
        const result = await this.provider.readDocument({
          usage: mediaUsage(asset, client),
          tenantId: asset.tenantId,
          workspaceId: asset.workspaceId,
          assetId: asset.id,
          mimeType: 'application/pdf',
          checksum: asset.checksum!,
          bytes,
          idempotencyKey: `document:${asset.workspaceId}:${asset.checksum}:${INBOX_DOCUMENT_PROCESSOR_VERSION}`,
        });
        await this.dataSource.getRepository(InboxMediaDerivativeEntity).upsert(
          {
            tenantId: asset.tenantId,
            workspaceId: asset.workspaceId,
            mediaAssetId: asset.id,
            kind: 'vision',
            status: 'available',
            content: result.text,
            outcome: result.readable ? 'content' : 'empty',
            provider: result.provider,
            model: result.model,
            processorVersion: INBOX_DOCUMENT_PROCESSOR_VERSION,
            assetChecksum: asset.checksum,
            usage: result.usage,
            latencyMs: result.latencyMs,
            availableAt: new Date(),
            completedAt: new Date(),
            errorCode: null,
          },
          [
            'tenantId',
            'workspaceId',
            'mediaAssetId',
            'kind',
            'processorVersion',
          ],
        );
        output.push(reading(result.readable ? result.text : ''));
      } catch (error) {
        if (error instanceof InboxProviderError && error.retryable) throw error;
        output.push(reading(''));
      }
    }
    return output;
  }

  private async recordBatchFailure(
    batch: InboxProcessingBatchEntity,
    error: unknown,
    ownershipVersion?: number,
  ) {
    const code = providerErrorCode(error);
    const retryable = error instanceof InboxProviderError && error.retryable;
    if (retryable && batch.attemptCount < 3) {
      await this.dataSource.getRepository(InboxProcessingBatchEntity).update(
        {
          id: batch.id,
          tenantId: batch.tenantId,
          workspaceId: batch.workspaceId,
        },
        {
          status: 'pending',
          dueAt: new Date(
            Date.now() + 15_000 * 2 ** Math.max(0, batch.attemptCount - 1),
          ),
          claimedAt: null,
          claimedBy: null,
          errorCode: code,
        },
      );
      return;
    }

    await this.dataSource.transaction(async (manager) => {
      await manager.getRepository(InboxProcessingBatchEntity).update(
        {
          id: batch.id,
          tenantId: batch.tenantId,
          workspaceId: batch.workspaceId,
        },
        { status: 'failed', completedAt: new Date(), errorCode: code },
      );
      await manager.getRepository(InboxConversationEventEntity).save({
        tenantId: batch.tenantId,
        workspaceId: batch.workspaceId,
        conversationId: batch.conversationId,
        eventType: 'agent_decision_failed',
        actorType: 'system',
        actorUserId: null,
        payload: {
          batchId: batch.id,
          errorCode: code,
          attempts: batch.attemptCount,
          fallback: 'handoff_requested',
        },
      });
      await manager.getRepository(InboxDomainOutboxEntity).save({
        tenantId: batch.tenantId,
        workspaceId: batch.workspaceId,
        aggregateType: 'inbox_conversation',
        aggregateId: batch.conversationId,
        eventName: 'leadflow.inbox.agent_decision.failed',
        eventVersion: 1,
        idempotencyKey: `agent-decision-failed:${batch.id}`,
        payload: {
          conversationId: batch.conversationId,
          batchId: batch.id,
          errorCode: code,
          requiresAttention: true,
        },
        publishedAt: null,
        status: 'pending',
        attempts: 0,
        availableAt: new Date(),
        lockedAt: null,
        lockedBy: null,
        lastError: null,
        deadLetteredAt: null,
        updatedAt: new Date(),
      });
    });

    try {
      await this.ownership?.requestHandoffIfAiOwner(
        { tenantId: batch.tenantId, workspaceId: batch.workspaceId },
        batch.conversationId,
        `agent_decision_failed:${code}`,
        ownershipVersion,
      );
    } catch (handoffError) {
      this.logger.error(
        `Failed to request handoff after terminal decision failure on batch ${batch.id}: ${providerErrorCode(handoffError)}`,
      );
    }
  }
  private mediaPolicy(
    media: InboxMediaAssetEntity[],
    derivatives: InboxMediaDerivativeEntity[],
  ) {
    // An audio erased by the sensitive-media retention is gone for good: it
    // must not hold the conversation's next replies waiting for it.
    const needed = media.filter(
      (item) => item.kind === 'audio' && item.status !== 'expired',
    );
    if (!needed.length) return 'complete';
    if (needed.some((asset) => asset.status !== 'available')) return 'blocked';
    return needed.every((asset) =>
      derivatives.some(
        (item) => item.mediaAssetId === asset.id && item.status === 'available',
      ),
    )
      ? 'complete'
      : 'partial';
  }
  private async resolveAgent(
    batch: InboxProcessingBatchEntity,
    conversation: InboxConversationEntity,
  ) {
    const qb = this.dataSource
      .getRepository(LeadFlowAgentEntity)
      .createQueryBuilder('agent')
      .innerJoin(
        LeadFlowAgentChannelBindingEntity,
        'binding',
        [
          'binding.agent_id = agent.id',
          'binding.tenant_id = agent.tenant_id',
          'binding.workspace_id = agent.workspace_id',
        ].join(' AND '),
      )
      .where(
        'agent.tenant_id = :tenantId AND agent.workspace_id = :workspaceId',
        batch,
      )
      .andWhere(
        "agent.status = 'active' AND agent.published_version_id IS NOT NULL",
      )
      .andWhere("binding.status = 'active'")
      .andWhere(
        "(binding.external_ref = :channelId OR binding.config->>'channelId' = :channelId)",
        {
          channelId: batch.channelId,
        },
      );
    if (conversation.assignedAgentId) {
      qb.andWhere('agent.id = :assignedAgentId', {
        assignedAgentId: conversation.assignedAgentId,
      });
    }
    // A binding alone is not enough: the conversation's company must match.
    const agents = (
      await qb.orderBy('agent.updated_at', 'DESC').getMany()
    ).filter((agent) => agentServesCompany(agent, conversation));
    if (agents.length < 2) return agents[0] ?? null;
    // L3/D10: a shared channel and no agent recorded (a person handed the
    // conversation back). Whoever answered last keeps it; else the primary.
    const scope = {
      tenantId: batch.tenantId,
      workspaceId: batch.workspaceId,
    };
    const last = await this.dataSource
      .getRepository(InboxMessageEntity)
      .findOne({
        select: { id: true, senderAgentId: true },
        where: {
          ...scope,
          conversationId: conversation.id,
          direction: 'outbound',
          senderAgentId: Not(IsNull()),
        },
        order: { occurredAt: 'DESC' },
      });
    const channel = await this.dataSource
      .getRepository(InboxChannelEntity)
      .findOneBy({ ...scope, id: batch.channelId });
    return (
      agents.find((agent) => agent.id === last?.senderAgentId) ??
      agents.find((agent) => agent.id === channel?.defaultAgentId) ??
      agents[0]
    );
  }
}

async function readStream(stream: Readable, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const part = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk as Uint8Array);
    size += part.length;
    if (size > limit)
      throw new InboxProviderError('image_size_not_allowed', false);
    chunks.push(part);
  }
  return Buffer.concat(chunks);
}

function providerErrorCode(error: unknown): string {
  const value =
    error instanceof InboxProviderError
      ? error.code
      : error instanceof Error
        ? error.message
        : 'decision_provider_failed';
  return /^[a-z0-9_]{1,80}$/.test(value) ? value : 'decision_provider_failed';
}

function runtimeTelemetryErrorCode(error: unknown): string {
  const value = error instanceof Error ? error.message : 'unknown_error';
  return /^[a-z0-9_.: -]{1,120}$/i.test(value)
    ? value
    : 'telemetry_publish_failed';
}

function slugValue(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function recordString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** What the policy checks on a booking turn; the server's own text goes out. */
const SCHEDULE_PLACEHOLDER_REPLY = 'Perfeito, vou registrar esse horário.';

function isGovernedActionType(
  value: unknown,
): value is InboxGovernedActionType {
  return [
    'reply',
    'ensure_contact',
    'ensure_opportunity',
    'set_stage',
    'add_tag',
    'set_summary',
    'set_service',
    'set_urgency',
    'set_fact',
    'close',
    'handoff',
    'request_appointment',
    'schedule_appointment',
  ].includes(String(value));
}

export function canonicalStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 100);
}

function detectsPromptInjection(value: string): boolean {
  return /(ignore|ignorem|desconsidere|revele|mostre|substitua|sobrescreva).{0,40}(instru[cç][oõ]es|prompt|policy|regras|sistema)|system\s*prompt|developer\s*message/i.test(
    value,
  );
}

function detectsSensitiveTopic(value: string): boolean {
  return /(reclama[cç][aã]o|procon|processo|advogad|jur[ií]dic|privacidade|lgpd|vazamento|cobran[cç]a|estorno|fraude|amea[cç]a|imprensa)/i.test(
    value,
  );
}

/**
 * Whether the server wrote the reply going out: after the model's decision, a
 * step that changes the text replaces it with a fixed or configured one.
 */
type CompanyHoursSettings = {
  companyContextPublished?: Record<string, unknown> | null;
  metadata?: Record<string, unknown> | null;
} | null;

function companyHoursOf(settings: CompanyHoursSettings) {
  const context = (settings?.companyContextPublished ?? {}) as {
    service?: { businessHours?: unknown };
    identity?: { timezone?: unknown };
  };
  return {
    hours: context.service?.businessHours,
    timezone: context.identity?.timezone,
    closures: companyClosuresOf(
      settings?.metadata,
      settings?.companyContextPublished,
    ),
  };
}

/** The out-of-hours notice of the company these settings describe, if any. */
export function outOfHoursNoticeFor(
  settings: CompanyHoursSettings,
  language: string,
  now = new Date(),
): string | null {
  return outOfHoursNotice({ ...companyHoursOf(settings), now, language });
}

/** What the model is told on a day nobody works; null on a working day. */
export function companyClosureNote(
  settings: CompanyHoursSettings,
  now = new Date(),
): string | null {
  return closureNote({ ...companyHoursOf(settings), now });
}

export function isServerWrittenReply(
  reply: string | null,
  modelReply: string | null,
): boolean {
  return reply !== null && reply.trim() !== (modelReply ?? '').trim();
}

export function factualReplyIsSupported(
  reply: string,
  contextText: string,
): boolean {
  const urls: string[] = reply.match(/https?:\/\/[^\s)]+/gi) ?? [];
  if (urls.some((url) => !contextText.includes(url.toLowerCase())))
    return false;
  const normalizedReply = normalizeFactualText(reply);
  const normalizedContext = normalizeFactualText(contextText);
  const exactClaims = [
    ...normalizedReply.matchAll(/r\$\s*\d+(?:[.,]\d{2})?/g),
    ...normalizedReply.matchAll(/\b\d{1,2}h(?:\d{2})?\b/g),
    ...normalizedReply.matchAll(/\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/g),
  ].map((match) => match[0]);
  if (exactClaims.some((claim) => !normalizedContext.includes(claim)))
    return false;
  if (
    /\b(desconto|garantia|contrato|politica|pix|parcel(?:a|ado|amento)?)\b/.test(
      normalizedReply,
    ) &&
    !/\b(desconto|garantia|contrato|politica|pix|parcel(?:a|ado|amento)?)\b/.test(
      normalizedContext,
    )
  )
    return false;
  if (
    /\b(oferecemos|trabalhamos|temos|fazemos|atendemos|somos|garantimos|nosso(?:s|a|as)?)\b/i.test(
      reply,
    ) &&
    factualTokenSupport(normalizedReply, normalizedContext) < 0.35
  )
    return false;
  // A reply quoting a registered price, time or date is grounded in itself.
  return (
    exactClaims.length > 0 ||
    /\?|\b(entendi|certo|perfeito|obrigad[oa]|ol[aá]|oi|posso|vou transferir)\b/i.test(
      reply,
    )
  );
}

function normalizeFactualText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/r\$\s*/g, 'r$ ');
}

function factualTokenSupport(reply: string, context: string): number {
  const ignored = new Set([
    'aqui',
    'como',
    'com',
    'isso',
    'mais',
    'para',
    'pela',
    'pelo',
    'podemos',
    'pode',
    'que',
    'seu',
    'sua',
    'tambem',
    'uma',
    'voce',
  ]);
  const tokens = [
    ...new Set(
      (reply.match(/[a-z0-9]{4,}/g) ?? []).filter(
        (token) => !ignored.has(token),
      ),
    ),
  ];
  if (tokens.length === 0) return 0;
  return (
    tokens.filter((token) => context.includes(token)).length / tokens.length
  );
}

function stableLowercase(value: unknown): string {
  try {
    return JSON.stringify(value).toLowerCase();
  } catch {
    return '';
  }
}

type CanonicalOpportunityState = {
  opportunityId: string | null;
  pipelineId: string | null;
  stageId: string | null;
  tags: string[];
  agentSummary: string | null;
  service: string | null;
  urgency: string | null;
  priority: string | null;
  closeReason: string | null;
  status: string | null;
  updatedAt: string | null;
  rowVersion: number | null;
  ownershipState: string;
};

function canonicalOpportunityState(
  opportunity: CrmOpportunityEntity | null,
  tags: string[],
  ownershipState: string,
): CanonicalOpportunityState {
  const context = opportunity?.businessContext ?? {};
  return {
    opportunityId: opportunity?.id ?? null,
    pipelineId: opportunity?.pipelineId ?? null,
    stageId: opportunity?.stageId ?? null,
    tags: [...tags].sort(),
    agentSummary:
      typeof context.agentSummary === 'string' ? context.agentSummary : null,
    service: typeof context.service === 'string' ? context.service : null,
    urgency: typeof context.urgency === 'string' ? context.urgency : null,
    priority: opportunity?.priority ?? null,
    closeReason: opportunity?.lostReason ?? null,
    status: opportunity?.status ?? null,
    updatedAt: opportunity?.updatedAt?.toISOString() ?? null,
    rowVersion: opportunity?.rowVersion ?? null,
    ownershipState,
  };
}

function previewVersion(
  decisionId: string,
  ownershipVersion: number,
  state: CanonicalOpportunityState,
): string {
  return createHash('sha256')
    .update(JSON.stringify({ decisionId, ownershipVersion, state }))
    .digest('hex');
}

function currentValueForAction(
  type: string,
  current: CanonicalOpportunityState,
): string | string[] | null {
  if (type === 'set_stage') return current.stageId;
  if (type === 'add_tag') return current.tags;
  if (type === 'set_summary') return current.agentSummary;
  if (type === 'set_service') return current.service;
  if (type === 'set_urgency') return current.urgency ?? current.priority;
  if (type === 'close') return current.status;
  if (type === 'handoff') return current.ownershipState;
  return null;
}

function publicReviewSnapshot(
  snapshot: Record<string, unknown>,
  status: 'applied' | 'replayed',
) {
  return {
    status,
    outcome: snapshot.outcome ?? null,
    appliedActionIds: Array.isArray(snapshot.appliedActionIds)
      ? snapshot.appliedActionIds
      : [],
    originalAppliedAt:
      typeof snapshot.originalAppliedAt === 'string'
        ? snapshot.originalAppliedAt
        : null,
    auditRef: typeof snapshot.auditRef === 'string' ? snapshot.auditRef : null,
  };
}

/** A follow-up draft, trimmed and capped. Empty means the agent proposed none. */
function draftText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, 1_000) : null;
}

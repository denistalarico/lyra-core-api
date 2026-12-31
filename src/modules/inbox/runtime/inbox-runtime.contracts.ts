import type {
  AiUsageContext,
  AiUsageSubject,
} from '../../ai-costs/ai-usage-recorder.service';
import type { AgentDisposition } from '../../leadflow-agents/catalog/agent-disposition.catalog';
import type { InboundKind } from '../../leadflow-agents/catalog/agent-inbound-filter.catalog';
import type { AgentIntent } from '../../leadflow-agents/catalog/agent-scope.catalog';
import type {
  SupportSensitiveTopic,
  SupportTurn,
} from '../../leadflow-agents/catalog/agent-support.catalog';

export type InboxProviderUsage = {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  audioSeconds?: number;
  images?: number;
  estimatedCostUsd?: number;
};

export type AudioTranscriptionInput = {
  /** Attribution of the paid call in the AI cost ledger. */
  usage: AiUsageSubject;
  tenantId: string;
  workspaceId: string;
  assetId: string;
  mimeType: string;
  byteSize: number;
  checksum: string;
  bytes: Buffer;
  expectedLanguage?: string;
  correlationId: string;
  idempotencyKey: string;
};

export type AudioTranscriptionResult = {
  outcome: 'content' | 'empty' | 'indeterminate';
  text: string;
  language: string | null;
  confidence: number | null;
  provider: string;
  model: string;
  processorVersion: string;
  usage: InboxProviderUsage;
  startedAt: Date;
  completedAt: Date;
  latencyMs: number;
  attempts?: number;
};

export interface AudioTranscriptionProvider {
  transcribe(input: AudioTranscriptionInput): Promise<AudioTranscriptionResult>;
}

export type VisionAnalysisInput = {
  /** Attribution of the paid call in the AI cost ledger. */
  usage: AiUsageSubject;
  tenantId: string;
  workspaceId: string;
  assetId: string;
  mimeType: string;
  checksum: string;
  bytes: Buffer;
  idempotencyKey: string;
};

export type VisionAnalysisResult = {
  text: string;
  provider: string;
  model: string;
  processorVersion: string;
  usage: InboxProviderUsage;
  latencyMs: number;
  attempts?: number;
};

export interface VisionAnalysisProvider {
  analyzeImage(input: VisionAnalysisInput): Promise<VisionAnalysisResult>;
}

export type StageTransitionProposal = {
  opportunityId: string;
  fromStageId: string;
  toStageId: string;
  reasonCode: string;
  evidenceRefs: string[];
  confidence: number;
  playbookPhase?: string | null;
  playbookVersion?: number | null;
  transitionPolicyVersion: number;
};

export type AgentDecisionFlow = {
  node_id: string;
  transition: 'stay' | 'advance' | 'branch' | 'handoff' | 'end';
  branch_id: string | null;
};

/**
 * What the contact asked for when the agent requests an appointment: the day
 * and time they prefer, in their words, and what it is for. Never a confirmed
 * date: the team confirms it in the agenda.
 */
export type AgentAppointmentRequest = {
  preference: string | null;
  subject: string | null;
};

/**
 * The slot the contact picked from the ones the server offered (AG7). The id is
 * the slot's local start (`YYYY-MM-DDTHH:mm`); the server re-checks it against
 * the agenda and only then books. Never a date the model made up.
 */
export type AgentScheduleAppointment = {
  slot_id: string;
  subject: string | null;
};

/**
 * What a Support reply is and the sensitive subject the contact raised (AG9).
 * The model only reports; when a person takes over is the server's
 * (`agent-support.ts`).
 */
export type AgentSupportSignal = {
  turn: SupportTurn;
  sensitive_topic: SupportSensitiveTopic | null;
};

export type AgentDecisionV1 = {
  schema_version: 1;
  reply: string | null;
  /**
   * The two follow-up drafts, for the attempts that answer inside the messaging
   * window: `follow_text` is the same-day one and `follow_text_next_day` the
   * one for the day after. The agent writes them while it still has the
   * conversation in front of it — a follow-up composed a day later, from a
   * template, is the generic nudge everyone ignores. Both are drafts: nothing
   * is sent until the cadence comes due, and the card can still be edited.
   */
  follow_text: string | null;
  follow_text_next_day: string | null;
  stage_key: string | null;
  stage_name: string | null;
  tags: string[];
  handoff: boolean;
  handoff_reason: string | null;
  /**
   * Para onde o handoff vai, entre as rotas que o agente de Recepção cadastrou
   * ("quando o contato quiser X → pessoa Y"). Enum fechado nos ids cadastrados;
   * null = sem rota que combine (vale a rota padrão, se houver). Ausente nas
   * decisões antigas e nos agentes sem rotas: o handoff é o de sempre.
   */
  handoff_route_id?: string | null;
  agent_summary: string;
  service: string | null;
  urgency: 'low' | 'normal' | 'high' | 'urgent';
  close_reason: string | null;
  confidence: number;
  evidence_refs: string[];
  extracted_facts: Array<{
    field_key: string;
    proposed_target: string | null;
    value: string | number | boolean | null;
    evidence_refs: string[];
    confidence: number;
    requires_confirmation: boolean;
    update_intent: 'observe' | 'enrich' | 'correct';
  }>;
  recommended_cta: {
    key: string;
    status: 'pending' | 'presented' | 'accepted' | 'refused';
    evidence_refs: string[];
  } | null;
  proposed_phase: string | null;
  stage_transition: StageTransitionProposal | null;
  /**
   * Where the conversation stands in the agent's attendance flow after this
   * reply. Null (or absent) for agents that work from text. The server accepts
   * only a legal move from the stored state (`attendance-flow.graph.ts`).
   */
  flow?: AgentDecisionFlow | null;
  /**
   * The subject of the contact's last request, classified from a closed list.
   * The server compares it with what the agent's role handles (§4.11). Absent
   * on decisions stored before it existed and on the supervised mock: the
   * scope rule does not apply to what was not classified.
   */
  intent?: AgentIntent | null;
  /**
   * How the contact's last message bears on ending the conversation (§8A.3),
   * classified from a closed list. The server decides what follows from it
   * (`agent-disposition.ts`): evidence, confidence and the company-wide mode
   * gate any close. Absent on decisions stored before it existed and on the
   * supervised mock: nothing ends on what was not classified.
   */
  disposition?: AgentDisposition | null;
  /**
   * Who is writing (§8B.3), classified from a closed list. The server only acts
   * on it for a first contact (`inbound-classification.ts`). Absent on
   * decisions stored before it existed and on the supervised mock.
   */
  inbound_kind?: InboundKind | null;
  /**
   * The request for an appointment the contact just made (AG6). Only the roles
   * and flows that may ask carry it; the server creates the agenda request
   * (once per conversation) and the team confirms. Absent on older decisions.
   */
  appointment_request?: AgentAppointmentRequest | null;
  /**
   * The slot the contact chose, for the roles that book (AG7, Vendas). The
   * server books it or answers with other times; the reply the contact reads is
   * the server's. Absent on older decisions.
   */
  schedule_appointment?: AgentScheduleAppointment | null;
  /**
   * Support only (AG9): what this reply is (solution, clarification, no basis)
   * and the sensitive subject raised, if any. The server counts attempts and
   * applies the transfers; null for every other role and on older decisions.
   */
  support?: AgentSupportSignal | null;
  proposed_actions: Array<{
    type:
      | 'set_stage'
      | 'add_tag'
      | 'set_summary'
      | 'set_service'
      | 'set_urgency'
      | 'close'
      | 'handoff';
    value?: string | null;
  }>;
};

export type AgentDecisionInput = {
  /** Attribution of the paid call in the AI cost ledger. */
  usage: AiUsageContext;
  tenantId: string;
  workspaceId: string;
  correlationId: string;
  idempotencyKey: string;
  agent: { id: string | null; versionId: string | null; snapshot: unknown };
  businessMode: string;
  workspaceConfig: Record<string, unknown>;
  contact: { id: string | null; displayName?: string | null };
  opportunity: Record<string, unknown> | null;
  ownership: { state: string; version: number };
  allowedActions: string[];
  /**
   * Canonical evidence identifiers present in the scoped conversation input.
   * The provider uses this list to constrain Structured Outputs; the runtime
   * still validates the returned identifiers independently before persisting.
   */
  allowedEvidenceRefs: string[];
  /**
   * Ids the attendance flow declares. They close the `flow` field of the
   * structured output, so the model cannot name a step that does not exist.
   * Absent for an agent without a flow.
   */
  flow?: { nodeIds: string[]; branchIds: string[] } | null;
  /**
   * Ids das rotas de transferência do agente. Fecham `handoff_route_id` da
   * saída estruturada. Ausente (ou vazio) para um agente sem rotas.
   */
  handoffRouteIds?: string[];
  /**
   * Opens `appointment_request` in the structured output. False (or absent):
   * the field can only be null, so an agent that may not ask never can.
   */
  appointmentRequest?: boolean;
  /** Opens `schedule_appointment`: the agent books from the offered slots. */
  appointmentSchedule?: boolean;
  /** Opens `support`: a Support agent reports its turn and the sensitive subject. */
  supportSignals?: boolean;
  systemPolicy: string;
  untrustedData: string;
  promptVersion: string;
  promptHash: string;
  images: Array<{
    assetId: string;
    evidenceRef: string;
    mimeType: string;
    bytes: Buffer;
  }>;
  repairAttempt: boolean;
};

export type AgentDecisionResult = {
  decision: unknown;
  provider: string;
  model: string;
  usage: InboxProviderUsage;
  latencyMs: number;
  attempts?: number;
};

export interface AgentDecisionProvider {
  decide(input: AgentDecisionInput): Promise<AgentDecisionResult>;
  supportsMultimodal(): boolean;
}

export class InboxProviderError extends Error {
  constructor(
    public readonly code: string,
    public readonly retryable: boolean,
    public readonly attempts = 0,
    public readonly usage?: InboxProviderUsage,
  ) {
    super(code);
  }
}

/** The close reasons an agent decision may carry. */
export const AGENT_CLOSE_REASONS: ReadonlySet<string> = new Set([
  'not_a_lead',
  'mistake',
  'out_of_scope',
  'lost',
  'archived',
]);

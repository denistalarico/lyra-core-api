import {
  activeAttendanceFlow,
  type AgentAttendance,
} from '../../leadflow-agents/catalog/agent-attendance.catalog';
import type {
  AttendanceFlow,
  AttendanceFlowState,
} from '../../leadflow-agents/catalog/attendance-flow.catalog';
import {
  allFlowCollects,
  requiredFlowFields,
  resolveFlowState,
} from '../../leadflow-agents/catalog/attendance-flow.graph';
import { LeadFlowAgentType } from '../../leadflow-agents/enums/leadflow-agent-type.enum';
import {
  resolveAgentRolePolicy,
  type AgentRolePolicy,
} from '../../leadflow-agents/catalog/agent-role-policy.catalog';
import { getCatalogConversationPlaybook } from '../../leadflow-settings/catalog/business-mode-templates.catalog';
import type { LeadFlowBusinessModeTemplateEntity } from '../../leadflow-settings/entities/leadflow-business-mode-template.entity';
import {
  readConversationPlaybook,
  type ConversationPlaybook,
} from '../../leadflow-settings/types/conversation-playbook.types';
import type { AgentPromptProfile } from './agent-prompt-profile';

/**
 * Pieces of the decision input shared by the live runtime and the agent
 * simulation. They live here, and not inline in the runtime, so the simulation
 * cannot drift from what a real conversation sends to the model.
 */

/**
 * The Business Mode playbook as this agent's role runs it. The persisted
 * playbook wins only when it is at least as new as the catalog's; the role then
 * decides when a CTA becomes mandatory (a support agent is never forced to
 * pitch), and the agent's own script of essential information replaces the
 * mode's. The same object feeds the prompt and `assertDecision`, so the model
 * is told exactly the rule it is held to.
 */
export function selectConversationPlaybook(
  template: LeadFlowBusinessModeTemplateEntity | null,
  businessMode: string,
  agentType: string | null | undefined,
  attendance?: AgentAttendance | null,
  flowState?: AttendanceFlowState | null,
): ConversationPlaybook | null {
  const persisted = readConversationPlaybook(template?.metadata);
  const catalog = getCatalogConversationPlaybook(businessMode);
  const playbook =
    persisted && persisted.version >= (catalog?.version ?? 0)
      ? persisted
      : (catalog ?? persisted);
  return playbookForAttendance(
    playbookForRole(playbook, resolveAgentRolePolicy(agentType)),
    attendance ?? null,
    flowState ?? null,
  );
}

/**
 * The flow the runtime walks, or null. A flow needs the Business Mode playbook
 * (it carries the conversation state and the fact rules), so an agent whose mode
 * has none falls back to its text configuration, in the prompt too.
 */
export function attendanceFlowFor(
  profile: AgentPromptProfile,
  playbook: ConversationPlaybook | null,
): { flow: AttendanceFlow | null; profile: AgentPromptProfile } {
  const flow = activeAttendanceFlow(profile.attendance);
  if (flow && playbook) return { flow, profile };
  if (flow && profile.attendance)
    return {
      flow: null,
      profile: {
        ...profile,
        attendance: { ...profile.attendance, mode: 'text' },
      },
    };
  return { flow: null, profile };
}

/**
 * The agent's script ("Informações essenciais") compiled into the playbook:
 * each item becomes an extractable field (stored on the opportunity under
 * `business_context.<key>`), the essential fields of the `qualify` phase, and —
 * except conditional items, which the model judges — what must be known before
 * a CTA. The version is kept, so governed stage transitions stay valid.
 */
export function playbookForAttendance(
  playbook: ConversationPlaybook | null,
  attendance: AgentAttendance | null,
  flowState: AttendanceFlowState | null = null,
): ConversationPlaybook | null {
  const flow = activeAttendanceFlow(attendance);
  if (flow && playbook) return playbookForFlow(playbook, flow, flowState);
  const script = attendance?.essentialInfo ?? [];
  if (!playbook || !script.length) return playbook;
  const keys = script.map((item) => item.key);
  const required = script
    .filter((item) => !item.onlyIf)
    .map((item) => item.key);
  const known = new Set(playbook.qualificationFields.map((rule) => rule.key));
  return {
    ...playbook,
    qualificationFields: [
      ...playbook.qualificationFields,
      ...script
        .filter((item) => !known.has(item.key))
        .map((item) => ({
          key: item.key,
          source: 'conversation' as const,
          requiredFor: ['qualification'],
          crmTarget: `business_context.${item.key}`,
          valueType: 'string' as const,
          overwritePolicy: 'human_verified_wins' as const,
        })),
    ],
    phases: playbook.phases.map((phase) =>
      phase.key === 'qualify' ? { ...phase, essentialFields: keys } : phase,
    ),
    ctaPolicy: {
      ...playbook.ctaPolicy,
      requiredContextFields: required,
      minimumContextFields: required.length,
    },
  };
}

/**
 * The flow compiled into the playbook, replacing the simple script: every
 * field any step collects becomes extractable (stored under
 * `business_context.<key>`), and what must be known before a CTA is only what
 * the active path asks for, since the steps of a branch the contact did not
 * take are never going to be filled. The flow's `invite` step decides when the
 * invitation happens, so the reply count that would force one is lifted.
 */
export function playbookForFlow(
  playbook: ConversationPlaybook,
  flow: AttendanceFlow,
  flowState: AttendanceFlowState | null,
): ConversationPlaybook {
  const required = requiredFlowFields(flow, resolveFlowState(flow, flowState));
  const known = new Set(playbook.qualificationFields.map((rule) => rule.key));
  return {
    ...playbook,
    qualificationFields: [
      ...playbook.qualificationFields,
      ...allFlowCollects(flow)
        .filter((collect) => !known.has(collect.key))
        .map((collect) => ({
          key: collect.key,
          source: 'conversation' as const,
          requiredFor: ['qualification'],
          crmTarget: `business_context.${collect.key}`,
          valueType: 'string' as const,
          overwritePolicy: 'human_verified_wins' as const,
        })),
    ],
    phases: playbook.phases.map((phase) =>
      phase.key === 'qualify' ? { ...phase, essentialFields: required } : phase,
    ),
    ctaPolicy: {
      ...playbook.ctaPolicy,
      requiredContextFields: required,
      minimumContextFields: required.length,
      maxAgentRepliesWithoutCta: null,
      alternativeFields: Object.fromEntries(
        flow.nodes
          .flatMap((node) => node.collects ?? [])
          .flatMap((collect) =>
            collect.alternative ? [[collect.key, collect.alternative.key]] : [],
          ),
      ),
    },
  };
}

/**
 * Capabilities a CTA may depend on that are actually enforced here. Only paid
 * add-ons are: `appointments` and `human_handoff` stay informative.
 */
const GATED_CAPABILITIES = new Set(['forms']);

/**
 * Drops every CTA whose add-on is not on, from the policy and from each phase,
 * so the model is never offered (and `assertDecision` never accepts) a form
 * the workspace does not have. Unknown availability counts as off.
 */
export function playbookForCapabilities(
  playbook: ConversationPlaybook | null,
  available: Partial<Record<string, boolean>>,
): ConversationPlaybook | null {
  if (!playbook) return playbook;
  const blocked = new Set(
    Object.entries(playbook.ctaPolicy.requiresOperationalCapability ?? {})
      .filter(
        ([, capability]) =>
          GATED_CAPABILITIES.has(capability) && available[capability] !== true,
      )
      .map(([cta]) => cta),
  );
  if (!blocked.size) return playbook;
  const keep = (ctas: string[]) => ctas.filter((cta) => !blocked.has(cta));
  return {
    ...playbook,
    phases: playbook.phases.map((phase) => ({
      ...phase,
      allowedCtas: keep(phase.allowedCtas),
    })),
    ctaPolicy: {
      ...playbook.ctaPolicy,
      allowed: keep(playbook.ctaPolicy.allowed),
    },
  };
}

/** Asks for the Forms add-on only when the playbook has a CTA that needs it. */
export async function playbookWithAddons(
  playbook: ConversationPlaybook | null,
  isFormsEnabled: () => Promise<boolean>,
): Promise<ConversationPlaybook | null> {
  const needsForms = Object.values(
    playbook?.ctaPolicy.requiresOperationalCapability ?? {},
  ).includes('forms');
  return playbookForCapabilities(playbook, {
    forms: needsForms ? await isFormsEnabled() : false,
  });
}

export function playbookForRole(
  playbook: ConversationPlaybook | null,
  rolePolicy: AgentRolePolicy,
): ConversationPlaybook | null {
  const required = rolePolicy.ctaPolicy.requiredAfterReplies;
  if (!playbook || required === 'playbook') return playbook;
  return {
    ...playbook,
    ctaPolicy: { ...playbook.ctaPolicy, maxAgentRepliesWithoutCta: required },
  };
}

/**
 * The agent's role decides which commercial actions it may attempt; the stage
 * transition is additionally gated by the governed catalog. Offering only
 * role-permitted actions keeps the model from proposing what the planner would
 * refuse anyway (the planner still enforces it server-side).
 */
/**
 * The agent can ask the team for an appointment only where the role allows it
 * and its flow has the "Agendar" step: the request is that step's outcome.
 */
export function appointmentRequestOpen(
  roleAllows: ReadonlySet<string>,
  flow: { nodes: ReadonlyArray<{ type: string }> } | null | undefined,
): boolean {
  return (
    roleAllows.has('request_appointment') &&
    Boolean(flow?.nodes.some((node) => node.type === 'schedule'))
  );
}

/**
 * The roles that book (AG7) do so only at the "Agendar" step and only while the
 * server has free slots to offer. Without them the same step falls back to the
 * request for the team (AG6): the two are never open together.
 */
export function appointmentScheduleOpen(
  roleAllows: ReadonlySet<string>,
  flow: { nodes: ReadonlyArray<{ type: string }> } | null | undefined,
  slotsAvailable: boolean,
): boolean {
  return (
    slotsAvailable &&
    roleAllows.has('schedule_appointment') &&
    Boolean(flow?.nodes.some((node) => node.type === 'schedule'))
  );
}

/**
 * The appointment actions belong to the "Agendar" step (AG6/AG7): the server
 * accepts them only when the conversation stands on that step (before this
 * reply) or the decision itself moves onto it. A schedule step elsewhere in the
 * graph does not open them.
 */
export function atScheduleStep(
  flow:
    | { nodes: ReadonlyArray<{ id: string; type: string }> }
    | null
    | undefined,
  currentNodeId: string | null | undefined,
  decisionNodeId: string | null | undefined,
): boolean {
  return Boolean(
    flow?.nodes.some(
      (node) =>
        node.type === 'schedule' &&
        (node.id === currentNodeId || node.id === decisionNodeId),
    ),
  );
}

/**
 * F1/D9 — the flow as far as the agenda goes: null while the Agendamentos
 * add-on is off, which closes both appointment actions. The add-on is only read
 * for a flow that has the "Agendar" step.
 */
export async function agendaFlowFor<
  T extends { nodes: ReadonlyArray<{ type: string }> },
>(
  flow: T | null | undefined,
  isAppointmentsEnabled: () => Promise<boolean>,
): Promise<T | null> {
  if (!flow?.nodes.some((node) => node.type === 'schedule'))
    return flow ?? null;
  return (await isAppointmentsEnabled()) ? flow : null;
}

export function resolveDecisionActions(
  agentType: string | null | undefined,
  catalogAllowsStageTransition: boolean,
  flow: { nodes: ReadonlyArray<{ type: string }> } | null = null,
  slotsAvailable = false,
) {
  const rolePolicy = resolveAgentRolePolicy(agentType);
  const roleAllows = new Set<string>(rolePolicy.allowedDecisionActions);
  const appointmentSchedule = appointmentScheduleOpen(
    roleAllows,
    flow,
    slotsAvailable,
  );
  const appointmentRequest =
    !appointmentSchedule && appointmentRequestOpen(roleAllows, flow);
  const canProposeStage =
    catalogAllowsStageTransition && roleAllows.has('set_stage');
  const allowedActions = [
    ...(canProposeStage ? ['set_stage'] : []),
    'add_tag',
    'set_summary',
    'set_service',
    'set_urgency',
    'set_fact',
    'close',
    'handoff',
    ...(appointmentRequest ? ['request_appointment'] : []),
    ...(appointmentSchedule ? ['schedule_appointment'] : []),
  ].filter((action) => action === 'set_stage' || roleAllows.has(action));
  return {
    rolePolicy,
    roleAllows,
    allowedActions,
    appointmentRequest,
    appointmentSchedule,
    // AG9: only a Support agent reports its turn; the others answer null.
    supportSignals: rolePolicy.type === LeadFlowAgentType.Support,
  };
}

export function businessModeInstructionFor(
  template: LeadFlowBusinessModeTemplateEntity | null,
  businessMode: string,
  conversationPlaybook: ConversationPlaybook | null,
) {
  return template
    ? {
        prompt: template.agentPromptTemplate,
        conversionGoals: template.conversionGoals,
        // Only the facts the model may extract; the CRM-only fields (confirmed
        // dates, totals) stay out of the prompt.
        qualificationFields: template.qualificationFields.filter(
          (field) => field.agentExtractable !== false,
        ),
        handoffRules: template.handoffRules,
        recommendedApps: template.recommendedApps,
        conversationPlaybook,
      }
    : { key: businessMode };
}

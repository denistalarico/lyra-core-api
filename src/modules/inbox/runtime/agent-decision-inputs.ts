import type { AgentAttendance } from '../../leadflow-agents/catalog/agent-attendance.catalog';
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
  );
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
): ConversationPlaybook | null {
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
export function resolveDecisionActions(
  agentType: string | null | undefined,
  catalogAllowsStageTransition: boolean,
) {
  const rolePolicy = resolveAgentRolePolicy(agentType);
  const roleAllows = new Set<string>(rolePolicy.allowedDecisionActions);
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
  ].filter((action) => action === 'set_stage' || roleAllows.has(action));
  return { rolePolicy, roleAllows, allowedActions };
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
        qualificationFields: template.qualificationFields,
        handoffRules: template.handoffRules,
        recommendedApps: template.recommendedApps,
        conversationPlaybook,
      }
    : { key: businessMode };
}

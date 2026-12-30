import {
  AGENT_INTENTS,
  AGENT_INTENT_SPEC,
  AGENT_SCOPE_HANDOFF_REPLY,
  isAgentIntent,
  type AgentIntent,
  type AgentRedirectMode,
  type AgentScope,
} from '../../leadflow-agents/catalog/agent-scope.catalog';
import { resolveAgentRolePolicy } from '../../leadflow-agents/catalog/agent-role-policy.catalog';
import { LeadFlowAgentType } from '../../leadflow-agents/enums/leadflow-agent-type.enum';
import type {
  AgentDecisionFlow,
  AgentDecisionV1,
} from './inbox-runtime.contracts';

/**
 * Scope by role (§4.11): support does not sell, sales does not provide support.
 *
 * The model classifies the subject (`decision.intent`); everything after that is
 * the server's: which subjects the role handles, how the others are redirected,
 * the text sent to the contact, and the limit of one redirect per subject in a
 * conversation. These are pure functions so the runtime, the simulation and the
 * golden cases read the same rules.
 */

/** Where the conversation remembers what it already redirected. */
export const SCOPE_METADATA_KEY = 'leadflowScope';

export type ScopeRedirectRecord = {
  mode: AgentRedirectMode | 'insisting' | 'violation';
  at: string;
  decisionId: string;
};

export type ScopeRedirects = Partial<Record<AgentIntent, ScopeRedirectRecord>>;

/** The subjects already redirected in this conversation. */
export function readScopeRedirects(
  metadata: Record<string, unknown> | null | undefined,
): ScopeRedirects {
  const stored = metadata?.[SCOPE_METADATA_KEY];
  const redirects =
    stored && typeof stored === 'object' && !Array.isArray(stored)
      ? (stored as Record<string, unknown>).redirects
      : null;
  if (!redirects || typeof redirects !== 'object' || Array.isArray(redirects))
    return {};
  const result: ScopeRedirects = {};
  for (const [intent, record] of Object.entries(redirects)) {
    if (!isAgentIntent(intent) || !record || typeof record !== 'object')
      continue;
    result[intent] = record as ScopeRedirectRecord;
  }
  return result;
}

/**
 * A reception working from a flow receives a buyer through it: the flow's
 * transfer step is the redirect, and handing off on the spot would skip every
 * step and field before it. A redirect the operator chose still wins.
 */
export function flowReceivesSales(
  agentType: string | null | undefined,
  scope: AgentScope | null | undefined,
  followsFlow: boolean,
): boolean {
  return (
    followsFlow &&
    resolveAgentRolePolicy(agentType).type === LeadFlowAgentType.Reception &&
    !scope?.redirects?.sales_interest
  );
}

/** Subjects the agent answers: fixed by the role, except for `custom`. */
export function handledIntents(
  agentType: string | null | undefined,
  scope?: AgentScope | null,
  followsFlow = false,
): Set<AgentIntent> {
  const role = resolveAgentRolePolicy(agentType);
  const handled = new Set<AgentIntent>(
    role.type === LeadFlowAgentType.Custom && scope?.handles
      ? scope.handles
      : role.scope.handles,
  );
  if (flowReceivesSales(agentType, scope, followsFlow))
    handled.add('sales_interest');
  handled.add('other');
  return handled;
}

export type ScopeRedirectPlan =
  | { mode: 'inform_channel'; text: string }
  | { mode: 'handoff_team'; reason: string; channelMissing: boolean };

/**
 * How one subject outside the role is redirected: what the operator chose, else
 * the role's default. `inform_channel` without a text falls back to a person —
 * a redirect never ends in silence.
 */
export function planScopeRedirect(
  agentType: string | null | undefined,
  scope: AgentScope | null | undefined,
  intent: AgentIntent,
): ScopeRedirectPlan {
  const configured = scope?.redirects?.[intent];
  const mode =
    configured?.mode ?? resolveAgentRolePolicy(agentType).scope.defaultRedirect;
  const text = mode === 'inform_channel' ? configured?.text?.trim() : '';
  if (mode === 'inform_channel' && text)
    return { mode: 'inform_channel', text };
  return {
    mode: 'handoff_team',
    reason: `route:${AGENT_INTENT_SPEC[intent].routeKey}`,
    channelMissing: mode === 'inform_channel',
  };
}

export type ScopeOutcome =
  | { kind: 'in_scope' }
  | {
      kind: 'redirect';
      intent: AgentIntent;
      plan: ScopeRedirectPlan;
    }
  | { kind: 'insisting'; intent: AgentIntent; reason: 'scope_insisting' };

/**
 * What the scope asks of this decision. A subject the role does not handle is
 * redirected once; the same subject again in the conversation goes to a person.
 * An unclassified decision (no `intent`) and `other` are never enforced.
 */
export function resolveAgentScope(input: {
  agentType: string | null | undefined;
  scope?: AgentScope | null;
  intent: AgentIntent | null | undefined;
  redirected?: ScopeRedirects;
  /** The agent is walking an attendance flow in this turn. */
  followsFlow?: boolean;
}): ScopeOutcome {
  const { intent } = input;
  if (!intent || !isAgentIntent(intent) || intent === 'other')
    return { kind: 'in_scope' };
  if (
    handledIntents(input.agentType, input.scope, input.followsFlow).has(intent)
  )
    return { kind: 'in_scope' };
  if (input.redirected?.[intent])
    return { kind: 'insisting', intent, reason: 'scope_insisting' };
  return {
    kind: 'redirect',
    intent,
    plan: planScopeRedirect(input.agentType, input.scope, intent),
  };
}

export type ScopeViolation = {
  code: 'decision_scope_violation';
  intent: AgentIntent;
  /** What the decision was missing. */
  required: 'handoff';
  handoffReason: string;
};

/**
 * The decision must carry what the outcome needs. Informing the channel needs
 * nothing from the model (the server sends the text); a person must be asked
 * for by the decision itself, because the handoff goes through its own flow
 * rules. A decision that already hands off satisfies any redirect: a person
 * taking over is the safest result.
 */
export function scopeViolation(
  decision: Pick<AgentDecisionV1, 'handoff'>,
  outcome: ScopeOutcome,
): ScopeViolation | null {
  if (outcome.kind === 'in_scope' || decision.handoff) return null;
  if (outcome.kind === 'insisting')
    return {
      code: 'decision_scope_violation',
      intent: outcome.intent,
      required: 'handoff',
      handoffReason: outcome.reason,
    };
  if (outcome.plan.mode === 'inform_channel') return null;
  return {
    code: 'decision_scope_violation',
    intent: outcome.intent,
    required: 'handoff',
    handoffReason: outcome.plan.reason,
  };
}

/** The commercial writes a subject outside the role must never carry. */
function withoutCommercialMoves(decision: AgentDecisionV1): AgentDecisionV1 {
  return {
    ...decision,
    stage_key: null,
    stage_name: null,
    stage_transition: null,
    service: null,
    recommended_cta: null,
    follow_text: null,
    follow_text_next_day: null,
    proposed_actions: decision.proposed_actions.filter(
      (action) => action.type !== 'set_stage' && action.type !== 'set_service',
    ),
  };
}

/**
 * Applies the outcome to a validated decision: commercial moves dropped, the
 * channel text (ours, from the registry) replacing the model's reply, the
 * handoff reason made canonical. `stay` is the flow position to keep when the
 * agent works from a flow: a redirect does not advance it.
 */
export function applyScopeOutcome(
  decision: AgentDecisionV1,
  outcome: ScopeOutcome,
  stay?: AgentDecisionFlow | null,
): AgentDecisionV1 {
  if (outcome.kind === 'in_scope') return decision;
  const clean = withoutCommercialMoves(decision);
  if (outcome.kind === 'redirect' && outcome.plan.mode === 'inform_channel') {
    // The contact is told where to go; if the decision already asked for a
    // person, that stands and only the commercial moves are dropped.
    if (clean.handoff) return clean;
    return {
      ...clean,
      reply: outcome.plan.text,
      handoff: false,
      handoff_reason: null,
      ...(clean.flow ? { flow: stay ?? clean.flow } : {}),
    };
  }
  const reason =
    outcome.kind === 'insisting'
      ? outcome.reason
      : outcome.plan.mode === 'handoff_team'
        ? outcome.plan.reason
        : 'scope_violation';
  return {
    ...clean,
    handoff: true,
    handoff_reason: reason,
    proposed_actions: [
      ...clean.proposed_actions.filter((action) => action.type !== 'handoff'),
      { type: 'handoff', value: reason },
    ],
  };
}

/**
 * Last resort when the model keeps a decision that breaks the scope after the
 * repair: a person takes over with a neutral message, nothing commercial is
 * kept, and the flow position stays where it was.
 */
export function forceScopeHandoff(
  decision: AgentDecisionV1,
  reason: 'scope_violation',
): AgentDecisionV1 {
  return {
    ...withoutCommercialMoves(decision),
    reply: AGENT_SCOPE_HANDOFF_REPLY,
    handoff: true,
    handoff_reason: reason,
    close_reason: null,
    flow: null,
    proposed_actions: [{ type: 'handoff', value: reason }],
  };
}

/** What the conversation remembers: this subject has been redirected once. */
export function recordScopeRedirect(
  metadata: Record<string, unknown>,
  intent: AgentIntent,
  mode: ScopeRedirectRecord['mode'],
  decisionId: string,
  now: Date = new Date(),
): Record<string, unknown> {
  const redirects = readScopeRedirects(metadata);
  redirects[intent] = { mode, at: now.toISOString(), decisionId };
  return { ...metadata, [SCOPE_METADATA_KEY]: { redirects } };
}

/** The subjects the role does not handle, with how each is redirected. */
export function scopeRedirectPlans(
  agentType: string | null | undefined,
  scope: AgentScope | null | undefined,
  followsFlow = false,
): Array<{ intent: AgentIntent; plan: ScopeRedirectPlan }> {
  const handled = handledIntents(agentType, scope, followsFlow);
  return AGENT_INTENTS.filter((intent) => !handled.has(intent)).map(
    (intent) => ({ intent, plan: planScopeRedirect(agentType, scope, intent) }),
  );
}

import { EntityManager, IsNull, MoreThanOrEqual } from 'typeorm';
import { hasFutureLeadCommitment } from '../../crm/services/crm-lead-commitment';
import { CrmOpportunityEntity } from '../../crm/entities/crm-opportunity.entity';
import { LeadFlowBusinessMode } from '../../leadflow-settings/enums/leadflow-business-mode.enum';
import { InboxAgentDecisionEntity } from '../entities/inbox-agent-decision.entity';
import type { InboxConversationEntity } from '../entities/inbox-conversation.entity';
import { DISPOSITION_METADATA_KEY } from '../runtime/agent-disposition';
import { SCOPE_METADATA_KEY } from '../runtime/agent-scope';
import { PLAYBOOK_PROGRESS_METADATA_KEY } from '../runtime/conversation-playbook-state.service';

/**
 * A conversation is one row for good, so what separates one service from the
 * next is this marker (§8A.6). Once a cycle opens, the agent reads only the
 * messages from `startedAt` on, and the playbook, scope and disposition state
 * start over. A conversation without the marker is still in its first cycle.
 */
export const LEADFLOW_CYCLE_METADATA_KEY = 'cycle';
const PREVIOUS_KEPT = 3;

export type LeadFlowCycleClosure = 'closed' | 'resolved' | 'archived';

export interface LeadFlowPreviousCycle {
  closedAt: string | null;
  closure: LeadFlowCycleClosure;
  /** Catalog code only; a reason typed by a person is not copied. */
  lostReason: string | null;
  /** The service the agent last identified, nothing the contact wrote. */
  summary: string | null;
}

export interface LeadFlowServiceCycle {
  index: number;
  startedAt: string;
  previous: LeadFlowPreviousCycle[];
}

export function readLeadFlowCycle(
  metadata: Record<string, unknown> | null | undefined,
): LeadFlowServiceCycle | null {
  const value = metadata?.[LEADFLOW_CYCLE_METADATA_KEY] as
    | Partial<LeadFlowServiceCycle>
    | undefined;
  if (
    !value ||
    typeof value.startedAt !== 'string' ||
    Number.isNaN(Date.parse(value.startedAt))
  )
    return null;
  return {
    index: Number(value.index) || 2,
    startedAt: value.startedAt,
    previous: Array.isArray(value.previous) ? value.previous : [],
  };
}

/**
 * Whether the service that ended is really over (§8A.6). An open card, a person
 * still holding the thread or something on the agenda means the contact is
 * coming back to the same case. There is no structured order or reservation
 * yet: one still being arranged was handed to a person, so it is covered.
 */
export async function isLeadFlowServiceCycleOver(
  manager: EntityManager,
  conversation: InboxConversationEntity,
): Promise<boolean> {
  if (
    conversation.ownershipState === 'handoff_requested' ||
    conversation.ownershipState === 'human_active'
  )
    return false;
  const openCard = await manager.getRepository(CrmOpportunityEntity).findOne({
    select: { id: true },
    where: {
      tenantId: conversation.tenantId,
      workspaceId: conversation.workspaceId,
      inboxConversationId: conversation.id,
      status: 'open',
      deletedAt: IsNull(),
    },
  });
  return !openCard && !(await hasFutureLeadCommitment(manager, conversation));
}

const catalogCode = (value: unknown): string | null =>
  typeof value === 'string' && /^[a-z0-9_]{1,60}$/.test(value) ? value : null;

/** What is kept about the cycle that is ending, read before it is changed. */
export async function describeEndedLeadFlowCycle(
  manager: EntityManager,
  conversation: InboxConversationEntity,
  closure: LeadFlowCycleClosure,
): Promise<LeadFlowPreviousCycle> {
  const scope = {
    tenantId: conversation.tenantId,
    workspaceId: conversation.workspaceId,
  };
  // Only what happened in the cycle that is ending, not in an earlier one.
  const cycle = readLeadFlowCycle(conversation.metadata);
  const since = cycle ? MoreThanOrEqual(new Date(cycle.startedAt)) : undefined;
  const lostCard = await manager.getRepository(CrmOpportunityEntity).findOne({
    select: { id: true, lostReason: true },
    where: {
      ...scope,
      inboxConversationId: conversation.id,
      status: 'lost',
      deletedAt: IsNull(),
      ...(since ? { lostAt: since } : {}),
    },
    order: { updatedAt: 'DESC' },
  });
  const decision = await manager
    .getRepository(InboxAgentDecisionEntity)
    .findOne({
      where: {
        ...scope,
        conversationId: conversation.id,
        ...(since ? { createdAt: since } : {}),
      },
      order: { createdAt: 'DESC' },
    });
  const service = (decision?.proposal as { service?: unknown } | undefined)
    ?.service;
  const endedAt = conversation.closedAt ?? conversation.archivedAt;
  return {
    closedAt: endedAt ? endedAt.toISOString() : null,
    closure,
    lostReason:
      catalogCode(lostCard?.lostReason) ??
      (conversation.qualificationStatus === 'disqualified'
        ? catalogCode(conversation.qualificationReason)
        : null),
    summary:
      typeof service === 'string' && service.trim()
        ? service.trim().slice(0, 120)
        : null,
  };
}

/** Starts the next cycle and forgets the state that belonged to the last one. */
export function openLeadFlowCycle(
  metadata: Record<string, unknown> | null | undefined,
  input: { startedAt: Date; ended: LeadFlowPreviousCycle },
): Record<string, unknown> {
  const current = readLeadFlowCycle(metadata);
  const next = { ...(metadata ?? {}) };
  delete next[PLAYBOOK_PROGRESS_METADATA_KEY];
  delete next[SCOPE_METADATA_KEY];
  delete next[DISPOSITION_METADATA_KEY];
  next[LEADFLOW_CYCLE_METADATA_KEY] = {
    index: (current?.index ?? 1) + 1,
    startedAt: input.startedAt.toISOString(),
    previous: [input.ended, ...(current?.previous ?? [])].slice(
      0,
      PREVIOUS_KEPT,
    ),
  } satisfies LeadFlowServiceCycle;
  return next;
}

/**
 * Providers deliver out of order: a message written after the last cycle ended
 * but before the one that opened this cycle belongs to this cycle too.
 */
export function includeInLeadFlowCycle(
  metadata: Record<string, unknown> | null | undefined,
  occurredAt: Date,
): Record<string, unknown> {
  const cycle = readLeadFlowCycle(metadata);
  const endedAt = cycle?.previous[0]?.closedAt;
  if (
    !cycle ||
    !endedAt ||
    occurredAt.getTime() >= Date.parse(cycle.startedAt) ||
    occurredAt.getTime() <= Date.parse(endedAt)
  )
    return metadata ?? {};
  return {
    ...metadata,
    [LEADFLOW_CYCLE_METADATA_KEY]: {
      ...cycle,
      startedAt: occurredAt.toISOString(),
    },
  };
}

/**
 * History about these businesses is opt-in per company (D7, §8.4) and the
 * toggle does not exist yet (F5), so the agent is told nothing about before.
 */
const NO_PREVIOUS_CONTEXT: ReadonlySet<string> = new Set([
  LeadFlowBusinessMode.ClinicsEsthetics,
  LeadFlowBusinessMode.OpticalStore,
]);

/** The one line the agent may know about the last service. */
export function previousLeadFlowCycleContext(
  metadata: Record<string, unknown> | null | undefined,
  businessMode: string,
  allowedServices: readonly string[],
) {
  const previous = readLeadFlowCycle(metadata)?.previous[0];
  if (!previous || NO_PREVIOUS_CONTEXT.has(businessMode)) return null;
  return {
    endedAt: previous.closedAt,
    outcome: previous.closure,
    // Only what the company itself lists as an offer.
    service:
      previous.summary && allowedServices.includes(previous.summary)
        ? previous.summary
        : null,
  };
}

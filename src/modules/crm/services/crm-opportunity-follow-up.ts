import { EntityManager, IsNull } from 'typeorm';
import type { InboxConversationEntity } from '../../inbox/entities/inbox-conversation.entity';
import type { LeadFlowOutreachStoppedState } from '../../inbox/services/leadflow-outreach-stop';
import { CrmOpportunityEntity } from '../entities/crm-opportunity.entity';

/**
 * The follow-up state of a single opportunity.
 *
 * `follow_mode` has existed on the card since the beginning and never governed
 * anything — the section that edits it was disabled in the drawer. It governs
 * now, and it answers who decides the follow-up for *this* card:
 *
 *  - `automatic` — the automation decides. Its cadence, and the texts the agent
 *    proposed while reading the conversation.
 *  - `manual` — this card decides. The person switches the attempts on, picks
 *    the channels for the ones that leave the conversation, and writes the
 *    texts. Nothing is inherited and nothing is proposed.
 *  - `disabled` — no follow-up at all.
 *
 * Which mode a card starts in follows its origin, not a global default: a lead
 * the agent qualified starts automatic, a lead who arrived without ever passing
 * through the agent starts manual (there is no proposed text to send), and an
 * opportunity somebody typed into the CRM by hand starts disabled (nobody is
 * waiting on a reply that was never a conversation).
 */
export type CrmOpportunityFollowMode = 'automatic' | 'manual' | 'disabled';

export const CRM_OPPORTUNITY_FOLLOW_MODES: readonly CrmOpportunityFollowMode[] =
  ['automatic', 'manual', 'disabled'];

/** Where the metadata half of the state lives, for want of columns. */
export const OPPORTUNITY_FOLLOW_UP_METADATA_KEY = 'followUp';

export interface CrmOpportunityFollowUpTexts {
  /** The same-day attempt. */
  d0: string | null;
  /** The next-day attempt. */
  d1: string | null;
}

/**
 * What happened on one attempt, kept on the card.
 *
 * The runtime already emits a channel-result event per attempt, but an event
 * stream answers "what happened" for whoever is reading the log — not "where is
 * this lead" for whoever is looking at the board. The last outcome of each
 * attempt lives here so both the card and the drawer can say it without
 * replaying anything.
 */
export interface CrmOpportunityFollowUpAttempt {
  stepKey: string;
  /** The runtime's own result vocabulary; `sent` is the only success. */
  result: string;
  channel: string;
  at: string;
  /** The timer that produced it, so one run's channels do not fight. */
  runId: string;
  /** `manual_pending` only: the cadence it belongs to, kept by the send. */
  automationId?: string | null;
  /** `manual_pending` only: the last instant a person may still send it. */
  expiresAt?: string | null;
  /** `manual_pending` only: the recipe's own words, offered as a start. */
  proposedText?: string | null;
  /** `manual_pending` only: idempotency key of the send that took the step. */
  claimKey?: string | null;
}

/** Recorded when the server turns the follow-up off on its own. */
export interface CrmOpportunityFollowUpStopped {
  reason: string;
  previousMode?: CrmOpportunityFollowMode;
  at: string;
  decisionId?: string | null;
  sourceMessageId?: string;
  refusalKind?: LeadFlowOutreachStoppedState['refusalKind'];
  /** The lead's words that caused it, when a refusal was recognized. */
  excerpt?: string | null;
  /** The reason the agent gave, when it proposed to close. */
  closeReason?: string | null;
  /** Provisional: the agent has not judged the suspected refusal yet. */
  awaitingAgent?: boolean;
}

export interface CrmOpportunityFollowUpState {
  mode: CrmOpportunityFollowMode;
  /** Last outcome per attempt, newest write wins. */
  attempts: CrmOpportunityFollowUpAttempt[];
  /**
   * The plan this card carries. Only read in manual mode — in automatic mode
   * the automation's plan is the one that governs — but kept either way so
   * switching back and forth does not erase what was configured.
   */
  steps: unknown[] | null;
  texts: CrmOpportunityFollowUpTexts;
  /** Who wrote the texts: the agent's proposal, or a person. */
  textsSource: 'agent' | 'manual' | null;
}

export function readOpportunityFollowUp(
  opportunity: Pick<
    CrmOpportunityEntity,
    'followMode' | 'followMessage' | 'metadata'
  >,
): CrmOpportunityFollowUpState {
  const stored = plainObject(
    opportunity.metadata?.[OPPORTUNITY_FOLLOW_UP_METADATA_KEY],
  );
  const texts = plainObject(stored?.texts);
  return {
    mode: readMode(opportunity.followMode),
    attempts: readAttempts(stored?.attempts),
    steps: Array.isArray(stored?.steps) ? stored.steps : null,
    texts: {
      // The column is the older home of the first text and stays authoritative
      // for it: anything that already writes `followMessage` keeps working.
      d0: nonEmpty(opportunity.followMessage) ?? nonEmpty(texts?.d0),
      d1: nonEmpty(texts?.d1),
    },
    textsSource:
      texts?.source === 'agent' || texts?.source === 'manual'
        ? texts.source
        : null,
  };
}

/**
 * Writes the parts of the state that were given, leaving the rest alone.
 *
 * Single writer on purpose: the first text lives in a column and everything
 * else in metadata, and two writers would drift.
 */
export function writeOpportunityFollowUp(
  opportunity: Pick<
    CrmOpportunityEntity,
    'followMode' | 'followMessage' | 'metadata'
  >,
  patch: {
    mode?: CrmOpportunityFollowMode;
    steps?: unknown[] | null;
    texts?: Partial<CrmOpportunityFollowUpTexts>;
    textsSource?: 'agent' | 'manual';
    /** Replaces the outcome of the attempt it names, keeping the others. */
    attempt?: CrmOpportunityFollowUpAttempt;
    /** Why the server switched the follow-up off (lead refused, handoff…). */
    stopped?: CrmOpportunityFollowUpStopped;
  },
): void {
  const current = readOpportunityFollowUp(opportunity);
  const stopped =
    patch.stopped ??
    plainObject(opportunity.metadata?.[OPPORTUNITY_FOLLOW_UP_METADATA_KEY])
      ?.stopped;
  const texts = { ...current.texts, ...(patch.texts ?? {}) };

  if (patch.mode) opportunity.followMode = patch.mode;
  if (patch.texts !== undefined) opportunity.followMessage = texts.d0;

  opportunity.metadata = {
    ...(opportunity.metadata ?? {}),
    [OPPORTUNITY_FOLLOW_UP_METADATA_KEY]: {
      steps: patch.steps !== undefined ? patch.steps : current.steps,
      attempts: patch.attempt
        ? mergeAttempt(current.attempts, patch.attempt)
        : current.attempts,
      texts: {
        d0: texts.d0,
        d1: texts.d1,
        source: patch.textsSource ?? current.textsSource,
      },
      ...(stopped ? { stopped } : {}),
    },
  };
}

export function readOpportunityFollowUpStop(
  opportunity: Pick<CrmOpportunityEntity, 'metadata'>,
): CrmOpportunityFollowUpStopped | null {
  const followUp = plainObject(
    opportunity.metadata?.[OPPORTUNITY_FOLLOW_UP_METADATA_KEY],
  );
  return plainObject(followUp?.stopped) as CrmOpportunityFollowUpStopped | null;
}

export function disableOpportunityFollowUp(
  opportunity: CrmOpportunityEntity,
  stop: LeadFlowOutreachStoppedState,
): void {
  // A suspension the agent may still lift keeps the drafts and the pending
  // steps; disabled mode is what holds them back. A definitive stop drops both.
  const provisional = stop.awaitingAgent === true;
  writeOpportunityFollowUp(opportunity, {
    mode: 'disabled',
    ...(provisional ? {} : { texts: { d0: null, d1: null } }),
    stopped: {
      reason: stop.source,
      previousMode:
        readOpportunityFollowUpStop(opportunity)?.previousMode ??
        readOpportunityFollowUp(opportunity).mode,
      at: stop.at,
      decisionId: stop.decisionId,
      sourceMessageId: stop.sourceMessageId,
      refusalKind: stop.refusalKind,
      excerpt: stop.excerpt ?? null,
      closeReason: stop.closeReason ?? null,
      awaitingAgent: provisional,
    },
  });
  if (!provisional) dropPendingManualAttempts(opportunity);
  opportunity.nextFollowUpAt = null;
}

function dropPendingManualAttempts(opportunity: CrmOpportunityEntity): void {
  const followUp = plainObject(
    opportunity.metadata?.[OPPORTUNITY_FOLLOW_UP_METADATA_KEY],
  );
  opportunity.metadata = {
    ...opportunity.metadata,
    [OPPORTUNITY_FOLLOW_UP_METADATA_KEY]: {
      ...followUp,
      attempts: readAttempts(followUp?.attempts).filter(
        (attempt) => attempt.result !== 'manual_pending',
      ),
    },
  };
}

/** The open cards of a conversation, locked and within its company scope. */
function lockOpenConversationOpportunities(
  manager: EntityManager,
  conversation: InboxConversationEntity,
): Promise<CrmOpportunityEntity[]> {
  return manager
    .getRepository(CrmOpportunityEntity)
    .createQueryBuilder('opportunity')
    .setFindOptions({
      where: {
        tenantId: conversation.tenantId,
        workspaceId: conversation.workspaceId,
        agencyClientId: conversation.agencyClientId ?? IsNull(),
        companyContextId: conversation.companyContextId ?? IsNull(),
        scopeKind: conversation.scopeKind,
        inboxConversationId: conversation.id,
        status: 'open',
        deletedAt: IsNull(),
      },
      order: { id: 'ASC' },
    })
    .setLock('pessimistic_write')
    .getMany();
}

/** Called within the transaction holding the conversation write lock. */
export async function stopConversationOpportunityFollowUp(
  manager: EntityManager,
  conversation: InboxConversationEntity,
  stop: LeadFlowOutreachStoppedState,
): Promise<void> {
  const repository = manager.getRepository(CrmOpportunityEntity);
  for (const opportunity of await lockOpenConversationOpportunities(
    manager,
    conversation,
  )) {
    disableOpportunityFollowUp(opportunity, stop);
    await repository.update(opportunity.id, {
      followMode: opportunity.followMode,
      followMessage: opportunity.followMessage,
      nextFollowUpAt: null,
      rowVersion: () => 'row_version + 1',
      metadata: opportunity.metadata as never,
    });
  }
}

/**
 * Gives back the cadence a suspected refusal had suspended, once the agent says
 * only an offer was refused. Cards stopped for any other reason stay stopped.
 */
export async function releaseConversationOpportunityFollowUp(
  manager: EntityManager,
  conversation: InboxConversationEntity,
): Promise<CrmOpportunityEntity[]> {
  const repository = manager.getRepository(CrmOpportunityEntity);
  const released: CrmOpportunityEntity[] = [];
  for (const opportunity of await lockOpenConversationOpportunities(
    manager,
    conversation,
  )) {
    const stop = readOpportunityFollowUpStop(opportunity);
    if (stop?.reason !== 'refusal_recognized') continue;
    opportunity.followMode = stop.previousMode ?? opportunity.followMode;
    opportunity.metadata = withoutFollowUpStop(opportunity.metadata);
    await repository.update(opportunity.id, {
      followMode: opportunity.followMode,
      rowVersion: () => 'row_version + 1',
      metadata: opportunity.metadata as never,
    });
    released.push(opportunity);
  }
  return released;
}

/** Forgets why the server had stopped the follow-up: a person turned it on. */
export function withoutFollowUpStop(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const followUp = plainObject(metadata?.[OPPORTUNITY_FOLLOW_UP_METADATA_KEY]);
  if (!followUp || !('stopped' in followUp)) return metadata ?? {};
  const rest = { ...followUp };
  delete rest.stopped;
  return { ...metadata, [OPPORTUNITY_FOLLOW_UP_METADATA_KEY]: rest };
}

/**
 * One verdict per attempt.
 *
 * The same attempt writes once per channel, so within a single run a delivery
 * must not be undone by a channel that could not deliver: a WhatsApp that went
 * out is still a follow-up the lead received, whatever the SMS did. Across runs
 * the newest verdict simply replaces the old one — `runId` is what tells the
 * two cases apart.
 */
function mergeAttempt(
  attempts: CrmOpportunityFollowUpAttempt[],
  next: CrmOpportunityFollowUpAttempt,
): CrmOpportunityFollowUpAttempt[] {
  const previous = attempts.find((item) => item.stepKey === next.stepKey);
  if (
    previous?.result === 'sent' &&
    previous.runId === next.runId &&
    next.result !== 'sent'
  ) {
    return attempts;
  }
  return [...attempts.filter((item) => item.stepKey !== next.stepKey), next];
}

function readAttempts(value: unknown): CrmOpportunityFollowUpAttempt[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is CrmOpportunityFollowUpAttempt =>
      Boolean(item) &&
      typeof item === 'object' &&
      typeof (item as CrmOpportunityFollowUpAttempt).stepKey === 'string' &&
      typeof (item as CrmOpportunityFollowUpAttempt).result === 'string',
  );
}

function readMode(value: unknown): CrmOpportunityFollowMode {
  return CRM_OPPORTUNITY_FOLLOW_MODES.includes(
    value as CrmOpportunityFollowMode,
  )
    ? (value as CrmOpportunityFollowMode)
    : 'disabled';
}

function plainObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

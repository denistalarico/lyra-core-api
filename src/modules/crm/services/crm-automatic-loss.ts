import type { CrmOpportunityEventEntity } from '../entities/crm-opportunity-event.entity';

export type CrmAutomaticLossSource = 'agent' | 'automation';

export function automaticLossSource(
  event: CrmOpportunityEventEntity | null | undefined,
): CrmAutomaticLossSource | null {
  if (
    event?.actorType !== 'system' ||
    event.actorUserId ||
    !event.idempotencyKey
  )
    return null;
  if (
    event.idempotencyKey.startsWith('inbox:agent-disposition:') ||
    event.idempotencyKey.startsWith('inbox:commercial-refusal:')
  )
    return 'agent';
  if (event.metadata?.closedBy === 'automation') return 'automation';
  return null;
}

export const RECENT_AUTOMATIC_LOSS_MS = 7 * 24 * 60 * 60 * 1000;

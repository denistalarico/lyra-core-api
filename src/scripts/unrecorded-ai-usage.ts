import { AiUsageRecorder } from '../modules/ai-costs/ai-usage-recorder.service';

/**
 * For the model evaluation scripts only: they run by hand, with fictitious data
 * and no database, so their spend belongs to no tenant. It is read on the
 * provider's panel, not on the ledger. Application code must never use this.
 */
export const unrecordedAiUsage = new AiUsageRecorder(
  { record: () => Promise.resolve({ inserted: 0, upgraded: 0 }) } as never,
  {
    enforcing: false,
    reserve: () => Promise.resolve(),
    capture: () => Promise.resolve(),
    release: () => Promise.resolve(),
    hold: () => Promise.resolve(),
  } as never,
);

export const SCRIPT_AI_SUBJECT = {
  tenantId: 'script',
  workspaceId: 'script',
  agencyClientId: null,
  companyContextId: null,
  logicalId: 'script',
};

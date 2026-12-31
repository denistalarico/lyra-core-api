import type { AiCostEntryInput } from '../ai-cost-ledger.service';
import {
  AiUsageRecorder,
  type AiUsageSubject,
} from '../ai-usage-recorder.service';

/** The real recorder over an in-memory ledger. */
export function fakeAiUsage() {
  const entries: AiCostEntryInput[] = [];
  const usage = new AiUsageRecorder({
    record: (rows: readonly AiCostEntryInput[]) => {
      entries.push(...rows);
      return Promise.resolve({ inserted: rows.length, upgraded: 0 });
    },
  } as never);
  return Object.assign(usage, { entries });
}

export const TEST_AI_SUBJECT: AiUsageSubject = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  agencyClientId: null,
  companyContextId: null,
  logicalId: 'test-operation',
};

import type { AiCostEntryInput } from '../ai-cost-ledger.service';
import {
  AiUsageRecorder,
  type AiUsageSubject,
} from '../ai-usage-recorder.service';

/** The real recorder over an in-memory ledger. */
export function fakeAiUsage() {
  const entries: AiCostEntryInput[] = [];
  const spend = fakeAiSpend();
  const usage = new AiUsageRecorder(
    {
      record: (rows: readonly AiCostEntryInput[]) => {
        entries.push(...rows);
        return Promise.resolve({ inserted: rows.length, upgraded: 0 });
      },
    } as never,
    spend as never,
  );
  return Object.assign(usage, { entries, gate: spend });
}

/** A spend gate that allows everything and remembers what it was asked. */
export function fakeAiSpend() {
  return {
    enforcing: false,
    meters: jest.fn(() => false),
    deliver: jest.fn(() => Promise.resolve()),
    undelivered: jest.fn(() => Promise.resolve()),
    receipt: jest.fn(() => Promise.resolve()),
    reserve: jest.fn(() => Promise.resolve('reservation' as string | null)),
    capture: jest.fn(() => Promise.resolve()),
    release: jest.fn(() => Promise.resolve()),
    hold: jest.fn(() => Promise.resolve()),
    openReservation: jest.fn(() => Promise.resolve(null as string | null)),
  };
}

export const TEST_AI_SUBJECT: AiUsageSubject = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  agencyClientId: null,
  companyContextId: null,
  logicalId: 'test-operation',
};

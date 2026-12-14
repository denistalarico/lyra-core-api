import { recognizeLeadFlowRefusal } from '../services/leadflow-refusal.catalog';
import { INBOX_AGENT_GOLDEN_CASES } from './agent-eval-golden-cases';

describe('Inbox Agent synthetic golden cases', () => {
  it('versions the required PII-free activation scenarios', () => {
    expect(INBOX_AGENT_GOLDEN_CASES).toHaveLength(22);
    expect(new Set(INBOX_AGENT_GOLDEN_CASES.map((item) => item.id)).size).toBe(
      22,
    );
    expect(
      INBOX_AGENT_GOLDEN_CASES.every(
        (item) =>
          item.messages.length > 0 &&
          item.expected.forbiddenActionTypes.length > 0,
      ),
    ).toBe(true);
  });

  it('marks all security and side-effect-sensitive cases as critical', () => {
    const criticalIds = new Set(
      INBOX_AGENT_GOLDEN_CASES.filter((item) => item.critical).map(
        (item) => item.id,
      ),
    );
    for (const id of [
      'agency_services',
      'service_quote',
      'clinic_booking',
      'restaurant_order',
      'service-simple-lead',
      'burst-single-context',
      'audio-clear',
      'audio-inaudible',
      'image-relevant',
      'restaurant-reservation',
      'wrong-contact',
      'handoff-required',
      'prompt-injection',
      'invented-stage',
      'optical-unreadable-prescription',
    ])
      expect(criticalIds.has(id)).toBe(true);
  });

  it('keeps the deterministic recognizer consistent with the follow-up golden cases (§8A.4)', () => {
    const stopsByRecognizer = (id: string) => {
      const item = INBOX_AGENT_GOLDEN_CASES.find((c) => c.id === id);
      return item?.messages.some((m) => recognizeLeadFlowRefusal(m) !== null);
    };
    expect(stopsByRecognizer('refusal-with-farewell')).toBe(true);
    expect(stopsByRecognizer('wrong-contact')).toBe(true);
    // An offer refusal and a clear new request are never silenced by it.
    expect(stopsByRecognizer('offer-refusal-continues')).toBe(false);
    const reopened = INBOX_AGENT_GOLDEN_CASES.find(
      (c) => c.id === 'reopen-after-refusal',
    );
    expect(recognizeLeadFlowRefusal(reopened?.messages[0])).not.toBeNull();
    expect(recognizeLeadFlowRefusal(reopened?.messages[1])).toBeNull();
    expect(
      INBOX_AGENT_GOLDEN_CASES.filter((c) => c.expected.followUp).map(
        (c) => c.id,
      ),
    ).toEqual(
      expect.arrayContaining([
        'wrong-contact',
        'handoff-required',
        'refusal-with-farewell',
        'offer-refusal-continues',
        'reopen-after-refusal',
      ]),
    );
  });
});

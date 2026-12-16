import {
  includeInLeadFlowCycle,
  openLeadFlowCycle,
  previousLeadFlowCycleContext,
  readLeadFlowCycle,
  type LeadFlowPreviousCycle,
} from './leadflow-service-cycle';

const ended = (day: number): LeadFlowPreviousCycle => ({
  closedAt: `2026-12-0${day}T12:00:00.000Z`,
  closure: 'resolved',
  lostReason: null,
  summary: 'Plano mensal',
});

describe('LeadFlow service cycle (§8A.6)', () => {
  const open = (metadata: Record<string, unknown>, day: number) =>
    openLeadFlowCycle(metadata, {
      startedAt: new Date(`2026-12-0${day}T13:00:00.000Z`),
      ended: ended(day),
    });

  it('counts up and keeps the last three services', () => {
    let metadata: Record<string, unknown> = {};
    for (const day of [1, 2, 3, 4]) metadata = open(metadata, day);

    expect(readLeadFlowCycle(metadata)).toMatchObject({
      index: 5,
      startedAt: '2026-12-04T13:00:00.000Z',
      previous: [ended(4), ended(3), ended(2)],
    });
  });

  it('never moves the start back into the service that ended', () => {
    const metadata = open({}, 2);

    expect(
      includeInLeadFlowCycle(metadata, new Date('2026-12-02T11:00:00.000Z')),
    ).toEqual(metadata);
    expect(
      includeInLeadFlowCycle({}, new Date('2026-12-02T11:00:00.000Z')),
    ).toEqual({});
  });

  it('tells the agent only the date, the outcome and a listed offer', () => {
    const metadata = open({}, 2);

    expect(
      previousLeadFlowCycleContext(metadata, 'restaurants_food', [
        'Plano mensal',
      ]),
    ).toEqual({
      endedAt: '2026-12-02T12:00:00.000Z',
      outcome: 'resolved',
      service: 'Plano mensal',
    });
    expect(
      previousLeadFlowCycleContext(metadata, 'restaurants_food', []),
    ).toMatchObject({ service: null });
  });

  it.each(['clinics_esthetics', 'optical_store'])(
    'says nothing about before in %s until the company opts in (D7)',
    (mode) => {
      expect(
        previousLeadFlowCycleContext(open({}, 2), mode, ['Plano mensal']),
      ).toBeNull();
    },
  );

  it('has nothing to say in the first cycle', () => {
    expect(previousLeadFlowCycleContext({}, 'general', [])).toBeNull();
  });
});

import { LeadFlowBusinessMode } from '../leadflow-settings/enums/leadflow-business-mode.enum';
import {
  HISTORY_FIELD_POLICY,
  isCustomerHistoryEnabled,
  keepCustomerHistorySetting,
} from './catalog/customer-history-policy.catalog';
import {
  buildRelationshipProfile,
  type HistoryOpportunity,
  type RelationshipProfileInput,
} from './relationship-profile';

/** Layer C keys and the free text that must never leave the service. */
const PROTECTED_KEYS = [
  'situacao_da_receita',
  'necessidade',
  'usa_lentes_de_contato',
  'convenio',
  'procedureInterest',
  'patientGoal',
  'coverageType',
  'ageGroup',
  'availability',
  'caseSummary',
  'serviceArea',
  'hasOngoingCase',
  'availableDocuments',
  'hasRestriction',
  'mainGoal',
  'agentSummary',
  'fieldProvenance',
  'deliveryAddress',
];

const at = (day: number) => new Date(Date.UTC(2026, 0, day));

function card(
  businessContext: Record<string, unknown>,
  patch: Partial<HistoryOpportunity> = {},
): HistoryOpportunity {
  return {
    status: 'won',
    wonAt: at(10),
    createdAt: at(1),
    businessContext,
    ...patch,
  };
}

function input(
  businessMode: string,
  opportunities: HistoryOpportunity[],
): RelationshipProfileInput {
  return {
    businessMode,
    linkedClient: false,
    conversations: { count: 2, firstAt: at(1), lastAt: at(20) },
    opportunities,
    appointments: { nextAt: at(30), lastAttendedAt: at(5) },
  };
}

describe('customer history (F5A, §8.4)', () => {
  it('never serializes a protected key or value, in any Business Mode', () => {
    const leak = 'SEGREDO';
    const context = Object.fromEntries(
      PROTECTED_KEYS.map((key) => [key, `${leak} ${key}`]),
    );
    for (const mode of Object.values(LeadFlowBusinessMode)) {
      const json = JSON.stringify(
        buildRelationshipProfile(input(mode, [card(context)])),
      );
      expect(json).not.toContain(leak);
      for (const key of PROTECTED_KEYS) expect(json).not.toContain(key);
      for (const key of HISTORY_FIELD_POLICY[mode].allowed)
        expect(PROTECTED_KEYS).not.toContain(key);
    }
  });

  it.each(['clinics_esthetics', 'legal_accounting', 'unknown_mode'])(
    'gives %s the relationship only',
    (mode) => {
      const profile = buildRelationshipProfile(
        input(mode, [card({ orderItems: 'x', partySize: 2 })]),
      );
      expect(profile.purchases).toBeUndefined();
      expect(profile.reservations).toBeUndefined();
      expect(profile.opportunities.won).toBe(1);
      expect(profile.relationship).toBe('customer');
      expect(profile.lastAttendedAt).toBe(at(5).toISOString());
    },
  );

  it('keeps the commercial facts of an optical purchase and drops a typed prescription', () => {
    const profile = buildRelationshipProfile(
      input('optical_store', [
        card({
          preferencia_de_armacao: 'Acetato preto',
          tipo_de_lente: 'multifocal -2,50 OD',
          faixa_de_preco: 'R$ 200-400',
        }),
      ]),
    );
    expect(profile.purchases?.[0].facts.map((fact) => fact.value)).toEqual([
      'Acetato preto',
      'R$ 200-400',
    ]);
  });

  it('reads the usual order from repeated purchases and skips canceled ones', () => {
    const order = (items: string, day: number, status = 'delivered') =>
      card(
        {
          orderItems: items,
          paymentMethod: 'Pix',
          fulfillment: {
            kind: 'order',
            status,
            statusUpdatedAt: at(day).toISOString(),
          },
        },
        { status: status === 'delivered' ? 'won' : 'open', wonAt: null },
      );
    const profile = buildRelationshipProfile(
      input('restaurants_food', [
        order('Pizza calabresa', 2),
        order('pizza calabresa', 9),
        order('Pizza portuguesa', 12, 'canceled'),
        card({ orderItems: 'lead sem compra' }, { status: 'open' }),
      ]),
    );
    expect(profile.purchases?.map((item) => item.at)).toEqual([
      at(9).toISOString(),
      at(2).toISOString(),
    ]);
    expect(profile.favorites).toEqual([{ name: 'pizza calabresa', times: 2 }]);
    expect(profile.usual).toEqual([
      { key: 'paymentMethod', label: 'Pagamento', value: 'Pix' },
    ]);
  });

  it('dates a reservation by when it is for and ignores a previous cycle value', () => {
    const profile = buildRelationshipProfile(
      input('restaurants_food', [
        card(
          {
            partySize: 4,
            scheduledAt: at(25).toISOString(),
            orderItems: 'do ciclo anterior',
            fulfillment: {
              kind: 'reservation',
              status: 'confirmed',
              statusUpdatedAt: at(3).toISOString(),
              staleCard: { orderItems: 'do ciclo anterior' },
            },
          },
          { status: 'open', wonAt: null },
        ),
      ]),
    );
    expect(profile.reservations).toEqual([
      {
        at: at(25).toISOString(),
        status: 'Confirmada',
        facts: [{ key: 'partySize', label: 'Pessoas', value: '4' }],
      },
    ]);
    expect(profile.purchases).toBeUndefined();
  });

  it('starts off in sensitive modes and does not carry consent into them', () => {
    expect(isCustomerHistoryEnabled({}, 'restaurants_food')).toBe(true);
    expect(isCustomerHistoryEnabled({}, 'optical_store')).toBe(false);
    const consent = {
      customerHistory: { enabled: true, businessMode: 'restaurants_food' },
    };
    expect(isCustomerHistoryEnabled(consent, 'clinics_esthetics')).toBe(false);
    expect(
      isCustomerHistoryEnabled(
        { customerHistory: { enabled: false } },
        'restaurants_food',
      ),
    ).toBe(false);
  });

  it('does not let the generic settings write change the switch', () => {
    const stored = { customerHistory: { enabled: false }, a: 1 };
    expect(
      keepCustomerHistorySetting(
        { customerHistory: { enabled: true }, b: 2 },
        stored,
      ),
    ).toEqual({ customerHistory: { enabled: false }, b: 2 });
    expect(
      keepCustomerHistorySetting({ customerHistory: { enabled: true } }),
    ).toEqual({});
  });
});

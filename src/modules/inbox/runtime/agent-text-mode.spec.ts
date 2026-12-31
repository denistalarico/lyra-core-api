import {
  readAgentAttendance,
  scopeCompanyContext,
  registeredOffers,
} from '../../leadflow-agents/catalog/agent-attendance.catalog';
import { defaultAttendanceFlow } from '../../leadflow-agents/catalog/attendance-flow.default';
import { attendanceFlowFor } from './agent-decision-inputs';
import {
  agentPromptProfileFrom,
  compileAgentOperatorLayer,
  compileAgentRoleLayer,
} from './agent-prompt-profile';
import {
  AgentDecisionPromptBuilder,
  companyContextGapLines,
} from './agent-decision-v1.service';

const builder = new AgentDecisionPromptBuilder();

const FULL_CONTEXT = {
  identity: { publicName: 'Studio Aurora', regionsServed: 'Belo Horizonte' },
  service: { businessHours: 'Seg a sex, 9h às 18h' },
  offers: ['Corte', 'Coloração'],
};

const playbook = {
  version: 2,
  businessModeKey: 'local_services',
  primaryGoal: 'agendar',
  successOutcomes: [],
  phases: [],
  qualificationFields: [],
  ctaPolicy: {
    allowed: [],
    minimumContextFields: 0,
    maxAgentRepliesWithoutCta: null,
    requiresOperationalCapability: {},
  },
  handoffRules: [],
  refusalRules: [],
} as never;

function profileWith(attendance: unknown, type = 'qualifier') {
  return agentPromptProfileFrom({
    snapshot: {},
    agent: {
      name: 'Lia',
      type,
      behaviorConfig: { language: 'pt-BR', attendance },
      metadata: {},
    },
  });
}

function build(
  overrides: Record<string, unknown> = {},
  attendance: unknown = undefined,
) {
  return builder.build({
    businessMode: 'local_services',
    ownership: { state: 'ai_active', version: 1 },
    allowedActions: ['handoff'],
    workspaceConfig: {},
    contact: {},
    opportunity: null,
    messages: [{ direction: 'inbound', content: 'Oi' }],
    transcriptions: [],
    images: [],
    companyContext: FULL_CONTEXT,
    agent: profileWith(attendance),
    firstAgentReply: true,
    ...overrides,
  });
}

describe('text mode is the working default (no flow)', () => {
  const savedFlow = defaultAttendanceFlow('qualifier', 'local_services');

  it.each([
    ['no attendance at all', undefined],
    ['mode text with a flow kept but off', { mode: 'text', flow: savedFlow }],
    ['a flow saved without a mode (never walked)', { flow: savedFlow }],
  ])('does not walk a flow with %s', (_name, attendance) => {
    const profile = profileWith(attendance);
    expect(attendanceFlowFor(profile, playbook).flow).toBeNull();
    const operator = compileAgentOperatorLayer(profile);
    expect(operator).not.toContain('Fluxo de atendimento');
    const result = build({}, attendance);
    expect(result.systemPolicy).not.toContain('Etapa atual');
    // The role, the Business Mode and the company context still compose.
    expect(result.layers.map((layer) => layer.key)).toEqual(
      expect.arrayContaining([
        'platform_policy',
        'business_mode',
        'agent_role',
        'company_context',
      ]),
    );
    expect(compileAgentRoleLayer(profile, true)).toContain('Papel do agente');
  });

  it('walks the flow only with mode flow, and falls back to text without the playbook', () => {
    const profile = profileWith({ mode: 'flow', flow: savedFlow });
    expect(attendanceFlowFor(profile, playbook).flow).not.toBeNull();
    const withoutPlaybook = attendanceFlowFor(profile, null);
    expect(withoutPlaybook.flow).toBeNull();
    expect(withoutPlaybook.profile.attendance?.mode).toBe('text');
  });

  it('turning the switch off keeps the flow stored and inactive', () => {
    const attendance = readAgentAttendance({ mode: 'text', flow: savedFlow });
    expect(attendance?.flow).toEqual(savedFlow);
    expect(attendance?.mode).toBe('text');
  });
});

describe('what the agent must admit it does not know', () => {
  it('says what the company has not registered, and nothing when it has everything', () => {
    expect(companyContextGapLines(FULL_CONTEXT)).toEqual([]);
    const [line] = companyContextGapLines({});
    expect(line).toContain('produtos e serviços');
    expect(line).toContain('horário de atendimento');
    expect(line).toContain('região atendida');
    expect(line).toContain('não tem essa informação por aqui');
    expect(line).toContain('chamar uma pessoa');
    expect(companyContextGapLines({ ...FULL_CONTEXT, offers: [] })[0]).toMatch(
      /produtos e serviços\. /,
    );
    // A region in the segment fields counts as a region.
    expect(
      companyContextGapLines({
        ...FULL_CONTEXT,
        identity: {},
        segment: { serviceArea: 'Zona Sul' },
      }),
    ).toEqual([]);
  });

  it('puts the gap in the trusted policy, never in the data the contact can touch', () => {
    const gaps = build({ companyContext: { identity: { publicName: 'X' } } });
    expect(gaps.systemPolicy).toContain('companyContext não traz:');
    expect(gaps.untrustedData).not.toContain('companyContext não traz');
    expect(build().systemPolicy).not.toContain('companyContext não traz:');
  });

  it('keeps the rule that never invents price, service or schedule', () => {
    const { systemPolicy } = build({ companyContext: {} });
    expect(systemPolicy).toContain(
      'Nunca invente preço, desconto, horário, disponibilidade, política, garantia, serviço ou link.',
    );
    expect(systemPolicy).toContain('diga que não a tem por aqui');
  });

  it('a Business Mode without fields still builds the prompt', () => {
    const result = build({
      businessMode: 'custom_mode',
      businessModeInstruction: undefined,
    });
    expect(result.layers.some((layer) => layer.key === 'business_mode')).toBe(
      true,
    );
  });
});

describe('products and services this agent serves', () => {
  it('leaves the context untouched without a scope (existing agents)', () => {
    expect(scopeCompanyContext(FULL_CONTEXT, undefined)).toBe(FULL_CONTEXT);
    expect(scopeCompanyContext(FULL_CONTEXT, {})).toBe(FULL_CONTEXT);
    expect(scopeCompanyContext(FULL_CONTEXT, { offerScope: [] })).toBe(
      FULL_CONTEXT,
    );
  });

  it('keeps only the selected offers and the rest of the context', () => {
    const scoped = scopeCompanyContext(FULL_CONTEXT, {
      offerScope: ['Corte'],
    });
    expect(scoped.offers).toEqual(['Corte']);
    // The selected offer arrives whole, with its description and price.
    expect(
      scopeCompanyContext(
        { offers: [{ name: 'Corte', price: 'R$ 60,00' }, { name: 'Barba' }] },
        { offerScope: ['Corte'] },
      ).offers,
    ).toEqual([{ name: 'Corte', price: 'R$ 60,00' }]);
    expect(scoped.identity).toBe(FULL_CONTEXT.identity);
    expect(FULL_CONTEXT.offers).toEqual(['Corte', 'Coloração']);
  });

  it('ignores an offer that was removed, and a selection that matches nothing leaves none', () => {
    expect(
      scopeCompanyContext(FULL_CONTEXT, {
        offerScope: ['Corte', 'Barba removida'],
      }).offers,
    ).toEqual(['Corte']);
    const empty = scopeCompanyContext(FULL_CONTEXT, {
      offerScope: ['Barba removida'],
    });
    expect(empty.offers).toEqual([]);
    // ...which is the "no offers" case: the agent admits it, never invents.
    expect(companyContextGapLines(empty)[0]).toContain('produtos e serviços');
  });

  it('never hands over the price when the team negotiates it', () => {
    const context = {
      offers: [{ name: 'Corte', description: 'Curto', price: 'R$ 60,00' }],
    };
    const hidden = scopeCompanyContext(context, { sharePrices: false });
    expect(hidden.offers).toEqual([{ name: 'Corte', description: 'Curto' }]);
    expect(context.offers[0].price).toBe('R$ 60,00');
    expect(readAgentAttendance({ sharePrices: false })).toMatchObject({
      version: 2,
      sharePrices: false,
    });
    expect(readAgentAttendance({ sharePrices: true })).toBeNull();
  });

  it('only ever reads the offers of the context it was given (own company)', () => {
    const other = { offers: ['Serviço de outra empresa'] };
    expect(
      scopeCompanyContext(other, { offerScope: ['Corte'] }).offers,
    ).toEqual([]);
    expect(registeredOffers(other)).toEqual(['Serviço de outra empresa']);
  });

  it('tells the model that anything else is the existing off-topic case', () => {
    const scoped = compileAgentRoleLayer(
      profileWith({ offerScope: ['Corte'] }),
      true,
    );
    expect(scoped).toContain('somente os itens de companyContext.offers');
    expect(scoped).toContain('out_of_scope_topic');
    expect(compileAgentRoleLayer(profileWith(undefined), true)).not.toContain(
      'somente os itens de companyContext.offers',
    );
  });
});

describe('goodbye instructions in the decision prompt', () => {
  const off = build();
  const live = build({ farewellOnClose: { outOfScopeStreak: 0 } });
  const liveSecond = build({ farewellOnClose: { outOfScopeStreak: 1 } });

  it('shadow and off keep the prompt exactly as it was', () => {
    expect(off.systemPolicy).toContain(
      'reply deve ser null (o servidor não envia despedida)',
    );
    expect(off.systemPolicy).not.toContain('despedida curta');
    expect(
      off.layers.find((layer) => layer.key === 'platform_policy')?.version,
    ).toBe('platform-system-policy-v36');
  });

  it('live asks for a short goodbye on a refusal and keeps a thank-you silent', () => {
    expect(live.systemPolicy).not.toContain('o servidor não envia despedida');
    expect(live.systemPolicy).toContain(
      'Com acknowledgement, reply deve ser null',
    );
    expect(live.systemPolicy).toContain(
      'Com declined, reply é uma despedida curta',
    );
    expect(
      live.layers.find((layer) => layer.key === 'platform_policy')?.version,
    ).toBe('platform-system-policy-v37');
  });

  it('only tells the model it is the second off-topic turn when it is', () => {
    expect(live.systemPolicy).not.toContain('já teve um assunto fora');
    expect(liveSecond.systemPolicy).toContain('já teve um assunto fora');
    expect(liveSecond.systemPolicy).toContain('a reply é uma despedida curta');
    expect(off.systemPolicy).not.toContain('já teve um assunto fora');
  });

  it('a refusal under review asks for the goodbye only in live mode', () => {
    const review = (extra: Record<string, unknown>) =>
      build({ refusalReview: true, refusalMessageId: 'm1', ...extra })
        .systemPolicy;
    expect(review({})).toContain('com reply null e handoff=false');
    expect(review({ farewellOnClose: { outOfScopeStreak: 0 } })).toContain(
      'com reply uma despedida curta e cordial',
    );
  });
});

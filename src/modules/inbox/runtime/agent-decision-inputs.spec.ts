import { resolveAgentRolePolicy } from '../../leadflow-agents/catalog/agent-role-policy.catalog';
import { getCatalogConversationPlaybook } from '../../leadflow-settings/catalog/business-mode-templates.catalog';
import {
  appointmentRequestOpen,
  atScheduleStep,
  playbookForAttendance,
  playbookForCapabilities,
  playbookForRole,
  playbookWithAddons,
  resolveDecisionActions,
  selectConversationPlaybook,
} from './agent-decision-inputs';

describe('playbookForRole', () => {
  const catalog = getCatalogConversationPlaybook('restaurants_food')!;

  it.each([
    ['qualifier', 3],
    ['scheduler', 2],
    ['sales', 4],
    ['support', null],
    ['concierge', null],
    ['reception', null],
  ])('%s requires a CTA after %p replies', (type, expected) => {
    const playbook = selectConversationPlaybook(null, 'restaurants_food', type);
    expect(playbook?.ctaPolicy.maxAgentRepliesWithoutCta).toBe(expected);
    expect(playbook?.ctaPolicy.allowed).toEqual(catalog.ctaPolicy.allowed);
  });

  it('keeps the playbook value for a custom agent and does not mutate it', () => {
    const custom = {
      ...catalog,
      ctaPolicy: { ...catalog.ctaPolicy, maxAgentRepliesWithoutCta: 5 },
    };
    expect(
      playbookForRole(custom, resolveAgentRolePolicy('custom'))?.ctaPolicy
        .maxAgentRepliesWithoutCta,
    ).toBe(5);
    playbookForRole(custom, resolveAgentRolePolicy('support'));
    expect(custom.ctaPolicy.maxAgentRepliesWithoutCta).toBe(5);
  });

  it('hands off on scheduling only for roles that route appointments', () => {
    expect(resolveAgentRolePolicy('qualifier').appointmentHandoff).toBe(true);
    expect(resolveAgentRolePolicy('support').appointmentHandoff).toBe(false);
    expect(resolveAgentRolePolicy('concierge').appointmentHandoff).toBe(false);
  });
});

describe('playbookForAttendance', () => {
  const catalog = getCatalogConversationPlaybook('restaurants_food')!;
  const attendance = {
    version: 1 as const,
    essentialInfo: [
      { key: 'sabor', label: 'Sabor e tamanho' },
      { key: 'endereco', label: 'Endereço', onlyIf: 'for entrega' },
      { key: 'pagamento', label: 'Pagamento' },
    ],
  };

  it('turns the script into fields, qualify essentials and CTA prerequisites', () => {
    const playbook = playbookForAttendance(catalog, attendance)!;
    const keys = playbook.qualificationFields.map((rule) => rule.key);
    expect(keys).toEqual(expect.arrayContaining(['sabor', 'endereco']));
    expect(
      playbook.qualificationFields.find((rule) => rule.key === 'sabor'),
    ).toMatchObject({ crmTarget: 'business_context.sabor' });
    expect(
      playbook.phases.find((phase) => phase.key === 'qualify')?.essentialFields,
    ).toEqual(['sabor', 'endereco', 'pagamento']);
    // Conditional items are left to the model, not required before a CTA.
    expect(playbook.ctaPolicy.requiredContextFields).toEqual([
      'sabor',
      'pagamento',
    ]);
    expect(playbook.ctaPolicy.minimumContextFields).toBe(2);
    expect(playbook.version).toBe(catalog.version);
  });

  it('leaves the playbook untouched without a script', () => {
    expect(playbookForAttendance(catalog, null)).toBe(catalog);
    expect(playbookForAttendance(catalog, { version: 1 })).toBe(catalog);
  });

  it('is applied by selectConversationPlaybook together with the role', () => {
    const playbook = selectConversationPlaybook(
      null,
      'restaurants_food',
      'concierge',
      attendance,
    )!;
    expect(playbook.ctaPolicy.maxAgentRepliesWithoutCta).toBeNull();
    expect(playbook.ctaPolicy.requiredContextFields).toEqual([
      'sabor',
      'pagamento',
    ]);
  });
});

describe('playbookForCapabilities', () => {
  const optical = getCatalogConversationPlaybook('optical_store')!;

  it('drops the form CTA everywhere while the Forms add-on is off', () => {
    const playbook = playbookForCapabilities(optical, { forms: false })!;
    expect(playbook.ctaPolicy.allowed).not.toContain('fill_prescription_form');
    expect(playbook.ctaPolicy.allowed).toContain('send_prescription');
    for (const phase of playbook.phases)
      expect(phase.allowedCtas).not.toContain('fill_prescription_form');
  });

  it('keeps it when the add-on is on, and never gates appointments', () => {
    expect(
      playbookForCapabilities(optical, { forms: true })!.ctaPolicy.allowed,
    ).toContain('fill_prescription_form');
    expect(playbookForCapabilities(optical, {})!.ctaPolicy.allowed).toContain(
      'schedule_eye_exam',
    );
  });

  it('asks for the add-on only when a CTA needs it', async () => {
    const probe = jest.fn().mockResolvedValue(true);
    const restaurant = getCatalogConversationPlaybook('restaurants_food');
    expect(await playbookWithAddons(restaurant, probe)).toBe(restaurant);
    expect(probe).not.toHaveBeenCalled();
    const withForms = await playbookWithAddons(optical, probe);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(withForms!.ctaPolicy.allowed).toContain('fill_prescription_form');
  });
});

describe('appointment request availability (AG6)', () => {
  const withSchedule = { nodes: [{ type: 'greeting' }, { type: 'schedule' }] };
  const withoutSchedule = {
    nodes: [{ type: 'greeting' }, { type: 'handoff' }],
  };

  it.each([
    ['qualifier', withSchedule, true],
    ['sales', withSchedule, true],
    ['concierge', withSchedule, true],
    ['qualifier', withoutSchedule, false],
    ['qualifier', null, false],
    ['support', withSchedule, false],
    ['reception', withSchedule, false],
  ])('%s with flow %j: %s', (type, flow, expected) => {
    const resolved = resolveDecisionActions(type, false, flow);
    expect(resolved.appointmentRequest).toBe(expected);
    expect(resolved.allowedActions.includes('request_appointment')).toBe(
      expected,
    );
    expect(appointmentRequestOpen(resolved.roleAllows, flow)).toBe(expected);
  });
});

describe('booking availability (AG7)', () => {
  const withSchedule = { nodes: [{ type: 'greeting' }, { type: 'schedule' }] };
  const withoutSchedule = { nodes: [{ type: 'greeting' }] };

  it.each([
    ['sales', withSchedule, true, true],
    ['sales', withSchedule, false, false],
    ['sales', withoutSchedule, true, false],
    ['sales', null, true, false],
    ['qualifier', withSchedule, true, false],
    ['concierge', withSchedule, true, false],
    ['support', withSchedule, true, false],
  ])(
    '%s with flow %j and free slots %s: books %s',
    (type, flow, slots, expected) => {
      const resolved = resolveDecisionActions(type, false, flow, slots);
      expect(resolved.appointmentSchedule).toBe(expected);
      expect(resolved.allowedActions.includes('schedule_appointment')).toBe(
        expected,
      );
    },
  );

  it('never opens the booking and the request together: no free slot falls back to asking the team', () => {
    const booking = resolveDecisionActions('sales', false, withSchedule, true);
    expect(booking.appointmentRequest).toBe(false);
    expect(booking.allowedActions).not.toContain('request_appointment');
    const fallback = resolveDecisionActions(
      'sales',
      false,
      withSchedule,
      false,
    );
    expect(fallback.appointmentRequest).toBe(true);
    expect(fallback.allowedActions).toContain('request_appointment');
    expect(fallback.allowedActions).not.toContain('schedule_appointment');
  });
});

describe('appointment actions stay on the Agendar step (AG10)', () => {
  const flow = {
    nodes: [
      { id: 'hi', type: 'greeting' },
      { id: 'ask', type: 'collect' },
      { id: 'book', type: 'schedule' },
      { id: 'done', type: 'handoff' },
    ],
  };

  it.each([
    ['standing on the step', 'book', 'done', true],
    ['the decision moves onto it', 'ask', 'book', true],
    ['first turn, decision lands on it', null, 'book', true],
    ['elsewhere in the graph', 'hi', 'ask', false],
    ['the step is passed without being visited', 'ask', 'done', false],
    ['no state and no decision node', null, undefined, false],
  ])('%s', (_label, current, decided, expected) => {
    expect(atScheduleStep(flow, current, decided)).toBe(expected);
  });

  it('is closed without a flow', () => {
    expect(atScheduleStep(null, 'book', 'book')).toBe(false);
  });
});

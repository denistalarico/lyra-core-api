import { resolveAgentRolePolicy } from '../../leadflow-agents/catalog/agent-role-policy.catalog';
import { getCatalogConversationPlaybook } from '../../leadflow-settings/catalog/business-mode-templates.catalog';
import {
  playbookForAttendance,
  playbookForRole,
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

import { resolveAgentRolePolicy } from '../../leadflow-agents/catalog/agent-role-policy.catalog';
import { getCatalogConversationPlaybook } from '../../leadflow-settings/catalog/business-mode-templates.catalog';
import {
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

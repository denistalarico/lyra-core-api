import { LeadFlowAgentType } from '../enums/leadflow-agent-type.enum';
import { AGENT_CLOSE_REASONS } from '../../inbox/runtime/inbox-runtime.contracts';
import {
  AGENT_CLOSE_REASON_LABELS,
  AGENT_ROLE_POLICIES,
  resolveAgentRolePolicy,
} from './agent-role-policy.catalog';

describe('agent role policy', () => {
  it('lets a sales (Closer) agent attempt every commercial action', () => {
    const sales = AGENT_ROLE_POLICIES[LeadFlowAgentType.Sales];
    expect(sales.roleTitle).toBe('Closer');
    expect(sales.canProposeStageTransition).toBe(true);
    for (const action of [
      'set_stage',
      'set_service',
      'close',
      'handoff',
      'set_fact',
    ]) {
      expect(sales.allowedDecisionActions).toContain(action);
    }
  });

  it('titles the qualifier as SDR and lets it advance the stage', () => {
    const qualifier = AGENT_ROLE_POLICIES[LeadFlowAgentType.Qualifier];
    expect(qualifier.roleTitle).toBe('SDR');
    expect(qualifier.canProposeStageTransition).toBe(true);
    expect(qualifier.allowedDecisionActions).toContain('set_stage');
  });

  it('restricts support to observation and handoff', () => {
    const support = AGENT_ROLE_POLICIES[LeadFlowAgentType.Support];
    expect(support.canProposeStageTransition).toBe(false);
    expect(support.allowedDecisionActions).toEqual(
      expect.arrayContaining([
        'set_summary',
        'set_urgency',
        'add_tag',
        'handoff',
      ]),
    );
    for (const forbidden of ['set_stage', 'set_service', 'close']) {
      expect(support.allowedDecisionActions).not.toContain(forbidden);
    }
  });

  it('keeps reception and concierge out of stage and close', () => {
    for (const type of [
      LeadFlowAgentType.Reception,
      LeadFlowAgentType.Concierge,
    ]) {
      const role = AGENT_ROLE_POLICIES[type];
      expect(role.canProposeStageTransition).toBe(false);
      expect(role.allowedDecisionActions).not.toContain('set_stage');
      expect(role.allowedDecisionActions).not.toContain('close');
    }
  });

  it('lets only the roles that schedule ask the team for an appointment (AG6)', () => {
    const allowed = (type: LeadFlowAgentType) =>
      AGENT_ROLE_POLICIES[type].allowedDecisionActions.includes(
        'request_appointment',
      );
    expect(allowed(LeadFlowAgentType.Qualifier)).toBe(true);
    expect(allowed(LeadFlowAgentType.Sales)).toBe(true);
    expect(allowed(LeadFlowAgentType.Concierge)).toBe(true);
    for (const type of [LeadFlowAgentType.Reception, LeadFlowAgentType.Support])
      expect(allowed(type)).toBe(false);
  });

  it('keeps support out of sales and sales out of support (§4.11)', () => {
    const support = AGENT_ROLE_POLICIES[LeadFlowAgentType.Support].scope;
    const sales = AGENT_ROLE_POLICIES[LeadFlowAgentType.Sales].scope;
    expect(support.handles).not.toContain('sales_interest');
    expect(support.handles).toEqual(
      expect.arrayContaining(['support_request', 'information', 'other']),
    );
    expect(sales.handles).not.toContain('support_request');
    expect(sales.handles).toEqual(
      expect.arrayContaining(['sales_interest', 'information', 'other']),
    );
    expect(
      AGENT_ROLE_POLICIES[LeadFlowAgentType.Qualifier].scope.handles,
    ).toEqual(sales.handles);
  });

  it('gives every role a scope that handles the social conversation', () => {
    for (const role of Object.values(AGENT_ROLE_POLICIES))
      expect(role.scope.handles).toContain('other');
  });

  it('falls back to the permissive custom policy for an unknown type', () => {
    const resolved = resolveAgentRolePolicy('made_up_type');
    expect(resolved.type).toBe(LeadFlowAgentType.Custom);
    expect(resolved.canProposeStageTransition).toBe(true);
    expect(resolveAgentRolePolicy(null).type).toBe(LeadFlowAgentType.Custom);
  });

  it('gives the SDR and the Closer different objectives, styles and close reasons (AG1)', () => {
    const sdr = AGENT_ROLE_POLICIES[LeadFlowAgentType.Qualifier];
    const closer = AGENT_ROLE_POLICIES[LeadFlowAgentType.Sales];
    expect(sdr.objective).not.toBe(closer.objective);
    expect(sdr.objective).toMatch(/quente/i);
    // The SDR discards and hands over; it does not treat objections.
    expect(sdr.conversationStyle.guidance).toMatch(/não trate objeções/i);
    expect(sdr.ctaPolicy.guidance).toMatch(/handoff/);
    expect(closer.conversationStyle.guidance).toMatch(/trate objeções/i);
    expect(closer.conversationStyle.guidance).not.toMatch(
      /não trate objeções/i,
    );
    // Different reach on `close`: the SDR may not archive; the Closer keeps all.
    expect(sdr.closeReasons).toEqual([
      'not_a_lead',
      'mistake',
      'out_of_scope',
      'lost',
    ]);
    expect(closer.closeReasons).toBeUndefined();
    // Both still reach the same subjects (F3D): the split is not a scope change.
    expect(sdr.scope).toEqual(closer.scope);
  });

  it('keeps the close-reason labels in step with the runtime reasons', () => {
    expect(new Set(Object.keys(AGENT_CLOSE_REASON_LABELS))).toEqual(
      new Set(AGENT_CLOSE_REASONS),
    );
    for (const role of Object.values(AGENT_ROLE_POLICIES))
      for (const reason of role.closeReasons ?? [])
        expect(AGENT_CLOSE_REASONS.has(reason)).toBe(true);
  });

  it('only a role that may close carries a close-reason list', () => {
    for (const role of Object.values(AGENT_ROLE_POLICIES))
      if (role.closeReasons)
        expect(role.allowedDecisionActions).toContain('close');
  });

  it('lets only Vendas book an appointment (AG7)', () => {
    const books = (type: LeadFlowAgentType) =>
      AGENT_ROLE_POLICIES[type].allowedDecisionActions.includes(
        'schedule_appointment',
      );
    expect(books(LeadFlowAgentType.Sales)).toBe(true);
    for (const type of [
      LeadFlowAgentType.Qualifier,
      LeadFlowAgentType.Concierge,
      LeadFlowAgentType.Reception,
      LeadFlowAgentType.Support,
    ])
      expect(books(type)).toBe(false);
  });
});

import { AGENT_SCOPE_HANDOFF_REPLY } from '../../leadflow-agents/catalog/agent-scope.catalog';
import {
  applyScopeOutcome,
  forceScopeHandoff,
  handledIntents,
  planScopeRedirect,
  readScopeRedirects,
  recordScopeRedirect,
  resolveAgentScope,
  scopeRedirectPlans,
  scopeViolation,
} from './agent-scope';
import type { AgentDecisionV1 } from './inbox-runtime.contracts';

function decision(overrides: Partial<AgentDecisionV1> = {}): AgentDecisionV1 {
  return {
    schema_version: 1,
    reply: 'O plano X custa R$ 99 e posso fechar agora.',
    follow_text: 'Voltei para fechar o plano.',
    follow_text_next_day: 'Ainda quer o plano?',
    stage_key: null,
    stage_name: null,
    tags: [],
    handoff: false,
    handoff_reason: null,
    agent_summary: 'Quer saber o preço do plano X.',
    service: 'Plano X',
    urgency: 'normal',
    close_reason: null,
    confidence: 0.9,
    evidence_refs: ['message:1'],
    extracted_facts: [],
    recommended_cta: { key: 'book', status: 'presented', evidence_refs: [] },
    proposed_phase: null,
    stage_transition: null,
    intent: 'sales_interest',
    proposed_actions: [
      { type: 'set_stage', value: 'qualified' },
      { type: 'set_service', value: 'Plano X' },
      { type: 'set_summary', value: 'resumo' },
    ],
    ...overrides,
  };
}

describe('agent scope by role (F3D)', () => {
  const channel = {
    redirects: {
      sales_interest: {
        mode: 'inform_channel' as const,
        text: 'Para novas compras, fale com o comercial: (11) 90000-0000.',
      },
    },
  };

  describe('which subjects a role handles', () => {
    it.each([
      ['support', 'support_request', true],
      ['support', 'order_or_reservation_status', true],
      ['support', 'information', true],
      ['support', 'sales_interest', false],
      ['sales', 'sales_interest', true],
      ['sales', 'information', true],
      ['sales', 'support_request', false],
      ['sales', 'order_or_reservation_status', false],
      ['qualifier', 'support_request', false],
      ['reception', 'information', true],
      ['reception', 'sales_interest', false],
      ['concierge', 'order_or_reservation_status', true],
      ['concierge', 'support_request', false],
      ['scheduler', 'order_or_reservation_status', true],
      ['custom', 'support_request', true],
    ])('%s handles %s: %s', (type, intent, handled) => {
      expect(handledIntents(type).has(intent as never)).toBe(handled);
    });

    it('lets a reception with a flow receive a buyer through it', () => {
      expect(
        handledIntents('reception', undefined, true).has('sales_interest'),
      ).toBe(true);
      // Only that subject, only for the reception, and never over the
      // operator's own redirect.
      expect(
        handledIntents('reception', undefined, true).has('support_request'),
      ).toBe(false);
      expect(
        handledIntents('support', undefined, true).has('sales_interest'),
      ).toBe(false);
      expect(
        handledIntents(
          'reception',
          { redirects: { sales_interest: { mode: 'handoff_team' } } },
          true,
        ).has('sales_interest'),
      ).toBe(false);
    });

    it('always handles other, whatever the role or the operator marked', () => {
      expect(handledIntents('support').has('other')).toBe(true);
      expect(
        handledIntents('custom', { handles: ['sales_interest'] }).has('other'),
      ).toBe(true);
    });

    it('lets only a custom agent choose what it handles', () => {
      const scope = { handles: ['sales_interest' as const] };
      expect(handledIntents('custom', scope).has('support_request')).toBe(
        false,
      );
      expect(handledIntents('support', scope).has('support_request')).toBe(
        true,
      );
      expect(handledIntents('support', scope).has('sales_interest')).toBe(
        false,
      );
    });

    it('treats an unknown type as custom, which handles everything', () => {
      expect(scopeRedirectPlans('whatever', undefined)).toEqual([]);
    });
  });

  describe('how a subject outside the role is redirected', () => {
    it('informs the channel with the registered text', () => {
      expect(planScopeRedirect('support', channel, 'sales_interest')).toEqual({
        mode: 'inform_channel',
        text: 'Para novas compras, fale com o comercial: (11) 90000-0000.',
      });
    });

    it('falls back to a person, never to silence, when the text is missing', () => {
      expect(planScopeRedirect('support', undefined, 'sales_interest')).toEqual(
        {
          mode: 'handoff_team',
          reason: 'route:sales',
          channelMissing: true,
        },
      );
      expect(
        planScopeRedirect(
          'support',
          {
            redirects: { sales_interest: { mode: 'inform_channel' } },
          },
          'sales_interest',
        ),
      ).toMatchObject({ mode: 'handoff_team', channelMissing: true });
    });

    it('hands off to the team with a route reason when the operator chose it', () => {
      expect(
        planScopeRedirect(
          'sales',
          { redirects: { support_request: { mode: 'handoff_team' } } },
          'support_request',
        ),
      ).toEqual({
        mode: 'handoff_team',
        reason: 'route:support',
        channelMissing: false,
      });
    });

    it('routes a reception agent to a person by default', () => {
      expect(
        planScopeRedirect('reception', undefined, 'sales_interest'),
      ).toEqual({
        mode: 'handoff_team',
        reason: 'route:sales',
        channelMissing: false,
      });
    });
  });

  describe('what the scope asks of a decision', () => {
    it('does not enforce what was not classified, other, or the role’s own subject', () => {
      const base = { agentType: 'support', scope: channel };
      expect(resolveAgentScope({ ...base, intent: null }).kind).toBe(
        'in_scope',
      );
      expect(resolveAgentScope({ ...base, intent: undefined }).kind).toBe(
        'in_scope',
      );
      expect(resolveAgentScope({ ...base, intent: 'other' }).kind).toBe(
        'in_scope',
      );
      expect(
        resolveAgentScope({ ...base, intent: 'support_request' }).kind,
      ).toBe('in_scope');
    });

    it('redirects a sales question to a support agent once', () => {
      const outcome = resolveAgentScope({
        agentType: 'support',
        scope: channel,
        intent: 'sales_interest',
      });
      expect(outcome).toMatchObject({
        kind: 'redirect',
        intent: 'sales_interest',
        plan: { mode: 'inform_channel' },
      });
    });

    it('sends the contact who insists on the same subject to a person', () => {
      const redirected = recordScopeRedirect(
        {},
        'sales_interest',
        'inform_channel',
        'd1',
      );
      expect(
        resolveAgentScope({
          agentType: 'support',
          scope: channel,
          intent: 'sales_interest',
          redirected: readScopeRedirects(redirected),
        }),
      ).toEqual({
        kind: 'insisting',
        intent: 'sales_interest',
        reason: 'scope_insisting',
      });
    });

    it('counts the redirects per subject, not per conversation', () => {
      const redirected = readScopeRedirects(
        recordScopeRedirect({}, 'sales_interest', 'inform_channel', 'd1'),
      );
      expect(
        resolveAgentScope({
          agentType: 'sales',
          intent: 'support_request',
          redirected,
        }).kind,
      ).toBe('redirect');
    });
  });

  describe('the decision must carry what the redirect needs', () => {
    const inform = resolveAgentScope({
      agentType: 'support',
      scope: channel,
      intent: 'sales_interest',
    });
    const handoff = resolveAgentScope({
      agentType: 'sales',
      intent: 'support_request',
    });
    const insisting = resolveAgentScope({
      agentType: 'support',
      scope: channel,
      intent: 'sales_interest',
      redirected: readScopeRedirects(
        recordScopeRedirect({}, 'sales_interest', 'inform_channel', 'd1'),
      ),
    });

    it('needs nothing from the model to inform the channel', () => {
      expect(scopeViolation({ handoff: false }, inform)).toBeNull();
    });

    it('rejects a decision that keeps talking when a person is required', () => {
      expect(scopeViolation({ handoff: false }, handoff)).toEqual({
        code: 'decision_scope_violation',
        intent: 'support_request',
        required: 'handoff',
        handoffReason: 'route:support',
      });
      expect(scopeViolation({ handoff: false }, insisting)).toMatchObject({
        handoffReason: 'scope_insisting',
      });
    });

    it('accepts any decision that already hands off', () => {
      expect(scopeViolation({ handoff: true }, handoff)).toBeNull();
      expect(scopeViolation({ handoff: true }, insisting)).toBeNull();
    });
  });

  describe('applying the outcome', () => {
    it('sends the registered text instead of the model’s sales pitch', () => {
      const outcome = resolveAgentScope({
        agentType: 'support',
        scope: channel,
        intent: 'sales_interest',
      });
      const applied = applyScopeOutcome(decision(), outcome);
      expect(applied.reply).toBe(
        'Para novas compras, fale com o comercial: (11) 90000-0000.',
      );
      expect(applied).toMatchObject({
        handoff: false,
        service: null,
        recommended_cta: null,
        follow_text: null,
        follow_text_next_day: null,
        stage_transition: null,
      });
      expect(applied.proposed_actions).toEqual([
        { type: 'set_summary', value: 'resumo' },
      ]);
    });

    it('keeps a flow where it was while redirecting', () => {
      const outcome = resolveAgentScope({
        agentType: 'support',
        scope: channel,
        intent: 'sales_interest',
      });
      const applied = applyScopeOutcome(
        decision({
          flow: { node_id: 'collect', transition: 'advance', branch_id: null },
        }),
        outcome,
        { node_id: 'greeting', transition: 'stay', branch_id: null },
      );
      expect(applied.flow).toEqual({
        node_id: 'greeting',
        transition: 'stay',
        branch_id: null,
      });
    });

    it('hands off with a route reason for a team redirect', () => {
      const outcome = resolveAgentScope({
        agentType: 'sales',
        intent: 'support_request',
      });
      const applied = applyScopeOutcome(
        decision({
          intent: 'support_request',
          handoff: true,
          handoff_reason: 'cliente com problema',
        }),
        outcome,
      );
      expect(applied).toMatchObject({
        handoff: true,
        handoff_reason: 'route:support',
        service: null,
        recommended_cta: null,
      });
      expect(
        applied.proposed_actions.filter((action) => action.type === 'handoff'),
      ).toEqual([{ type: 'handoff', value: 'route:support' }]);
    });

    it('keeps a handoff the model already asked for when informing the channel', () => {
      const outcome = resolveAgentScope({
        agentType: 'support',
        scope: channel,
        intent: 'sales_interest',
      });
      const applied = applyScopeOutcome(
        decision({ handoff: true, handoff_reason: 'human_requested' }),
        outcome,
      );
      expect(applied.handoff).toBe(true);
      expect(applied.reply).not.toContain('(11) 90000-0000');
      expect(applied.service).toBeNull();
    });

    it('leaves an in-scope decision untouched', () => {
      const original = decision({ intent: 'information' });
      expect(applyScopeOutcome(original, { kind: 'in_scope' })).toBe(original);
    });

    it('forces a neutral handoff when the repair did not fix the decision', () => {
      const forced = forceScopeHandoff(decision(), 'scope_violation');
      expect(forced).toMatchObject({
        reply: AGENT_SCOPE_HANDOFF_REPLY,
        handoff: true,
        handoff_reason: 'scope_violation',
        service: null,
        recommended_cta: null,
        follow_text: null,
        close_reason: null,
        flow: null,
        proposed_actions: [{ type: 'handoff', value: 'scope_violation' }],
      });
    });
  });

  describe('what the conversation remembers', () => {
    it('records the redirect without losing other metadata', () => {
      const metadata = recordScopeRedirect(
        { other: 1 },
        'sales_interest',
        'handoff_team',
        'd1',
        new Date('2026-12-15T10:00:00Z'),
      );
      expect(metadata.other).toBe(1);
      expect(readScopeRedirects(metadata)).toEqual({
        sales_interest: {
          mode: 'handoff_team',
          at: '2026-12-15T10:00:00.000Z',
          decisionId: 'd1',
        },
      });
    });

    it('ignores stored garbage', () => {
      expect(readScopeRedirects({ leadflowScope: 'x' })).toEqual({});
      expect(
        readScopeRedirects({
          leadflowScope: { redirects: { nope: {}, sales_interest: 3 } },
        }),
      ).toEqual({});
    });
  });
});

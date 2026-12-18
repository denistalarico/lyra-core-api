import {
  AgentAttendanceInvalidError,
  normalizeAgentAttendance,
  readAgentAttendance,
} from '../../leadflow-agents/catalog/agent-attendance.catalog';
import { matchFirstInbound } from '../services/inbound-solicitation.catalog';
import {
  closeInboundScreening,
  isAwaitingRelevantContent,
  isInboundScreeningOpen,
  openInboundScreening,
  recordInboundUnclear,
} from '../services/inbound-solicitation.state';
import { isLeadFlowOutreachBlocked } from '../services/leadflow-outreach-dispatch';
import {
  applyInboundClassification,
  inboundClassificationAudit,
  resolveInboundClassification,
  resolveInboundClassifyMode,
  type InboundClassificationContext,
} from './inbound-classification';
import type { AgentDecisionV1 } from './inbox-runtime.contracts';

const context: InboundClassificationContext = {
  mode: 'live',
  enabled: true,
  sensitivity: 'balanced',
  screening: true,
  inboundRefs: ['message:1'],
  refusalReviewPending: false,
};

const decision = (overrides: Partial<AgentDecisionV1> = {}): AgentDecisionV1 =>
  ({
    reply: 'Olá!',
    follow_text: 'Voltei.',
    follow_text_next_day: 'Ainda aí?',
    tags: ['lead'],
    handoff: true,
    handoff_reason: 'x',
    stage_transition: null,
    close_reason: 'lost',
    disposition: 'declined',
    intent: 'sales_interest',
    inbound_kind: 'marketing',
    confidence: 0.9,
    evidence_refs: ['message:1'],
    extracted_facts: [],
    proposed_actions: [{ type: 'set_stage' }, { type: 'add_tag' }],
    ...overrides,
  }) as AgentDecisionV1;

describe('inbound classification (§8B.3, layer 2)', () => {
  it('is in shadow unless the owner says otherwise', () => {
    expect(resolveInboundClassifyMode(undefined)).toBe('shadow');
    expect(resolveInboundClassifyMode('on')).toBe('shadow');
    expect(resolveInboundClassifyMode(' LIVE ')).toBe('live');
    expect(resolveInboundClassifyMode('off')).toBe('off');
  });

  it('needs a first contact, an enabled filter, confidence and evidence', () => {
    const reason = (
      value: Partial<AgentDecisionV1>,
      over: Partial<InboundClassificationContext> = {},
    ) => {
      const outcome = resolveInboundClassification(decision(value), {
        ...context,
        ...over,
      });
      return outcome.kind === 'none' ? outcome.reason : outcome.kind;
    };
    expect(reason({})).toBe('flag');
    expect(reason({}, { mode: 'off' })).toBe('off');
    expect(reason({}, { enabled: false })).toBe('disabled');
    expect(reason({}, { screening: false })).toBe('not_screening');
    expect(reason({}, { refusalReviewPending: true })).toBe('refusal_review');
    expect(reason({ inbound_kind: null })).toBe('unclassified');
    expect(reason({ confidence: 0.7 })).toBe('low_confidence');
    expect(reason({ confidence: 0.7 }, { sensitivity: 'strict' })).toBe('flag');
    expect(reason({ evidence_refs: [] })).toBe('no_evidence');
  });

  it('keeps nothing of a flagged decision, and everything in shadow', () => {
    const original = decision();
    const flagged = applyInboundClassification(
      original,
      resolveInboundClassification(original, context),
    );
    expect(flagged).toMatchObject({
      reply: null,
      follow_text: null,
      follow_text_next_day: null,
      tags: [],
      handoff: false,
      close_reason: null,
      disposition: null,
      intent: null,
      proposed_actions: [],
    });
    const shadow = resolveInboundClassification(original, {
      ...context,
      mode: 'shadow',
    });
    expect(applyInboundClassification(original, shadow)).toBe(original);
    expect(inboundClassificationAudit(original, shadow)).toMatchObject({
      outcome: 'flag',
      shadow: true,
      evidenceRef: 'message:1',
    });
  });

  it('lets an unclear sender be asked, without follow-up or commercial moves', () => {
    const value = decision({ inbound_kind: 'unclear', handoff: false });
    const held = applyInboundClassification(
      value,
      resolveInboundClassification(value, context),
    );
    expect(held).toMatchObject({
      reply: 'Olá!',
      follow_text: null,
      close_reason: null,
      disposition: null,
      proposed_actions: [],
    });
  });

  it('hands nothing off and moves no flow for an unclear sender', () => {
    const value = decision({
      inbound_kind: 'unclear',
      handoff: true,
      handoff_reason: 'quer comprar',
    });
    const held = applyInboundClassification(
      value,
      resolveInboundClassification(value, context),
    );

    expect(held).toMatchObject({
      reply: value.reply,
      handoff: false,
      handoff_reason: null,
      flow: null,
      intent: null,
      proposed_actions: [],
    });
  });

  it('holds the follow-up of an unclear sender until a person takes over', () => {
    const now = new Date();
    const open = openInboundScreening({ provider: 'meta' }, now);
    const metadata = recordInboundUnclear(open, now);
    const conversation = {
      metadata,
      ownershipState: 'ai_active',
      qualificationStatus: 'qualified',
      qualificationReason: null,
      status: 'open',
    } as never;
    expect(isInboundScreeningOpen({ metadata: open })).toBe(true);
    expect(
      isAwaitingRelevantContent({
        metadata: open,
        ownershipState: 'ai_active',
      }),
    ).toBe(false);
    expect(isLeadFlowOutreachBlocked(conversation)).toBe(true);
    expect(
      isAwaitingRelevantContent({ metadata, ownershipState: 'human_active' }),
    ).toBe(false);
    expect(closeInboundScreening(metadata)).toEqual({ provider: 'meta' });
  });

  it('matches the company expressions as whole words only', () => {
    const match = (content: string) =>
      matchFirstInbound({
        channelType: 'whatsapp',
        senderId: '5511999999999',
        content,
        expressions: ['Sol Energia (SP)'],
      });
    expect(match('Aqui é da sol energia (sp), tudo bem?')).toEqual({
      kind: 'marketing',
      signal: 'company_expression',
    });
    expect(match('Solicito energia (sp) para a loja')).toBeNull();
  });
});

describe('agent message filter settings', () => {
  const normalize = (inboundFilter: unknown) =>
    normalizeAgentAttendance({ inboundFilter });

  it('stores only what differs from the default', () => {
    expect(
      normalize({ enabled: true, sensitivity: 'balanced', expressions: [] }),
    ).toBeUndefined();
    // The filter is always on: `enabled: false` is not stored.
    expect(normalize({ enabled: false })).toBeUndefined();
    expect(
      normalize({
        sensitivity: 'strict',
        expressions: [' Acme ', 'Acme', ''],
      }),
    ).toEqual({
      version: 2,
      inboundFilter: {
        sensitivity: 'strict',
        expressions: ['Acme'],
      },
    });
  });

  it('rejects invalid values and ignores them on the runtime read', () => {
    for (const bad of [
      { sensitivity: 'max' },
      { expressions: ['oi'] },
      { expressions: Array.from({ length: 21 }, (_, i) => `frase ${i}`) },
    ])
      expect(() => normalize(bad)).toThrow(AgentAttendanceInvalidError);
    expect(
      readAgentAttendance({
        instructions: 'Atenda.',
        inboundFilter: { sensitivity: 'max' },
      }),
    ).toEqual({ version: 1, instructions: 'Atenda.' });
  });
});

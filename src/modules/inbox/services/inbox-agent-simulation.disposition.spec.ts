import type { DataSource } from 'typeorm';
import type { RequestContext } from '../../../common/context/request-context.interface';
import type { LeadFlowAgentService } from '../../leadflow-agents/services/leadflow-agent.service';
import {
  AgentDecisionPromptBuilder,
  AgentDecisionV1Service,
  type BusinessModeActionPlanner,
} from '../runtime/agent-decision-v1.service';
import { ConversationPlaybookStateService } from '../runtime/conversation-playbook-state.service';
import type { InboxProviderService } from '../runtime/inbox-provider.service';
import { InboxAgentSimulationService } from './inbox-agent-simulation.service';

function decision(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: 1,
    reply: 'Entendi. Posso ajudar com mais alguma coisa?',
    follow_text: 'Voltei para saber se ainda quer.',
    follow_text_next_day: 'Ainda faz sentido?',
    stage_key: null,
    stage_name: null,
    tags: [],
    handoff: false,
    handoff_reason: null,
    agent_summary: 'Resumo.',
    service: null,
    urgency: 'normal',
    close_reason: null,
    confidence: 0.92,
    evidence_refs: ['message:sim-1'],
    extracted_facts: [],
    recommended_cta: null,
    proposed_phase: null,
    stage_transition: null,
    flow: null,
    intent: 'other',
    disposition: 'continue',
    proposed_actions: [],
    ...overrides,
  };
}

const answer = (value: unknown) => ({
  decision: value,
  provider: 'p',
  model: 'm',
  usage: {},
  latencyMs: 1,
});

type Turn = {
  decision: {
    reply: string | null;
    follow_text: string | null;
    close_reason: string | null;
  } | null;
  disposition: {
    value: string | null;
    mode: string;
    outcome: string;
    ignored?: string;
    closure?: string;
    lossReason?: string;
    wouldClose?: boolean;
    modelReply?: string | null;
    outOfScopeStreak: number;
    audit: Record<string, unknown> | null;
  };
  prompt?: { systemPolicy: string };
};

describe('InboxAgentSimulationService disposition (§8A.3)', () => {
  const ctx = {
    tenantId: 'tenant-1',
    workspaceId: 'workspace-1',
    userId: 'user-1',
  } as RequestContext;
  const settings = {
    id: 'settings-1',
    businessModeKey: 'agency_services',
    businessModeTemplateId: null,
    companyContextPublished: { identity: { publicName: 'Agência Demo' } },
    companyContextPublishedVersion: 1,
    companyContextPublishedHash: 'h',
    clientPromptConfig: {},
    businessModeOverrides: {},
    agentConfig: {},
  };
  const original = process.env.LEADFLOW_DISPOSITION_CLOSE_MODE;
  afterEach(() => {
    if (original === undefined)
      delete process.env.LEADFLOW_DISPOSITION_CLOSE_MODE;
    else process.env.LEADFLOW_DISPOSITION_CLOSE_MODE = original;
  });

  function build(type: string, decide: jest.Mock) {
    const agent = {
      id: 'agent-1',
      name: 'Lia',
      type,
      status: 'draft',
      businessModeKey: 'agency_services',
      behaviorConfig: {},
      metadata: {},
    };
    const contract = {
      agentIdentity: { name: 'Lia', type },
      behavior: { attendance: { version: 1, instructions: 'Atenda.' } },
      safetyRules: [],
    };
    return new InboxAgentSimulationService(
      {
        getRepository: jest.fn(() => ({
          find: jest.fn().mockResolvedValue([]),
        })),
      } as unknown as DataSource,
      {
        getSimulationSubject: jest
          .fn()
          .mockResolvedValue({ agent, settings, contract }),
      } as unknown as LeadFlowAgentService,
      { decide } as unknown as InboxProviderService,
      new AgentDecisionPromptBuilder(),
      new AgentDecisionV1Service(),
      {
        plan: jest.fn().mockResolvedValue([]),
      } as unknown as BusinessModeActionPlanner,
      new ConversationPlaybookStateService(),
    );
  }

  const simulate = async (
    service: InboxAgentSimulationService,
    messages: Array<{ from: 'lead' | 'agent'; text: string }>,
    extra: Record<string, unknown> = {},
  ) =>
    (await service.simulate(ctx, 'agent-1', {
      messages,
      ...extra,
    })) as unknown as Turn;

  const REFUSAL = 'Podem me tirar da lista, não quero proposta de nada.';
  const declined = (overrides: Record<string, unknown> = {}) =>
    decision({
      disposition: 'declined',
      reply: null,
      follow_text: null,
      follow_text_next_day: null,
      ...overrides,
    });

  it('a refusal of the whole relationship closes and loses the card in live mode', async () => {
    const decide = jest.fn().mockResolvedValue(
      answer(
        declined({
          reply: 'Tudo bem, obrigado!',
          close_reason: 'lost',
          follow_text: 'Oi de novo',
        }),
      ),
    );
    const turn = await simulate(
      build('qualifier', decide),
      [{ from: 'lead', text: REFUSAL }],
      { dispositionMode: 'live' },
    );
    // Live: the goodbye the model wrote stays; the rest of the decision goes.
    expect(turn.decision).toMatchObject({
      reply: 'Tudo bem, obrigado!',
      follow_text: null,
      close_reason: null,
    });
    expect(turn.disposition).toMatchObject({
      value: 'declined',
      mode: 'live',
      outcome: 'close',
      closure: 'lost',
      lossReason: 'no_longer_interested',
      wouldClose: true,
    });
    // The reply was kept as written, so there is no separate model reply.
    expect(turn.disposition).not.toHaveProperty('modelReply');
  });

  it('in shadow it only reports what would have closed, and keeps the reply', async () => {
    delete process.env.LEADFLOW_DISPOSITION_CLOSE_MODE;
    const decide = jest
      .fn()
      .mockResolvedValue(answer(declined({ reply: 'Tudo bem, obrigado!' })));
    const turn = await simulate(build('qualifier', decide), [
      { from: 'lead', text: REFUSAL },
    ]);
    expect(turn.disposition).toMatchObject({
      mode: 'shadow',
      outcome: 'close',
      wouldClose: false,
    });
    expect(turn.disposition.audit).toMatchObject({ shadow: true });
    expect(turn.decision).toMatchObject({
      reply: 'Tudo bem, obrigado!',
      follow_text: null,
    });
  });

  it('the company mode comes from the environment unless the request previews another', async () => {
    process.env.LEADFLOW_DISPOSITION_CLOSE_MODE = 'live';
    const decide = jest.fn().mockResolvedValue(answer(declined()));
    const turn = await simulate(build('qualifier', decide), [
      { from: 'lead', text: REFUSAL },
    ]);
    expect(turn.disposition).toMatchObject({ mode: 'live', wouldClose: true });
  });

  it('does not lose a lead who refused only an offer', async () => {
    const decide = jest.fn().mockResolvedValue(answer(decision()));
    const turn = await simulate(
      build('sales', decide),
      [
        { from: 'agent', text: 'Quer adicionar uma bebida?' },
        { from: 'lead', text: 'Não quero a bebida, só a pizza.' },
      ],
      { dispositionMode: 'live' },
    );
    expect(turn.disposition).toMatchObject({
      outcome: 'none',
      ignored: 'continue',
    });
    expect(turn.decision?.reply).toBe(
      'Entendi. Posso ajudar com mais alguma coisa?',
    );
    expect(turn.decision?.follow_text).toBe('Voltei para saber se ainda quer.');
  });

  it('asks instead of closing when the agent is not sure', async () => {
    const decide = jest
      .fn()
      .mockResolvedValue(
        answer(
          declined({ confidence: 0.6, reply: 'Posso encerrar por aqui?' }),
        ),
      );
    const turn = await simulate(
      build('qualifier', decide),
      [{ from: 'lead', text: 'Acho que agora não dá.' }],
      { dispositionMode: 'live' },
    );
    expect(turn.disposition).toMatchObject({
      outcome: 'none',
      ignored: 'low_confidence',
    });
    expect(turn.decision?.reply).toBe('Posso encerrar por aqui?');
  });

  it('a role that does not sell resolves instead of losing', async () => {
    const decide = jest.fn().mockResolvedValue(answer(declined()));
    const turn = await simulate(
      build('support', decide),
      [{ from: 'lead', text: REFUSAL }],
      { dispositionMode: 'live' },
    );
    expect(turn.disposition).toMatchObject({
      outcome: 'close',
      closure: 'resolved',
    });
  });

  it('out of scope answers once, then ends on the second turn in a row', async () => {
    const decide = jest.fn().mockResolvedValue(
      answer(
        decision({
          disposition: 'out_of_scope_topic',
          follow_text: null,
          follow_text_next_day: null,
        }),
      ),
    );
    const service = build('qualifier', decide);
    const first = await simulate(
      service,
      [{ from: 'lead', text: 'Vocês consertam geladeira?' }],
      { dispositionMode: 'live' },
    );
    expect(first.disposition).toMatchObject({
      outcome: 'stop',
      outOfScopeStreak: 1,
    });
    expect(first.decision?.reply).toBe(
      'Entendi. Posso ajudar com mais alguma coisa?',
    );
    const second = await simulate(
      service,
      [
        { from: 'lead', text: 'Vocês consertam geladeira?' },
        { from: 'agent', text: 'Somos uma agência de marketing.' },
        { from: 'lead', text: 'E máquina de lavar?' },
      ],
      {
        dispositionMode: 'live',
        outOfScopeStreak: first.disposition.outOfScopeStreak,
      },
    );
    // The evidence has to cite the last message: the model cited the first.
    expect(second.disposition).toMatchObject({
      outcome: 'none',
      ignored: 'no_evidence',
      outOfScopeStreak: 0,
    });
  });

  it('closes on the second out-of-scope turn when the evidence cites the last message', async () => {
    const decide = jest.fn().mockResolvedValue(
      answer(
        decision({
          disposition: 'out_of_scope_topic',
          evidence_refs: ['message:sim-3'],
        }),
      ),
    );
    const turn = await simulate(
      build('qualifier', decide),
      [
        { from: 'lead', text: 'Vocês consertam geladeira?' },
        { from: 'agent', text: 'Somos uma agência de marketing.' },
        { from: 'lead', text: 'E máquina de lavar?' },
      ],
      { dispositionMode: 'live', outOfScopeStreak: 1 },
    );
    expect(turn.disposition).toMatchObject({
      outcome: 'close',
      closure: 'lost',
      lossReason: 'out_of_scope',
      wouldClose: true,
    });
    // The model's reply is a question ("posso ajudar?"), which is not a
    // goodbye: the fixed text of the agent's language goes instead.
    expect(turn.decision?.reply).toMatch(/não faz parte do que oferecemos/);
    expect(turn.decision?.reply).not.toContain('?');
  });

  it('a thank-you after an answer gets no reply, but "ok" to a question does', async () => {
    const decide = jest.fn().mockResolvedValue(
      answer(
        decision({
          disposition: 'acknowledgement',
          evidence_refs: ['message:sim-2'],
        }),
      ),
    );
    const service = build('qualifier', decide);
    const thanks = await simulate(
      service,
      [
        { from: 'agent', text: 'A equipe te chama amanhã.' },
        { from: 'lead', text: 'Ok, combinado, obrigado!' },
      ],
      { dispositionMode: 'live' },
    );
    expect(thanks.disposition.outcome).toBe('acknowledgement');
    expect(thanks.decision?.reply).toBeNull();
    const answered = await simulate(
      service,
      [
        { from: 'agent', text: 'Posso marcar para quinta às 15h?' },
        { from: 'lead', text: 'Ok' },
      ],
      { dispositionMode: 'live' },
    );
    expect(answered.disposition).toMatchObject({
      outcome: 'none',
      ignored: 'not_acknowledgement',
    });
    expect(answered.decision?.reply).not.toBeNull();
  });

  it('the off mode ignores the disposition completely', async () => {
    const decide = jest.fn().mockResolvedValue(answer(declined()));
    const turn = await simulate(
      build('qualifier', decide),
      [{ from: 'lead', text: REFUSAL }],
      { dispositionMode: 'off' },
    );
    expect(turn.disposition).toMatchObject({ outcome: 'none', ignored: 'off' });
    expect(turn.disposition.audit).toBeNull();
  });

  it('rejects a disposition outside the closed list and repairs it', async () => {
    const decide = jest
      .fn()
      .mockResolvedValueOnce(answer(decision({ disposition: 'archive_now' })))
      .mockResolvedValueOnce(answer(decision()));
    const turn = await simulate(build('qualifier', decide), [
      { from: 'lead', text: 'Oi' },
    ]);
    expect(decide).toHaveBeenCalledTimes(2);
    expect(turn.decision).not.toBeNull();
  });

  it('asks the model for the disposition in the compiled prompt', async () => {
    const decide = jest.fn();
    const turn = (await build('qualifier', decide).simulate(ctx, 'agent-1', {
      messages: [{ from: 'lead', text: 'Oi' }],
      promptOnly: true,
    })) as unknown as Turn;
    const policy = turn.prompt!.systemPolicy;
    expect(policy).toContain('platform-system-policy-v22');
    expect(policy).toContain('Preencha sempre disposition');
    expect(policy).toContain('out_of_scope_topic');
    expect(policy).toContain('nunca declined');
    expect(decide).not.toHaveBeenCalled();
  });
});

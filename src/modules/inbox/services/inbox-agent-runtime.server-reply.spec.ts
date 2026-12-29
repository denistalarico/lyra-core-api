import {
  InboxAgentRuntimeService,
  isServerWrittenReply,
} from './inbox-agent-runtime.service';
import { applyDispositionOutcome } from '../runtime/agent-disposition';
import { applyHandoffMinimum } from '../runtime/agent-handoff-minimum';
import { applyScopeOutcome, forceScopeHandoff } from '../runtime/agent-scope';
import { applySupportOutcome } from '../runtime/agent-support';
import type { AgentDecisionV1 } from '../runtime/inbox-runtime.contracts';

const decision = {
  reply: 'Resposta do modelo.',
  handoff: false,
  proposed_actions: [],
  flow: null,
} as unknown as AgentDecisionV1;

const LANGUAGES = ['pt-BR', 'en-US', 'es-ES'];

const serverTexts: Array<[string, string]> = [
  [
    'escopo: transferência forçada',
    forceScopeHandoff(decision, 'scope_violation').reply!,
  ],
  ...LANGUAGES.flatMap(
    (language): Array<[string, string]> => [
      [
        `suporte ${language}`,
        applySupportOutcome(
          decision,
          { kind: 'handoff', cause: 'unresolved', handoffReason: 'r' },
          language,
        ).reply!,
      ],
      ...(['declined', 'out_of_scope_topic'] as const).map(
        (disposition): [string, string] => [
          `despedida ${disposition} ${language}`,
          applyDispositionOutcome(
            { ...decision, reply: null },
            {
              kind: 'close',
              disposition,
              closure: 'lost',
              lossReason: 'no_longer_interested',
              evidenceRef: 'message:1',
              live: true,
            },
            { language },
          ).reply!,
        ],
      ),
      ...[['name'], ['contact'], ['name', 'contact']].map(
        (missing): [string, string] => [
          `mínimo ${missing.join('+')} ${language}`,
          applyHandoffMinimum(
            decision,
            { kind: 'hold', missing: missing as ('name' | 'contact')[] },
            language,
          ).reply!,
        ],
      ),
      [
        `mínimo liberado ${language}`,
        applyHandoffMinimum(
          decision,
          { kind: 'release', reason: null, routeId: null },
          language,
        ).reply!,
      ],
    ],
  ),
];

/** The redirect text is the company's own, written in the agent's settings. */
serverTexts.push([
  'escopo: canal configurado',
  applyScopeOutcome(decision, {
    kind: 'redirect',
    intent: 'support_request',
    plan: { mode: 'inform_channel', text: 'Nosso suporte: 0800 000 000.' },
  }).reply!,
]);

function replyOutcome(input: {
  reply: string;
  serverReply: boolean;
  inbound?: string;
  booking?: boolean;
}) {
  const none = {} as never;
  const service = new InboxAgentRuntimeService(
    none,
    none,
    none,
    none,
    none,
    none,
    none,
    none,
  );
  Object.assign(service, {
    config: { pilotMode: true, autoReplyEnabled: true },
  });
  const internals = service as unknown as {
    evaluateGovernedActions: (value: unknown) => Array<{
      actionType: string;
      outcome: string;
      reasonCode: string;
    }>;
  };
  const actions = internals.evaluateGovernedActions({
    serverReply: input.serverReply,
    decisionId: 'decision-1',
    batch: { tenantId: 't', workspaceId: 'w' },
    conversation: {
      id: 'c-1',
      ownershipState: 'ai_active',
      ownershipVersion: 1,
    },
    channel: {
      id: 'ch-1',
      status: 'active',
      connectionStatus: 'connected',
      aiEnabled: true,
    },
    agentVersionId: 'version-1',
    proposal: { reply: input.reply },
    actionPlan: input.booking
      ? [{ type: 'schedule_appointment', key: 'schedule', allowed: true }]
      : [],
    companyContextPublished: true,
    companyContext: {},
    latestContext: true,
    latestInbound: {
      id: 'm-1',
      content: input.inbound ?? 'Ainda não funcionou',
      occurredAt: new Date(),
    },
    recipientAllowed: true,
  });
  return actions.find((action) => action.actionType === 'reply');
}

describe('textos escritos pelo servidor na política de autonomia', () => {
  const sent = (reply: string, inbound?: string) =>
    replyOutcome({
      reply,
      inbound,
      serverReply: isServerWrittenReply(reply, decision.reply),
    });

  it.each(serverTexts)('envia: %s', (_label, reply) => {
    expect(sent(reply)).toMatchObject({ outcome: 'allowed' });
  });

  it.each(serverTexts)('assunto sensível ainda segura: %s', (_label, reply) => {
    expect(sent(reply, 'Quero o estorno da cobrança')).toMatchObject({
      outcome: 'requires_human',
      reasonCode: 'sensitive_topic',
    });
  });

  // A booking turn: the server's placeholder stands in for the reply.
  it('envia: agendamento', () => {
    expect(
      replyOutcome({ reply: 'x', serverReply: false, booking: true }),
    ).toMatchObject({ outcome: 'allowed' });
  });

  it('continua checando o que o modelo escreveu', () => {
    const reply = serverTexts.find(([label]) => label === 'suporte pt-BR')![1];
    // The same words, but written by the model, with or without extra spaces.
    expect(isServerWrittenReply(` ${reply}\n`, reply)).toBe(false);
    expect(isServerWrittenReply(null, reply)).toBe(false);
    expect(
      replyOutcome({
        reply: 'Seu reembolso cai em 3 dias.',
        serverReply: false,
      }),
    ).toMatchObject({
      outcome: 'requires_human',
      reasonCode: 'factual_support_missing',
    });
  });
});

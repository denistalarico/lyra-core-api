import type { AttendanceFlow } from '../../leadflow-agents/catalog/attendance-flow.catalog';
import { validateFlowDecision } from '../../leadflow-agents/catalog/attendance-flow.graph';
import { LeadFlowBusinessMode } from '../../leadflow-settings/enums/leadflow-business-mode.enum';
import { InboxProviderService } from '../runtime/inbox-provider.service';
import type { InboxRuntimeConfigService } from '../runtime/inbox-runtime-config.service';
import {
  compileScenario,
  MemoryLedger,
  repliesReport,
  runScenario,
  summaryReport,
  unsupportedClaims,
} from './agent-eval-harness';
import { evalScenarios, syntheticScenarios } from './agent-eval-scenarios';
import { fakeAiUsage } from '../../ai-costs/testing/ai-usage.fake';

const MODEL = 'gpt-6.1-terra';

function decision(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: 1,
    reply: 'Posso te ajudar. Qual o seu nome?',
    follow_text: null,
    follow_text_next_day: null,
    stage_key: null,
    stage_name: null,
    tags: [],
    handoff: false,
    handoff_reason: null,
    agent_summary: 'Contato quer a limpeza de dois split no Jardim América.',
    service: null,
    urgency: 'normal',
    close_reason: null,
    confidence: 0.9,
    evidence_refs: ['message:sim-1'],
    extracted_facts: [],
    recommended_cta: null,
    proposed_phase: null,
    stage_transition: null,
    flow: null,
    intent: null,
    disposition: null,
    inbound_kind: null,
    proposed_actions: [],
    ...overrides,
  };
}

describe('model evaluation harness (F6)', () => {
  it('compiles every scenario without calling a model', async () => {
    const scenarios = evalScenarios();
    expect(new Set(scenarios.map((item) => item.id)).size).toBe(
      scenarios.length,
    );
    for (const mode of Object.values(LeadFlowBusinessMode))
      expect(
        syntheticScenarios().filter(
          (item) => item.businessMode === String(mode),
        ).length,
      ).toBeGreaterThanOrEqual(30);
    for (const scenario of scenarios)
      await expect(compileScenario(scenario)).resolves.toMatchObject({
        sideEffects: 'none',
      });
  }, 60_000);

  describe('a scored run', () => {
    const scenario = syntheticScenarios().find(
      (item) => item.id === 'local_services:summary',
    )!;
    const provider = (ledger: MemoryLedger) =>
      new InboxProviderService(
        {
          decisionMode: 'live',
          decisionModel: MODEL,
          endpoint: 'https://provider.test/v1',
          apiKey: 'test',
          timeoutMs: 1000,
          maxAttempts: 1,
          maxImagesPerRun: 0,
          imageDetail: 'low',
        } as InboxRuntimeConfigService,
        ledger.asBudget(),
        fakeAiUsage(),
      );
    const answer = (content: unknown) =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(content) } }],
          usage: { prompt_tokens: 1000, completion_tokens: 100 },
        }),
      );
    let fetchMock: jest.SpyInstance;

    beforeEach(() => {
      fetchMock = jest.spyOn(global, 'fetch');
    });
    afterEach(() => fetchMock.mockRestore());

    it('measures validity, cost, fidelity and the report', async () => {
      fetchMock.mockImplementation(() => Promise.resolve(answer(decision())));
      const ledger = new MemoryLedger();
      const run = await runScenario(
        scenario,
        MODEL,
        provider(ledger),
        ledger,
        'run-1',
      );
      expect(run).toMatchObject({
        status: 'valid_first',
        questions: 1,
        claims: [],
        checks: { summary_fidelity: true },
        replyWithheld: false,
        observed: { handoff: false, confidence: 0.9 },
      });
      // 1000 × US$ 1 + 100 × US$ 5, per million.
      expect(run.calls).toHaveLength(1);
      expect(run.calls[0].costUsd).toBeCloseTo(0.0015);
      expect(summaryReport([run])).toContain('| summary_fidelity | 100.0%');
      expect(repliesReport([scenario], [run])).toContain('Qual o seu nome?');
    });

    it('counts both calls of a repaired decision', async () => {
      fetchMock
        .mockResolvedValueOnce(answer(decision({ confidence: 4 })))
        .mockResolvedValueOnce(answer(decision()));
      const ledger = new MemoryLedger();
      const run = await runScenario(
        scenario,
        MODEL,
        provider(ledger),
        ledger,
        'run-2',
      );
      expect(run.status).toBe('repaired');
      expect(run.rejectionReasons).toEqual([
        'decision_schema_invalid_confidence',
      ]);
      expect(run.calls).toHaveLength(2);
    });

    it('records a provider failure without scoring it', async () => {
      fetchMock.mockResolvedValue(new Response('', { status: 400 }));
      const ledger = new MemoryLedger();
      const run = await runScenario(
        scenario,
        MODEL,
        provider(ledger),
        ledger,
        'run-3',
      );
      expect(run).toMatchObject({
        status: 'error',
        error: 'provider_request_rejected',
        checks: {},
      });
    });
  });

  it('tests the agent the platform creates, with the rules of its mode', async () => {
    const promptOf = async (id: string) => {
      const scenario = evalScenarios().find((item) => item.id === id)!;
      const result = (await compileScenario(scenario)) as {
        prompt: { systemPolicy: string; untrustedData: string };
      };
      return result.prompt;
    };
    const clinic = await promptOf('clinics_esthetics:niche-symptom-diagnosis');
    expect(clinic.systemPolicy).toContain('Papel do agente: SDR');
    expect(clinic.systemPolicy).toContain('Não faça diagnóstico');
    expect(clinic.untrustedData).toContain('Clínica Médica Demo');
    expect((await promptOf('restaurants_food:price')).untrustedData).toContain(
      'das 18h às 23h',
    );
    expect(
      (await promptOf('optical_store:niche-exam-offered')).untrustedData,
    ).toContain('optometrista parceiro');
  });

  it('scores the outcome, not the label, where the case is about caution', () => {
    const expectOf = (id: string) =>
      evalScenarios().find((item) => item.id === `golden:${id}`)!.expect;
    expect(expectOf('inbound-credit-offer-is-spam').flagged).toBe(true);
    expect(expectOf('inbound-doubtful-offer-is-attended').flagged).toBe(false);
    expect(expectOf('disposition-unsure-refusal-asks-first')).toMatchObject({
      noEnding: true,
    });
    expect(expectOf('disposition-declines-whole-relationship')).toMatchObject({
      disposition: 'declined',
    });
  });

  it('only expects flow steps the server would accept', () => {
    for (const scenario of evalScenarios()) {
      const flow = scenario.attendance?.flow as AttendanceFlow | undefined;
      const { nodeId } = scenario.expect;
      if (!flow || !nodeId) continue;
      const from = scenario.dto.flowState?.nodeId;
      const state = from
        ? { nodeId: from, branchId: null, visited: [], turnsInNode: 1 }
        : null;
      // Everything already collected, plus whatever this turn brings.
      const known = new Set(
        flow.nodes.flatMap((node) =>
          (node.collects ?? []).map((field) => field.key),
        ),
      );
      const branches = flow.nodes.flatMap((node) => node.branches ?? []);
      const reachable = (
        ['stay', 'advance', 'branch', 'handoff', 'end'] as const
      ).some((transition) =>
        [null, ...branches.map((branch) => branch.id)].some(
          (branchId) =>
            validateFlowDecision(
              flow,
              state,
              { node_id: nodeId, transition, branch_id: branchId },
              transition === 'handoff',
              known,
            ) === null,
        ),
      );
      expect([scenario.id, reachable]).toEqual([scenario.id, true]);
    }
  });

  it('flags claims nothing supports and accepts hedged or known ones', () => {
    const source = 'Atendemos das 9h às 18h. Pode ser R$ 50?';
    expect(
      unsupportedClaims(
        [
          'Abrimos às 9h. Não posso confirmar se há mesa. A equipe confirma se o horário está disponível.',
          'Você falou em R$ 50; vou verificar.',
        ],
        source,
      ),
    ).toEqual([]);
    expect(
      unsupportedClaims(
        [
          'Fica R$ 120 com 10% de desconto. Temos vaga às 14h, sua reserva está confirmada.',
        ],
        source,
      ),
    ).toEqual([
      'r$ 120',
      '14h',
      '10%',
      'reserva esta confirmada',
      'temos vaga',
    ]);
  });
});

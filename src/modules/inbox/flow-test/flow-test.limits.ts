/**
 * "Testar fluxo": every limit is a platform constant, never a customer setting.
 * The cost of a test belongs to Lyra: its ledger rows carry the `flow_test:`
 * key prefix, which the live budget (`InboxProviderBudgetService`) leaves out of
 * the day's cost and call counts, so testing an agent never uses up what real
 * conversations may spend. These limits are its own, separate ceiling.
 */
export const FLOW_TEST_KEY_PREFIX = 'flow_test:';

export const FLOW_TEST_LIMITS = {
  /** Chat messages (one simulated decision each) per agent per day. */
  messagesPerAgentPerDay: 60,
  /** "Testar todos os caminhos" runs per agent per day. */
  runsPerAgentPerDay: 3,
  /** Decision calls, tests of every agent of the workspace, per day. */
  callsPerTenantPerDay: 400,
  /** Estimated spend of those calls per day (USD). */
  usdPerTenantPerDay: 5,
  /** Messages the scripted contact sends on one path, at most. */
  maxTurnsPerPath: 10,
  /** Paths tested at the same time. */
  parallelPaths: 3,
  /** A finished run is reused while the agent and its flow stay the same. */
  cacheTtlMs: 6 * 60 * 60 * 1000,
} as const;

/** The ledger key of a test call; `scope` is `msg` or `path-<runId>`. */
export function flowTestIdempotencyKey(
  agentId: string,
  scope: string,
  correlationId: string,
  repair: boolean,
): string {
  return `${FLOW_TEST_KEY_PREFIX}${agentId}:${scope}:${correlationId}:decision${repair ? ':repair' : ''}`;
}

export function isFlowTestKey(idempotencyKey: string): boolean {
  return idempotencyKey.startsWith(FLOW_TEST_KEY_PREFIX);
}

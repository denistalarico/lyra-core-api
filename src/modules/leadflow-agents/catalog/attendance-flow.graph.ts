import {
  evaluateFlowRule,
  FlowKnownFields,
  type FlowRule,
  type KnownFlowFields,
} from './attendance-flow.rule';
import {
  ATTENDANCE_FLOW_LIMITS,
  ATTENDANCE_STEP_TYPES,
  type AttendanceFlow,
  type AttendanceFlowCollect,
  type AttendanceFlowNode,
  type AttendanceFlowState,
} from './attendance-flow.catalog';

/**
 * Pure rules of the attendance flow: which moves are legal from where the
 * conversation stands, how the state advances, and which fields the active
 * path asks for. The prompt, `assertDecision` and the simulation all read the
 * same functions, so what the model is offered is exactly what the server
 * accepts.
 *
 * Reading of a decision: `flow.node_id` is the step the conversation is at
 * AFTER this reply (the reply serves it); `transition` says how it got there
 * from the current step.
 */

export type FlowTransition = 'stay' | 'advance' | 'branch' | 'handoff' | 'end';

export type FlowDecision = {
  node_id: string;
  transition: FlowTransition;
  branch_id: string | null;
};

export type FlowMove = {
  transition: FlowTransition;
  nodeId: string;
  /** Set for `branch` moves. */
  branchId?: string;
};

export function flowNodeById(
  flow: AttendanceFlow,
  id: string | null | undefined,
): AttendanceFlowNode | undefined {
  return id ? flow.nodes.find((node) => node.id === id) : undefined;
}

/**
 * Fields already known in the conversation (keys of `extracted_facts`), with
 * their values when the caller has them (`FlowKnownFields`).
 */
export type { KnownFlowFields } from './attendance-flow.rule';

const NO_FIELDS: KnownFlowFields = new Set();

/**
 * Whether a condition holds: `true` (a structured rule the conversation
 * confirms), `false` (it refutes it), `null` (undecided, or free text the model
 * judges), `undefined` (no condition at all).
 */
function conditionHolds(
  owner: { onlyIf?: string; rule?: FlowRule },
  known: KnownFlowFields,
): boolean | null | undefined {
  if (owner.rule) return evaluateFlowRule(owner.rule, known);
  return owner.onlyIf ? null : undefined;
}

/** A field the step must get before it can be passed over. */
function requiredCollect(
  collect: AttendanceFlowCollect,
  known: KnownFlowFields,
): boolean {
  const holds = conditionHolds(collect, known);
  return holds === undefined || holds === true;
}

/** The field was given, by itself or by its "ou, se não der" (D12). */
function filled(
  collect: AttendanceFlowCollect,
  known: KnownFlowFields,
): boolean {
  return (
    known.has(collect.key) ||
    Boolean(collect.alternative && known.has(collect.alternative.key))
  );
}

/**
 * Required fields the conversation still lacks before a transfer: the steps
 * already walked, the current one and what follows it in line. A ramo not yet
 * chosen hides what is beyond it.
 */
export function missingFlowFields(
  flow: AttendanceFlow,
  state: AttendanceFlowState | null,
  known: KnownFlowFields,
): AttendanceFlowCollect[] {
  const walked = new Set<string>();
  for (let id = state?.nodeId ?? flow.entryNodeId; id && !walked.has(id); ) {
    walked.add(id);
    id = flowNodeById(flow, id)?.next ?? '';
  }
  for (const id of state?.visited ?? []) walked.add(id);
  return [...walked].flatMap((id) => {
    const node = flowNodeById(flow, id);
    if (node?.type !== 'collect_info') return [];
    const holds = conditionHolds(node, known);
    if (holds === false || holds === null) return [];
    return (node.collects ?? []).filter(
      (collect) => requiredCollect(collect, known) && !filled(collect, known),
    );
  });
}

/**
 * A step the model may merge into the previous reply or pass over: a greeting,
 * a step whose condition does not hold (or that the model judges), or a
 * collection whose required fields the contact already gave (so one message
 * with the whole order does not cost one turn per step). A step whose
 * structured rule holds is never passed over for its condition: the server
 * knows it applies.
 */
function skippable(node: AttendanceFlowNode, known: KnownFlowFields): boolean {
  const holds = conditionHolds(node, known);
  if (holds === false || holds === null) return true;
  if (ATTENDANCE_STEP_TYPES[node.type].mergeable) return true;
  if (node.type !== 'collect_info') return false;
  const required = (node.collects ?? []).filter((collect) =>
    requiredCollect(collect, known),
  );
  return (
    required.length > 0 && required.every((collect) => filled(collect, known))
  );
}

/**
 * `startId` and, while the step before is skippable (a greeting, or a step
 * with a condition the model judges), the ones after it.
 */
export function flowSkipChain(
  flow: AttendanceFlow,
  startId: string,
  known: KnownFlowFields = NO_FIELDS,
): string[] {
  const chain: string[] = [];
  let node = flowNodeById(flow, startId);
  while (node && !chain.includes(node.id)) {
    chain.push(node.id);
    if (!skippable(node, known) || !node.next) break;
    node = flowNodeById(flow, node.next);
  }
  return chain;
}

/**
 * The branch steps above `nodeId`, nearest first, each with the ramo that
 * leads down to `nodeId` (a contact who changes their mind may pick another).
 */
function branchesAbove(
  flow: AttendanceFlow,
  nodeId: string,
): Array<{ node: AttendanceFlowNode; ownBranchId: string }> {
  const parents = new Map<string, AttendanceFlowNode>();
  for (const node of flow.nodes) {
    if (node.next) parents.set(node.next, node);
    for (const branch of node.branches ?? []) parents.set(branch.to, node);
  }
  const found: Array<{ node: AttendanceFlowNode; ownBranchId: string }> = [];
  const seen = new Set<string>();
  for (
    let child = nodeId, parent = parents.get(child);
    parent && !seen.has(parent.id);
    child = parent.id, parent = parents.get(child)
  ) {
    seen.add(parent.id);
    const own = (parent.branches ?? []).find((branch) => branch.to === child);
    if (parent.type === 'branch' && own)
      found.push({ node: parent, ownBranchId: own.id });
  }
  return found;
}

/** The branch step and ramo a `branch` transition from `nodeId` refers to. */
export function flowBranchSource(
  flow: AttendanceFlow,
  nodeId: string | null | undefined,
  branchId: string | null | undefined,
) {
  const current = flowNodeById(flow, nodeId);
  if (!current || !branchId) return undefined;
  const sources = [
    ...(current.type === 'branch' ? [current] : []),
    ...branchesAbove(flow, current.id).map((above) => above.node),
  ];
  for (const node of sources) {
    const branch = (node.branches ?? []).find(
      (candidate) => candidate.id === branchId,
    );
    if (branch) return { node, branch };
  }
  return undefined;
}

function moveFor(
  flow: AttendanceFlow,
  origin: 'advance' | 'branch',
  nodeId: string,
  branchId?: string,
): FlowMove {
  const type = flowNodeById(flow, nodeId)?.type;
  const transition: FlowTransition =
    type === 'handoff' ? 'handoff' : type === 'end' ? 'end' : origin;
  return {
    transition,
    nodeId,
    ...(origin === 'branch' && branchId ? { branchId } : {}),
  };
}

type FlowStart = {
  origin: 'advance' | 'branch';
  startId: string;
  branchId?: string;
  /** Branch by data: the move exists only while the rule holds. */
  rule?: FlowRule;
};

/** Where the flow goes on from the current step (its ramos, or its successor). */
function forwardStarts(
  flow: AttendanceFlow,
  current: AttendanceFlowNode | undefined,
): FlowStart[] {
  if (!current || current.type === 'end')
    return [{ origin: 'advance', startId: flow.entryNodeId }];
  if (current.type === 'branch')
    return (current.branches ?? []).map((branch) => ({
      origin: 'branch',
      startId: branch.to,
      branchId: branch.id,
      ...(branch.rule ? { rule: branch.rule } : {}),
    }));
  return current.next ? [{ origin: 'advance', startId: current.next }] : [];
}

/** Every move the model may make this turn. */
export function legalFlowMoves(
  flow: AttendanceFlow,
  state: AttendanceFlowState | null,
  known: KnownFlowFields = NO_FIELDS,
): FlowMove[] {
  const current = flowNodeById(flow, state?.nodeId);
  const moves: FlowMove[] = [];
  for (const { origin, startId, branchId, rule } of forwardStarts(
    flow,
    current,
  ))
    if (!rule || evaluateFlowRule(rule, known) === true)
      for (const id of flowSkipChain(flow, startId, known))
        moves.push(moveFor(flow, origin, id, branchId));
  // Changing one's mind mid-way: the ramos of the branch steps above, except
  // the one the conversation is already in.
  if (current)
    for (const above of branchesAbove(flow, current.id))
      for (const branch of above.node.branches ?? [])
        if (
          branch.id !== above.ownBranchId &&
          (!branch.rule || evaluateFlowRule(branch.rule, known) === true)
        )
          for (const id of flowSkipChain(flow, branch.to, known))
            moves.push(moveFor(flow, 'branch', id, branch.id));
  if (current) moves.push({ transition: 'stay', nodeId: current.id });
  // A person can be called from anywhere: the contact asked for one, or the
  // agent's own handoff triggers fired. Before the first step it is the entry.
  const handoffAt = current?.id ?? flow.entryNodeId;
  moves.push({ transition: 'handoff', nodeId: handoffAt });
  const seen = new Set<string>();
  return moves.filter((move) => {
    const key = `${move.transition}:${move.nodeId}:${move.branchId ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export type ConditionalFlowMove = {
  move: FlowMove;
  /** Fields this decision must register for the server to accept the move. */
  requires: AttendanceFlowCollect[];
};

/** The contact already gave what this step asks for: nothing to do there. */
function answered(node: AttendanceFlowNode, known: KnownFlowFields): boolean {
  if (node.type !== 'collect_info') return false;
  const collects = node.collects ?? [];
  const required = collects.filter((collect) =>
    requiredCollect(collect, known),
  );
  const asked = required.length ? required : collects;
  return asked.length > 0 && asked.every((collect) => filled(collect, known));
}

/**
 * Moves the server accepts only if this very decision registers the fields of
 * the steps in between (`validateFlowDecision` counts them). They are not in
 * `legalFlowMoves`, which knows only what came before the message; without
 * them the model stays one step behind a contact who answers several steps at
 * once. Nearest first.
 */
export function conditionalFlowMoves(
  flow: AttendanceFlow,
  state: AttendanceFlowState | null,
  known: KnownFlowFields = NO_FIELDS,
): ConditionalFlowMove[] {
  // Every field "as if answered", keeping the values already known so a rule
  // the conversation refutes still lets its step be passed over.
  const everyField = new FlowKnownFields([
    ...known,
    ...allFlowCollects(flow).map((collect) => collect.key),
  ]);
  for (const [key, value] of known.factValues ?? [])
    everyField.setValue(key, value);
  const found: Array<ConditionalFlowMove & { depth: number }> = [];
  for (const start of forwardStarts(flow, flowNodeById(flow, state?.nodeId))) {
    // A branch by data the conversation refutes is no jump at all; one it
    // cannot decide yet opens once this very decision registers its field.
    const opened = start.rule ? evaluateFlowRule(start.rule, known) : true;
    if (opened === false) continue;
    const legal = new Set(
      opened === true ? flowSkipChain(flow, start.startId, known) : [],
    );
    const requires: AttendanceFlowCollect[] = [];
    if (start.rule && !known.has(start.rule.field))
      requires.push(
        allFlowCollects(flow).find(
          (collect) => collect.key === start.rule?.field,
        ) ?? { key: start.rule.field, label: start.rule.field },
      );
    flowSkipChain(flow, start.startId, everyField).forEach((id, depth) => {
      const node = flowNodeById(flow, id) as AttendanceFlowNode;
      if (!legal.has(id) && !answered(node, known))
        found.push({
          move: moveFor(flow, start.origin, id, start.branchId),
          requires: [...requires],
          depth,
        });
      if (node.type !== 'collect_info') return;
      // What a refuted rule rules out is not asked, so it is not required.
      if (conditionHolds(node, known) === false) return;
      for (const collect of node.collects ?? []) {
        if (conditionHolds(collect, known) === false) continue;
        const onlyIf = collect.onlyIf ?? node.onlyIf;
        if (
          !filled(collect, known) &&
          !requires.some((item) => item.key === collect.key)
        )
          requires.push({ ...collect, ...(onlyIf ? { onlyIf } : {}) });
      }
    });
  }
  return found
    .sort((left, right) => left.depth - right.depth)
    .map(({ move, requires }) => ({ move, requires }));
}

export type FlowViolation =
  | {
      code: 'decision_flow_invalid_node';
      allowedNodeIds: string[];
    }
  | {
      code: 'decision_flow_invalid_transition';
      allowedTransitions: FlowTransition[];
    }
  | {
      code: 'decision_flow_invalid_branch';
      allowedBranchIds: string[];
    }
  | {
      code: 'decision_flow_stuck';
      turnsInNode: number;
    };

/**
 * Null when the decision is a legal move. `handoff` must agree with the
 * transition in both directions, so a conversation never stays "in a handoff
 * step" without the handoff happening, nor hands off while the flow says it
 * is still collecting.
 */
export function validateFlowDecision(
  flow: AttendanceFlow,
  state: AttendanceFlowState | null,
  decision: FlowDecision | null | undefined,
  handoff: boolean,
  known: KnownFlowFields = NO_FIELDS,
): FlowViolation | null {
  const moves = legalFlowMoves(flow, state, known);
  const nodeIds = [...new Set(moves.map((move) => move.nodeId))];
  if (!decision || !flowNodeById(flow, decision.node_id))
    return { code: 'decision_flow_invalid_node', allowedNodeIds: nodeIds };
  const transitions = [...new Set(moves.map((move) => move.transition))];
  if (!transitions.includes(decision.transition))
    return {
      code: 'decision_flow_invalid_transition',
      allowedTransitions: transitions,
    };
  if (decision.transition === 'branch') {
    const branchIds = moves
      .filter((move) => move.transition === 'branch')
      .map((move) => move.branchId as string);
    if (!decision.branch_id || !branchIds.includes(decision.branch_id))
      return {
        code: 'decision_flow_invalid_branch',
        allowedBranchIds: [...new Set(branchIds)],
      };
  }
  const legal = moves.some(
    (move) =>
      move.transition === decision.transition &&
      move.nodeId === decision.node_id &&
      (decision.transition !== 'branch' ||
        move.branchId === decision.branch_id),
  );
  if (!legal)
    return {
      code: 'decision_flow_invalid_node',
      allowedNodeIds: [
        ...new Set(
          moves
            .filter((move) => move.transition === decision.transition)
            .map((move) => move.nodeId),
        ),
      ],
    };
  if (handoff !== (decision.transition === 'handoff'))
    return {
      code: 'decision_flow_invalid_transition',
      allowedTransitions: handoff
        ? ['handoff']
        : transitions.filter((transition) => transition !== 'handoff'),
    };
  const current = flowNodeById(flow, state?.nodeId);
  if (
    decision.transition === 'stay' &&
    current &&
    !ATTENDANCE_STEP_TYPES[current.type].terminal &&
    (state?.turnsInNode ?? 0) >= ATTENDANCE_FLOW_LIMITS.maxTurnsInNode
  )
    return {
      code: 'decision_flow_stuck',
      turnsInNode: state?.turnsInNode ?? 0,
    };
  return null;
}

/** The state after a decision that `validateFlowDecision` accepted. */
export function nextFlowState(
  flow: AttendanceFlow,
  state: AttendanceFlowState | null,
  decision: FlowDecision,
  known: KnownFlowFields = NO_FIELDS,
): AttendanceFlowState {
  const current = flowNodeById(flow, state?.nodeId);
  if (current && decision.node_id === current.id)
    return {
      nodeId: current.id,
      branchId: state?.branchId ?? null,
      visited: [...(state?.visited ?? [])],
      turnsInNode: (state?.turnsInNode ?? 0) + 1,
    };
  // A branch step leaves through one of its ramos; a decision that goes
  // straight to a handoff or end step may omit which one.
  const branch =
    decision.branch_id || current?.type === 'branch'
      ? decision.branch_id
        ? flowBranchSource(flow, current?.id, decision.branch_id)?.branch
        : (current?.branches ?? []).find((candidate) =>
            flowSkipChain(flow, candidate.to, known).includes(decision.node_id),
          )
      : undefined;
  const restarts = (!current || current.type === 'end') && !branch;
  const start = branch
    ? branch.to
    : restarts
      ? flow.entryNodeId
      : current?.next;
  const chain = start ? flowSkipChain(flow, start, known) : [];
  const index = chain.indexOf(decision.node_id);
  const skipped = index > 0 ? chain.slice(0, index) : [];
  return {
    nodeId: decision.node_id,
    branchId: branch ? branch.id : restarts ? null : (state?.branchId ?? null),
    visited: [
      ...(restarts ? [] : (state?.visited ?? [])),
      ...(current && !restarts ? [current.id] : []),
      ...skipped,
    ].slice(-ATTENDANCE_FLOW_LIMITS.nodes),
    turnsInNode: 1,
  };
}

/** Reads stored state; null when it is malformed or points to a removed step. */
export function resolveFlowState(
  flow: AttendanceFlow,
  value: unknown,
): AttendanceFlowState | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  if (typeof item.nodeId !== 'string' || !flowNodeById(flow, item.nodeId))
    return null;
  const visited = Array.isArray(item.visited)
    ? item.visited.filter(
        (id): id is string =>
          typeof id === 'string' && Boolean(flowNodeById(flow, id)),
      )
    : [];
  const turns = Number(item.turnsInNode);
  return {
    nodeId: item.nodeId,
    branchId: typeof item.branchId === 'string' ? item.branchId : null,
    visited,
    turnsInNode: Number.isInteger(turns) && turns > 0 ? turns : 1,
  };
}

/**
 * Steps on the path the conversation is on: the ones before the current step,
 * the current one, and the ones after it up to the next branch (whose ramos
 * are not chosen yet) or the end.
 */
export function activeFlowNodes(
  flow: AttendanceFlow,
  state: AttendanceFlowState | null,
): AttendanceFlowNode[] {
  const parents = new Map<string, string>();
  for (const node of flow.nodes) {
    if (node.next) parents.set(node.next, node.id);
    for (const branch of node.branches ?? []) parents.set(branch.to, node.id);
  }
  const current = flowNodeById(flow, state?.nodeId);
  const path: AttendanceFlowNode[] = [];
  const seen = new Set<string>();
  if (current) {
    for (
      let node: AttendanceFlowNode | undefined = current;
      node && !seen.has(node.id);
      node = flowNodeById(flow, parents.get(node.id))
    ) {
      seen.add(node.id);
      path.unshift(node);
    }
  }
  let tail = current
    ? current.type === 'branch'
      ? undefined
      : flowNodeById(flow, current.next)
    : flowNodeById(flow, flow.entryNodeId);
  while (tail && !seen.has(tail.id)) {
    seen.add(tail.id);
    path.push(tail);
    tail = tail.type === 'branch' ? undefined : flowNodeById(flow, tail.next);
  }
  return path;
}

/** Fields the active path must have before the agent invites. */
export function requiredFlowFields(
  flow: AttendanceFlow,
  state: AttendanceFlowState | null,
): string[] {
  const keys: string[] = [];
  for (const node of activeFlowNodes(flow, state)) {
    if (node.type !== 'collect_info' || node.onlyIf) continue;
    for (const collect of node.collects ?? [])
      if (!collect.onlyIf && !keys.includes(collect.key))
        keys.push(collect.key);
  }
  return keys;
}

/** Every field any step collects, alternatives included, in flow order. */
export function allFlowCollects(flow: AttendanceFlow) {
  const seen = new Set<string>();
  return flow.nodes
    .flatMap((node) => node.collects ?? [])
    .flatMap((collect): AttendanceFlowCollect[] =>
      collect.alternative ? [collect, collect.alternative] : [collect],
    )
    .filter((collect) => !seen.has(collect.key) && seen.add(collect.key));
}

/** Case, accents and spacing do not make two item names different. */
export function normalizeOfferName(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Fields the flow takes from the registered products and services. */
export function flowOfferFieldKeys(flow: AttendanceFlow): string[] {
  return allFlowCollects(flow)
    .filter((collect) => collect.source === 'offers')
    .map((collect) => collect.key);
}

/**
 * The first fact that fills an "item do cadastro" field with something the
 * company did not register (an empty list accepts nothing), or null. A guess
 * waiting for confirmation counts too: the agent offers the list, it does not
 * pick for the contact.
 */
export function flowOfferViolation(
  flow: AttendanceFlow,
  facts: Array<{ field_key: string; value: unknown }>,
  offers: string[],
): { fieldKey: string; allowedOffers: string[] } | null {
  const keys = new Set(flowOfferFieldKeys(flow));
  if (!keys.size) return null;
  const allowed = new Set(offers.map(normalizeOfferName));
  for (const fact of facts) {
    if (!keys.has(fact.field_key) || fact.value === null) continue;
    const value = typeof fact.value === 'string' ? fact.value : '';
    if (!value.trim() || !allowed.has(normalizeOfferName(value)))
      return { fieldKey: fact.field_key, allowedOffers: offers.slice(0, 30) };
  }
  return null;
}

export type FlowWarning = {
  code: 'node_without_instruction' | 'leaf_without_end';
  nodeId: string;
};

/** Soft problems the UI shows next to a step; none of them blocks saving. */
export function attendanceFlowWarnings(flow: AttendanceFlow): FlowWarning[] {
  const warnings: FlowWarning[] = [];
  for (const node of flow.nodes) {
    const spec = ATTENDANCE_STEP_TYPES[node.type];
    if (
      !node.instruction &&
      !node.collects?.length &&
      !spec.terminal &&
      node.type !== 'greeting' &&
      node.type !== 'branch'
    )
      warnings.push({ code: 'node_without_instruction', nodeId: node.id });
    if (!spec.terminal && node.type !== 'branch' && !node.next)
      warnings.push({ code: 'leaf_without_end', nodeId: node.id });
  }
  return warnings;
}

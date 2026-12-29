import {
  businessModeFieldSet,
  playbookKeyOf,
} from '../../leadflow-settings/catalog/business-mode-fields.catalog';
import {
  allFlowCollects,
  attendanceFlowWarnings,
  flowNodeById,
} from './attendance-flow.graph';
import type {
  AttendanceFlow,
  AttendanceFlowNode,
} from './attendance-flow.catalog';
import type { FlowRule } from './attendance-flow.rule';

/**
 * Static check of a saved flow ("Antes de ativar"): no model, no cost. It walks
 * the whole graph and says what would break a conversation (`errors`, which
 * block activating) and what only deserves a look (`warnings`). The write path
 * (`normalizeAttendanceFlow`) already refuses most of these; they are checked
 * again here because a flow also arrives from templates, drafts and older
 * saves, and because the Business Mode catalog can change after a flow was saved.
 */

export type FlowIssueCode =
  | 'entry_missing'
  | 'node_unreachable'
  | 'node_without_next'
  | 'target_missing'
  | 'branch_without_condition'
  | 'branches_missing'
  | 'rule_unknown_field'
  | 'rule_unknown_option'
  | 'rule_on_itself'
  | 'node_without_instruction'
  | 'handoff_without_reason'
  | 'field_outside_catalog'
  | 'rule_field_not_upstream'
  | 'many_model_judged_conditions';

export type FlowIssue = {
  code: FlowIssueCode;
  nodeId?: string;
  branchId?: string;
  field?: string;
  message: string;
};

/** One way through the flow, from the entry to a leaf. */
export type FlowPath = {
  /** `p1`, `p2`… in flow order; stable for the same flow. */
  id: string;
  /** Branch labels along the way; "Fluxo único" when there is no branch. */
  label: string;
  nodeIds: string[];
  /** Branches taken, as `{ nodeId, branchId }` in order. */
  branches: Array<{ nodeId: string; branchId: string }>;
  /** What the last step is: where a conversation on this path stops. */
  endsIn: 'handoff' | 'end' | null;
};

export type FlowVerification = {
  /** No errors: the flow may be activated. Warnings never block. */
  ok: boolean;
  errors: FlowIssue[];
  warnings: FlowIssue[];
  stats: {
    nodes: number;
    paths: number;
    /** Conditions the server evaluates (`rule`). */
    structuredConditions: number;
    /** Conditions only the model judges: free-text `onlyIf` and intent branches. */
    modelJudgedConditions: number;
  };
  paths: FlowPath[];
};

/** More than this many conditions left to the model earns a warning. */
export const MODEL_JUDGED_CONDITIONS_WARNING = 3;

/** Every way from the entry step to a leaf. Cycle-safe for malformed flows. */
export function attendanceFlowPaths(flow: AttendanceFlow): FlowPath[] {
  const raw: Array<Omit<FlowPath, 'id' | 'label' | 'endsIn'>> = [];
  const walk = (
    nodeId: string,
    nodeIds: string[],
    branches: FlowPath['branches'],
  ) => {
    const node = flowNodeById(flow, nodeId);
    if (!node || nodeIds.includes(nodeId)) {
      if (nodeIds.length) raw.push({ nodeIds, branches });
      return;
    }
    const here = [...nodeIds, nodeId];
    if (node.type === 'branch' && node.branches?.length) {
      for (const branch of node.branches)
        walk(branch.to, here, [
          ...branches,
          { nodeId: node.id, branchId: branch.id },
        ]);
      return;
    }
    if (node.next) {
      walk(node.next, here, branches);
      return;
    }
    raw.push({ nodeIds: here, branches });
  };
  if (flowNodeById(flow, flow.entryNodeId)) walk(flow.entryNodeId, [], []);
  return raw.map((path, index) => {
    const last = flowNodeById(flow, path.nodeIds[path.nodeIds.length - 1]);
    const labels = path.branches.map(
      ({ nodeId, branchId }) =>
        flowNodeById(flow, nodeId)?.branches?.find(
          (branch) => branch.id === branchId,
        )?.label ?? branchId,
    );
    return {
      id: `p${index + 1}`,
      label: labels.length ? labels.join(' › ') : 'Fluxo único',
      ...path,
      endsIn:
        last?.type === 'handoff' || last?.type === 'end' ? last.type : null,
    };
  });
}

function reachable(flow: AttendanceFlow): Set<string> {
  const seen = new Set<string>();
  const visit = (id: string | null | undefined) => {
    const node = flowNodeById(flow, id);
    if (!node || seen.has(node.id)) return;
    seen.add(node.id);
    visit(node.next);
    for (const branch of node.branches ?? []) visit(branch.to);
  };
  visit(flow.entryNodeId);
  return seen;
}

/** Nodes above each node (parents, grandparents…), the node itself excluded. */
function ancestorsOf(flow: AttendanceFlow): Map<string, Set<string>> {
  const parents = new Map<string, string[]>();
  for (const node of flow.nodes) {
    for (const target of [
      ...(node.next ? [node.next] : []),
      ...(node.branches ?? []).map((branch) => branch.to),
    ])
      parents.set(target, [...(parents.get(target) ?? []), node.id]);
  }
  const result = new Map<string, Set<string>>();
  for (const node of flow.nodes) {
    const found = new Set<string>();
    const stack = [...(parents.get(node.id) ?? [])];
    while (stack.length) {
      const id = stack.pop() as string;
      if (found.has(id) || id === node.id) continue;
      found.add(id);
      stack.push(...(parents.get(id) ?? []));
    }
    result.set(node.id, found);
  }
  return result;
}

type RuleSite = {
  rule: FlowRule;
  where: string;
  nodeId: string;
  branchId?: string;
  /** Collect keys of the same step that come before this rule's owner. */
  sameStepBefore: string[];
  ownKey?: string;
};

function ruleSites(flow: AttendanceFlow): RuleSite[] {
  const sites: RuleSite[] = [];
  for (const node of flow.nodes) {
    if (node.rule)
      sites.push({
        rule: node.rule,
        where: `etapa "${node.title}"`,
        nodeId: node.id,
        sameStepBefore: [],
      });
    (node.collects ?? []).forEach((collect, index) => {
      if (collect.rule)
        sites.push({
          rule: collect.rule,
          where: `campo "${collect.label}"`,
          nodeId: node.id,
          sameStepBefore: (node.collects ?? [])
            .slice(0, index)
            .map((item) => item.key),
          ownKey: collect.key,
        });
    });
    for (const branch of node.branches ?? [])
      if (branch.rule)
        sites.push({
          rule: branch.rule,
          where: `ramo "${branch.label}"`,
          nodeId: node.id,
          branchId: branch.id,
          sameStepBefore: [],
        });
  }
  return sites;
}

export function verifyAttendanceFlow(
  flow: AttendanceFlow,
  businessMode?: string | null,
): FlowVerification {
  const errors: FlowIssue[] = [];
  const warnings: FlowIssue[] = [];

  if (!flowNodeById(flow, flow.entryNodeId))
    errors.push({
      code: 'entry_missing',
      message: 'A etapa inicial do fluxo não existe.',
    });

  // Pointers must land on a step.
  for (const node of flow.nodes) {
    const targets = [
      ...(node.next ? [{ to: node.next }] : []),
      ...(node.branches ?? []).map((branch) => ({
        to: branch.to,
        branchId: branch.id,
      })),
    ];
    for (const target of targets)
      if (!flowNodeById(flow, target.to))
        errors.push({
          code: 'target_missing',
          nodeId: node.id,
          ...('branchId' in target ? { branchId: target.branchId } : {}),
          message: `"${node.title}" aponta para uma etapa que não existe.`,
        });
    if (node.type === 'branch') {
      if ((node.branches ?? []).length < 2)
        errors.push({
          code: 'branches_missing',
          nodeId: node.id,
          message: `"${node.title}" precisa de pelo menos 2 ramos.`,
        });
      for (const branch of node.branches ?? [])
        if (!branch.rule && !branch.when?.trim())
          errors.push({
            code: 'branch_without_condition',
            nodeId: node.id,
            branchId: branch.id,
            message: `O ramo "${branch.label}" não diz quando seguir por ele.`,
          });
    }
  }

  // A step nothing leads to is never reached.
  const reached = reachable(flow);
  for (const node of flow.nodes)
    if (!reached.has(node.id))
      errors.push({
        code: 'node_unreachable',
        nodeId: node.id,
        message: `"${node.title}" não é alcançada por nenhum caminho.`,
      });

  // The soft warnings the editor already shows; a leaf that is neither a
  // handoff nor an end is blocking here, as `assertAttendanceFlowComplete`
  // makes it when the flow is turned on (every path must stop in one).
  for (const warning of attendanceFlowWarnings(flow)) {
    const node = flowNodeById(flow, warning.nodeId) as AttendanceFlowNode;
    const { title } = node;
    if (warning.code === 'leaf_without_end')
      errors.push({
        code: 'node_without_next',
        nodeId: warning.nodeId,
        message: `"${title}" não leva a lugar nenhum: todo caminho precisa terminar em "Passar para a equipe" ou "Encerrar".`,
      });
    else
      warnings.push({
        code: 'node_without_instruction',
        nodeId: warning.nodeId,
        message: `"${title}" não tem instrução.`,
      });
  }

  for (const node of flow.nodes)
    if (node.type === 'handoff' && !node.handoff?.reason?.trim())
      warnings.push({
        code: 'handoff_without_reason',
        nodeId: node.id,
        message: `"${node.title}" não diz o motivo da passagem para a equipe.`,
      });

  // Rules: the field and the option have to exist.
  const collectKeys = new Set(allFlowCollects(flow).map((item) => item.key));
  const catalog = new Map(
    (businessMode ? (businessModeFieldSet(businessMode)?.fields ?? []) : [])
      .filter((spec) => spec.agentExtractable)
      .flatMap((spec) => [
        [spec.key, spec] as const,
        [playbookKeyOf(spec), spec] as const,
      ]),
  );
  const ancestors = ancestorsOf(flow);
  const collectedAt = new Map<string, string>();
  for (const node of flow.nodes)
    for (const collect of node.collects ?? [])
      for (const key of [collect.key, collect.alternative?.key])
        if (key && !collectedAt.has(key)) collectedAt.set(key, node.id);
  for (const site of ruleSites(flow)) {
    const { rule } = site;
    const base = { nodeId: site.nodeId, field: rule.field };
    if (rule.field === site.ownKey)
      errors.push({
        ...base,
        code: 'rule_on_itself',
        message: `Condição do ${site.where} depende do próprio campo.`,
      });
    if (businessMode !== undefined) {
      if (!collectKeys.has(rule.field) && !catalog.has(rule.field))
        errors.push({
          ...base,
          code: 'rule_unknown_field',
          ...(site.branchId ? { branchId: site.branchId } : {}),
          message: `Condição do ${site.where} usa o campo "${rule.field}", que não existe.`,
        });
      else {
        const options = catalog.get(rule.field)?.options;
        if (
          rule.operator !== 'filled' &&
          options &&
          !options.some((option) => option.value === rule.value)
        )
          errors.push({
            ...base,
            code: 'rule_unknown_option',
            ...(site.branchId ? { branchId: site.branchId } : {}),
            message: `Condição do ${site.where} usa "${rule.value}", que não é uma opção de "${rule.field}".`,
          });
      }
    }
    // A rule on a field a later step (or another branch) collects is judged
    // before the value exists: the model decides instead of the server.
    const at = collectedAt.get(rule.field);
    if (
      at &&
      !site.sameStepBefore.includes(rule.field) &&
      at !== site.nodeId &&
      !ancestors.get(site.nodeId)?.has(at)
    )
      warnings.push({
        ...base,
        code: 'rule_field_not_upstream',
        ...(site.branchId ? { branchId: site.branchId } : {}),
        message: `Condição do ${site.where} depende de "${rule.field}", que só é perguntado depois (ou em outro caminho).`,
      });
  }

  if (businessMode && catalog.size)
    for (const node of flow.nodes)
      for (const collect of node.collects ?? [])
        if (!catalog.has(collect.key))
          warnings.push({
            code: 'field_outside_catalog',
            nodeId: node.id,
            field: collect.key,
            message: `"${collect.label}" não é um campo deste tipo de negócio: a resposta fica só na conversa.`,
          });

  // Conditions only the model judges (free text and intent branches).
  let structured = 0;
  let judged = 0;
  for (const node of flow.nodes) {
    if (node.rule) structured += 1;
    else if (node.onlyIf) judged += 1;
    for (const collect of node.collects ?? [])
      if (collect.rule) structured += 1;
      else if (collect.onlyIf) judged += 1;
    for (const branch of node.branches ?? [])
      if (branch.rule) structured += 1;
      else judged += 1;
  }
  if (judged > MODEL_JUDGED_CONDITIONS_WARNING)
    warnings.push({
      code: 'many_model_judged_conditions',
      message: `${judged} condições dependem do julgamento do modelo; use "campo é valor" onde der.`,
    });

  const paths = attendanceFlowPaths(flow);
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    stats: {
      nodes: flow.nodes.length,
      paths: paths.length,
      structuredConditions: structured,
      modelJudgedConditions: judged,
    },
    paths,
  };
}

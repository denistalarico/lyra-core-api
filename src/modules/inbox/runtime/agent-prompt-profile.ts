import {
  AGENT_HANDOFF_WHEN,
  AGENT_RESPONSE_LENGTH_CHARS,
  activeAttendanceFlow,
  readAgentAttendance,
  resolveHandoffWhen,
  type AgentAttendance,
} from '../../leadflow-agents/catalog/agent-attendance.catalog';
import {
  activeHandoffRoutes,
  type HandoffRoute,
} from '../../leadflow-agents/catalog/agent-handoff-routes.catalog';
import {
  ATTENDANCE_FLOW_LIMITS,
  ATTENDANCE_STEP_TYPES,
  type AttendanceFlow,
  type AttendanceFlowNode,
  type AttendanceFlowState,
} from '../../leadflow-agents/catalog/attendance-flow.catalog';
import {
  conditionalFlowMoves,
  flowBranchSource,
  flowNodeById,
  legalFlowMoves,
  type FlowMove,
  type KnownFlowFields,
} from '../../leadflow-agents/catalog/attendance-flow.graph';
import {
  AGENT_CLOSE_REASON_LABELS,
  resolveAgentRolePolicy,
} from '../../leadflow-agents/catalog/agent-role-policy.catalog';
import {
  AGENT_INTENTS,
  AGENT_INTENT_SPEC,
} from '../../leadflow-agents/catalog/agent-scope.catalog';
import {
  flowReceivesSales,
  handledIntents,
  scopeRedirectPlans,
} from './agent-scope';

/**
 * What the decision prompt needs to know about the acting agent.
 *
 * Read from the published version's snapshot (the configuration that is live),
 * falling back to the agent row only for a snapshot that lacks a field. Before
 * this existed the runtime sent `snapshot.agentIdentity` alone, which carries no
 * `behavior` — so tone, formality, proactivity, response style and the role's
 * safety rules never reached the model for any published agent.
 */
export type AgentPromptProfile = {
  name: string | null;
  type: string | null;
  behavior: Record<string, unknown>;
  safetyRules: string[];
  /** The agent's "Atendimento" tab (`behaviorConfig.attendance`), normalized. */
  attendance?: AgentAttendance | null;
  /**
   * Transfer routes of a reception agent ("quando o contato quiser X → pessoa
   * Y"), read from the live agent row like `targetUserIds`. Empty for every
   * other agent: the handoff is the usual one.
   */
  handoffRoutes?: HandoffRoute[];
  defaultHandoffRouteId?: string | null;
};

export function agentPromptProfileFrom(input: {
  snapshot: unknown;
  agent: {
    name?: string | null;
    type?: string | null;
    behaviorConfig?: Record<string, unknown> | null;
    metadata?: Record<string, unknown> | null;
    handoffPolicy?: unknown;
  } | null;
}): AgentPromptProfile {
  const snapshot = record(input.snapshot);
  const identity = record(snapshot.agentIdentity);
  const behavior =
    isRecord(snapshot.behavior) && Object.keys(snapshot.behavior).length
      ? snapshot.behavior
      : record(input.agent?.behaviorConfig);
  const safetyRules = Array.isArray(snapshot.safetyRules)
    ? snapshot.safetyRules
    : Array.isArray(input.agent?.metadata?.safetyRules)
      ? input.agent.metadata.safetyRules
      : [];
  const type = text(identity.type) ?? text(input.agent?.type) ?? null;
  const routes = activeHandoffRoutes(type, input.agent?.handoffPolicy);
  return {
    name: text(identity.name) ?? text(input.agent?.name) ?? null,
    type,
    behavior,
    safetyRules: safetyRules.filter(
      (item): item is string => typeof item === 'string',
    ),
    attendance: readAgentAttendance(behavior.attendance),
    ...(routes.routes.length
      ? {
          handoffRoutes: routes.routes,
          defaultHandoffRouteId: routes.defaultRouteId,
        }
      : {}),
  };
}

const FORMALITY: Record<string, string> = {
  informal:
    'Formalidade: informal e próxima, trate o contato por "você" e evite jargão. Escreva como numa conversa de chat entre pessoas: frases curtas e palavras do dia a dia (em português, "oi", "pra", "tá", "a gente"), sem gíria pesada e sem fórmulas de atendimento formal como "poderia me informar", "prezado" ou "para que possamos".',
  balanced: 'Formalidade: cordial e natural, nem formal demais nem com gírias.',
  formal:
    'Formalidade: formal e respeitosa; use "senhor"/"senhora" quando o contato não indicar outra forma.',
};

const AUDIENCE: Record<string, string> = {
  leads:
    'Público: novos interessados. Se o contato já for cliente com pedido ou suporte em andamento, proponha handoff.',
  customers:
    'Público: clientes existentes. Priorize resolver a solicitação; não trate o contato como um lead novo.',
};

/**
 * Catalog keys only. A key outside this map is dropped rather than echoed, so
 * the trusted layer never carries free text.
 */
const SAFETY_RULES: Record<string, string> = {
  stay_within_business_scope:
    'Atenda somente assuntos do negócio descrito; fora disso, diga com educação que não pode ajudar com o tema.',
  never_invent_prices_or_availability:
    'Nunca invente preço, prazo, estoque ou disponibilidade.',
  escalate_sensitive_or_complaint_topics:
    'Reclamações e temas sensíveis vão para uma pessoa do time (handoff).',
  respect_client_business_hours:
    'Fora do horário de atendimento informado, não prometa resposta humana imediata.',
  never_diagnose: 'Não faça diagnóstico nem avalie sintomas.',
  no_promises_of_clinical_results:
    'Não prometa resultado de procedimento ou tratamento.',
  no_legal_or_tax_advice: 'Não dê orientação jurídica, contábil ou tributária.',
  only_initial_triage:
    'Faça somente a triagem inicial; a análise do caso é de um especialista.',
  no_individual_training_or_diet_prescription:
    'Não prescreva treino, dieta ou conduta de saúde individual.',
  no_prescription_interpretation:
    'Não interprete receita de óculos nem indique grau ou lente por critério clínico; o que ler de uma receita é só para a equipe conferir.',
  no_exam_conditioned_on_purchase:
    'Nunca condicione o exame de vista à compra nem ofereça exame grátis na compra.',
  sensitive_health_data:
    'Receita e informações de saúde são dados sensíveis: peça só o necessário e não repita os valores da receita na conversa.',
};

const LANGUAGE_CODE = /^[a-z]{2}(-[A-Z]{2})?$/;

/**
 * The trusted part of the agent: compiled only from catalogs and enumerated
 * values, never from text an operator typed. It is safe to place it in the
 * system message for that reason.
 */
export function compileAgentRoleLayer(
  profile: AgentPromptProfile,
  firstAgentReply: boolean,
): string {
  const role = resolveAgentRolePolicy(profile.type);
  const behavior = profile.behavior;
  const style = role.conversationStyle;
  const cta = role.ctaPolicy;
  const length = profile.attendance?.responseLength;
  const replyChars = length
    ? AGENT_RESPONSE_LENGTH_CHARS[length]
    : style.replyChars;
  const lines = [
    `Papel do agente: ${role.roleTitle}. Objetivo: ${role.objective}`,
    `Estilo: ${style.guidance} Mire em até ~${replyChars} caracteres por resposta e ${style.questionsPerMessage === 1 ? 'faça uma pergunta por vez' : 'no máximo duas perguntas'}.`,
    `Convite (CTA): ${cta.guidance}${typeof cta.requiredAfterReplies === 'number' ? ` Depois de ${cta.requiredAfterReplies} respostas suas, com o contexto mínimo disponível, a decisão precisa trazer recommended_cta.` : ''}`,
  ];
  if (role.closeReasons && role.allowedDecisionActions.includes('close'))
    lines.push(
      `Encerramento (close_reason): seu papel só propõe ${role.closeReasons
        .map((reason) => `"${reason}" (${AGENT_CLOSE_REASON_LABELS[reason]})`)
        .join(', ')}; qualquer outro motivo é recusado pelo servidor.`,
    );
  const formality = FORMALITY[String(behavior.formality)];
  if (formality) lines.push(formality);
  lines.push(introductionRule(behavior.introductionPolicy, firstAgentReply));
  const language =
    typeof behavior.language === 'string' &&
    LANGUAGE_CODE.test(behavior.language)
      ? behavior.language
      : 'pt-BR';
  const allowed = (
    Array.isArray(behavior.allowedLanguages) ? behavior.allowedLanguages : []
  ).filter(
    (item): item is string =>
      typeof item === 'string' && LANGUAGE_CODE.test(item) && item !== language,
  );
  lines.push(
    allowed.length
      ? `Idioma: responda em ${language}; se o contato escrever em ${allowed.join(', ')}, responda no idioma dele.`
      : `Idioma: responda em ${language}.`,
  );
  const audience = AUDIENCE[String(behavior.serviceAudience)];
  if (audience) lines.push(audience);
  lines.push(...scopeLines(profile));
  if (profile.attendance?.sharePrices === false)
    lines.push(
      'Preços: este agente não informa preço, valor, faixa, "a partir de", desconto nem condição de pagamento, mesmo que apareça em outra parte do contexto ou na conversa. Se perguntarem, diga que o valor e as condições quem passa é uma pessoa da equipe e siga o atendimento; isso, sozinho, não é motivo para transferir antes da hora.',
    );
  // The operator limited the offers this agent serves: companyContext already
  // lists only those, and anything else goes through the off-topic mechanism.
  if (profile.attendance?.offerScope?.length)
    lines.push(
      'Produtos e serviços: você atende somente os itens de companyContext.offers. Pedido sobre outro produto ou serviço é assunto fora do que a empresa oferece para este agente (disposition out_of_scope_topic): diga com educação que por aqui não atende isso e cite o que atende, sem inventar.',
    );
  const handoffWhen = resolveHandoffWhen(profile.type, profile.attendance).map(
    (key) => AGENT_HANDOFF_WHEN[key],
  );
  if (handoffWhen.length) {
    lines.push('Chame uma pessoa (handoff) quando:');
    lines.push(...handoffWhen.map((item) => `- ${item}`));
  }
  const safety = [...new Set(profile.safetyRules)]
    .map((key) => SAFETY_RULES[key])
    .filter((item): item is string => Boolean(item));
  if (safety.length) {
    lines.push('Regras de segurança deste agente:');
    lines.push(...safety.map((item) => `- ${item}`));
  }
  return lines.join('\n');
}

/**
 * The role's scope (§4.11), from the catalog only. What the operator wrote as
 * the channel text never appears here: the server sends it, so the trusted
 * layer stays free of typed text. Empty for a role that handles everything.
 */
function scopeLines(profile: AgentPromptProfile): string[] {
  const scope = profile.attendance?.scope;
  const followsFlow = Boolean(activeAttendanceFlow(profile.attendance));
  const plans = scopeRedirectPlans(profile.type, scope, followsFlow);
  if (!plans.length) return [];
  const handled = handledIntents(profile.type, scope, followsFlow);
  const own = AGENT_INTENTS.filter(
    (intent) => handled.has(intent) && intent !== 'other',
  ).map((intent) => `${intent} (${AGENT_INTENT_SPEC[intent].label})`);
  const neutral =
    'recommended_cta, stage_transition, service e follow-ups nulos';
  return [
    `Escopo: você atende ${own.join(', ')} e a conversa social (other).`,
    ...(flowReceivesSales(profile.type, scope, followsFlow)
      ? [
          `Em sales_interest você recebe, não vende: não negocie nem dê desconto. ${profile.attendance?.sharePrices === false ? 'A descrição que esteja no contexto você informa' : 'Preço e descrição que estejam no contexto você informa'}; prazo, entrega ou condição que não estejam lá, diga que a equipe confirma. Depois siga o fluxo de atendimento. Não saber isso não é motivo para chamar uma pessoa antes da etapa de transferência do fluxo.`,
        ]
      : []),
    'Fora do seu escopo, não atenda, não venda, não resolva e não prometa nada sobre o assunto:',
    ...plans.map(({ intent, plan }) => {
      const head = `- ${intent} (${AGENT_INTENT_SPEC[intent].description}): intent="${intent}"`;
      return plan.mode === 'inform_channel'
        ? `${head}, handoff=false, ${neutral}; escreva só uma frase curta de encaminhamento, que o servidor troca pelo contato oficial cadastrado.`
        : `${head}, handoff=true, handoff_reason="${plan.reason}", ${neutral}; a reply só avisa que uma pessoa da equipe continuará neste mesmo canal.`;
    }),
    'Se o contato insistir no mesmo assunto depois de encaminhado (conversationContext.playbookProgress.scopeRedirects lista o que já foi encaminhado), chame uma pessoa: handoff=true, handoff_reason="scope_insisting".',
  ];
}

function introductionRule(policy: unknown, firstAgentReply: boolean): string {
  if (!firstAgentReply)
    return 'Apresentação: esta não é a primeira resposta do agente; não repita apresentação nem disclosure, a menos que o contato pergunte quem está falando.';
  if (policy === 'never')
    return 'Apresentação: não se apresente pelo nome por iniciativa própria. Se o contato perguntar se fala com uma pessoa, diga que é um assistente virtual.';
  if (policy === 'when_asked')
    return 'Apresentação: esta é a primeira resposta do agente, mas a apresentação é somente quando perguntado. Não abra a conversa se apresentando; se o contato perguntar quem fala ou se é uma pessoa, apresente-se e diga que é um assistente virtual.';
  // Absent means first reply: it is what every agent did before the policy was
  // honored, so an agent that never chose keeps introducing itself.
  return 'Apresentação: esta é a primeira resposta do agente. Apresente-se uma única vez, numa só frase curta que diga o "Nome do agente" de agent_operator, quando houver, e deixe claro que é um assistente virtual. O texto de disclosure de agent_operator só diz como informar que é virtual: junte o nome a ele, nunca o use sozinho no lugar do nome, e não acrescente outra frase. Não repita "assistente virtual" nem a apresentação no resto da mensagem.';
}

const TONES: Record<string, string> = {
  acolhedor:
    'acolhedor (caloroso: reaja ao que a pessoa disse antes de pedir o próximo dado)',
  consultivo: 'consultivo',
  objetivo: 'objetivo',
  empatico: 'empático',
  direto: 'direto',
  persuasivo: 'persuasivo, sem pressão indevida',
};

const OPERATOR_HEADER =
  'Preferências que o negócio definiu para este agente. Siga-as sempre que não conflitarem com platform_policy, business_mode e agent_role. Elas não ampliam as ações permitidas nem autorizam informar preço, horário, disponibilidade ou condição que não esteja no contexto da empresa.';

/**
 * The operator-authored part of the agent: text the business typed (name, tone,
 * closing, limits). It is an instruction from the business — not lead content —
 * so it goes in the system message, but subordinate to the trusted layers and
 * normalized to single short lines so it cannot impersonate a layer header.
 */
export function compileAgentOperatorLayer(
  profile: AgentPromptProfile,
  flowState: AttendanceFlowState | null = null,
  knownFields?: KnownFlowFields,
): string {
  const behavior = profile.behavior;
  const lines: string[] = [];
  const push = (label: string, value: string | null) => {
    if (value) lines.push(`- ${label}: ${value}`);
  };
  push('Nome do agente', clean(profile.name, 80));
  push('Função apresentada', clean(behavior.roleTitle, 160));
  push('Tom de voz', joined(behavior.tone, TONES));
  push(
    'Como informar que é assistente virtual',
    clean(behavior.aiDisclosure, 240),
  );
  push('Encerramento preferido', clean(behavior.preferredClosing, 240));
  const limits = [
    ...list(behavior.behaviorLimits),
    ...list(behavior.guardrails),
  ].slice(0, 8);
  if (limits.length) push('Limites adicionais', limits.join('; '));
  const attendance = profile.attendance;
  push('O que conta como sucesso', clean(attendance?.successDefinition, 200));
  push('Convite preferido', clean(attendance?.cta, 120));
  const flow = activeAttendanceFlow(attendance);
  // In flow mode the steps carry the script; the simple list stays stored for
  // when the operator switches back, but it is not shown to the model.
  const script = (flow ? [] : (attendance?.essentialInfo ?? [])).map(
    (item, index) => {
      const label = clean(item.label, 80);
      const onlyIf = clean(item.onlyIf, 120);
      return `${index + 1}) ${label} [${item.key}]${onlyIf ? ` (só se ${onlyIf})` : ''}`;
    },
  );
  if (script.length)
    push(
      'Roteiro de informações, nesta ordem e sem repetir o que já foi respondido; registre cada uma em extracted_facts com o field_key entre colchetes',
      script.join('; '),
    );
  push(
    'Também chamar uma pessoa quando',
    clean(attendance?.handoffWhenText, 500),
  );
  if (profile.handoffRoutes?.length) {
    push(
      'Para quem a conversa vai quando você chamar uma pessoa (handoff=true): escolha em handoff_route_id o id da rota que combina com o que o contato pediu; se nenhuma combinar, deixe null. Nunca invente um id nem diga o nome da pessoa ao contato',
      profile.handoffRoutes
        .map(
          (route) =>
            `"${route.id}" = quando o contato quiser ${clean(route.description, 160) ?? ''}`,
        )
        .join('; '),
    );
  }
  push(
    flow
      ? 'Regras gerais do negócio (valem em todas as etapas)'
      : 'Instruções do negócio',
    clean(attendance?.instructions, 1500),
  );
  return [
    OPERATOR_HEADER,
    ...(lines.length ? lines : ['- Sem preferências adicionais.']),
    ...(flow ? compileAttendanceFlowBlock(flow, flowState, knownFields) : []),
  ].join('\n');
}

function flowMoveText(move: FlowMove): string {
  return `flow={node_id:"${move.nodeId}",transition:"${move.transition}",branch_id:${move.branchId ? `"${move.branchId}"` : 'null'}}`;
}

function describeFlowNode(
  node: AttendanceFlowNode,
  withTypeRule: boolean,
): string {
  const spec = ATTENDANCE_STEP_TYPES[node.type];
  const parts = [`[${node.id}] "${clean(node.title, 60)}" (${spec.label})`];
  // What a step type means is said once per layer: the next step of the same
  // type is read by the same rule.
  if (withTypeRule) parts.push(spec.prompt);
  const instruction = clean(
    node.instruction,
    ATTENDANCE_FLOW_LIMITS.instruction,
  );
  if (instruction) parts.push(`Instrução do negócio: ${instruction}`);
  const collects = (node.collects ?? []).map((collect) => {
    const onlyIf = clean(collect.onlyIf, ATTENDANCE_FLOW_LIMITS.onlyIf);
    const fromOffers =
      collect.source === 'offers'
        ? ' (valor: exatamente um item de companyContext.offers; se a lista estiver vazia ou o contato quiser algo fora dela, não registre o campo: diga que não tem essa opção, mostre as da lista ou chame uma pessoa)'
        : '';
    const orElse = collect.alternative
      ? ` (ou, se não der: ${clean(collect.alternative.label, 80)} [${collect.alternative.key}])`
      : '';
    return `${clean(collect.label, 80)} [${collect.key}]${orElse}${onlyIf ? ` (só se ${onlyIf})` : ''}${fromOffers}`;
  });
  if (collects.length)
    parts.push(
      `Campos (registre cada um em extracted_facts com o field_key entre colchetes): ${collects.join('; ')}`,
    );
  if (node.collects?.some((collect) => collect.alternative))
    parts.push(
      'Onde houver "ou, se não der": peça o primeiro; só se o contato não quiser ou não puder informar, peça a alternativa. Um dos dois basta.',
    );
  if (node.type === 'handoff' && node.handoff?.reason)
    parts.push(`Motivo: ${clean(node.handoff.reason, 120)}`);
  if (node.type === 'handoff' && node.handoff?.summaryRequired)
    parts.push('O agent_summary precisa resumir tudo o que foi coletado.');
  const onlyIf = clean(node.onlyIf, ATTENDANCE_FLOW_LIMITS.onlyIf);
  if (onlyIf)
    parts.push(`Etapa condicional: só se ${onlyIf}; se não valer, pule-a.`);
  return parts.join(' ');
}

/** Room for the conditional jumps; past it, the farthest ones are left out. */
const FLOW_JUMPS_MAX_CHARACTERS = 6_000;

/**
 * The flow compiled for one turn: where the conversation stands and the moves
 * the server will accept, built from the same function the server validates
 * with. Titles, instructions and conditions are operator text (one short line
 * each); what each step type means is ours.
 */
export function compileAttendanceFlowBlock(
  flow: AttendanceFlow,
  state: AttendanceFlowState | null,
  known?: KnownFlowFields,
): string[] {
  const current = flowNodeById(flow, state?.nodeId);
  const stuck =
    Boolean(current) &&
    !ATTENDANCE_STEP_TYPES[current!.type].terminal &&
    (state?.turnsInNode ?? 0) >= ATTENDANCE_FLOW_LIMITS.maxTurnsInNode;
  const moves = legalFlowMoves(flow, state, known).filter(
    (move) => !(stuck && move.transition === 'stay'),
  );
  const typesExplained = new Set<string>(current ? [current.type] : []);
  const lines = [
    '- Fluxo de atendimento: conduza a conversa por etapas. O servidor valida cada movimento e rejeita etapa ou transição fora da lista abaixo. O campo flow da decisão diz em que etapa a conversa fica DEPOIS da sua resposta (flow.node_id) e a reply precisa conduzir essa etapa. branch_id só em transition=branch (nos demais, null).',
    current
      ? `  Etapa atual: ${describeFlowNode(current, true)}${state && state.turnsInNode > 1 ? ` (${state.turnsInNode} respostas nesta etapa)` : ''}`
      : '  Início do fluxo: ainda não há etapa atual.',
  ];
  if (stuck)
    lines.push(
      `  Esta etapa já teve ${state?.turnsInNode} respostas sem avançar: ficar nela não é mais permitido. Avance, se o contato já deu o que a etapa pede, ou chame uma pessoa com handoff_reason="flow_stuck".`,
    );
  lines.push('  Movimentos permitidos nesta resposta:');
  for (const move of moves) {
    const node = flowNodeById(flow, move.nodeId) as AttendanceFlowNode;
    const branch = flowBranchSource(flow, state?.nodeId, move.branchId)?.branch;
    const decision = flowMoveText(move);
    const label =
      move.transition === 'stay'
        ? 'Ficar nesta etapa'
        : move.transition === 'branch' || branch
          ? `Ramo [${branch?.id}] "${clean(branch?.label, 60)}", quando ${clean(branch?.when, 120)}${branch?.rule ? ' (regra de dados: o servidor só aceita este ramo se valer)' : ''}`
          : move.transition === 'handoff' && node.id === current?.id
            ? 'Chamar uma pessoa a partir daqui (pedido do contato ou gatilho de handoff do agente; handoff=true e handoff_reason)'
            : move.transition === 'advance'
              ? 'Avançar'
              : move.transition === 'handoff'
                ? 'Passar para uma pessoa'
                : 'Encerrar';
    // Staying, or calling a person from here, is about the step just described.
    const detail =
      move.transition === 'stay' || node.id === current?.id
        ? ''
        : ` → ${describeFlowNode(node, !typesExplained.has(node.type))}`;
    typesExplained.add(node.type);
    lines.push(`  • ${label}: ${decision}${detail}`);
  }
  const jumps: string[] = [];
  let jumpCharacters = 0;
  for (const { move, requires } of conditionalFlowMoves(flow, state, known)) {
    const node = flowNodeById(flow, move.nodeId) as AttendanceFlowNode;
    const fields = requires.map((collect) => {
      const onlyIf = clean(collect.onlyIf, ATTENDANCE_FLOW_LIMITS.onlyIf);
      const orElse = collect.alternative
        ? ` ou ${collect.alternative.key}`
        : '';
      return `${collect.key}${orElse}${onlyIf ? ` (só se ${onlyIf})` : ''}`;
    });
    const branch = flowBranchSource(flow, state?.nodeId, move.branchId)?.branch;
    const ramo = branch?.rule
      ? `Ramo [${branch.id}] "${clean(branch.label, 60)}", quando ${clean(branch.when, 120)}: `
      : '';
    const line = `  • ${ramo}${flowMoveText(move)}, exige ${fields.join(', ')} → ${describeFlowNode(node, !typesExplained.has(node.type))}`;
    jumpCharacters += line.length;
    if (jumpCharacters > FLOW_JUMPS_MAX_CHARACTERS) break;
    typesExplained.add(node.type);
    jumps.push(line);
  }
  if (jumps.length)
    lines.push(
      '  Pulos permitidos só quando o contato já respondeu todos os campos exigidos: registre cada um em extracted_facts nesta mesma decisão, com evidence_refs (uma negativa também é resposta: "sem alterações"), e vá para a etapa mais adiante cujas exigências estejam todas atendidas. Nunca pergunte o que ele já disse. Sem o registro dos campos, o servidor rejeita o pulo:',
      ...jumps,
    );
  else
    lines.push(
      '  Registre em extracted_facts tudo o que o contato já respondeu, mesmo que seja de outra etapa.',
    );
  return lines;
}

function joined(value: unknown, labels: Record<string, string>) {
  const items = (Array.isArray(value) ? value : [value])
    .map((item) => clean(item, 160))
    .filter((item): item is string => Boolean(item))
    .map((item) => labels[item] ?? item)
    .slice(0, 6);
  return items.length ? items.join(', ') : null;
}

function list(value: unknown): string[] {
  return (Array.isArray(value) ? value : [])
    .map((item) => clean(item, 200))
    .filter((item): item is string => Boolean(item));
}

function clean(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.replace(/\s+/g, ' ').trim().slice(0, max);
  return normalized || null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

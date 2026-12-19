/**
 * Rotas de transferência do agente de Recepção: "quando o contato quiser X,
 * passe para a pessoa Y". Ficam em `handoffPolicy.routes` (jsonb, sem
 * migration), com `defaultRouteId` como destino padrão.
 *
 * O vocabulário é fechado e é nosso: o modelo só devolve o `id` de uma rota
 * cadastrada (`handoff_route_id`, enum fechado no schema da decisão) e o
 * servidor valida o destino de novo no envio. O destino nunca vem em texto
 * livre, e a descrição que o operador digitou só ajuda o modelo a escolher.
 *
 * Sem rotas, nada muda: o handoff continua indo para `targetUserIds` e para a
 * rota herdada.
 */
import { LeadFlowAgentType } from '../enums/leadflow-agent-type.enum';

export const HANDOFF_ROUTE_TARGET_TYPES = ['user', 'pipeline'] as const;
export type HandoffRouteTargetType =
  (typeof HANDOFF_ROUTE_TARGET_TYPES)[number];

/** O que o runtime sabe executar: pessoa (etapa 1) e pipeline (etapa 2). */
export const HANDOFF_ROUTE_ACTIVE_TARGET_TYPES: readonly HandoffRouteTargetType[] =
  ['user', 'pipeline'];

/** Papéis que têm rotas. Outros tipos guardam o valor, mas ele não age. */
export const HANDOFF_ROUTE_AGENT_TYPES: readonly string[] = [
  LeadFlowAgentType.Reception,
];

export const HANDOFF_ROUTE_LIMITS = {
  routes: 8,
  description: 160,
  id: 40,
} as const;

export type HandoffRoute = {
  id: string;
  /** "falar sobre uma reclamação": completa "Quando o contato quiser …". */
  description: string;
  targetType: HandoffRouteTargetType;
  /** Id do usuário ou do pipeline, conforme `targetType`. */
  targetId: string;
  /** Estágio de entrada (só pipeline). */
  stageId?: string | null;
};

export type HandoffRoutes = {
  routes: HandoffRoute[];
  defaultRouteId: string | null;
};

const ROUTE_ID = /^[a-zA-Z0-9_-]{1,40}$/;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class HandoffRoutesError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'HandoffRoutesError';
  }
}

function singleLine(value: string, max: number): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * Leitura tolerante, para o runtime: uma rota malformada some em vez de
 * derrubar o atendimento (a validação estrita fica no salvamento).
 */
export function readHandoffRoutes(policy: unknown): HandoffRoutes {
  const source =
    policy && typeof policy === 'object' && !Array.isArray(policy)
      ? (policy as Record<string, unknown>)
      : {};
  const routes: HandoffRoute[] = [];
  const seen = new Set<string>();
  if (Array.isArray(source.routes)) {
    for (const item of source.routes) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const route = item as Record<string, unknown>;
      if (
        typeof route.id !== 'string' ||
        !ROUTE_ID.test(route.id) ||
        seen.has(route.id) ||
        typeof route.description !== 'string' ||
        !singleLine(route.description, HANDOFF_ROUTE_LIMITS.description) ||
        !HANDOFF_ROUTE_TARGET_TYPES.includes(
          route.targetType as HandoffRouteTargetType,
        ) ||
        typeof route.targetId !== 'string' ||
        !UUID.test(route.targetId)
      ) {
        continue;
      }
      seen.add(route.id);
      routes.push({
        id: route.id,
        description: singleLine(
          route.description,
          HANDOFF_ROUTE_LIMITS.description,
        ),
        targetType: route.targetType as HandoffRouteTargetType,
        targetId: route.targetId,
        ...(route.targetType === 'pipeline' &&
        typeof route.stageId === 'string' &&
        UUID.test(route.stageId)
          ? { stageId: route.stageId }
          : {}),
      });
      if (routes.length >= HANDOFF_ROUTE_LIMITS.routes) break;
    }
  }
  const defaultRouteId =
    typeof source.defaultRouteId === 'string' && seen.has(source.defaultRouteId)
      ? source.defaultRouteId
      : null;
  return { routes, defaultRouteId };
}

/**
 * As rotas que agem no atendimento: só o agente de Recepção, e só os destinos
 * que o runtime já executa. Vazio = o handoff de sempre.
 */
export function activeHandoffRoutes(
  agentType: string | null | undefined,
  policy: unknown,
): HandoffRoutes {
  if (!agentType || !HANDOFF_ROUTE_AGENT_TYPES.includes(agentType)) {
    return { routes: [], defaultRouteId: null };
  }
  const read = readHandoffRoutes(policy);
  const routes = read.routes.filter((route) =>
    HANDOFF_ROUTE_ACTIVE_TARGET_TYPES.includes(route.targetType),
  );
  return {
    routes,
    defaultRouteId: routes.some((route) => route.id === read.defaultRouteId)
      ? read.defaultRouteId
      : null,
  };
}

/**
 * Validação estrita do que o operador salva. Lança `HandoffRoutesError` com um
 * código estável; o service o traduz em 400. A existência do usuário no
 * workspace é conferida pelo service (precisa de banco).
 */
export function normalizeHandoffRoutes(input: {
  routes: unknown;
  defaultRouteId?: unknown;
}): HandoffRoutes {
  if (!Array.isArray(input.routes))
    throw new HandoffRoutesError('routes_invalid');
  if (input.routes.length > HANDOFF_ROUTE_LIMITS.routes)
    throw new HandoffRoutesError('routes_too_many');
  const routes: HandoffRoute[] = [];
  const ids = new Set<string>();
  for (const item of input.routes) {
    if (!item || typeof item !== 'object' || Array.isArray(item))
      throw new HandoffRoutesError('route_invalid');
    const route = item as Record<string, unknown>;
    if (typeof route.id !== 'string' || !ROUTE_ID.test(route.id))
      throw new HandoffRoutesError('route_id_invalid');
    if (ids.has(route.id)) throw new HandoffRoutesError('route_id_duplicated');
    ids.add(route.id);
    if (typeof route.description !== 'string')
      throw new HandoffRoutesError('route_description_invalid');
    const description = singleLine(
      route.description,
      HANDOFF_ROUTE_LIMITS.description,
    );
    if (!description) throw new HandoffRoutesError('route_description_empty');
    if (
      !HANDOFF_ROUTE_ACTIVE_TARGET_TYPES.includes(
        route.targetType as HandoffRouteTargetType,
      )
    )
      throw new HandoffRoutesError('route_target_type_unsupported');
    if (typeof route.targetId !== 'string' || !UUID.test(route.targetId))
      throw new HandoffRoutesError('route_target_invalid');
    // O estágio de entrada só existe para pipeline; vazio = o primeiro estágio
    // humano ou híbrido do pipeline, escolhido no envio.
    let stageId: string | null = null;
    if (route.targetType === 'pipeline') {
      if (route.stageId !== undefined && route.stageId !== null) {
        if (typeof route.stageId !== 'string' || !UUID.test(route.stageId))
          throw new HandoffRoutesError('route_stage_invalid');
        stageId = route.stageId;
      }
    }
    routes.push({
      id: route.id,
      description,
      targetType: route.targetType as HandoffRouteTargetType,
      targetId: route.targetId,
      ...(stageId ? { stageId } : {}),
    });
  }
  const defaultRouteId =
    input.defaultRouteId === undefined || input.defaultRouteId === null
      ? null
      : input.defaultRouteId;
  if (defaultRouteId !== null) {
    if (typeof defaultRouteId !== 'string' || !ids.has(defaultRouteId))
      throw new HandoffRoutesError('default_route_unknown');
  }
  return { routes, defaultRouteId };
}

/**
 * A rota de um handoff: a que o modelo escolheu, se ela existe; senão a padrão;
 * senão nenhuma (o handoff de sempre). `source` registra de onde veio.
 */
export function pickHandoffRoute(
  active: HandoffRoutes,
  chosenId: unknown,
): { route: HandoffRoute | null; source: 'model' | 'default' | 'none' } {
  if (!active.routes.length) return { route: null, source: 'none' };
  if (typeof chosenId === 'string') {
    const chosen = active.routes.find((route) => route.id === chosenId);
    if (chosen) return { route: chosen, source: 'model' };
  }
  const fallback = active.routes.find(
    (route) => route.id === active.defaultRouteId,
  );
  return fallback
    ? { route: fallback, source: 'default' }
    : { route: null, source: 'none' };
}

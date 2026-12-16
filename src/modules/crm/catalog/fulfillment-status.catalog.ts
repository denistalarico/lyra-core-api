import { BadRequestException } from '@nestjs/common';
import { LeadFlowBusinessMode } from '../../leadflow-settings/enums/leadflow-business-mode.enum';

/**
 * F4A (§6.2) — order and reservation tracking. Lives in
 * `businessContext.fulfillment`, never in `operationalStatus`, which is the
 * Inbox attendance state (D9). The team edits the texts and turns statuses on
 * and off; it does not create new ones.
 */
export type FulfillmentKind = 'order' | 'reservation';
export type FulfillmentTrackingMode = 'off' | 'field' | 'stage';
export type FulfillmentSendMode = 'ask' | 'auto';

export type FulfillmentStatusDefinition = {
  key: string;
  label: string;
  /** Deterministic text (D5). The `{{…}}` variables are rendered by F4B. */
  defaultMessage: string;
  requiresEta: boolean;
  /** Nothing else is going to happen with this order or reservation. */
  terminal: boolean;
};

export type FulfillmentStatusConfig = {
  key: string;
  enabled: boolean;
  messageTemplate: string;
  templateRef: string | null;
  requireEta: boolean;
  sendMode: FulfillmentSendMode;
};

export type FulfillmentTrackingSettings = {
  mode: FulfillmentTrackingMode;
  kind: FulfillmentKind;
  statuses: FulfillmentStatusConfig[];
  /** stageId → status key; only read in `stage` mode. */
  stageMap: Record<string, string>;
};

export type FulfillmentNotificationResult =
  | 'sending'
  | 'sent'
  | 'skipped'
  | 'failed';

/** One attempt to tell the customer about a status (F4B). */
export type FulfillmentNotification = {
  id: string;
  status: string;
  at: string;
  origin: 'manual' | 'auto';
  result: FulfillmentNotificationResult;
  reason?: string | null;
  channel?: string | null;
  messageId?: string | null;
};

export type Fulfillment = {
  kind: FulfillmentKind;
  status: string;
  statusUpdatedAt: string;
  etaMinutes: number | null;
  summary?: Record<string, unknown>;
  notifications?: FulfillmentNotification[];
  /** Who moved the card to this status; a later ETA does not change it. */
  statusActorType?: string;
  /** Card fields as they were when a finished cycle was reopened. */
  staleCard?: Record<string, unknown>;
};

/** Card fields a message may quote, all about one order or reservation. */
export const FULFILLMENT_CARD_FIELDS = [
  'orderItems',
  'orderTotal',
  'deliveryAddress',
  'partySize',
  'scheduledAt',
] as const;

const SENDING_TIMEOUT_MS = 5 * 60 * 1_000;

/** A `failed` or abandoned attempt: the customer may or may not have got it. */
export function hasUncertainNotification(
  notifications: FulfillmentNotification[] | undefined,
  status: string,
  now = Date.now(),
): boolean {
  return (notifications ?? []).some(
    (item) =>
      item.status === status &&
      (item.result === 'failed' ||
        (item.result === 'sending' &&
          now - Date.parse(item.at) >= SENDING_TIMEOUT_MS)),
  );
}

/**
 * The history is capped, the send decision is not: only `skipped` entries, which
 * never reached the provider, may be dropped within a cycle.
 */
export function trimFulfillmentNotifications(
  notifications: FulfillmentNotification[],
): FulfillmentNotification[] {
  return notifications.filter(
    (item, index) =>
      item.result !== 'skipped' || index >= notifications.length - 30,
  );
}

/**
 * One message per `(card, status)`. `skipped` never reached the provider and may
 * be tried again; after an uncertain attempt only a person may repeat it, and
 * only after saying they checked the conversation.
 */
export function fulfillmentNotificationBlock(
  notifications: FulfillmentNotification[] | undefined,
  status: string,
  origin: 'manual' | 'auto',
  now = Date.now(),
  confirmRetry = false,
):
  | 'already_notified'
  | 'notification_in_progress'
  | 'previous_attempt_failed'
  | null {
  const attempts = (notifications ?? []).filter(
    (item) => item.status === status,
  );
  if (attempts.some((item) => item.result === 'sent'))
    return 'already_notified';
  if (
    attempts.some(
      (item) =>
        item.result === 'sending' &&
        now - Date.parse(item.at) < SENDING_TIMEOUT_MS,
    )
  ) {
    return 'notification_in_progress';
  }
  return hasUncertainNotification(notifications, status, now) &&
    (origin === 'auto' || !confirmRetry)
    ? 'previous_attempt_failed'
    : null;
}

/**
 * Whether the automation sends on its own: always when the status is `auto`,
 * and also in `ask` when no person made the change (D5).
 */
export function shouldAutoNotify(
  config: FulfillmentStatusConfig | undefined,
  actorType: string,
): boolean {
  return Boolean(
    config?.enabled && (config.sendMode === 'auto' || actorType !== 'user'),
  );
}

export function isTerminalFulfillmentStatus(
  kind: FulfillmentKind,
  key: string,
): boolean {
  return FULFILLMENT_STATUS_CATALOG[kind].some(
    (item) => item.key === key && item.terminal,
  );
}

const status = (
  key: string,
  label: string,
  message: string,
  flags: { requiresEta?: boolean; terminal?: boolean } = {},
): FulfillmentStatusDefinition => ({
  key,
  label,
  defaultMessage: `Olá {{contact.firstName}}, ${message}`,
  requiresEta: flags.requiresEta === true,
  terminal: flags.terminal === true,
});

export const FULFILLMENT_STATUS_CATALOG: Record<
  FulfillmentKind,
  FulfillmentStatusDefinition[]
> = {
  order: [
    status(
      'received',
      'Pedido recebido',
      'recebemos seu pedido! Avisaremos por aqui a cada atualização.',
    ),
    status('preparing', 'Em preparo', 'seu pedido está em preparo.'),
    status(
      'ready_for_pickup',
      'Pronto para retirada',
      'seu pedido está pronto para retirada.',
    ),
    status(
      'out_for_delivery',
      'Saiu para entrega',
      'seu pedido saiu para entrega e deve chegar em {{order.eta}}.',
      { requiresEta: true },
    ),
    status(
      'delivered',
      'Entregue',
      'seu pedido foi entregue. Obrigado pela preferência!',
      { terminal: true },
    ),
    status(
      'canceled',
      'Cancelado',
      'seu pedido foi cancelado. Se precisar, fale com a gente por aqui.',
      { terminal: true },
    ),
  ],
  reservation: [
    status(
      'requested',
      'Solicitada',
      'registramos seu pedido de reserva. A equipe vai confirmar por aqui.',
    ),
    status(
      'confirmed',
      'Confirmada',
      'sua reserva está confirmada para {{reservation.date}} às {{reservation.time}}, para {{reservation.partySize}} pessoa(s).',
    ),
    status(
      'declined',
      'Não aceita',
      'não conseguimos confirmar sua reserva. Podemos ver outro horário?',
      { terminal: true },
    ),
    status(
      'waitlist',
      'Lista de espera',
      'sua reserva está na lista de espera. Avisamos por aqui se abrir vaga.',
    ),
    status('completed', 'Concluída', 'obrigado pela visita!', {
      terminal: true,
    }),
    status(
      'no_show',
      'Não compareceu',
      'sentimos sua falta. Quer marcar outro dia?',
      { terminal: true },
    ),
    status('canceled', 'Cancelada', 'sua reserva foi cancelada.', {
      terminal: true,
    }),
  ],
};

const KIND_LABELS: Record<FulfillmentKind, string> = {
  order: 'Pedido',
  reservation: 'Reserva',
};

/** `lodging` (D6) joins the reservation list when that mode exists. */
const KIND_MODES: Record<FulfillmentKind, string[]> = {
  order: [
    LeadFlowBusinessMode.RestaurantsFood,
    LeadFlowBusinessMode.RetailStore,
    LeadFlowBusinessMode.EcommerceLight,
  ],
  reservation: [
    LeadFlowBusinessMode.RestaurantsFood,
    LeadFlowBusinessMode.EventsTourism,
    LeadFlowBusinessMode.ClinicsEsthetics,
  ],
};

export const FULFILLMENT_OPEN_STATUSES = Object.values(
  FULFILLMENT_STATUS_CATALOG,
)
  .flat()
  .filter((definition) => !definition.terminal)
  .map((definition) => definition.key);

/** The kinds a Business Mode tracks, with their statuses. */
export function listFulfillmentKinds(businessMode?: string | null) {
  return (Object.keys(FULFILLMENT_STATUS_CATALOG) as FulfillmentKind[])
    .filter((kind) => KIND_MODES[kind].includes(businessMode ?? ''))
    .map((kind) => ({
      kind,
      label: KIND_LABELS[kind],
      statuses: FULFILLMENT_STATUS_CATALOG[kind],
    }));
}

export function fulfillmentStatusLabel(kind: FulfillmentKind, key: string) {
  return (
    FULFILLMENT_STATUS_CATALOG[kind].find((item) => item.key === key)?.label ??
    key
  );
}

const MESSAGE_MAX_LENGTH = 1000;
const TEMPLATE_REF_MAX_LENGTH = 200;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const invalid = (message: string): never => {
  throw new BadRequestException({
    code: 'CRM_FULFILLMENT_TRACKING_INVALID',
    message,
  });
};

/**
 * Validates `pipeline.settings.fulfillmentTracking` on write and stores it
 * complete: every status of the kind, in catalog order, so the CRM never has
 * to merge defaults.
 */
export function normalizeFulfillmentTracking(
  raw: unknown,
): FulfillmentTrackingSettings {
  if (!isRecord(raw))
    return invalid('Configuração de acompanhamento inválida.');
  const mode = raw.mode;
  if (mode !== 'off' && mode !== 'field' && mode !== 'stage') {
    return invalid('Modo de acompanhamento inválido.');
  }
  const kind = raw.kind ?? (mode === 'off' ? 'order' : undefined);
  if (kind !== 'order' && kind !== 'reservation') {
    return invalid('Escolha acompanhar pedidos ou reservas.');
  }

  const catalog = FULFILLMENT_STATUS_CATALOG[kind];
  const sent = new Map<string, Record<string, unknown>>();
  for (const item of Array.isArray(raw.statuses) ? raw.statuses : []) {
    const key = isRecord(item) ? item.key : null;
    if (
      !isRecord(item) ||
      typeof key !== 'string' ||
      !catalog.some((definition) => definition.key === key) ||
      sent.has(key)
    ) {
      return invalid('Status de acompanhamento desconhecido ou repetido.');
    }
    sent.set(key, item);
  }

  const statuses = catalog.map((definition): FulfillmentStatusConfig => {
    const item = sent.get(definition.key) ?? {};
    const message =
      typeof item.messageTemplate === 'string'
        ? item.messageTemplate.trim()
        : '';
    const templateRef =
      typeof item.templateRef === 'string' ? item.templateRef.trim() : '';
    if (message.length > MESSAGE_MAX_LENGTH) {
      return invalid(
        `A mensagem aceita no máximo ${MESSAGE_MAX_LENGTH} caracteres.`,
      );
    }
    if (templateRef.length > TEMPLATE_REF_MAX_LENGTH) {
      return invalid('Referência de template muito longa.');
    }
    return {
      key: definition.key,
      enabled: item.enabled !== false,
      messageTemplate: message || definition.defaultMessage,
      templateRef: templateRef || null,
      requireEta:
        typeof item.requireEta === 'boolean'
          ? item.requireEta
          : definition.requiresEta,
      sendMode: item.sendMode === 'auto' ? 'auto' : 'ask',
    };
  });

  const stageMap: Record<string, string> = {};
  for (const [stageId, key] of Object.entries(
    isRecord(raw.stageMap) ? raw.stageMap : {},
  )) {
    if (!catalog.some((definition) => definition.key === key)) {
      return invalid('Etapa ligada a um status desconhecido.');
    }
    stageMap[stageId] = key as string;
  }

  return { mode, kind, statuses, stageMap };
}

/** Tolerant read: anything that does not validate means tracking is off. */
export function readFulfillmentTracking(
  settings: Record<string, unknown> | null | undefined,
): FulfillmentTrackingSettings | null {
  if (!settings?.fulfillmentTracking) return null;
  try {
    const tracking = normalizeFulfillmentTracking(settings.fulfillmentTracking);
    return tracking.mode === 'off' ? null : tracking;
  } catch {
    return null;
  }
}

export function readFulfillment(
  businessContext: Record<string, unknown> | null | undefined,
): Fulfillment | null {
  const value = businessContext?.fulfillment;
  if (
    !isRecord(value) ||
    (value.kind !== 'order' && value.kind !== 'reservation') ||
    typeof value.status !== 'string'
  ) {
    return null;
  }
  return value as Fulfillment;
}

/**
 * `fulfillment` is written only by the tracking command. A generic card update
 * keeps what is stored, whatever its payload carried or omitted.
 */
export function keepFulfillment(
  stored: Record<string, unknown> | null | undefined,
  next: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const context = { ...(next ?? {}) };
  delete context.fulfillment;
  if (stored?.fulfillment !== undefined) {
    context.fulfillment = stored.fulfillment;
  }
  return context;
}

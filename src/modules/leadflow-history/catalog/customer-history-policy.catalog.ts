import { LeadFlowBusinessMode } from '../../leadflow-settings/enums/leadflow-business-mode.enum';
import { businessModeFieldSet } from '../../leadflow-settings/catalog/business-mode-fields.catalog';

/**
 * F5A, decision D7 (§8.4) — what the customer history may carry, by Business
 * Mode. It is an allowlist applied before anything leaves the service: a key
 * that is not listed never reaches the screen, the logs or (F5B) the model.
 *
 * Layer A (the relationship: dates, counts, upcoming appointment) is the shape
 * of the profile itself and every mode gets it. Layer B is `allowed`: card
 * fields under `businessContext`. Layer C (prescription, diagnosis, specialty,
 * case data, free summaries) has no way in, because nothing lists it.
 */
export type CustomerHistoryPolicy = {
  /** Sensitive modes start off and are turned on per company. */
  sensitive: boolean;
  defaultEnabled: boolean;
  allowed: readonly string[];
};

const commercial = (...allowed: string[]): CustomerHistoryPolicy => ({
  sensitive: false,
  defaultEnabled: true,
  allowed,
});

const sensitive = (...allowed: string[]): CustomerHistoryPolicy => ({
  sensitive: true,
  defaultEnabled: false,
  allowed,
});

export const HISTORY_FIELD_POLICY: Record<
  LeadFlowBusinessMode,
  CustomerHistoryPolicy
> = {
  [LeadFlowBusinessMode.AgencyServices]: commercial('projectType'),
  [LeadFlowBusinessMode.LocalServices]: commercial('requestedService'),
  [LeadFlowBusinessMode.ClinicsEsthetics]: sensitive(),
  [LeadFlowBusinessMode.RestaurantsFood]: commercial(
    'orderItems',
    'fulfillmentType',
    'paymentMethod',
    'orderTotal',
    'partySize',
  ),
  [LeadFlowBusinessMode.RealEstate]: commercial(
    'propertyType',
    'purpose',
    'desiredRegion',
  ),
  [LeadFlowBusinessMode.EducationCourses]: commercial(
    'courseInterest',
    'modality',
    'shift',
  ),
  [LeadFlowBusinessMode.Automotive]: commercial(
    'vehicleOrService',
    'paymentMethod',
  ),
  [LeadFlowBusinessMode.RetailStore]: commercial(
    'desiredProduct',
    'productVariation',
    'quantity',
    'pickupPreference',
    'orderItems',
    'orderTotal',
  ),
  [LeadFlowBusinessMode.EcommerceLight]: commercial(
    'desiredProduct',
    'deliveryPreference',
    'orderItems',
    'orderTotal',
  ),
  [LeadFlowBusinessMode.EventsTourism]: commercial(
    'experienceType',
    'destination',
    'partySize',
  ),
  [LeadFlowBusinessMode.LegalAccounting]: sensitive(),
  [LeadFlowBusinessMode.FitnessWellness]: commercial('modality'),
  [LeadFlowBusinessMode.OpticalStore]: sensitive(
    'preferencia_de_armacao',
    'tipo_de_lente',
    'faixa_de_preco',
  ),
};

/** A mode this catalog does not know gets the relationship only, and only if asked. */
export function customerHistoryPolicy(
  businessMode: string | null | undefined,
): CustomerHistoryPolicy {
  return (
    (HISTORY_FIELD_POLICY as Record<string, CustomerHistoryPolicy>)[
      businessMode ?? ''
    ] ?? sensitive()
  );
}

/** Labels of the allowed keys, from the canonical field catalog. */
export function historyFieldLabels(businessMode: string): Map<string, string> {
  return new Map(
    (businessModeFieldSet(businessMode)?.fields ?? []).map((spec) => [
      spec.key,
      spec.cardLabel,
    ]),
  );
}

export const CUSTOMER_HISTORY_SETTING_KEY = 'customerHistory';
export const CUSTOMER_HISTORY_PURPOSE_VERSION = 'v1';
export const CUSTOMER_HISTORY_PURPOSE =
  'Usar o histórico de relacionamento do contato com esta empresa para personalizar o atendimento. Não inclui receitas, diagnósticos, especialidades, processos nem resumos de conversa.';

/** What `leadflow_client_settings.metadata.customerHistory` holds. */
export type CustomerHistorySetting = {
  enabled: boolean;
  /** Mode the person saw when deciding. */
  businessMode: string;
  purposeVersion: string;
  updatedAt: string;
  updatedById: string | null;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Consent given in another mode does not carry into a sensitive one: a
 * restaurant that becomes a clinic starts off again (D7).
 */
export function isCustomerHistoryEnabled(
  metadata: Record<string, unknown> | null | undefined,
  businessMode: string,
): boolean {
  const policy = customerHistoryPolicy(businessMode);
  const setting = metadata?.[CUSTOMER_HISTORY_SETTING_KEY];
  if (!isRecord(setting) || typeof setting.enabled !== 'boolean') {
    return policy.defaultEnabled;
  }
  if (!setting.enabled) return false;
  return !policy.sensitive || setting.businessMode === businessMode;
}

/**
 * The generic settings write replaces `metadata` whole. This key is written by
 * its own command only, so it is taken out of the payload and the stored one
 * is kept.
 */
export function keepCustomerHistorySetting<T extends object>(
  next: T,
  current?: object | null,
): T {
  const merged: Record<string, unknown> = { ...(next as object) };
  delete merged[CUSTOMER_HISTORY_SETTING_KEY];
  const stored = (current as Record<string, unknown> | null | undefined)?.[
    CUSTOMER_HISTORY_SETTING_KEY
  ];
  if (stored !== undefined) merged[CUSTOMER_HISTORY_SETTING_KEY] = stored;
  return merged as T;
}

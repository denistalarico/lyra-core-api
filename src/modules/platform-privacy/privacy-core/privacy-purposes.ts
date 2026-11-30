// PRIV-01 — the single registry of privacy purposes (docs/legal/privacy-decisions.md).
//
// Every surface (Agency/LeadFlow/Social and the Client Area) resolves purposes
// from here. Purposes are data in `leadflow_telemetry_consent_notices` /
// `leadflow_telemetry_consents.purpose_key`; this file only says what each key
// means and whether it may still receive NEW decisions.
//
// Legacy keys stay readable forever (history) and withdrawable, but never
// receive a new acceptance and are never promoted to a canonical key.

export const PLATFORM_ESSENTIAL_PURPOSE = 'platform_essential_processing';
export const PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE =
  'platform_product_improvement_v1';
export const PLATFORM_MODEL_LEARNING_PURPOSE = 'platform_model_learning_v1';
/**
 * Opt-in to receive Lyra/Talarico Labs marketing (30/11/2026). Independent of
 * the contribution: it only records the company's decision; any marketing
 * sender must check it (and still offer unsubscribe in every message).
 */
export const PLATFORM_MARKETING_COMMUNICATIONS_PURPOSE =
  'platform_marketing_communications_v1';

/** Superseded by `platform_essential_processing` (PRIV-D02/D03). */
export const LEGACY_CLIENT_AREA_ESSENTIAL_PURPOSE =
  'client_area_essential_processing';
/** Superseded by `platform_product_improvement_v1` (S1.4.8 / D-4). */
export const LEGACY_LEADFLOW_PRODUCT_IMPROVEMENT_PURPOSE =
  'leadflow_product_improvement_v1';

export type PrivacyPurposeKind = 'essential' | 'optional';

export type PrivacyPurposeDefinition = {
  key: string;
  kind: PrivacyPurposeKind;
  /** Canonical purposes are what a surface presents; legacy ones are history. */
  canonical: boolean;
  /** Whether a NEW acceptance may be recorded at all. */
  acceptsNewAcceptance: boolean;
  /** Why acceptance is closed, machine-readable. */
  unavailableReason: 'superseded' | 'governance_not_implemented' | null;
  supersededBy: string | null;
};

const definitions: PrivacyPurposeDefinition[] = [
  {
    key: PLATFORM_ESSENTIAL_PURPOSE,
    kind: 'essential',
    canonical: true,
    acceptsNewAcceptance: true,
    unavailableReason: null,
    supersededBy: null,
  },
  {
    key: PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
    kind: 'optional',
    canonical: true,
    acceptsNewAcceptance: true,
    unavailableReason: null,
    supersededBy: null,
  },
  {
    key: PLATFORM_MARKETING_COMMUNICATIONS_PURPOSE,
    kind: 'optional',
    canonical: true,
    acceptsNewAcceptance: true,
    unavailableReason: null,
    supersededBy: null,
  },
  {
    // PRIV-D05: reserved, independent and closed until its governance exists
    // and is legally validated. No notice is seeded for it; acceptance and
    // processing are refused regardless of any notice row someone inserts.
    key: PLATFORM_MODEL_LEARNING_PURPOSE,
    kind: 'optional',
    canonical: true,
    acceptsNewAcceptance: false,
    unavailableReason: 'governance_not_implemented',
    supersededBy: null,
  },
  {
    key: LEGACY_CLIENT_AREA_ESSENTIAL_PURPOSE,
    kind: 'essential',
    canonical: false,
    acceptsNewAcceptance: false,
    unavailableReason: 'superseded',
    supersededBy: PLATFORM_ESSENTIAL_PURPOSE,
  },
  {
    key: LEGACY_LEADFLOW_PRODUCT_IMPROVEMENT_PURPOSE,
    kind: 'optional',
    canonical: false,
    acceptsNewAcceptance: false,
    unavailableReason: 'superseded',
    supersededBy: PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
  },
];

export const PRIVACY_PURPOSES: ReadonlyMap<string, PrivacyPurposeDefinition> =
  new Map(definitions.map((definition) => [definition.key, definition]));

export const CANONICAL_PRIVACY_PURPOSE_KEYS = definitions
  .filter((definition) => definition.canonical)
  .map((definition) => definition.key);

export const ALL_PRIVACY_PURPOSE_KEYS = definitions.map(
  (definition) => definition.key,
);

export function getPrivacyPurpose(
  key: string,
): PrivacyPurposeDefinition | null {
  return PRIVACY_PURPOSES.get(key) ?? null;
}

/** Initial market (PRIV-D01). Jurisdiction comes from the company, never the browser. */
export const DEFAULT_PRIVACY_JURISDICTION = 'BR';
export const DEFAULT_PRIVACY_LOCALE = 'pt-BR';

// PRIV-03 — legal references and rollout of the shared privacy experience.
//
// Documents (PRIV-D21, 30/11/2026): the owner recorded the Terms of Use and
// the Privacy Policy as legally approved. URLs come from
// `TERMS_OF_SERVICE_URL` / `PRIVACY_POLICY_URL` (https only), falling back to
// the public site. `locale` is the language of the page served there: the
// public site still serves the en-US pages, so the UI says "em inglês" until
// the pt-BR pages are published (PRIV-DEP-12).
//
// Rollout: the Wizard never opens by itself in the Agency (LeadFlow/Social)
// unless `PRIVACY_WIZARD_ENABLED=true`. The Client Area keeps its product gate
// (PRIV-01 §4), which renders the same shared Wizard.

type Env = Record<string, string | undefined>;

export type PrivacyLegalDocument = {
  key: 'terms_of_use' | 'privacy_policy';
  title: string;
  url: string;
  /** Locale of the page actually served at `url`. */
  locale: string;
  legallyApproved: boolean;
};

export type PrivacyLegalReferences = {
  documents: PrivacyLegalDocument[];
  privacyContact: string;
};

export type PrivacyExperience = {
  /** Whether the Agency surfaces may open the Wizard automatically. */
  wizardAutoOpen: boolean;
};

const DEFAULT_PUBLIC_SITE = 'https://lyrasuite.com';
export const PRIVACY_CONTACT_EMAIL = 'privacy@lyrasuite.com';

function httpsUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

export function privacyLegalReferences(
  env: Env = process.env,
): PrivacyLegalReferences {
  const base =
    httpsUrl(env.PLATFORM_PUBLIC_SITE_URL)?.replace(/\/$/, '') ??
    DEFAULT_PUBLIC_SITE;
  return {
    documents: [
      {
        key: 'terms_of_use',
        title: 'Termos de Uso',
        url: httpsUrl(env.TERMS_OF_SERVICE_URL) ?? `${base}/terms/`,
        locale: env.LEGAL_DOCUMENTS_LOCALE || 'en-US',
        legallyApproved: true,
      },
      {
        key: 'privacy_policy',
        title: 'Política de Privacidade',
        url: httpsUrl(env.PRIVACY_POLICY_URL) ?? `${base}/privacy/`,
        locale: env.LEGAL_DOCUMENTS_LOCALE || 'en-US',
        legallyApproved: true,
      },
    ],
    privacyContact: PRIVACY_CONTACT_EMAIL,
  };
}

export function privacyExperience(env: Env = process.env): PrivacyExperience {
  return { wizardAutoOpen: env.PRIVACY_WIZARD_ENABLED === 'true' };
}

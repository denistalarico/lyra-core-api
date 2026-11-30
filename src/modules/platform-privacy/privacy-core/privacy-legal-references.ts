// PRIV-03 — legal references and rollout of the shared privacy experience.
//
// Documents: only pages that actually exist are linked. Today the public site
// (`apps/lyra-public-web`) serves `/terms/` and `/privacy/` rendered from the
// en-US drafts in `docs/legal/public-site/`; the pt-BR versions are NOT
// published and NO document is legally approved. The UI must say so — the
// links are never presented as approved terms (blocker of the legal release,
// docs/legal/privacy-experience-legal.md §9).
//
// Rollout: the Wizard never opens by itself in the Agency (LeadFlow/Social)
// unless `PRIVACY_WIZARD_ENABLED=true`. It is absent in production, so this
// phase adds no global block. The Client Area keeps its pre-existing product
// gate (PRIV-01 §4), which now renders the same shared Wizard inline.

type Env = Record<string, string | undefined>;

export type PrivacyLegalDocument = {
  key: 'terms_of_use' | 'privacy_policy';
  title: string;
  url: string;
  /** Locale of the page actually served at `url`. */
  locale: string;
  /** Always false until counsel approves and the approved text is published. */
  legallyApproved: false;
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
        url: `${base}/terms/`,
        locale: 'en-US',
        legallyApproved: false,
      },
      {
        key: 'privacy_policy',
        title: 'Política de Privacidade',
        url: `${base}/privacy/`,
        locale: 'en-US',
        legallyApproved: false,
      },
    ],
    privacyContact: PRIVACY_CONTACT_EMAIL,
  };
}

export function privacyExperience(env: Env = process.env): PrivacyExperience {
  return { wizardAutoOpen: env.PRIVACY_WIZARD_ENABLED === 'true' };
}

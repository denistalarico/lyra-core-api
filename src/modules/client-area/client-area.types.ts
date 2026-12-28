import type { Request } from 'express';

/**
 * CA7 — Client Area account roles and module levels are independent from Agency roles.
 * `client_area_actor` crosses only the opt-in Surface Bridge: it never becomes an
 * Agency Owner and never enters PlatformPermissionService.can(). Legacy presets
 * remain for the independent agency-self context and old invitation input/history.
 */

/** CA10 — sentinel `role` the Bridge puts on `request.user`; never an Agency role. */
export const CLIENT_AREA_ACTOR_ROLE = 'client_area_actor' as const;

export const CLIENT_AREA_ACCOUNT_ROLES = [
  'client_owner',
  'client_member',
] as const;
export type ClientAreaAccountRole = (typeof CLIENT_AREA_ACCOUNT_ROLES)[number];
/** Legacy values remain only for self-context, audit history and old invitation input. */
export const CLIENT_AREA_ROLES = [
  ...CLIENT_AREA_ACCOUNT_ROLES,
  'client_admin',
  'client_operator',
  'client_viewer',
] as const;
export type ClientAreaRole = (typeof CLIENT_AREA_ROLES)[number];

export const CLIENT_AREA_MEMBERSHIP_STATUSES = ['active', 'revoked'] as const;
export type ClientAreaMembershipStatus =
  (typeof CLIENT_AREA_MEMBERSHIP_STATUSES)[number];

export const CLIENT_AREA_PERMISSION_KEYS = [
  'client_area.agency_billing.view',
  'client_area.approvals.view',
  'client_area.approvals.comment',
  'client_area.approvals.decide',
  // AR1 (used by AR3): editing approval text, on top of the per-context switch.
  'client_area.approvals.edit_text',
  'client_area.approvals.manage',
  // CCOM1 — conversations. `send` is separate from `view` because a viewer
  // preset must be able to read a thread without being able to speak into it.
  'client_area.conversations.view',
  'client_area.conversations.send',
  // PD4 — the agency self-context executive overview. A key of its own rather
  // than reusing an approvals/conversations one: those are company-bound
  // artefact permissions, and the overview is neither. It is granted to all
  // three presets because the self-context is the agency reading its own
  // numbers, and every eligible holder is already an Owner/Admin who sees
  // the same figures in the Agency surface (PD3 §12).
  'client_area.self.overview.view',
] as const;
export type ClientAreaPermissionKey =
  (typeof CLIENT_AREA_PERMISSION_KEYS)[number];

export const CLIENT_AREA_MODULE_KEYS = [
  'overview',
  'analytics',
  'agency_projects',
  'agency_billing',
  'conversations',
  'approvals',
  'social_planner',
  'social_creative_studio',
  'social_campaigns',
  'leadflow_inbox',
  'leadflow_crm',
  'leadflow_appointments',
  'leadflow_agents',
  'settings',
] as const;
export const CLIENT_AREA_ACCESS_LEVELS = [
  'viewer',
  'operator',
  'manager',
] as const;
export type ClientAreaAccessLevel = (typeof CLIENT_AREA_ACCESS_LEVELS)[number];
export type ClientAreaModuleLevels = Partial<
  Record<ClientAreaModuleKey, ClientAreaAccessLevel>
>;
export type ClientAreaModuleSettings = Partial<
  Record<
    ClientAreaModuleKey,
    { enabled: boolean; defaultLevel: ClientAreaAccessLevel | null }
  >
>;
export type ClientAreaMemberAccess = Record<
  ClientAreaModuleKey,
  { available: boolean; level: ClientAreaAccessLevel | null; reason?: string }
>;
export type ClientAreaConsentState = {
  status: 'required' | 'accepted' | 'revoked' | 'notice_unavailable';
  noticeVersion: number | null;
  ownerDecides: boolean;
};

export type ClientAreaModuleKey = (typeof CLIENT_AREA_MODULE_KEYS)[number];

/**
 * F2/D1 — responsibilities per person, on top of the module levels. The Owner
 * holds all of them; only the Owner or the agency grant them.
 */
export const CLIENT_AREA_RESPONSIBILITIES = [
  'financeiro',
  'aprovador',
  'publicador',
] as const;
export type ClientAreaResponsibility =
  (typeof CLIENT_AREA_RESPONSIBILITIES)[number];
export type ClientAreaResponsibilities = Record<
  ClientAreaResponsibility,
  boolean
>;

export type ClientAreaModules = {
  approvals: boolean;
  conversations: boolean;
} & Partial<Record<ClientAreaModuleKey, boolean>>;

/**
 * PD3 §16 — a Client Area context is either an external company or the agency
 * itself. An explicit discriminator, so `companyContextId` never carries a
 * fake UUID to stand in for the agency.
 */
export const CLIENT_AREA_CONTEXT_KINDS = ['company', 'agency_self'] as const;
export type ClientAreaContextKind = (typeof CLIENT_AREA_CONTEXT_KINDS)[number];

/** Opaque id of the agency self-context in URLs and the directory. */
export const AGENCY_SELF_CONTEXT_ID = 'agency_self' as const;

/** PD3 §29 — audit actions of self-context activation and access. */
export const CLIENT_AREA_SELF_ACCESS_EVENT_ACTIONS = [
  'self_area_enabled',
  'self_area_disabled',
  'self_access_granted',
  'self_access_revoked',
  'self_access_role_changed',
] as const;
export type ClientAreaSelfAccessEventAction =
  (typeof CLIENT_AREA_SELF_ACCESS_EVENT_ACTIONS)[number];

/** CA2 — invitation lifecycle. Expiry is `expires_at`, never a status. */
export const CLIENT_AREA_INVITATION_STATUSES = [
  'pending',
  'accepted',
  'revoked',
] as const;
export type ClientAreaInvitationStatus =
  (typeof CLIENT_AREA_INVITATION_STATUSES)[number];

/** CA2 — append-only audit trail of invitation/member operations. */
export const CLIENT_AREA_MEMBER_EVENT_ACTIONS = [
  'invited',
  'invitation_resent',
  'invitation_revoked',
  'invitation_accepted',
  'invitation_acceptance_blocked',
  'role_changed',
  'membership_revoked',
  'access_removed',
  'module_access_changed',
  'owner_transferred',
  // 2026-12-01 — login prepared by the agency, credentials emailed later.
  'access_provisioned',
  'credentials_sent',
] as const;
export type ClientAreaMemberEventAction =
  (typeof CLIENT_AREA_MEMBER_EVENT_ACTIONS)[number];

/** Marker that distinguishes a Client Area access token from any other. */
export const CLIENT_AREA_TOKEN_TYPE = 'client_area' as const;
/** Marker of the short-lived 2FA challenge token of the Client Area login. */
export const CLIENT_AREA_TWO_FACTOR_TOKEN_TYPE = 'client_area_2fa' as const;
/**
 * CA2 — 2FA challenge of an invitation acceptance by an existing identity.
 * Bound to one invitation; useless as a bearer or at the login 2FA step.
 */
export const CLIENT_AREA_INVITATION_TWO_FACTOR_TOKEN_TYPE =
  'client_area_invite_2fa' as const;

/**
 * Access token payload. It proves only *who* and *which session*: role,
 * company and permissions are resolved from the database on every request, so
 * a revoked membership stops working before the token expires.
 */
export interface ClientAreaTokenPayload {
  sub: string;
  tenantId: string;
  sessionId: string;
  typ: typeof CLIENT_AREA_TOKEN_TYPE;
  email?: string;
}

export interface ClientAreaTwoFactorTokenPayload {
  sub: string;
  tenantId: string;
  typ: typeof CLIENT_AREA_TWO_FACTOR_TOKEN_TYPE;
  method: 'email' | 'authenticator';
}

export interface ClientAreaInvitationTwoFactorTokenPayload {
  sub: string;
  tenantId: string;
  invitationId: string;
  typ: typeof CLIENT_AREA_INVITATION_TWO_FACTOR_TOKEN_TYPE;
  method: 'email' | 'authenticator';
}

/** Authenticated person, after the live-session check (no company yet). */
export interface ClientAreaIdentity {
  userId: string;
  tenantId: string;
  sessionId: string;
  email: string;
}

/**
 * Resolved per request for a company-bound route, only after the full
 * authorization formula (CA0 §J) holds. `membershipId` is evidence of the
 * authorization, never an actor — actions are attributed to `userId`.
 */
export interface ClientAreaContext {
  surface: 'client_area';
  userId: string;
  tenantId: string;
  sessionId: string;
  membershipId: string;
  workspaceId: string;
  agencyClientId: string;
  companyContextId: string;
  companyDisplayName: string;
  role: ClientAreaRole;
  permissions: ReadonlySet<ClientAreaPermissionKey>;
  modules: ClientAreaModules;
  accountRole?: ClientAreaAccountRole;
  memberAccess?: ClientAreaMemberAccess;
  responsibilities?: ClientAreaResponsibilities;
  consent?: ClientAreaConsentState;
  allowAiCostActions?: boolean;
  allowMediaSpendActions?: boolean;
  /**
   * CA-AN1 — products the `analytics` module reaches for this company: active
   * on the company, entitled and consented, the same rule that gates the
   * `social_*`/`leadflow_*` modules. The module itself is not product-gated
   * (it also carries the CA13 facade), so each product route is.
   */
  analyticsProducts?: ClientAreaAnalyticsProduct[];
  /** CA-AN1 (D-AN-9) — `client_area_company_settings.analytics_overview_first`. */
  analyticsOverviewFirst?: ClientAreaAnalyticsProduct;
}

export const CLIENT_AREA_ANALYTICS_PRODUCTS = ['leadflow', 'social'] as const;
export type ClientAreaAnalyticsProduct =
  (typeof CLIENT_AREA_ANALYTICS_PRODUCTS)[number];

/**
 * PD3 — the agency acting as its own client.
 *
 * Structurally incompatible with `ClientAreaContext` on purpose: there is no
 * `agencyClientId`, no `companyContextId` and no `membershipId`, so a
 * downstream service that needs a company scope cannot be handed a self
 * context by accident — it fails to typecheck. `toCompanyAwareScope` therefore
 * accepts only `ClientAreaContext` (§18, §34).
 */
export interface ClientAreaSelfContext {
  surface: 'client_area';
  kind: typeof AGENCY_SELF_CONTEXT_ID;
  userId: string;
  tenantId: string;
  sessionId: string;
  selfAccessId: string;
  workspaceId: string;
  agencyDisplayName: string;
  role: ClientAreaRole;
  /**
   * PD4 — the Agency workspace role of this operator, as re-validated this
   * request by `resolveActiveSelfAccess` (it is the row that proves the person
   * is still an eligible Owner/Admin).
   *
   * It travels on the context so a canonical Agency projection can be asked
   * for this person's own view without the Client Area either hard-coding
   * `'owner'` or handing an Agency service a Client Area role name. It is
   * **never** serialized to the client: no Client Area projection includes it
   * (§21), and it grants nothing on its own — the Agency permission stack is
   * not reachable from this surface.
   */
  agencyRole: 'owner' | 'admin';
  /**
   * F2 (D-02, 2026-11-24) — Owner and Admin of the agency are the Owner of
   * their own Client Area (in the Agency, Admin = Owner minus deleting the
   * account, which does not exist in the self-context). Derived at runtime
   * from `agencyRole`; the role stored on `client_area_self_access` no longer
   * decides anything for Owner/Admin.
   */
  accountRole: 'client_owner';
  permissions: ReadonlySet<ClientAreaPermissionKey>;
  /**
   * CA15 — modules over the agency's own data (Agency operating mode), gated
   * by `CLIENT_AREA_SELF_MODULES_ENABLED` and the agency's own entitlements.
   */
  memberAccess?: ClientAreaMemberAccess;
  /**
   * Conversations stay company-bound (no invented company scope, PD3 §15/§34).
   * Approvals run over the agency's own scope when the self modules are on and
   * Social is contracted (D-24), never through a fake company.
   */
  modules: ClientAreaModules;
}

export function isAgencySelfContextId(value: unknown): boolean {
  return value === AGENCY_SELF_CONTEXT_ID;
}

export interface ClientAreaRequest extends Request {
  clientAreaIdentity?: ClientAreaIdentity;
  clientAreaContext?: ClientAreaContext;
  clientAreaSelfContext?: ClientAreaSelfContext;
  /** CA-AN1 — the exposed module the Bridge chose for this request. */
  clientAreaModule?: ClientAreaModuleKey;
}

/** Stable, machine-readable error codes of the Client Area surface. */
export const CLIENT_AREA_ERROR_CODES = {
  disabled: 'client_area_disabled',
  invalidCredentials: 'client_area_invalid_credentials',
  accountAmbiguous: 'client_area_account_ambiguous',
  sessionInvalid: 'client_area_session_invalid',
  companyNotFound: 'client_area_company_not_found',
  moduleUnavailable: 'client_area_module_unavailable',
  permissionDenied: 'client_area_permission_denied',
  roleInvalid: 'client_area_role_invalid',
  identityNotFound: 'client_area_identity_not_found',
  identityIsAgencyOperator: 'client_area_identity_is_agency_operator',
  membershipExists: 'client_area_membership_exists',
  membershipNotFound: 'client_area_membership_not_found',
  companyUnavailable: 'client_area_company_unavailable',
  grantorInvalid: 'client_area_grantor_invalid',
  // CA2
  rateLimited: 'client_area_rate_limited',
  invitationInvalid: 'client_area_invitation_invalid',
  invitationNotFound: 'client_area_invitation_not_found',
  contactIneligible: 'client_area_contact_ineligible',
  inviteeInvalid: 'client_area_invitee_invalid',
  inviteeUnavailable: 'client_area_invitee_unavailable',
  contactEmailUnavailable: 'client_area_contact_email_unavailable',
  identityContactMissing: 'client_area_identity_contact_missing',
  identityContactConflict: 'client_area_identity_contact_conflict',
  invitationPending: 'client_area_invitation_pending',
  invitationRequiresLogin: 'client_area_invitation_requires_login',
  invitationRequiresSignup: 'client_area_invitation_requires_signup',
  emailInvalid: 'client_area_email_invalid',
  passwordPolicy: 'client_area_password_policy',
  invalidProfile: 'client_area_invalid_profile',
  resetTokenInvalid: 'client_area_reset_token_invalid',
  // F4 (2026-11-24) — direct invitation by the Client Owner.
  ownerRequired: 'client_area_owner_required',
  // 2026-12-01 — access prepared by the agency with an initial password.
  credentialsUnavailable: 'client_area_credentials_unavailable',
  passwordChangeNotRequired: 'client_area_password_change_not_required',
  // PD3 — self-context. `selfContextNotFound` mirrors `companyNotFound`: one
  // generic answer for "not enabled", "no access", "revoked", "wrong tenant"
  // and "not an Agency operator", so nothing is enumerable.
  selfContextNotFound: 'client_area_self_context_not_found',
  selfAccessExists: 'client_area_self_access_exists',
  selfAccessNotFound: 'client_area_self_access_not_found',
  selfIdentityNotOperator: 'client_area_self_identity_not_agency_operator',
  selfIdentityIneligible: 'client_area_self_identity_ineligible',
} as const;

export function normalizeClientAreaEmail(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

export function isClientAreaRole(value: unknown): value is ClientAreaRole {
  return (
    typeof value === 'string' &&
    (CLIENT_AREA_ROLES as readonly string[]).includes(value)
  );
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

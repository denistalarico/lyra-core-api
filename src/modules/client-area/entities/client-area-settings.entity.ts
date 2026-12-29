import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';
import type {
  ClientAreaAnalyticsProduct,
  ClientAreaRole,
  ClientAreaModuleSettings,
} from '../client-area.types';

/** Agency-level configuration.  It intentionally holds only Client Area
 * overrides; Agency identity continues to live in workspace_company_settings. */
@Entity('client_area_settings')
@Unique('UQ_client_area_settings_tenant_workspace', ['tenantId', 'workspaceId'])
export class ClientAreaSettingsEntity {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ name: 'public_slug', type: 'varchar', length: 48 })
  publicSlug!: string;
  @Column({
    name: 'domain_verification_token',
    type: 'varchar',
    length: 64,
    nullable: true,
  })
  domainVerificationToken!: string | null;
  @Column({ name: 'domain_verified_at', type: 'timestamptz', nullable: true })
  domainVerifiedAt!: Date | null;
  /** First successful HTTPS probe of the verified domain; null until the edge serves it. */
  @Column({ name: 'domain_tls_active_at', type: 'timestamptz', nullable: true })
  domainTlsActiveAt!: Date | null;
  @Column({ name: 'tenant_id', type: 'uuid' }) tenantId!: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId!: string;
  @Column({ type: 'boolean', default: false }) enabled!: boolean;
  @Column({
    name: 'branding_mode',
    type: 'varchar',
    length: 16,
    default: 'agency',
  })
  brandingMode!: 'agency' | 'custom';
  @Column({
    name: 'display_name',
    type: 'varchar',
    length: 120,
    nullable: true,
  })
  displayName!: string | null;
  @Column({ name: 'logo_light_url', type: 'text', nullable: true })
  logoLightUrl!: string | null;
  @Column({ name: 'logo_dark_url', type: 'text', nullable: true })
  logoDarkUrl!: string | null;
  @Column({ name: 'mark_light_url', type: 'text', nullable: true })
  markLightUrl!: string | null;
  @Column({ name: 'mark_dark_url', type: 'text', nullable: true })
  markDarkUrl!: string | null;
  @Column({ name: 'favicon_url', type: 'text', nullable: true }) faviconUrl!:
    | string
    | null;
  @Column({ name: 'primary_color', type: 'varchar', length: 7, nullable: true })
  primaryColor!: string | null;
  @Column({
    name: 'secondary_color',
    type: 'varchar',
    length: 7,
    nullable: true,
  })
  secondaryColor!: string | null;
  @Column({
    name: 'login_layout',
    type: 'varchar',
    length: 16,
    default: 'centered',
  })
  loginLayout!: 'centered' | 'split';
  @Column({
    name: 'login_heading',
    type: 'varchar',
    length: 160,
    nullable: true,
  })
  loginHeading!: string | null;
  @Column({
    name: 'login_supporting_text',
    type: 'varchar',
    length: 500,
    nullable: true,
  })
  loginSupportingText!: string | null;
  @Column({
    name: 'login_background_color',
    type: 'varchar',
    length: 7,
    nullable: true,
  })
  loginBackgroundColor!: string | null;
  @Column({ name: 'login_image_url', type: 'text', nullable: true })
  loginImageUrl!: string | null;
  @Column({
    name: 'default_role',
    type: 'varchar',
    length: 24,
    default: 'client_viewer',
  })
  defaultRole!: ClientAreaRole;
  @Column({
    name: 'approvals_default_enabled',
    type: 'boolean',
    default: false,
  })
  approvalsDefaultEnabled!: boolean;
  /** CCOM1 — default for a company's `conversations_enabled`, same as above. */
  @Column({
    name: 'conversations_default_enabled',
    type: 'boolean',
    default: false,
  })
  conversationsDefaultEnabled!: boolean;
  /**
   * F6 (D15) — shows every agency person to the client as "Equipe [Agência]".
   * Applied when conversations are read, so it covers the history too.
   */
  @Column({ name: 'anonymize_team', type: 'boolean', default: false })
  anonymizeTeam!: boolean;
  /**
   * PD3 — the agency consumes its own Client Area as a second surface. A
   * separate switch from `enabled` so the agency can run the Client Area for
   * its clients without opening a self-context, and so turning the
   * self-context off revokes only the self sessions.
   */
  @Column({ name: 'self_enabled', type: 'boolean', default: false })
  selfEnabled!: boolean;
  @Column({
    name: 'domain_mode',
    type: 'varchar',
    length: 16,
    default: 'default',
  })
  domainMode!: 'default' | 'custom';
  @Column({
    name: 'custom_domain',
    type: 'varchar',
    length: 253,
    nullable: true,
  })
  customDomain!: string | null;
  @Column({
    name: 'domain_verification_status',
    type: 'varchar',
    length: 24,
    default: 'not_configured',
  })
  domainVerificationStatus!:
    | 'not_configured'
    | 'pending'
    | 'verified'
    | 'failed';
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}

@Entity('client_area_company_settings')
@Unique('UQ_client_area_company_settings_company', ['companyContextId'])
@Index('IDX_client_area_company_settings_scope', [
  'tenantId',
  'workspaceId',
  'agencyClientId',
])
export class ClientAreaCompanySettingsEntity {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ name: 'tenant_id', type: 'uuid' }) tenantId!: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId!: string;
  @Column({ name: 'agency_client_id', type: 'uuid' }) agencyClientId!: string;
  @Column({ name: 'company_context_id', type: 'uuid' })
  companyContextId!: string;
  @Column({ type: 'boolean', default: false }) enabled!: boolean;
  @Column({ name: 'approvals_enabled', type: 'boolean', default: false })
  approvalsEnabled!: boolean;
  /**
   * CCOM1 §19 — the per-company switch for conversations, in the same shape as
   * `approvals_enabled` rather than a parallel settings table. Defaults to
   * false: a channel to the outside is opt-in per company.
   */
  @Column({ name: 'conversations_enabled', type: 'boolean', default: false })
  conversationsEnabled!: boolean;
  @Column({
    name: 'default_role',
    type: 'varchar',
    length: 24,
    default: 'client_viewer',
  })
  defaultRole!: ClientAreaRole;
  @Column({
    name: 'module_settings',
    type: 'jsonb',
    default: () => "'{}'::jsonb",
  })
  moduleSettings!: ClientAreaModuleSettings;
  @Column({ name: 'allow_ai_cost_actions', type: 'boolean', default: false })
  allowAiCostActions!: boolean;
  /** F8 (D17) — AI analyses the company may consume per month; 0 = none. */
  @Column({ name: 'ai_analyses_per_month', type: 'int', default: 0 })
  aiAnalysesPerMonth!: number;
  @Column({
    name: 'allow_media_spend_actions',
    type: 'boolean',
    default: false,
  })
  allowMediaSpendActions!: boolean;
  /**
   * CA-AN1 (D-AN-9) — which product's Visão Geral comes first in the Client
   * Area's unified Visão Geral. Order only: each Visão Geral is still edited
   * on its product page.
   */
  @Column({
    name: 'analytics_overview_first',
    type: 'varchar',
    length: 16,
    default: 'leadflow',
  })
  analyticsOverviewFirst!: ClientAreaAnalyticsProduct;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}

/** Audit only: preview never changes the simulated membership or client actor. */
@Entity('client_area_preview_events')
@Index('IDX_client_area_preview_events_scope', [
  'tenantId',
  'companyContextId',
  'createdAt',
])
export class ClientAreaPreviewEventEntity {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ name: 'tenant_id', type: 'uuid' }) tenantId!: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId!: string;
  @Column({ name: 'agency_client_id', type: 'uuid' }) agencyClientId!: string;
  @Column({ name: 'company_context_id', type: 'uuid' })
  companyContextId!: string;
  @Column({ name: 'agency_actor_user_id', type: 'uuid' })
  agencyActorUserId!: string;
  @Column({ name: 'target_membership_id', type: 'uuid' })
  targetMembershipId!: string;
  @Column({ type: 'varchar', length: 24 }) action!:
    | 'preview_started'
    | 'preview_ended';
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}

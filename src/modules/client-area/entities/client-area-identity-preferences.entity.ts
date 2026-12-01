import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity('client_area_identity_preferences')
export class ClientAreaIdentityPreferencesEntity {
  @PrimaryColumn({ name: 'tenant_id', type: 'uuid' }) tenantId!: string;
  @PrimaryColumn({ name: 'user_id', type: 'uuid' }) userId!: string;
  @Column({ type: 'varchar', length: 8, default: 'system' }) theme!:
    | 'light'
    | 'dark'
    | 'system';
  @Column({ type: 'varchar', length: 10, default: 'pt-BR' }) locale!:
    | 'pt-BR'
    | 'en'
    | 'es';
  @Column({ name: 'sidebar_collapsed', type: 'boolean', default: false })
  sidebarCollapsed!: boolean;
  /** Login created by the agency with an initial password (not by invitation). */
  @Column({ name: 'provisioned_at', type: 'timestamptz', nullable: true })
  provisionedAt!: Date | null;
  @Column({ name: 'provisioned_by_user_id', type: 'uuid', nullable: true })
  provisionedByUserId!: string | null;
  /** Last time the agency emailed the login with a temporary password. */
  @Column({ name: 'credentials_sent_at', type: 'timestamptz', nullable: true })
  credentialsSentAt!: Date | null;
  /** The emailed temporary password is still in force: replace it on login. */
  @Column({ name: 'password_change_required', type: 'boolean', default: false })
  passwordChangeRequired!: boolean;
  /** Paces the weekly "enable 2FA" notification. */
  @Column({
    name: 'two_factor_reminded_at',
    type: 'timestamptz',
    nullable: true,
  })
  twoFactorRemindedAt!: Date | null;
}

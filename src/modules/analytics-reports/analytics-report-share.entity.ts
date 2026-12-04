import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

export type AnalyticsReportProduct = 'social' | 'leadflow';

/**
 * AR-2 — the public link of one emitted report (D-AR-9).
 *
 * The token is never stored: `token_hash` is its `sha256` hex. Revoking keeps
 * the row (`revoked_at`), so the history of who shared what survives.
 */
@Entity('analytics_report_shares')
@Index('IDX_analytics_report_shares_report', ['product', 'reportId'])
export class AnalyticsReportShareEntity {
  @PrimaryGeneratedColumn('uuid') id!: string;

  @Column({ name: 'tenant_id', type: 'uuid' }) tenantId!: string;

  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId!: string;

  @Column({ name: 'agency_client_id', type: 'uuid', nullable: true })
  agencyClientId!: string | null;

  @Column({ name: 'company_context_id', type: 'uuid', nullable: true })
  companyContextId!: string | null;

  @Column({ type: 'varchar', length: 16 }) product!: AnalyticsReportProduct;

  @Column({ name: 'report_id', type: 'uuid' }) reportId!: string;

  @Column({ name: 'token_hash', type: 'char', length: 64, unique: true })
  tokenHash!: string;

  /** The client's name when the link was made (the public page has no context). */
  @Column({
    name: 'company_name',
    type: 'varchar',
    length: 160,
    nullable: true,
  })
  companyName!: string | null;

  @Column({ name: 'created_by_id', type: 'uuid', nullable: true })
  createdById!: string | null;

  /** Set when a Client Area user made the link; they see and revoke only theirs. */
  @Column({ name: 'client_area_user_id', type: 'uuid', nullable: true })
  clientAreaUserId!: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @Column({ name: 'revoked_at', type: 'timestamptz', nullable: true })
  revokedAt!: Date | null;

  /** Always null in v1 (D-AR-9); `resolve` already honours it. */
  @Column({ name: 'expires_at', type: 'timestamptz', nullable: true })
  expiresAt!: Date | null;

  @Column({ name: 'last_accessed_at', type: 'timestamptz', nullable: true })
  lastAccessedAt!: Date | null;

  @Column({ name: 'access_count', type: 'int', default: 0 })
  accessCount!: number;
}

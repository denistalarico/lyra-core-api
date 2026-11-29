import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

// PRIV-01: the unique key stays (purpose, version, locale) on purpose —
// migrations re-run by specs rely on it for ON CONFLICT. Adding a second
// jurisdiction for the same version/locale requires widening it to include
// `jurisdiction` first (PRIV-03/04, see docs/legal/privacy-decisions.md).
@Index(
  'UQ_lf_telemetry_notice_purpose_version_locale',
  ['purposeKey', 'version', 'locale'],
  { unique: true },
)
@Entity('leadflow_telemetry_consent_notices')
export class LeadFlowTelemetryConsentNoticeEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'purpose_key', type: 'varchar', length: 80 })
  purposeKey!: string;

  @Column({ type: 'integer' })
  version!: number;

  @Column({ type: 'varchar', length: 16, default: 'pt-BR' })
  locale!: string;

  /**
   * PRIV-01 §9 — legal jurisdiction of the text (ISO 3166-1 alpha-2). Chosen
   * from the company's country, never from the browser or the locale. Every
   * existing row is `BR` (initial market).
   */
  @Column({ type: 'varchar', length: 8, default: 'BR' })
  jurisdiction!: string;

  @Column({ type: 'varchar', length: 180 })
  title!: string;

  @Column({ type: 'text' })
  body!: string;

  @Column({ name: 'content_hash', type: 'char', length: 64 })
  contentHash!: string;

  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  categories!: string[];

  @Column({ name: 'retention_days', type: 'integer' })
  retentionDays!: number;

  @Column({ name: 'k_anonymity_threshold', type: 'integer', default: 5 })
  kAnonymityThreshold!: number;

  @Column({
    name: 'legal_review_status',
    type: 'varchar',
    length: 32,
    default: 'pending',
  })
  legalReviewStatus!: 'pending' | 'provisional' | 'approved' | 'rejected';

  @Column({ type: 'varchar', length: 24, default: 'active' })
  status!: 'active' | 'retired';

  @Column({ name: 'effective_at', type: 'timestamptz' })
  effectiveAt!: Date;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}

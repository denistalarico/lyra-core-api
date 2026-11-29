import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { LeadFlowSettingsContextType } from '../../leadflow-settings/enums/leadflow-settings-context-type.enum';

/**
 * PRIV-02: one link per canonical company scope (`CompanyAwareScope`), the
 * same grain as the privacy decision. Unique per company and per own context
 * (partial indexes in migration 1806100000000); a managed-client row without a
 * company is refused by a CHECK constraint.
 *
 * Restricted table: it is the only place that can re-link a pseudonym to a
 * company. Read only by the privacy core (collection, retention, erasure) and
 * by the benchmark to count distinct control groups inside SQL — never
 * serialized in an API response.
 */
@Index('IDX_lf_telemetry_identity_company_scope', [
  'tenantId',
  'workspaceId',
  'contextType',
  'agencyClientId',
  'companyContextId',
])
@Index('UQ_lf_telemetry_identity_pseudonym', ['scopePseudonym'], {
  unique: true,
})
@Entity('leadflow_telemetry_identity_links')
export class LeadFlowTelemetryIdentityLinkEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string;

  @Column({ name: 'workspace_id', type: 'uuid' })
  workspaceId!: string;

  @Column({ name: 'context_type', type: 'varchar', length: 30 })
  contextType!: LeadFlowSettingsContextType;

  @Column({ name: 'agency_client_id', type: 'uuid', nullable: true })
  agencyClientId!: string | null;

  @Column({ name: 'company_context_id', type: 'uuid', nullable: true })
  companyContextId!: string | null;

  @Column({ name: 'scope_pseudonym', type: 'uuid' })
  scopePseudonym!: string;

  @Column({ name: 'last_collected_at', type: 'timestamptz', nullable: true })
  lastCollectedAt!: Date | null;

  @Column({ name: 'opted_out_at', type: 'timestamptz', nullable: true })
  optedOutAt!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}

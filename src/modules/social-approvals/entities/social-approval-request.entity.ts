import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import type { ReviewedContent } from '../client-content';

export const SOCIAL_APPROVAL_STATUSES = [
  'draft',
  'awaiting_internal_review',
  'awaiting_client',
  'changes_requested',
  'approved',
  'cancelled',
  'superseded',
] as const;
export type SocialApprovalStatus = (typeof SOCIAL_APPROVAL_STATUSES)[number];
export type SocialApprovalStage = 'internal' | 'client';
export type SocialApprovalChangesKind = 'revise' | 'reject';
export type SocialApprovalResolution =
  | 'internal_final'
  | 'client_approved'
  | 'agency_override';

@Entity('social_approval_requests')
@Index('IDX_social_approval_requests_scope_created', [
  'tenantId',
  'workspaceId',
  'agencyClientId',
  'companyContextId',
  'createdAt',
])
/**
 * Company scope (both ids) or, since the CS5 Closeout, the tenant's own scope
 * (both NULL). Legacy `(client, null)` stays impossible.
 */
@Check(
  'CK_social_approval_requests_scope',
  '("agency_client_id" IS NULL AND "company_context_id" IS NULL) OR ("agency_client_id" IS NOT NULL AND "company_context_id" IS NOT NULL)',
)
/** Own scope has no client stage (see `approval-stage.policy.ts`). */
@Check(
  'CK_social_approval_requests_own_internal',
  `"agency_client_id" IS NOT NULL OR ("current_stage" = 'internal' AND "status" <> 'awaiting_client' AND "sent_to_client_at" IS NULL)`,
)
@Check(
  'CK_social_approval_requests_status',
  `"status" IN (${SOCIAL_APPROVAL_STATUSES.map((item) => `'${item}'`).join(', ')})`,
)
@Check(
  'CK_social_approval_requests_stage',
  "\"current_stage\" IN ('internal', 'client')",
)
export class SocialApprovalRequestEntity {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ name: 'tenant_id', type: 'uuid' }) tenantId!: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId!: string;
  /** Null together with `companyContextId` for the tenant's own scope. */
  @Column({ name: 'agency_client_id', type: 'uuid', nullable: true })
  agencyClientId!: string | null;
  /** AgencyClientCompanyContext.id, never a body-authoritative input. */
  @Column({ name: 'company_context_id', type: 'uuid', nullable: true })
  companyContextId!: string | null;
  @Column({ name: 'subject_type', type: 'varchar', length: 80 })
  subjectType!: string;
  @Column({ name: 'subject_id', type: 'uuid' }) subjectId!: string;
  @Column({ name: 'subject_revision_id', type: 'uuid' })
  subjectRevisionId!: string;
  @Column({ name: 'source_module', type: 'varchar', length: 80 })
  sourceModule!: string;
  @Column({ name: 'display_type', type: 'varchar', length: 80 })
  displayType!: string;
  @Column({ type: 'varchar', length: 255 }) title!: string;
  @Column({ name: 'subject_version_label', type: 'varchar', length: 80 })
  subjectVersionLabel!: string;
  @Column({ type: 'varchar', length: 32, default: 'draft' })
  status!: SocialApprovalStatus;
  @Column({
    name: 'current_stage',
    type: 'varchar',
    length: 16,
    default: 'internal',
  })
  currentStage!: SocialApprovalStage;
  /** Only meaningful while `status` is `changes_requested`. */
  @Column({ name: 'changes_kind', type: 'varchar', length: 16, nullable: true })
  changesKind!: SocialApprovalChangesKind | null;
  @Column({ name: 'requested_by_user_id', type: 'uuid' })
  requestedByUserId!: string;
  @Column({ name: 'requested_at', type: 'timestamptz' }) requestedAt!: Date;
  @Column({ name: 'sent_to_client_at', type: 'timestamptz', nullable: true })
  sentToClientAt!: Date | null;
  /** Kept separate from status; AP2/Client Area owns recording it. */
  @Column({
    name: 'client_first_viewed_at',
    type: 'timestamptz',
    nullable: true,
  })
  clientFirstViewedAt!: Date | null;
  @Column({
    name: 'client_last_viewed_at',
    type: 'timestamptz',
    nullable: true,
  })
  clientLastViewedAt!: Date | null;
  /** Agency review is deliberately separate from a Client Area view. */
  @Column({ name: 'internal_first_viewed_at', type: 'timestamptz', nullable: true })
  internalFirstViewedAt!: Date | null;
  @Column({ name: 'internal_last_viewed_at', type: 'timestamptz', nullable: true })
  internalLastViewedAt!: Date | null;
  @Column({ name: 'internal_viewed_by_user_id', type: 'uuid', nullable: true })
  internalViewedByUserId!: string | null;
  @Column({ name: 'client_viewed_by_user_id', type: 'uuid', nullable: true })
  clientViewedByUserId!: string | null;
  @Column({ name: 'approved_at', type: 'timestamptz', nullable: true })
  approvedAt!: Date | null;
  @Column({ name: 'cancelled_at', type: 'timestamptz', nullable: true })
  cancelledAt!: Date | null;
  @Column({ name: 'superseded_at', type: 'timestamptz', nullable: true })
  supersededAt!: Date | null;
  /** AR1: nullable only for rows the backfill has not reached. */
  @Column({ name: 'step_id', type: 'uuid', nullable: true })
  stepId!: string | null;
  /** D-19: one card and one notification per batch. */
  @Column({ name: 'batch_id', type: 'uuid', nullable: true })
  batchId!: string | null;
  /** How `approved` was reached; `status` stays the same (D-12, D-15). */
  @Column({ type: 'varchar', length: 24, nullable: true })
  resolution!: SocialApprovalResolution | null;
  /**
   * D-03: membership ids fixed when the round is sent under "Todos". NULL
   * means "Primeira decisão vale".
   */
  @Column({ name: 'required_client_approver_ids', type: 'jsonb', nullable: true })
  requiredClientApproverIds!: string[] | null;
  /** F5: the content as it was sent; only this can be published by a Member. */
  @Column({ name: 'reviewed_content', type: 'jsonb', nullable: true })
  reviewedContent?: ReviewedContent | null;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}

// PRIV-01 — the one read/write path over the existing privacy tables
// (`leadflow_telemetry_consent_notices`, `leadflow_telemetry_consents`).
// No parallel tables. Repositories are passed in so both the Agency telemetry
// service and the Client Area consent service — and their transactions — use
// exactly the same queries.

import { LessThanOrEqual, type EntityManager, type Repository } from 'typeorm';
import { LeadFlowTelemetryConsentEntity } from '../../leadflow-privacy/entities/leadflow-telemetry-consent.entity';
import { LeadFlowTelemetryConsentNoticeEntity } from '../../leadflow-privacy/entities/leadflow-telemetry-consent-notice.entity';
import type { PrivacyActorCapacity } from './privacy-authority';
import type { PlannedPrivacyDecision } from './privacy-decision';
import {
  DEFAULT_PRIVACY_JURISDICTION,
  DEFAULT_PRIVACY_LOCALE,
} from './privacy-purposes';
import {
  privacyContextType,
  privacyDecisionWhere,
  type PrivacyCompanyScope,
} from './privacy-scope';

/**
 * The notice in force: active, already effective, initial market/locale,
 * highest version. Same rule for every surface (the Agency path used to skip
 * `effective_at`).
 */
export function findCurrentPrivacyNotice(
  notices: Repository<LeadFlowTelemetryConsentNoticeEntity>,
  purposeKey: string,
  now: Date = new Date(),
): Promise<LeadFlowTelemetryConsentNoticeEntity | null> {
  return notices.findOne({
    where: {
      purposeKey,
      status: 'active',
      locale: DEFAULT_PRIVACY_LOCALE,
      jurisdiction: DEFAULT_PRIVACY_JURISDICTION,
      effectiveAt: LessThanOrEqual(now),
    },
    order: { version: 'DESC', effectiveAt: 'DESC' },
  });
}

/** Full decision history of one purpose for one company, newest first. */
export function loadPrivacyHistory(
  consents: Repository<LeadFlowTelemetryConsentEntity>,
  scope: PrivacyCompanyScope,
  purposeKey: string,
): Promise<LeadFlowTelemetryConsentEntity[]> {
  return consents.find({
    where: { ...privacyDecisionWhere(scope), purposeKey },
    order: { occurredAt: 'DESC', createdAt: 'DESC', id: 'DESC' },
  });
}

/** Every purpose's history for one company, newest first, paginated. */
export function listPrivacyHistory(
  consents: Repository<LeadFlowTelemetryConsentEntity>,
  scope: PrivacyCompanyScope,
  page: number,
  limit: number,
): Promise<[LeadFlowTelemetryConsentEntity[], number]> {
  return consents.findAndCount({
    where: privacyDecisionWhere(scope),
    order: { occurredAt: 'DESC', createdAt: 'DESC', id: 'DESC' },
    skip: (page - 1) * limit,
    take: limit,
  });
}

/**
 * Serialises decisions of one company inside the caller's transaction, so two
 * concurrent requests cannot both read "not accepted" and both append.
 */
export async function lockPrivacyScope(
  manager: Pick<EntityManager, 'query'>,
  scope: PrivacyCompanyScope,
): Promise<void> {
  await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
    `privacy_decision:${scope.tenantId}:${scope.workspaceId}:${
      scope.agencyClientId ?? 'own'
    }:${scope.companyContextId ?? 'own'}`,
  ]);
}

export type PrivacyDecisionActor = {
  userId: string | null;
  surface: 'agency' | 'client_area' | 'system';
  capacity: PrivacyActorCapacity | null;
};

/** Appends one row. Never updates — the table is append-only (trigger). */
export async function appendPrivacyDecision(
  consents: Repository<LeadFlowTelemetryConsentEntity>,
  scope: PrivacyCompanyScope,
  actor: PrivacyDecisionActor,
  purposeKey: string,
  decision:
    | Extract<PlannedPrivacyDecision, { kind: 'record' }>
    | {
        status: 'erased';
        reasonCode: string | null;
        noticeId: string | null;
        noticeVersion: number | null;
        noticeContentHash: string | null;
      },
  occurredAt: Date = new Date(),
): Promise<LeadFlowTelemetryConsentEntity> {
  return consents.save(
    consents.create({
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      contextType: privacyContextType(scope),
      agencyClientId: scope.agencyClientId,
      companyContextId: scope.companyContextId,
      purposeKey,
      status: decision.status,
      reasonCode: decision.reasonCode,
      noticeId: decision.noticeId,
      noticeVersion: decision.noticeVersion,
      noticeContentHash: decision.noticeContentHash,
      actorUserId: actor.userId,
      actorSurface: actor.surface,
      actorCapacity: actor.capacity,
      occurredAt,
    }),
  );
}

/**
 * Public shape of one history row — identical on every surface. PRIV-03
 * minimisation: the responsible person is shown by display name; the user id,
 * the notice id and the content hash stay on the server (the version
 * identifies the document the decision referred to).
 */
export function toPrivacyHistoryEvent(
  row: LeadFlowTelemetryConsentEntity,
  actorNames: Record<string, string> = {},
) {
  return {
    id: row.id,
    purposeKey: row.purposeKey,
    status: row.status,
    reasonCode: row.reasonCode,
    actorSurface: row.actorSurface,
    actorCapacity: row.actorCapacity ?? null,
    actorName: row.actorUserId ? (actorNames[row.actorUserId] ?? null) : null,
    noticeVersion: row.noticeVersion,
    occurredAt: row.occurredAt.toISOString(),
  };
}

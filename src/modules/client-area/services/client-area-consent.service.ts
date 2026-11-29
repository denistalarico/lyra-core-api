import { ConflictException, HttpException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { LeadFlowProductTelemetryDailyEntity } from '../../leadflow-privacy/entities/leadflow-product-telemetry-daily.entity';
import { LeadFlowTelemetryConsentEntity } from '../../leadflow-privacy/entities/leadflow-telemetry-consent.entity';
import { LeadFlowTelemetryConsentNoticeEntity } from '../../leadflow-privacy/entities/leadflow-telemetry-consent-notice.entity';
import { LeadFlowTelemetryIdentityLinkEntity } from '../../leadflow-privacy/entities/leadflow-telemetry-identity-link.entity';
import { LeadFlowSettingsContextType } from '../../leadflow-settings/enums/leadflow-settings-context-type.enum';
import {
  ALL_PRIVACY_PURPOSE_KEYS,
  appendPrivacyDecision,
  buildPrivacyOverview,
  buildPurposeView,
  ERASABLE_CONTRIBUTION_PURPOSES,
  findCurrentPrivacyNotice,
  getPrivacyPurpose,
  listPrivacyHistory,
  loadPrivacyHistory,
  lockPrivacyScope,
  planPrivacyDecision,
  PLATFORM_ESSENTIAL_PURPOSE,
  privacyDecisionError,
  privacyErrorCode,
  resolvePrivacyAuthority,
  toPrivacyHistoryEvent,
  type PrivacyAuthority,
  type PrivacyCompanyScope,
  type PrivacyPurposeView,
} from '../../platform-privacy/privacy-core';
import { ClientAreaMembershipEntity } from '../entities/client-area-membership.entity';
import type {
  ClientAreaContext,
  ClientAreaConsentState,
} from '../client-area.types';
import { AuditChangeService, recordChange } from './audit-change.service';
import { toCompanyAwareScope } from '../client-area-scope';

/**
 * PRIV-01: the Client Area no longer owns an essential purpose of its own.
 * It reads and writes the canonical `platform_essential_processing` — the
 * same rows the Agency reads for this company. The pre-PRIV-01
 * `client_area_essential_processing` acceptances stay as legacy history and
 * are never promoted.
 */
export const CLIENT_AREA_ESSENTIAL_PURPOSE = PLATFORM_ESSENTIAL_PURPOSE;
/** Every key the decision endpoint validates syntactically (legacy included, for withdrawal). */
export const CLIENT_AREA_CONSENT_PURPOSES = ALL_PRIVACY_PURPOSE_KEYS;

type ConsentScope = {
  tenantId: string;
  workspaceId: string;
  agencyClientId: string;
  companyContextId: string;
};
export type ClientAreaConsentDecision = {
  purposeKey: string;
  decision: 'accept' | 'decline' | 'revoke';
  noticeId?: string | null;
  contentHash?: string | null;
};

/** Legacy machine-readable codes the Client Area frontend already handles. */
const LEGACY_CLIENT_AREA_CODES: Partial<Record<string, string>> = {
  privacy_notice_changed: 'client_area_consent_notice_changed',
  privacy_notice_unavailable: 'client_area_consent_notice_changed',
  privacy_notice_not_legally_eligible:
    'client_area_consent_legal_review_pending',
};

function rethrowWithLegacyCode(error: unknown): never {
  const code = privacyErrorCode(error);
  const legacy = code ? LEGACY_CLIENT_AREA_CODES[code] : undefined;
  if (legacy && error instanceof HttpException) {
    const body = error.getResponse() as Record<string, unknown>;
    throw new ConflictException({ ...body, code: legacy, privacyCode: code });
  }
  throw error;
}

@Injectable()
export class ClientAreaConsentService {
  constructor(
    @InjectDataSource('agency') private readonly db: DataSource,
    private readonly audit: AuditChangeService,
  ) {}

  private notices(manager = this.db.manager) {
    return manager.getRepository(LeadFlowTelemetryConsentNoticeEntity);
  }
  private consents(manager = this.db.manager) {
    return manager.getRepository(LeadFlowTelemetryConsentEntity);
  }
  private authority(context: Pick<ClientAreaContext, 'userId' | 'role'>) {
    return resolvePrivacyAuthority({
      surface: 'client_area',
      userId: context.userId,
      clientRole: context.role,
    });
  }

  async currentNotice(
    purposeKey: string,
    manager = this.db.manager,
    now = new Date(),
  ) {
    return findCurrentPrivacyNotice(this.notices(manager), purposeKey, now);
  }

  /**
   * The essential gate the Client Area keeps enforcing on its product modules
   * (unchanged behaviour), now computed from the canonical essential purpose
   * with the shared legal-eligibility rule.
   */
  async state(
    scope: ConsentScope,
    ownerDecides = false,
    manager = this.db.manager,
  ): Promise<ClientAreaConsentState> {
    const view = await buildPurposeView({
      notices: this.notices(manager),
      consents: this.consents(manager),
      scope,
      purpose: getPrivacyPurpose(CLIENT_AREA_ESSENTIAL_PURPOSE)!,
      // The gate is read-only: authority does not influence it.
      authority: resolvePrivacyAuthority({
        surface: 'client_area',
        userId: '',
        clientRole: '',
      }),
      actorSurface: 'client_area',
    });
    return {
      status:
        !view.notice || !view.notice.acceptanceEligible
          ? 'notice_unavailable'
          : view.state === 'accepted'
            ? 'accepted'
            : 'required',
      noticeVersion: view.notice?.version ?? null,
      ownerDecides,
    };
  }

  async get(context: ClientAreaContext) {
    const scope = toCompanyAwareScope(context);
    const privacy = await buildPrivacyOverview({
      notices: this.notices(),
      consents: this.consents(),
      scope,
      authority: this.authority(context),
      actorSurface: 'client_area',
    });
    const toLegacyPurpose = (view: PrivacyPurposeView) => ({
      purposeKey: view.purposeKey,
      essential: view.kind === 'essential',
      notice: view.notice
        ? {
            id: view.notice.id,
            version: view.notice.version,
            title: view.notice.title,
            body: view.notice.body,
            contentHash: view.notice.contentHash,
            legalReviewStatus: view.notice.legalReviewStatus,
          }
        : null,
      status: view.lastDecision?.status ?? 'not_configured',
      state: view.state,
      noticeVersion: view.lastDecision?.noticeVersion ?? null,
      allowedOperations: view.allowedOperations,
    });
    return {
      consent: await this.state(scope, context.role === 'client_owner'),
      // Backward-compatible list: decidable canonical purposes (an unavailable
      // purpose such as model learning is not offered) + legacy history.
      purposes: [
        ...privacy.purposes.filter((purpose) => purpose.available),
        ...privacy.legacyPurposes,
      ].map(toLegacyPurpose),
      privacy,
    };
  }

  async history(context: ClientAreaContext, page: number, limit: number) {
    const [rows, total] = await listPrivacyHistory(
      this.consents(),
      toCompanyAwareScope(context),
      page,
      limit,
    );
    return { events: rows.map(toPrivacyHistoryEvent), total, page, limit };
  }

  async decide(context: ClientAreaContext, input: ClientAreaConsentDecision) {
    const authority = this.authority(context);
    const purpose = getPrivacyPurpose(input.purposeKey);
    if (!purpose) throw privacyDecisionError('privacy_purpose_unknown');
    if (!authority.operations[input.decision])
      throw privacyDecisionError('privacy_operation_forbidden');
    const scope = toCompanyAwareScope(context);
    const change = await this.db
      .transaction(async (manager) => {
        await this.lockAndRecheckOwner(manager, context, scope);
        const [notice, history] = await Promise.all([
          this.currentNotice(input.purposeKey, manager),
          loadPrivacyHistory(this.consents(manager), scope, input.purposeKey),
        ]);
        const plan = planPrivacyDecision({
          request: {
            purposeKey: input.purposeKey,
            operation: input.decision,
            noticeId: input.noticeId ?? null,
            contentHash: input.contentHash ?? null,
          },
          purpose,
          authority,
          actorSurface: 'client_area',
          history,
          currentNotice: notice,
        });
        if (plan.kind === 'noop') return null;
        await appendPrivacyDecision(
          this.consents(manager),
          scope,
          this.actor(context, authority),
          input.purposeKey,
          plan,
        );
        if (ERASABLE_CONTRIBUTION_PURPOSES.includes(input.purposeKey))
          await this.mirrorCollectionLock(
            manager,
            scope,
            plan.status === 'opted_out',
          );
        return recordChange(
          {
            status: history[0]?.status ?? null,
            noticeVersion: history[0]?.noticeVersion ?? null,
          },
          { status: plan.status, noticeVersion: plan.noticeVersion },
          ['status', 'noticeVersion'],
        );
      })
      .catch(rethrowWithLegacyCode);
    if (change)
      await this.audit.record({
        ...scope,
        actorSurface: 'client_area',
        actorUserId: context.userId,
        moduleKey: 'settings',
        entityType: 'consent',
        action: 'state_change',
        ...change,
      });
    return this.get(context);
  }

  /**
   * PRIV-D07 — the company Owner erases its previous contributions. Same
   * synchronous mechanism as the Agency route: facts are deleted in this
   * transaction, so `erased` is a completed erasure, not a request.
   */
  async requestErasure(
    context: ClientAreaContext,
    input: { purposeKey: string; reasonCode: string },
  ) {
    const authority = this.authority(context);
    if (!authority.operations.request_erasure)
      throw privacyDecisionError('privacy_operation_forbidden');
    if (!ERASABLE_CONTRIBUTION_PURPOSES.includes(input.purposeKey))
      throw privacyDecisionError('privacy_operation_not_applicable');
    const scope = toCompanyAwareScope(context);
    const deletedFacts = await this.db.transaction(async (manager) => {
      await this.lockAndRecheckOwner(manager, context, scope);
      const [current] = await loadPrivacyHistory(
        this.consents(manager),
        scope,
        input.purposeKey,
      );
      const identities = manager.getRepository(
        LeadFlowTelemetryIdentityLinkEntity,
      );
      const identity = await identities.findOne({
        where: this.identityWhere(scope),
        lock: { mode: 'pessimistic_write' },
      });
      let deleted = 0;
      if (identity) {
        const result = await manager.delete(
          LeadFlowProductTelemetryDailyEntity,
          { scopePseudonym: identity.scopePseudonym },
        );
        deleted = result.affected ?? 0;
        await identities.remove(identity);
      }
      await appendPrivacyDecision(
        this.consents(manager),
        scope,
        this.actor(context, authority),
        input.purposeKey,
        {
          status: 'erased',
          reasonCode: input.reasonCode,
          noticeId: current?.noticeId ?? null,
          noticeVersion: current?.noticeVersion ?? null,
          noticeContentHash: current?.noticeContentHash ?? null,
        },
      );
      return deleted;
    });
    await this.audit.record({
      ...scope,
      actorSurface: 'client_area',
      actorUserId: context.userId,
      moduleKey: 'settings',
      entityType: 'consent',
      action: 'state_change',
      ...recordChange(
        { status: null, deletedFacts: null },
        { status: 'erased', deletedFacts },
        ['status', 'deletedFacts'],
      ),
    });
    return this.get(context);
  }

  private actor(context: ClientAreaContext, authority: PrivacyAuthority) {
    return {
      userId: context.userId,
      surface: 'client_area' as const,
      capacity: authority.capacity,
    };
  }

  /** Same company advisory lock as access changes, then re-check ownership under it. */
  private async lockAndRecheckOwner(
    manager: DataSource['manager'],
    context: ClientAreaContext,
    scope: PrivacyCompanyScope & ConsentScope,
  ) {
    await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `client_area_access:${scope.companyContextId}`,
    ]);
    await lockPrivacyScope(manager, scope);
    const owner = await manager
      .getRepository(ClientAreaMembershipEntity)
      .findOne({
        where: {
          id: context.membershipId,
          ...scope,
          userId: context.userId,
          status: 'active',
          role: 'client_owner',
        },
        lock: { mode: 'pessimistic_read' },
      });
    if (!owner) throw privacyDecisionError('privacy_operation_forbidden');
  }

  /** Same identity-link mirror as the Agency path (collection lock). */
  private async mirrorCollectionLock(
    manager: DataSource['manager'],
    scope: ConsentScope,
    optedOut: boolean,
  ) {
    const identities = manager.getRepository(
      LeadFlowTelemetryIdentityLinkEntity,
    );
    const identity = await identities.findOne({
      where: this.identityWhere(scope),
    });
    if (identity) {
      identity.optedOutAt = optedOut ? new Date() : null;
      await identities.save(identity);
    }
  }

  private identityWhere(scope: ConsentScope) {
    return {
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      contextType: LeadFlowSettingsContextType.Client,
      agencyClientId: scope.agencyClientId,
    };
  }
}

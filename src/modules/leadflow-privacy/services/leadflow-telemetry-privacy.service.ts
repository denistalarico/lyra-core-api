import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { randomUUID } from 'node:crypto';
import {
  DataSource,
  EntityManager,
  FindOptionsWhere,
  IsNull,
  LessThanOrEqual,
  Repository,
} from 'typeorm';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import type { RequestContext } from '../../../common/context/request-context.interface';
import { LeadFlowSettingsContextType } from '../../leadflow-settings/enums/leadflow-settings-context-type.enum';
import {
  CollectLeadFlowTelemetryDto,
  LEADFLOW_PRODUCT_TELEMETRY_PURPOSE,
  OptInLeadFlowTelemetryDto,
  OptOutLeadFlowTelemetryDto,
  TelemetryErasureDto,
} from '../dto/telemetry-consent.dto';
import {
  LeadFlowProductTelemetryDailyEntity,
  LeadFlowTelemetryAuditEventEntity,
  LeadFlowTelemetryConsentEntity,
  LeadFlowTelemetryConsentNoticeEntity,
  LeadFlowTelemetryIdentityLinkEntity,
} from '../entities';
import type {
  LeadFlowTelemetryCollectionResponse,
  LeadFlowTelemetryStatusResponse,
  PrivacyErasureOutcome,
  TelemetryContributionScope,
} from '../types/leadflow-telemetry.types';
import { PLATFORM_TELEMETRY_PURPOSE_DESCRIPTION } from '../../platform-privacy/platform-telemetry-purpose';
import {
  appendPrivacyDecision,
  assertContributionScope,
  buildPrivacyOverview,
  CONTRIBUTION_DISCLOSURE_FLOOR,
  CONTRIBUTION_PURPOSE,
  contributionIdentityWhere,
  contributionRetentionDays,
  ERASABLE_CONTRIBUTION_PURPOSES,
  eraseScopeContributions,
  isContributionSourceAllowed,
  LEADFLOW_AUTOMATION_METRIC_KEYS,
  LEADFLOW_AUTOMATION_SOURCE_KEY,
  listPrivacyHistory,
  loadContributionSummary,
  mirrorContributionLock,
  toPrivacyHistoryEvent,
  validateContributionRow,
  type AllowedContributionRow,
  type ContributionSummary,
  type PrivacyOverview,
  derivePrivacyState,
  findCurrentPrivacyNotice,
  getPrivacyPurpose,
  isNoticeLegallyEligible,
  loadPrivacyHistory,
  lockPrivacyScope,
  planPrivacyDecision,
  privacyActorNameResolver,
  privacyDecisionError,
  privacyScopeFromRequestContext,
  resolvePrivacyAuthority,
  type PrivacyAuthority,
  type PrivacyCompanyScope,
  type PrivacyOperation,
} from '../../platform-privacy/privacy-core';
import {
  TelemetryContributionRegistry,
  type TelemetryContributionSource,
} from './telemetry-contribution.port';

type TelemetryScope = {
  tenantId: string;
  workspaceId: string;
  contextType: LeadFlowSettingsContextType;
  agencyClientId: string | null;
  /** The canonical company scope decisions are recorded under (PRIV-01). */
  company: PrivacyCompanyScope;
};

type AutomationRunCountRow = {
  observed_on: string | Date;
  status: 'succeeded' | 'failed';
  total: string;
};

const PURPOSE_DESCRIPTION =
  'Melhorar confiabilidade e desempenho do LeadFlow usando somente contagens operacionais estruturadas e agregadas.';

// PRIV-01: the legal-review rule is `isNoticeLegallyEligible` (privacy-core),
// shared with the Client Area. It replaced the local `isNoticeClearedForConsent`
// (which treated `provisional` as cleared everywhere, production included).

/**
 * The purpose a call operates on (Lyra Social S1.4.8).
 *
 * Every public method below takes this explicitly instead of assuming the
 * LeadFlow one, because the consent tables discriminate by `purpose_key`,
 * not by product. The LeadFlow routes keep passing the LeadFlow purpose and
 * behave exactly as before; the neutral `/platform/privacy/telemetry*`
 * routes pass the platform purpose.
 *
 * The critical invariant this type enables: consent lookups are filtered by
 * `purposeKey`. Without that filter, a legacy `leadflow_product_improvement_v1`
 * row would be returned as "the latest consent" for the neutral purpose —
 * silently promoting an old acceptance to a scope it never covered, which
 * D-4 / architecture §8.1 explicitly forbid.
 */
export type TelemetryPurpose = {
  key: string;
  description: string;
  /**
   * @deprecated PRIV-01 — ignored. Every purpose now follows the single
   * legal-eligibility rule (`isNoticeLegallyEligible`), and the legacy LeadFlow
   * purpose no longer accepts new acceptances at all (superseded by
   * `platform_product_improvement_v1`). Kept so existing callers compile.
   */
  requiresApprovedNoticeToOptIn?: boolean;
};

/**
 * @deprecated PRIV-02 — legacy LeadFlow purpose: history and withdrawal only.
 * No route defaults to it any more.
 */
export const LEADFLOW_TELEMETRY_PURPOSE: TelemetryPurpose = {
  key: LEADFLOW_PRODUCT_TELEMETRY_PURPOSE,
  description: PURPOSE_DESCRIPTION,
  requiresApprovedNoticeToOptIn: false,
};

/**
 * PRIV-02 — the single contribution purpose, default of every route
 * (`/leadflow/privacy/telemetry*` included): LeadFlow and Social share it.
 */
export const CONTRIBUTION_TELEMETRY_PURPOSE: TelemetryPurpose = {
  key: CONTRIBUTION_PURPOSE,
  description: PLATFORM_TELEMETRY_PURPOSE_DESCRIPTION,
};
const MAX_COLLECTION_DAYS = 31;
const RETENTION_INTERVAL_MS = 6 * 60 * 60 * 1000;

@Injectable()
export class LeadFlowTelemetryPrivacyService {
  private readonly logger = new Logger(LeadFlowTelemetryPrivacyService.name);
  private retentionRunning = false;

  constructor(
    @InjectDataSource('agency')
    private readonly dataSource: DataSource,
    @InjectRepository(LeadFlowTelemetryConsentNoticeEntity, 'agency')
    private readonly notices: Repository<LeadFlowTelemetryConsentNoticeEntity>,
    @InjectRepository(LeadFlowTelemetryConsentEntity, 'agency')
    private readonly consents: Repository<LeadFlowTelemetryConsentEntity>,
    @InjectRepository(LeadFlowTelemetryIdentityLinkEntity, 'agency')
    private readonly identities: Repository<LeadFlowTelemetryIdentityLinkEntity>,
    @InjectRepository(LeadFlowProductTelemetryDailyEntity, 'agency')
    private readonly dailyFacts: Repository<LeadFlowProductTelemetryDailyEntity>,
    @InjectRepository(LeadFlowTelemetryAuditEventEntity, 'agency')
    private readonly auditEvents: Repository<LeadFlowTelemetryAuditEventEntity>,
    /**
     * The domains that have registered themselves as contributors.
     *
     * `@Optional` so this service stays constructible from a plain `new` in a
     * unit test that does not care about contribution — an absent registry
     * means no contributors, which is the pre-I6.1 behaviour exactly.
     */
    @Optional()
    private readonly contributionRegistry?: TelemetryContributionRegistry,
  ) {}

  async getStatus(
    ctx: RequestContext,
    purpose: TelemetryPurpose = CONTRIBUTION_TELEMETRY_PURPOSE,
  ): Promise<LeadFlowTelemetryStatusResponse> {
    const scope = this.resolveScope(ctx);
    const [notice, history, identity, recentAudit] = await Promise.all([
      this.getCurrentNotice(purpose.key),
      loadPrivacyHistory(this.consents, scope.company, purpose.key),
      this.identities.findOne({
        where: contributionIdentityWhere(scope.company),
      }),
      this.auditEvents.find({
        where: this.scopeWhere(scope),
        order: { occurredAt: 'DESC', createdAt: 'DESC' },
        take: 10,
      }),
    ]);
    const consent = history[0] ?? null;
    const contributedDailyFacts = identity
      ? await this.dailyFacts.count({
          where: { scopePseudonym: identity.scopePseudonym },
        })
      : 0;
    const decisionState = derivePrivacyState(history, notice);
    const requiresRenewal = decisionState === 'requires_renewal';
    const eligible =
      this.isCollectionEnabled() &&
      purpose.key === CONTRIBUTION_PURPOSE &&
      decisionState === 'accepted' &&
      !!notice &&
      isNoticeLegallyEligible(notice.legalReviewStatus);
    const authority = this.authorityFor(ctx, scope);

    return {
      purpose: {
        key: purpose.key,
        description: purpose.description,
      },
      notice: notice
        ? {
            id: notice.id,
            version: notice.version,
            locale: notice.locale,
            title: notice.title,
            body: notice.body,
            contentHash: notice.contentHash,
            categories: notice.categories,
            retentionDays: notice.retentionDays,
            kAnonymityThreshold: notice.kAnonymityThreshold,
            legalReviewStatus: notice.legalReviewStatus,
            effectiveAt: notice.effectiveAt.toISOString(),
          }
        : null,
      consent: {
        state: consent?.status ?? 'not_configured',
        occurredAt: consent?.occurredAt.toISOString() ?? null,
        noticeVersion: consent?.noticeVersion ?? null,
        noticeContentHash: consent?.noticeContentHash ?? null,
        requiresRenewal,
        decisionState,
      },
      authority: {
        capacity: authority.capacity,
        operations: authority.operations,
      },
      collection: {
        platformGateEnabled: this.isCollectionEnabled(),
        eligible,
        lastCollectedAt: identity?.lastCollectedAt?.toISOString() ?? null,
        contributedDailyFacts,
      },
      guarantees: {
        noMessageContent: true,
        noContactIdentity: true,
        pseudonymousFacts: true,
        identitySeparated: true,
        // PRIV-02: the benchmark disclosure floor actually enforced (never
        // below what a notice promised).
        minimumAggregateScopes: Math.max(
          notice?.kAnonymityThreshold ?? 0,
          CONTRIBUTION_DISCLOSURE_FLOOR,
        ),
        optOutStopsCollection: true,
        erasureAvailable: true,
      },
      recentAudit: recentAudit.map((event) => ({
        action: event.action,
        occurredAt: event.occurredAt.toISOString(),
        noticeVersion: event.noticeVersion,
        details: event.details,
      })),
    };
  }

  /**
   * Records an acceptance through the shared PRIV-01 planner: authority
   * matrix, current notice id + hash, single legal-eligibility rule, and the
   * no-silent-reactivation rule (an Agency never re-accepts over a withdrawal
   * the company recorded in the Client Area; an Admin never re-accepts over
   * any withdrawal).
   */
  async optIn(
    ctx: RequestContext,
    dto: OptInLeadFlowTelemetryDto,
    purpose: TelemetryPurpose = CONTRIBUTION_TELEMETRY_PURPOSE,
  ): Promise<LeadFlowTelemetryStatusResponse> {
    const scope = this.resolveScope(ctx);
    // The DTO's purpose must be the purpose of the route being called. This
    // is what stops a caller from opting in to the neutral purpose through a
    // LeadFlow route (or vice versa).
    if (dto.purposeKey !== purpose.key) {
      throw privacyDecisionError('privacy_notice_changed');
    }
    await this.recordDecision(ctx, scope, purpose.key, {
      operation: 'accept',
      noticeId: dto.noticeId,
      contentHash: dto.contentHash,
    });

    return this.getStatus(ctx, purpose);
  }

  /**
   * The historical opt-out route. Kept for compatibility, but now records an
   * unambiguous decision: a REVOCATION when there is an acceptance to
   * withdraw, an initial REFUSAL (`declined`) when there never was one.
   * Both require Owner-level authority (PRIV-D06).
   */
  async optOut(
    ctx: RequestContext,
    dto: OptOutLeadFlowTelemetryDto,
    purpose: TelemetryPurpose = CONTRIBUTION_TELEMETRY_PURPOSE,
  ): Promise<LeadFlowTelemetryStatusResponse> {
    const scope = this.resolveScope(ctx);
    await this.recordDecision(ctx, scope, purpose.key, {
      operation: 'withdraw',
      reasonCode: dto.reasonCode,
    });

    return this.getStatus(ctx, purpose);
  }

  async eraseContribution(
    ctx: RequestContext,
    dto: TelemetryErasureDto,
    purpose: TelemetryPurpose = CONTRIBUTION_TELEMETRY_PURPOSE,
  ): Promise<
    LeadFlowTelemetryStatusResponse & { erasure: PrivacyErasureOutcome }
  > {
    const erasure = await this.erasePurposeContributions(
      ctx,
      purpose.key,
      dto.reasonCode,
    );
    return { ...(await this.getStatus(ctx, purpose)), erasure };
  }

  /**
   * PRIV-02 — erasure of the company's contributions, distinct from
   * revocation. Synchronous: in ONE transaction, under the company's privacy
   * lock, the company's facts and identity link are deleted and only then
   * `erased` is appended — so `completed` is never claimed for a mere request.
   * Scope = exactly the canonical company (another company of the same client
   * is untouched); operational data is never touched. `erased` also ends the
   * authorization: collection needs a new, valid acceptance (and then gets a
   * new, unlinkable pseudonym). A failure rolls everything back and leaves a
   * `telemetry_erasure_failed` audit event.
   *
   * Legacy purposes are no longer erasable on their own: facts are not stored
   * per purpose, so the erasure is always recorded under the contribution
   * purpose that governs them.
   */
  async erasePurposeContributions(
    ctx: RequestContext,
    purposeKey: string,
    reasonCode: string,
  ): Promise<PrivacyErasureOutcome> {
    const scope = this.resolveScope(ctx);
    this.assertOperation(ctx, scope, 'request_erasure');
    if (!ERASABLE_CONTRIBUTION_PURPOSES.includes(purposeKey)) {
      throw privacyDecisionError('privacy_operation_not_applicable');
    }
    const now = new Date();
    try {
      const result = await this.dataSource.transaction(async (manager) => {
        await lockPrivacyScope(manager, scope.company);
        const consentRepository = manager.getRepository(
          LeadFlowTelemetryConsentEntity,
        );
        const [current] = await loadPrivacyHistory(
          consentRepository,
          scope.company,
          purposeKey,
        );
        const erased = await eraseScopeContributions(manager, scope.company);
        await appendPrivacyDecision(
          consentRepository,
          scope.company,
          this.decisionActor(ctx, scope),
          purposeKey,
          {
            status: 'erased',
            reasonCode,
            noticeId: current?.noticeId ?? null,
            noticeVersion: current?.noticeVersion ?? null,
            noticeContentHash: current?.noticeContentHash ?? null,
          },
          now,
        );
        await this.appendAudit(
          manager.getRepository(LeadFlowTelemetryAuditEventEntity),
          scope,
          ctx.userId,
          'telemetry_erasure_completed',
          null,
          now,
          {
            deletedFacts: erased.deletedFacts,
            deletedIdentityLinks: erased.deletedIdentityLinks,
            reasonCode,
            ...this.auditScopeDetails(ctx, scope),
          },
          current,
        );
        return erased;
      });
      return {
        purposeKey,
        status: 'completed',
        deletedFacts: result.deletedFacts,
        deletedIdentityLinks: result.deletedIdentityLinks,
        completedAt: now.toISOString(),
      };
    } catch (error) {
      await this.auditEvents
        .save(
          this.auditEvents.create({
            ...this.telemetryColumns(scope),
            action: 'telemetry_erasure_failed',
            actorUserId: ctx.userId ?? null,
            noticeVersion: null,
            noticeContentHash: null,
            details: { reasonCode, ...this.auditScopeDetails(ctx, scope) },
            occurredAt: new Date(),
          }),
        )
        .catch(() => undefined);
      throw error;
    }
  }

  /**
   * PRIV-01 — the shared privacy overview for the company the request
   * operates (own context or a managed company): canonical purposes,
   * current notices, unambiguous states, essential gate (not enforced here)
   * and the operations this user may perform. Same builder as the Client
   * Area, over the same rows.
   */
  async getOverview(
    ctx: RequestContext,
  ): Promise<PrivacyOverview & { contribution: ContributionSummary }> {
    const scope = this.resolveScope(ctx);
    const [overview, contribution] = await Promise.all([
      buildPrivacyOverview({
        notices: this.notices,
        consents: this.consents,
        scope: scope.company,
        authority: this.authorityFor(ctx, scope),
        actorSurface: 'agency',
        resolveActorNames: privacyActorNameResolver(
          this.dataSource.manager,
          scope.tenantId,
        ),
      }),
      loadContributionSummary(
        this.dataSource.manager,
        scope.company,
        contributionRetentionDays(),
      ),
    ]);
    return { ...overview, contribution };
  }

  /** Append-only decision history of the company, every purpose. */
  async getHistory(ctx: RequestContext, page: number, limit: number) {
    const scope = this.resolveScope(ctx);
    const [rows, total] = await listPrivacyHistory(
      this.consents,
      scope.company,
      page,
      limit,
    );
    const names = await privacyActorNameResolver(
      this.dataSource.manager,
      scope.tenantId,
    )(rows.map((row) => row.actorUserId));
    return {
      events: rows.map((row) => toPrivacyHistoryEvent(row, names)),
      total,
      page,
      limit,
    };
  }

  /**
   * PRIV-01 shared Agency entry point for ANY purpose (essential included):
   * used by the unified `/platform/privacy/decisions` route.
   */
  async decidePurpose(
    ctx: RequestContext,
    purposeKey: string,
    request:
      | { operation: 'accept'; noticeId: string; contentHash: string }
      | { operation: 'decline' | 'revoke'; reasonCode?: string | null },
  ): Promise<void> {
    await this.recordDecision(ctx, this.resolveScope(ctx), purposeKey, request);
  }

  /**
   * One transaction per decision: lock the company, read its history for the
   * purpose, let the shared planner decide, append (never update), mirror the
   * collection lock on the identity link (contribution purposes only) and
   * audit.
   */
  private async recordDecision(
    ctx: RequestContext,
    scope: TelemetryScope,
    purposeKey: string,
    request:
      | { operation: 'accept'; noticeId: string; contentHash: string }
      | {
          operation: 'decline' | 'revoke' | 'withdraw';
          reasonCode?: string | null;
        },
  ): Promise<void> {
    const purpose = { key: purposeKey };
    const authority = this.authorityFor(ctx, scope);
    await this.dataSource.transaction(async (manager) => {
      await lockPrivacyScope(manager, scope.company);
      const consentRepository = manager.getRepository(
        LeadFlowTelemetryConsentEntity,
      );
      const [notice, history] = await Promise.all([
        this.getCurrentNotice(purpose.key),
        loadPrivacyHistory(consentRepository, scope.company, purpose.key),
      ]);
      const definition = getPrivacyPurpose(purpose.key);
      let operation: 'accept' | 'decline' | 'revoke' =
        request.operation === 'withdraw' ? 'decline' : request.operation;
      if (request.operation === 'withdraw') {
        const state = derivePrivacyState(history, notice);
        operation =
          state === 'accepted' || state === 'requires_renewal'
            ? 'revoke'
            : 'decline';
      }
      const plan = planPrivacyDecision({
        request: {
          purposeKey: purpose.key,
          operation,
          noticeId: request.operation === 'accept' ? request.noticeId : null,
          contentHash:
            request.operation === 'accept' ? request.contentHash : null,
          reasonCode:
            request.operation === 'accept'
              ? null
              : (request.reasonCode ?? null),
        },
        purpose: definition,
        authority,
        actorSurface: 'agency',
        history,
        currentNotice: notice,
      });
      if (plan.kind === 'noop') return;

      const now = new Date();
      await appendPrivacyDecision(
        consentRepository,
        scope.company,
        this.decisionActor(ctx, scope),
        purpose.key,
        plan,
        now,
      );
      if (ERASABLE_CONTRIBUTION_PURPOSES.includes(purpose.key)) {
        await mirrorContributionLock(
          manager,
          scope.company,
          plan.status !== 'opted_in',
          now,
        );
      }
      const action =
        definition?.kind === 'essential'
          ? 'essential_accepted'
          : plan.status === 'opted_in'
            ? 'consent_opted_in'
            : operation === 'decline'
              ? 'consent_declined'
              : 'consent_opted_out';
      await this.appendAudit(
        manager.getRepository(LeadFlowTelemetryAuditEventEntity),
        scope,
        ctx.userId,
        action,
        plan.status === 'opted_in' ? notice : null,
        now,
        {
          purposeKey: purpose.key,
          previousState: plan.previousState,
          reasonCode: plan.reasonCode,
          ...(plan.status === 'opted_in' && notice
            ? { legalReviewStatus: notice.legalReviewStatus }
            : {}),
          ...this.auditScopeDetails(ctx, scope),
        },
        history[0] ?? null,
      );
    });
  }

  /**
   * PRIV-02 — the single contribution pipeline (LeadFlow and Social), always
   * under `platform_product_improvement_v1`, fail closed in this order:
   *
   *   1. technical gate (`LEADFLOW_PRODUCT_TELEMETRY_ENABLED`);
   *   2. purpose available (canonical, accepting) — never a legacy purpose;
   *   3. canonical company scope (a managed client needs its company);
   *   4. current notice, legally eligible (`approved`; `provisional` only in an
   *      isolated non-production environment);
   *   5. a valid acceptance of exactly that notice;
   *   6. source registry + data-origin restrictions (Google never);
   *   7. categories: metric ∈ source allowlist ∩ notice categories;
   *   8. only then operational data is read;
   *   9. rows are validated, minimized and rebuilt from known fields;
   *  10. persistence in ONE transaction under the company's privacy lock,
   *      re-checking that the authorization read in step 5 is still the latest
   *      decision. A revocation or erasure that committed meanwhile aborts the
   *      write; one that arrives later waits for this transaction (same lock),
   *      so nothing is persisted after a revocation became effective.
   *
   * No scheduler calls this; it runs only on an explicit request.
   */
  async collectSnapshot(
    ctx: RequestContext,
    dto: CollectLeadFlowTelemetryDto,
  ): Promise<LeadFlowTelemetryCollectionResponse> {
    // 1.
    if (!this.isCollectionEnabled()) {
      throw new ConflictException(
        'A coleta de telemetria está desabilitada no gate da plataforma.',
      );
    }
    // 2. Model learning (PRIV-D05) and legacy purposes can never collect.
    const definition = getPrivacyPurpose(CONTRIBUTION_PURPOSE);
    if (!definition?.canonical || !definition.acceptsNewAcceptance) {
      throw privacyDecisionError('privacy_purpose_unavailable');
    }
    // 3.
    const scope = this.resolveScope(ctx);
    assertContributionScope(scope.company);
    const period = this.parseCollectionPeriod(dto);
    // 4.
    const notice = await this.getCurrentNotice(CONTRIBUTION_PURPOSE);
    if (!notice || !isNoticeLegallyEligible(notice.legalReviewStatus)) {
      throw new ConflictException(
        'A coleta permanece bloqueada até que o texto vigente seja liberado para uso.',
      );
    }
    // 5.
    const history = await loadPrivacyHistory(
      this.consents,
      scope.company,
      CONTRIBUTION_PURPOSE,
    );
    if (derivePrivacyState(history, notice) !== 'accepted') {
      throw new ConflictException(
        'É necessário aceitar explicitamente a versão atual do consentimento antes da coleta.',
      );
    }
    const authorizationId = history[0].id;
    // The collection lock mirrored on the identity link: checked before any
    // operational read (and again under the lock before writing).
    const existingIdentity = await this.identities.findOne({
      where: contributionIdentityWhere(scope.company),
    });
    if (existingIdentity?.optedOutAt) {
      throw new ConflictException(
        'O contexto está em opt-out e não pode receber novas coletas.',
      );
    }
    const noticeCategories = Array.isArray(notice.categories)
      ? notice.categories
      : [];

    const window = this.completedDayWindow(period);
    const contributionScope: TelemetryContributionScope = {
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      agencyClientId: scope.agencyClientId,
      companyContextId: scope.company.companyContextId,
    };

    // 6–9. LeadFlow's own source, then the registered ones.
    let terminalRuns = 0;
    let failedRuns = 0;
    const automationRows: AllowedContributionRow[] = [];
    const rejectedBySource: Record<string, Record<string, number>> = {};
    const reject = (sourceKey: string, reason: string) => {
      const bucket = (rejectedBySource[sourceKey] ??= {});
      bucket[reason] = (bucket[reason] ?? 0) + 1;
    };
    const automationCovered = LEADFLOW_AUTOMATION_METRIC_KEYS.some((key) =>
      noticeCategories.includes(key),
    );
    if (window && automationCovered) {
      const rows = await this.queryAutomationRunCounts(
        scope,
        new Date(`${window.since}T00:00:00.000Z`),
        new Date(
          new Date(`${window.until}T00:00:00.000Z`).getTime() + 86_400_000,
        ),
      );
      const byDay = new Map<string, { terminal: number; failed: number }>();
      for (const row of rows) {
        const observedOn = this.toDateKey(row.observed_on);
        const current = byDay.get(observedOn) ?? { terminal: 0, failed: 0 };
        const total = Number(row.total);
        current.terminal += total;
        if (row.status === 'failed') current.failed += total;
        byDay.set(observedOn, current);
      }
      for (const [observedOn, counts] of byDay) {
        terminalRuns += counts.terminal;
        failedRuns += counts.failed;
        for (const [metricKey, value] of [
          ['automation_live_terminal_runs', counts.terminal],
          ['automation_live_failed_runs', counts.failed],
        ] as const) {
          const checked = validateContributionRow({
            sourceKey: LEADFLOW_AUTOMATION_SOURCE_KEY,
            row: {
              observedOn,
              metricKey,
              dimensionKey: 'all',
              metricValue: String(value),
            },
            noticeCategories,
            window,
          });
          if ('row' in checked) automationRows.push(checked.row);
          else reject(LEADFLOW_AUTOMATION_SOURCE_KEY, checked.rejected);
        }
      }
    }
    const contributed = window
      ? await this.gatherContributions(
          contributionScope,
          window,
          noticeCategories,
          reject,
        )
      : [];

    // 10.
    const sourcePeriodFrom = window
      ? new Date(`${window.since}T00:00:00.000Z`)
      : period.from;
    const sourcePeriodTo = window
      ? new Date(`${window.until}T00:00:00.000Z`)
      : period.to;
    const factsWritten = await this.dataSource.transaction(async (manager) => {
      await lockPrivacyScope(manager, scope.company);
      const [latest] = await loadPrivacyHistory(
        manager.getRepository(LeadFlowTelemetryConsentEntity),
        scope.company,
        CONTRIBUTION_PURPOSE,
      );
      const currentNotice = await this.getCurrentNotice(CONTRIBUTION_PURPOSE);
      if (
        !latest ||
        latest.id !== authorizationId ||
        !currentNotice ||
        currentNotice.id !== notice.id ||
        derivePrivacyState([latest], currentNotice) !== 'accepted'
      ) {
        throw new ConflictException(
          'A autorização mudou durante a coleta; nada foi registrado.',
        );
      }
      const identity = await this.lockOrCreateIdentity(manager, scope);
      if (identity.optedOutAt) {
        throw new ConflictException(
          'O contexto está em opt-out e não pode receber novas coletas.',
        );
      }
      const daily = manager.getRepository(LeadFlowProductTelemetryDailyEntity);
      const facts = [
        ...automationRows.map((row) => ({
          row,
          sampleSize: Number(row.metricValue),
        })),
        ...contributed.flatMap(({ contributions }) =>
          // One completed day per contribution row.
          contributions.map((row) => ({ row, sampleSize: 1 })),
        ),
      ].map(({ row, sampleSize }) =>
        daily.create({
          scopePseudonym: identity.scopePseudonym,
          observedOn: row.observedOn,
          metricKey: row.metricKey,
          dimensionKey: row.dimensionKey,
          metricValue: row.metricValue,
          sampleSize,
          sourcePeriodFrom,
          sourcePeriodTo,
        }),
      );
      if (facts.length) {
        await daily.upsert(facts, {
          conflictPaths: [
            'scopePseudonym',
            'observedOn',
            'metricKey',
            'dimensionKey',
          ],
          skipUpdateIfNoValuesChanged: true,
        });
      }
      identity.lastCollectedAt = new Date();
      await manager
        .getRepository(LeadFlowTelemetryIdentityLinkEntity)
        .save(identity);
      // Audit without the contributed values: totals tied to the company
      // would let anyone holding the audit trail re-link the pseudonym.
      await this.appendAudit(
        manager.getRepository(LeadFlowTelemetryAuditEventEntity),
        scope,
        ctx.userId,
        'telemetry_snapshot_collected',
        notice,
        new Date(),
        {
          factsWritten: facts.length,
          [`contributed_${LEADFLOW_AUTOMATION_SOURCE_KEY}`]:
            automationRows.length,
          ...Object.fromEntries(
            contributed.map(({ sourceKey, contributions }) => [
              `contributed_${sourceKey}`,
              contributions.length,
            ]),
          ),
          ...this.auditScopeDetails(ctx, scope),
        },
      );
      return facts.length;
    });

    return {
      from: period.from.toISOString(),
      to: period.to.toISOString(),
      days: new Set(automationRows.map((row) => row.observedOn)).size,
      factsWritten,
      terminalRuns,
      failedRuns,
      contributionsBySource: contributed.map(
        ({ sourceKey, contributions }) => ({
          sourceKey,
          factsWritten: contributions.length,
        }),
      ),
      rejectedBySource,
    };
  }

  /**
   * The company's identity link, locked; created on first collection. The
   * partial unique indexes make a concurrent creation fail instead of
   * producing a second pseudonym for the same company.
   */
  private async lockOrCreateIdentity(
    manager: EntityManager,
    scope: TelemetryScope,
  ): Promise<LeadFlowTelemetryIdentityLinkEntity> {
    const identities = manager.getRepository(
      LeadFlowTelemetryIdentityLinkEntity,
    );
    const existing = await identities.findOne({
      where: contributionIdentityWhere(scope.company),
      lock: { mode: 'pessimistic_write' },
    });
    if (existing) return existing;
    return identities.save(
      identities.create({
        ...this.telemetryColumns(scope),
        scopePseudonym: randomUUID(),
        lastCollectedAt: null,
        optedOutAt: null,
      }),
    );
  }

  /**
   * Asks every registered domain for its rows, and survives any of them failing.
   *
   * A source is asked only if it is in the closed registry, declares only its
   * allowed origins (never Google) and at least one of its metrics is covered
   * by the accepted notice — otherwise its data is not even read. Every row
   * it returns is re-validated (`validateContributionRow`); a failing source
   * takes only itself out, and its error message is not logged (it could carry
   * operational detail).
   */
  private async gatherContributions(
    scope: TelemetryContributionScope,
    window: { since: string; until: string },
    noticeCategories: readonly string[],
    reject: (sourceKey: string, reason: string) => void,
  ): Promise<
    Array<{ sourceKey: string; contributions: AllowedContributionRow[] }>
  > {
    const sources: readonly TelemetryContributionSource[] =
      this.contributionRegistry?.all() ?? [];
    return Promise.all(
      sources.map(async (source) => {
        const sourceKey = source.contributionSourceKey;
        const refused = isContributionSourceAllowed(source);
        if (refused) {
          this.logger.warn(
            `Telemetry contribution source ${sourceKey} skipped: ${refused}.`,
          );
          return { sourceKey, contributions: [] };
        }
        try {
          const candidates = await source.buildContributions({
            scope,
            since: window.since,
            until: window.until,
          });
          const contributions: AllowedContributionRow[] = [];
          for (const row of candidates) {
            const checked = validateContributionRow({
              sourceKey,
              row,
              noticeCategories,
              window,
            });
            if ('row' in checked) contributions.push(checked.row);
            else reject(sourceKey, checked.rejected);
          }
          return { sourceKey, contributions };
        } catch {
          this.logger.warn(
            `Telemetry contribution source ${sourceKey} failed.`,
          );
          return { sourceKey, contributions: [] };
        }
      }),
    );
  }

  /**
   * The requested period, narrowed to whole days that have finished.
   *
   * `period.to` is exclusive, so the last candidate day is the one before it;
   * today is then excluded on top of that, in UTC, to match the benchmark
   * window's timezone exactly. A period that contains no completed day at all
   * — "collect today" — yields nothing rather than yielding today partially.
   * Applied to every source, LeadFlow included.
   */
  private completedDayWindow(period: {
    from: Date;
    to: Date;
  }): { since: string; until: string } | null {
    const dayKey = (date: Date) => date.toISOString().slice(0, 10);

    const yesterday = new Date();
    yesterday.setUTCDate(yesterday.getUTCDate() - 1);

    const lastRequested = new Date(period.to.getTime() - 1);
    const until = dayKey(
      lastRequested.getTime() < yesterday.getTime() ? lastRequested : yesterday,
    );
    const since = dayKey(period.from);

    return since <= until ? { since, until } : null;
  }

  /**
   * PRIV-02 — retention, independent of every gate. It runs whether
   * collection is on, off, suspended, or the notice lost eligibility, so
   * turning collection off never freezes old contributions:
   *
   *  - facts older than the retention window are deleted;
   *  - identity links that hold no fact any more and are no longer needed —
   *    locked (revoked/declined) or inactive for the retention window — are
   *    deleted, so a stale pseudonym does not outlive its purpose.
   *
   * Decisions (append-only) and the audit trail are evidence and are kept.
   * It never touches operational data.
   */
  @Interval('leadflow-telemetry-retention', RETENTION_INTERVAL_MS)
  async enforceRetention(now: Date = new Date()): Promise<void> {
    if (this.retentionRunning) return;
    this.retentionRunning = true;
    try {
      const cutoff = new Date(now);
      cutoff.setUTCDate(cutoff.getUTCDate() - contributionRetentionDays());
      // PRIV-03: retention is counted from the reference day and the notice
      // states "até 90 dias". The day that reached the limit is removed too
      // (`<=`), so even with the 6-hour cadence no fact outlives 90 days after
      // the end of its reference day.
      const deleted = await this.dailyFacts.delete({
        observedOn: LessThanOrEqual(cutoff.toISOString().slice(0, 10)),
      });
      if (deleted.affected) {
        this.logger.log(
          `Contribution retention removed ${deleted.affected} expired daily facts.`,
        );
      }
      await this.dataSource.query(
        `
          DELETE FROM leadflow_telemetry_identity_links identity_link
          WHERE NOT EXISTS (
              SELECT 1
              FROM leadflow_product_telemetry_daily fact
              WHERE fact.scope_pseudonym = identity_link.scope_pseudonym
            )
            AND (
              (identity_link.opted_out_at IS NOT NULL
                AND identity_link.opted_out_at < $1)
              OR COALESCE(identity_link.last_collected_at, identity_link.created_at) < $1
            )
        `,
        [cutoff],
      );
    } catch (error) {
      this.logger.warn(
        `Contribution retention failed: ${
          error instanceof Error ? error.name : 'unknown_error'
        }`,
      );
    } finally {
      this.retentionRunning = false;
    }
  }

  private async getCurrentNotice(purposeKey: string) {
    return findCurrentPrivacyNotice(this.notices, purposeKey);
  }

  /**
   * Read-only lookup of a *different* purpose's latest consent for the same
   * scope, used only so a product surface can honestly tell the user "there
   * is a previous acceptance of the LeadFlow notice" while still treating
   * the neutral purpose as not consented. It never feeds an authorization or
   * eligibility decision — see `getStatus`, where the neutral state is
   * derived exclusively from the neutral purpose's own rows.
   */
  async findRelatedPurposeConsent(
    ctx: RequestContext,
    purposeKey: string,
  ): Promise<{
    purposeKey: string;
    state: 'opted_in' | 'opted_out' | 'erased';
    occurredAt: string;
    noticeVersion: number | null;
  } | null> {
    const scope = this.resolveScope(ctx);
    const [consent] = await loadPrivacyHistory(
      this.consents,
      scope.company,
      purposeKey,
    );

    if (!consent) return null;

    return {
      purposeKey: consent.purposeKey,
      state: consent.status,
      occurredAt: consent.occurredAt.toISOString(),
      noticeVersion: consent.noticeVersion,
    };
  }

  private async appendAudit(
    repository: Repository<LeadFlowTelemetryAuditEventEntity>,
    scope: TelemetryScope,
    actorUserId: string | undefined,
    action: string,
    notice: LeadFlowTelemetryConsentNoticeEntity | null,
    occurredAt: Date,
    details: Record<string, string | number | boolean | null>,
    consent?: LeadFlowTelemetryConsentEntity | null,
  ) {
    await repository.save(
      repository.create({
        ...this.telemetryColumns(scope),
        action,
        actorUserId: actorUserId ?? null,
        noticeVersion: notice?.version ?? consent?.noticeVersion ?? null,
        noticeContentHash:
          notice?.contentHash ?? consent?.noticeContentHash ?? null,
        details,
        occurredAt,
      }),
    );
  }

  private async queryAutomationRunCounts(
    scope: TelemetryScope,
    from: Date,
    to: Date,
  ): Promise<AutomationRunCountRow[]> {
    // PRIV-02: exactly the authorized company. A client-mode automation
    // without a company (`legacy_unassigned`) is never attributed to one.
    const clientFilter =
      scope.contextType === LeadFlowSettingsContextType.Client
        ? 'AND automation.agency_client_id = $5 AND automation.company_context_id = $6'
        : 'AND automation.agency_client_id IS NULL AND automation.company_context_id IS NULL';
    const params =
      scope.contextType === LeadFlowSettingsContextType.Client
        ? [
            scope.tenantId,
            scope.workspaceId,
            from,
            to,
            scope.agencyClientId,
            scope.company.companyContextId,
          ]
        : [scope.tenantId, scope.workspaceId, from, to];
    return this.dataSource.query<AutomationRunCountRow[]>(
      `
        SELECT
          (COALESCE(run.finished_at, run.created_at) AT TIME ZONE 'UTC')::date AS observed_on,
          run.status,
          COUNT(*)::text AS total
        FROM leadflow_automation_runs run
        INNER JOIN leadflow_automations automation
          ON automation.id = run.automation_id
         AND automation.tenant_id = run.tenant_id
         AND automation.workspace_id = run.workspace_id
        WHERE run.tenant_id = $1
          AND run.workspace_id = $2
          AND COALESCE(run.finished_at, run.created_at) >= $3
          AND COALESCE(run.finished_at, run.created_at) < $4
          AND run.mode = 'live'
          AND run.status IN ('succeeded', 'failed')
          AND automation.context_type = '${scope.contextType}'
          ${clientFilter}
        GROUP BY observed_on, run.status
        ORDER BY observed_on ASC, run.status ASC
      `,
      params,
    );
  }

  /**
   * PRIV-01: the decision scope is the canonical company scope
   * (`resolveCompanyAwareScope`) — in client mode a company context is
   * required (CC2G `company_context_required`), so the Agency and the Client
   * Area read and write the same rows for the same company. PRIV-02: the
   * identity link, the operational sources and the telemetry audit use the
   * same company grain.
   */
  private resolveScope(ctx: RequestContext): TelemetryScope {
    const company = privacyScopeFromRequestContext(ctx);
    return {
      tenantId: company.tenantId,
      workspaceId: company.workspaceId,
      contextType: company.agencyClientId
        ? LeadFlowSettingsContextType.Client
        : LeadFlowSettingsContextType.Agency,
      agencyClientId: company.agencyClientId,
      company,
    };
  }

  private authorityFor(
    ctx: RequestContext,
    scope: TelemetryScope,
  ): PrivacyAuthority {
    return resolvePrivacyAuthority({
      surface: 'agency',
      userId: ctx.userId ?? '',
      role: ctx.role,
      representation: scope.company.agencyClientId
        ? 'managed_client'
        : 'own_context',
    });
  }

  private assertOperation(
    ctx: RequestContext,
    scope: TelemetryScope,
    operation: PrivacyOperation,
  ) {
    if (!this.authorityFor(ctx, scope).operations[operation]) {
      throw privacyDecisionError('privacy_operation_forbidden');
    }
  }

  private decisionActor(ctx: RequestContext, scope: TelemetryScope) {
    return {
      userId: ctx.userId ?? null,
      surface: 'agency' as const,
      capacity: this.authorityFor(ctx, scope).capacity,
    };
  }

  private auditScopeDetails(ctx: RequestContext, scope: TelemetryScope) {
    return {
      companyContextId: scope.company.companyContextId,
      actorCapacity: this.authorityFor(ctx, scope).capacity,
    };
  }

  private telemetryColumns(scope: TelemetryScope) {
    return {
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      contextType: scope.contextType,
      agencyClientId: scope.agencyClientId,
      companyContextId: scope.company.companyContextId,
    };
  }

  private scopeWhere<T extends { agencyClientId: string | null }>(
    scope: TelemetryScope,
  ): FindOptionsWhere<T> {
    return {
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      contextType: scope.contextType,
      agencyClientId: scope.agencyClientId ?? IsNull(),
      companyContextId: scope.company.companyContextId ?? IsNull(),
    } as unknown as FindOptionsWhere<T>;
  }

  private parseCollectionPeriod(dto: CollectLeadFlowTelemetryDto) {
    const from = new Date(dto.from);
    const to = new Date(dto.to);
    if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime())) {
      throw new BadRequestException('Período de coleta inválido.');
    }
    if (from >= to) {
      throw new BadRequestException(
        'O início do período deve ser anterior ao fim.',
      );
    }
    if (to.getTime() - from.getTime() > MAX_COLLECTION_DAYS * 86_400_000) {
      throw new BadRequestException(
        `A coleta é limitada a ${MAX_COLLECTION_DAYS} dias por solicitação.`,
      );
    }
    if (to.getTime() > Date.now() + 60_000) {
      throw new BadRequestException('O período não pode terminar no futuro.');
    }
    return { from, to };
  }

  private toDateKey(value: string | Date) {
    if (value instanceof Date) return value.toISOString().slice(0, 10);
    return value.slice(0, 10);
  }

  private isCollectionEnabled() {
    return process.env.LEADFLOW_PRODUCT_TELEMETRY_ENABLED === 'true';
  }
}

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
  FindOptionsWhere,
  IsNull,
  LessThan,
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
  LeadFlowProductTelemetryAggregate,
  LeadFlowTelemetryCollectionResponse,
  LeadFlowTelemetryStatusResponse,
  TelemetryContributionScope,
} from '../types/leadflow-telemetry.types';
import {
  appendPrivacyDecision,
  buildPrivacyOverview,
  ERASABLE_CONTRIBUTION_PURPOSES,
  listPrivacyHistory,
  toPrivacyHistoryEvent,
  type PrivacyOverview,
  derivePrivacyState,
  findCurrentPrivacyNotice,
  getPrivacyPurpose,
  isNoticeLegallyEligible,
  loadPrivacyHistory,
  lockPrivacyScope,
  planPrivacyDecision,
  privacyDecisionError,
  privacyScopeFromRequestContext,
  resolvePrivacyAuthority,
  type PrivacyAuthority,
  type PrivacyCompanyScope,
  type PrivacyOperation,
} from '../../platform-privacy/privacy-core';
import {
  isEligibleContributionRow,
  isEligibleContributionSource,
  TelemetryContributionRegistry,
  type TelemetryContribution,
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

export const LEADFLOW_TELEMETRY_PURPOSE: TelemetryPurpose = {
  key: LEADFLOW_PRODUCT_TELEMETRY_PURPOSE,
  description: PURPOSE_DESCRIPTION,
  requiresApprovedNoticeToOptIn: false,
};
const DEFAULT_RETENTION_DAYS = 90;
const MINIMUM_K_ANONYMITY = 5;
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
    purpose: TelemetryPurpose = LEADFLOW_TELEMETRY_PURPOSE,
  ): Promise<LeadFlowTelemetryStatusResponse> {
    const scope = this.resolveScope(ctx);
    const [notice, history, identity, recentAudit] = await Promise.all([
      this.getCurrentNotice(purpose.key),
      loadPrivacyHistory(this.consents, scope.company, purpose.key),
      this.identities.findOne({ where: this.identityWhere(scope) }),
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
        minimumAggregateScopes: Math.max(
          notice?.kAnonymityThreshold ?? MINIMUM_K_ANONYMITY,
          MINIMUM_K_ANONYMITY,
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
    purpose: TelemetryPurpose = LEADFLOW_TELEMETRY_PURPOSE,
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
    purpose: TelemetryPurpose = LEADFLOW_TELEMETRY_PURPOSE,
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
    purpose: TelemetryPurpose = LEADFLOW_TELEMETRY_PURPOSE,
  ): Promise<LeadFlowTelemetryStatusResponse> {
    const scope = this.resolveScope(ctx);
    this.assertOperation(ctx, scope, 'request_erasure');
    if (!ERASABLE_CONTRIBUTION_PURPOSES.includes(purpose.key)) {
      throw privacyDecisionError('privacy_operation_not_applicable');
    }
    await this.dataSource.transaction(async (manager) => {
      await lockPrivacyScope(manager, scope.company);
      const consentRepository = manager.getRepository(
        LeadFlowTelemetryConsentEntity,
      );
      const [current] = await loadPrivacyHistory(
        consentRepository,
        scope.company,
        purpose.key,
      );
      const identityRepository = manager.getRepository(
        LeadFlowTelemetryIdentityLinkEntity,
      );
      const identity = await identityRepository.findOne({
        where: this.identityWhere(scope),
        lock: { mode: 'pessimistic_write' },
      });
      let deletedFacts = 0;
      if (identity) {
        const result = await manager.delete(
          LeadFlowProductTelemetryDailyEntity,
          {
            scopePseudonym: identity.scopePseudonym,
          },
        );
        deletedFacts = result.affected ?? 0;
        await identityRepository.remove(identity);
      }
      const now = new Date();
      // `erased` is written only here, after the facts were actually deleted
      // in this same transaction — never for a mere request.
      await appendPrivacyDecision(
        consentRepository,
        scope.company,
        this.decisionActor(ctx, scope),
        purpose.key,
        {
          status: 'erased',
          reasonCode: dto.reasonCode,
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
          deletedFacts,
          reasonCode: dto.reasonCode,
          ...this.auditScopeDetails(ctx, scope),
        },
        current,
      );
    });

    return this.getStatus(ctx, purpose);
  }

  /**
   * PRIV-01 — the shared privacy overview for the company the request
   * operates (own context or a managed company): canonical purposes,
   * current notices, unambiguous states, essential gate (not enforced here)
   * and the operations this user may perform. Same builder as the Client
   * Area, over the same rows.
   */
  async getOverview(ctx: RequestContext): Promise<PrivacyOverview> {
    const scope = this.resolveScope(ctx);
    return buildPrivacyOverview({
      notices: this.notices,
      consents: this.consents,
      scope: scope.company,
      authority: this.authorityFor(ctx, scope),
      actorSurface: 'agency',
    });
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
    return { events: rows.map(toPrivacyHistoryEvent), total, page, limit };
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
      const contribution = ERASABLE_CONTRIBUTION_PURPOSES.includes(purpose.key);
      if (contribution) {
        const identityRepository = manager.getRepository(
          LeadFlowTelemetryIdentityLinkEntity,
        );
        const identity = await identityRepository.findOne({
          where: this.identityWhere(scope),
        });
        if (identity) {
          identity.optedOutAt = plan.status === 'opted_in' ? null : now;
          await identityRepository.save(identity);
        }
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

  async collectSnapshot(
    ctx: RequestContext,
    dto: CollectLeadFlowTelemetryDto,
    purpose: TelemetryPurpose = LEADFLOW_TELEMETRY_PURPOSE,
  ): Promise<LeadFlowTelemetryCollectionResponse> {
    if (!this.isCollectionEnabled()) {
      throw new ConflictException(
        'A coleta de telemetria está desabilitada no gate da plataforma.',
      );
    }
    // Only purposes that describe this contribution may back it. In
    // particular `platform_model_learning_v1` can never collect (PRIV-D05).
    if (!ERASABLE_CONTRIBUTION_PURPOSES.includes(purpose.key)) {
      throw privacyDecisionError('privacy_purpose_unavailable');
    }
    const scope = this.resolveScope(ctx);
    const period = this.parseCollectionPeriod(dto);
    const notice = await this.getCurrentNotice(purpose.key);
    const history = await loadPrivacyHistory(
      this.consents,
      scope.company,
      purpose.key,
    );
    if (!notice || derivePrivacyState(history, notice) !== 'accepted') {
      throw new ConflictException(
        'É necessário aceitar explicitamente a versão atual do consentimento antes da coleta.',
      );
    }
    if (!isNoticeLegallyEligible(notice.legalReviewStatus)) {
      throw new ConflictException(
        'A coleta permanece bloqueada até que o texto vigente seja liberado para uso.',
      );
    }

    const rows = await this.queryAutomationRunCounts(
      scope,
      period.from,
      period.to,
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

    let identity = await this.identities.findOne({
      where: this.identityWhere(scope),
    });
    if (!identity) {
      identity = this.identities.create({
        ...this.telemetryColumns(scope),
        scopePseudonym: randomUUID(),
        lastCollectedAt: null,
        optedOutAt: null,
      });
      identity = await this.identities.save(identity);
    }
    if (identity.optedOutAt) {
      throw new ConflictException(
        'O contexto está em opt-out e não pode receber novas coletas.',
      );
    }

    const facts = [...byDay.entries()].flatMap(([observedOn, counts]) => [
      this.dailyFacts.create({
        scopePseudonym: identity.scopePseudonym,
        observedOn,
        metricKey: 'automation_live_terminal_runs',
        dimensionKey: 'all',
        metricValue: String(counts.terminal),
        sampleSize: counts.terminal,
        sourcePeriodFrom: period.from,
        sourcePeriodTo: period.to,
      }),
      this.dailyFacts.create({
        scopePseudonym: identity.scopePseudonym,
        observedOn,
        metricKey: 'automation_live_failed_runs',
        dimensionKey: 'all',
        metricValue: String(counts.failed),
        sampleSize: counts.terminal,
        sourcePeriodFrom: period.from,
        sourcePeriodTo: period.to,
      }),
    ]);

    // The registered domains contribute here and nowhere else: after the gate,
    // the notice, the consent and the opt-out check, and under the pseudonym
    // this scope already had. A source that fails takes only itself out.
    const contributed = await this.gatherContributions(scope, period);

    for (const { contributions } of contributed) {
      for (const contribution of contributions) {
        facts.push(
          this.dailyFacts.create({
            scopePseudonym: identity.scopePseudonym,
            observedOn: contribution.observedOn,
            metricKey: contribution.metricKey,
            dimensionKey: contribution.dimensionKey,
            metricValue: contribution.metricValue,
            // The count of source days this value covers. One, always: a
            // contribution is a single completed day, and the field means
            // "how many observations produced this number", not "how large
            // the number is".
            sampleSize: 1,
            sourcePeriodFrom: period.from,
            sourcePeriodTo: period.to,
          }),
        );
      }
    }

    if (facts.length) {
      await this.dailyFacts.upsert(facts, {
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
    await this.identities.save(identity);

    const terminalRuns = [...byDay.values()].reduce(
      (sum, value) => sum + value.terminal,
      0,
    );
    const failedRuns = [...byDay.values()].reduce(
      (sum, value) => sum + value.failed,
      0,
    );
    await this.auditEvents.save(
      this.auditEvents.create({
        ...this.telemetryColumns(scope),
        action: 'telemetry_snapshot_collected',
        actorUserId: ctx.userId ?? null,
        noticeVersion: notice.version,
        noticeContentHash: notice.contentHash,
        details: {
          factsWritten: facts.length,
          terminalRuns,
          failedRuns,
          // Flattened into the details object because the column stores a map
          // of scalars. Named per source so the audit trail shows which domain
          // contributed what, without a shape change.
          ...Object.fromEntries(
            contributed.map(({ sourceKey, contributions }) => [
              `contributed_${sourceKey}`,
              contributions.length,
            ]),
          ),
        },
        occurredAt: new Date(),
      }),
    );

    return {
      from: period.from.toISOString(),
      to: period.to.toISOString(),
      days: byDay.size,
      factsWritten: facts.length,
      terminalRuns,
      failedRuns,
      contributionsBySource: contributed.map(
        ({ sourceKey, contributions }) => ({
          sourceKey,
          factsWritten: contributions.length,
        }),
      ),
    };
  }

  /**
   * Asks every registered domain for its rows, and survives any of them failing.
   *
   * ## Why a failure is swallowed rather than propagated
   *
   * The alternative is that one domain's broken query discards a snapshot the
   * other domains built correctly — and, worse, does so for every consenting
   * context at once. Telemetry is the *optional* part of the platform; it must
   * never be the reason an operation fails. The error is logged with its source
   * key so a silent zero is diagnosable, and the response reports the zero.
   *
   * ## Why the window is re-derived here and not taken from the caller
   *
   * `period` is the caller's requested range and may extend into today. The
   * benchmark reads only completed days (`trailing_30_completed_days_v1`), so a
   * partial day contributed here would enter a distribution of full days as a
   * value that looks like collapsed performance. Clamping is done once, in one
   * place, rather than trusted to each implementer.
   */
  private async gatherContributions(
    scope: TelemetryScope,
    period: { from: Date; to: Date },
  ): Promise<
    Array<{ sourceKey: string; contributions: TelemetryContribution[] }>
  > {
    const sources = this.contributionRegistry?.all() ?? [];

    if (!sources.length) return [];

    const window = this.completedDayWindow(period);

    if (!window) return [];

    const contributionScope: TelemetryContributionScope = {
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      agencyClientId: scope.agencyClientId,
    };

    return Promise.all(
      sources.map(async (source) => {
        // Google API data never enters the collective contribution, not even
        // aggregated: the source is not asked at all.
        if (!isEligibleContributionSource(source)) {
          this.logger.warn(
            `Telemetry contribution source ${source.contributionSourceKey} skipped: restricted or undeclared data origin.`,
          );
          return { sourceKey: source.contributionSourceKey, contributions: [] };
        }
        try {
          const contributions = await source.buildContributions({
            scope: contributionScope,
            since: window.since,
            until: window.until,
          });
          return {
            sourceKey: source.contributionSourceKey,
            contributions: contributions.filter(isEligibleContributionRow),
          };
        } catch (error) {
          this.logger.warn(
            `Telemetry contribution source ${source.contributionSourceKey} failed: ${
              error instanceof Error ? error.message : 'unknown_error'
            }`,
          );
          return { sourceKey: source.contributionSourceKey, contributions: [] };
        }
      }),
    );
  }

  /**
   * The requested period, narrowed to whole days that have finished.
   *
   * `period.to` is exclusive for the automation-run query above, so the last
   * candidate day is the one before it; today is then excluded on top of that,
   * in UTC, to match the benchmark window's timezone exactly. A period that
   * contains no completed day at all — "collect today" — yields nothing rather
   * than yielding today partially.
   */
  private completedDayWindow(period: {
    from: Date;
    to: Date;
  }): { since: string; until: string } | null {
    const dayKey = (date: Date) => date.toISOString().slice(0, 10);

    const yesterday = new Date();
    yesterday.setUTCDate(yesterday.getUTCDate() - 1);

    // `to` is exclusive: step back one millisecond to land on the last day the
    // caller actually asked for, then take whichever of that and yesterday is
    // earlier.
    const lastRequested = new Date(period.to.getTime() - 1);
    const until = dayKey(
      lastRequested.getTime() < yesterday.getTime() ? lastRequested : yesterday,
    );
    const since = dayKey(period.from);

    return since <= until ? { since, until } : null;
  }

  /**
   * Internal product-facing read model. It intentionally exposes no scope
   * pseudonym and suppresses every group below the k-anonymity floor.
   */
  async getProductAggregates(
    from: Date,
    to: Date,
  ): Promise<LeadFlowProductTelemetryAggregate[]> {
    const threshold = this.kAnonymityThreshold();
    const rows = await this.dataSource.query<
      Array<{
        observed_on: string;
        metric_key: string;
        dimension_key: string;
        metric_value: string;
        sample_size: string;
        contributing_scopes: string;
      }>
    >(
      `
        SELECT
          observed_on,
          metric_key,
          dimension_key,
          SUM(metric_value)::text AS metric_value,
          SUM(sample_size)::text AS sample_size,
          COUNT(DISTINCT scope_pseudonym)::text AS contributing_scopes
        FROM leadflow_product_telemetry_daily
        WHERE observed_on >= $1::date
          AND observed_on < $2::date
        GROUP BY observed_on, metric_key, dimension_key
        HAVING COUNT(DISTINCT scope_pseudonym) >= $3
        ORDER BY observed_on ASC, metric_key ASC, dimension_key ASC
      `,
      [from, to, threshold],
    );
    return rows.map((row) => ({
      observedOn: row.observed_on,
      metricKey: row.metric_key,
      dimensionKey: row.dimension_key,
      metricValue: row.metric_value,
      sampleSize: Number(row.sample_size),
      contributingScopes: Number(row.contributing_scopes),
    }));
  }

  @Interval('leadflow-telemetry-retention', RETENTION_INTERVAL_MS)
  async enforceRetention(): Promise<void> {
    if (!this.isCollectionEnabled() || this.retentionRunning) return;
    this.retentionRunning = true;
    try {
      const cutoff = new Date();
      cutoff.setUTCDate(cutoff.getUTCDate() - this.retentionDays());
      const deleted = await this.dailyFacts.delete({
        observedOn: LessThan(cutoff.toISOString().slice(0, 10)),
      });
      if (deleted.affected) {
        this.logger.log(
          `LeadFlow product telemetry retention removed ${deleted.affected} expired daily facts.`,
        );
      }
      await this.dataSource.query(
        `
          DELETE FROM leadflow_telemetry_identity_links identity_link
          WHERE identity_link.opted_out_at IS NOT NULL
            AND identity_link.opted_out_at < $1
            AND NOT EXISTS (
              SELECT 1
              FROM leadflow_product_telemetry_daily fact
              WHERE fact.scope_pseudonym = identity_link.scope_pseudonym
            )
        `,
        [cutoff],
      );
    } catch (error) {
      this.logger.warn(
        `LeadFlow telemetry retention failed: ${
          error instanceof Error ? error.message : 'unknown_error'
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
    const clientFilter =
      scope.contextType === LeadFlowSettingsContextType.Client
        ? 'AND automation.agency_client_id = $5'
        : 'AND automation.agency_client_id IS NULL';
    const params =
      scope.contextType === LeadFlowSettingsContextType.Client
        ? [scope.tenantId, scope.workspaceId, from, to, scope.agencyClientId]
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
   * Area read and write the same rows for the same company. Identity links,
   * daily facts and telemetry audit stay keyed by the pre-existing
   * `(tenant, workspace, context_type, agency_client_id)` grain (no company
   * column there); aligning the collection grain is PRIV-02.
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
    } as unknown as FindOptionsWhere<T>;
  }

  private identityWhere(
    scope: TelemetryScope,
  ): FindOptionsWhere<LeadFlowTelemetryIdentityLinkEntity> {
    return this.scopeWhere(scope);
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

  private retentionDays() {
    const parsed = Number(
      process.env.LEADFLOW_PRODUCT_TELEMETRY_RETENTION_DAYS ??
        DEFAULT_RETENTION_DAYS,
    );
    return Number.isInteger(parsed) && parsed >= 7 && parsed <= 365
      ? parsed
      : DEFAULT_RETENTION_DAYS;
  }

  private kAnonymityThreshold() {
    const parsed = Number(
      process.env.LEADFLOW_PRODUCT_TELEMETRY_K_ANONYMITY ?? MINIMUM_K_ANONYMITY,
    );
    return Number.isInteger(parsed) && parsed >= MINIMUM_K_ANONYMITY
      ? parsed
      : MINIMUM_K_ANONYMITY;
  }
}

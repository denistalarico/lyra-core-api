// src/modules/platform-privacy/services/platform-telemetry-notice-seed.service.ts
//
// Seeds the neutral `platform_product_improvement_v1` consent notice into the
// existing `leadflow_telemetry_consent_notices` table (Lyra Social S1.4.8).
//
// No migration (D-14, S1.4.8 §21): `purpose_key` is a generic `varchar(80)`
// with no CHECK constraint, so a second purpose is new data, not new schema.
// The seeding pattern follows `HelpCenterSeedService`: platform-owned global
// registry content, written idempotently on application bootstrap, never
// blocking boot when the underlying table is not yet migrated.
//
// Deliberate non-behaviours:
//  - it NEVER touches `leadflow_product_improvement_v1` rows (notices or
//    consents). The legacy notice keeps its text, version and hash;
//  - it NEVER rewrites an existing neutral notice row's body/hash. A body
//    change must ship as a new `version`, because rewriting version 1 in
//    place would silently invalidate every acceptance already recorded
//    against that hash (D-4: "nenhuma linha gravada é reescrita").

import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { LeadFlowTelemetryConsentNoticeEntity } from '../../leadflow-privacy/entities';
import {
  CLIENT_AREA_ESSENTIAL_NOTICE_BODY,
  CLIENT_AREA_ESSENTIAL_NOTICE_TITLE,
  CLIENT_AREA_ESSENTIAL_NOTICE_VERSION,
  CLIENT_AREA_ESSENTIAL_PURPOSE_KEY,
  clientAreaEssentialNoticeContentHash,
  PLATFORM_ESSENTIAL_NOTICE_BODY,
  PLATFORM_ESSENTIAL_NOTICE_TITLE,
  PLATFORM_ESSENTIAL_NOTICE_VERSION,
  PLATFORM_ESSENTIAL_PURPOSE_KEY,
  platformEssentialNoticeContentHash,
  PLATFORM_PRODUCT_TELEMETRY_PURPOSE,
  PLATFORM_TELEMETRY_NOTICE_CATEGORIES,
  PLATFORM_TELEMETRY_NOTICE_K_ANONYMITY,
  PLATFORM_TELEMETRY_NOTICE_LOCALE,
  PLATFORM_TELEMETRY_NOTICE_RETENTION_DAYS,
  PLATFORM_TELEMETRY_NOTICE_TITLE,
  PLATFORM_TELEMETRY_NOTICE_BODY,
  PLATFORM_TELEMETRY_NOTICE_VERSION,
  PLATFORM_TELEMETRY_NOTICE_V2_BODY,
  PLATFORM_TELEMETRY_NOTICE_V2_TITLE,
  PLATFORM_TELEMETRY_NOTICE_V2_VERSION,
  PLATFORM_TELEMETRY_NOTICE_V1_CATEGORIES,
  PLATFORM_TELEMETRY_NOTICE_V1_TITLE,
  PLATFORM_TELEMETRY_NOTICE_V1_BODY,
  platformTelemetryNoticeContentHash,
  platformTelemetryNoticeV1ContentHash,
  platformTelemetryNoticeV2ContentHash,
} from '../platform-telemetry-purpose';
import {
  noticeBodyContentHash,
  PLATFORM_CONTRIBUTION_NOTICE_V4_BODY,
  PLATFORM_CONTRIBUTION_NOTICE_V4_CATEGORIES,
  PLATFORM_CONTRIBUTION_NOTICE_V4_MIN_COMPANIES,
  PLATFORM_CONTRIBUTION_NOTICE_V4_RETENTION_DAYS,
  PLATFORM_CONTRIBUTION_NOTICE_V4_TITLE,
  PLATFORM_CONTRIBUTION_NOTICE_V4_VERSION,
  PLATFORM_ESSENTIAL_NOTICE_V2_BODY,
  PLATFORM_ESSENTIAL_NOTICE_V2_TITLE,
  PLATFORM_ESSENTIAL_NOTICE_V2_VERSION,
  PLATFORM_ESSENTIAL_NOTICE_V3_BODY,
  PLATFORM_ESSENTIAL_NOTICE_V3_TITLE,
  PLATFORM_ESSENTIAL_NOTICE_V3_VERSION,
  PLATFORM_MARKETING_NOTICE_V1_BODY,
  PLATFORM_MARKETING_NOTICE_V1_TITLE,
  PLATFORM_MARKETING_NOTICE_V1_VERSION,
} from '../privacy-notice-texts';
import { PLATFORM_MARKETING_COMMUNICATIONS_PURPOSE } from '../privacy-core/privacy-purposes';

const V1_VERSION = 1;
const V1_RETENTION_DAYS = 90;
const V1_K_ANONYMITY = 5;

export type PlatformTelemetryNoticeSeedResult =
  | { action: 'created' }
  | { action: 'unchanged' }
  | { action: 'approved' }
  | { action: 'skipped'; reason: string };

@Injectable()
export class PlatformTelemetryNoticeSeedService implements OnApplicationBootstrap {
  private readonly logger = new Logger(PlatformTelemetryNoticeSeedService.name);

  constructor(
    @InjectRepository(LeadFlowTelemetryConsentNoticeEntity, 'agency')
    private readonly notices: Repository<LeadFlowTelemetryConsentNoticeEntity>,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env.PLATFORM_TELEMETRY_NOTICE_SEED_ON_BOOT === 'false') {
      return;
    }

    try {
      const v1 = await this.seedV1();
      if (v1.action === 'created') {
        this.logger.log(
          `Seeded neutral telemetry notice ${PLATFORM_PRODUCT_TELEMETRY_PURPOSE} v${V1_VERSION}.`,
        );
      }

      await this.seedV2();
      const current = await this.seed();
      if (current.action === 'created') {
        this.logger.log(
          `Seeded neutral telemetry notice ${PLATFORM_PRODUCT_TELEMETRY_PURPOSE} v${PLATFORM_TELEMETRY_NOTICE_VERSION}.`,
        );
      }

      const essential = await this.seedEssentialNotice();
      if (essential.action === 'created') {
        this.logger.log(
          `Seeded ${CLIENT_AREA_ESSENTIAL_PURPOSE_KEY} v${CLIENT_AREA_ESSENTIAL_NOTICE_VERSION}.`,
        );
      }

      const platformEssential = await this.seedPlatformEssentialNotice();
      if (platformEssential.action === 'created') {
        this.logger.log(
          `Seeded ${PLATFORM_ESSENTIAL_PURPOSE_KEY} v${PLATFORM_ESSENTIAL_NOTICE_VERSION}.`,
        );
      }

      // PRIV-03 — essential v2 stays seeded `provisional` as history.
      const essentialV2 = await this.seedPlatformEssentialNoticeV2();
      if (essentialV2.action === 'created') {
        this.logger.log(
          `Seeded ${PLATFORM_ESSENTIAL_PURPOSE_KEY} v${PLATFORM_ESSENTIAL_NOTICE_V2_VERSION}.`,
        );
      }

      // PRIV-D21 — legally approved set (essential v3, contribution v4
      // promoted, marketing opt-in v1).
      const approved = [
        await this.seedPlatformEssentialNoticeV3(),
        await this.seedContributionNoticeV4Approved(),
        await this.seedMarketingNoticeV1(),
      ];
      if (approved.some((result) => result.action !== 'unchanged')) {
        this.logger.log(
          `Seeded/approved PRIV-D21 notices (${PLATFORM_ESSENTIAL_PURPOSE_KEY} v${PLATFORM_ESSENTIAL_NOTICE_V3_VERSION}, ${PLATFORM_PRODUCT_TELEMETRY_PURPOSE} v${PLATFORM_CONTRIBUTION_NOTICE_V4_VERSION}, ${PLATFORM_MARKETING_COMMUNICATIONS_PURPOSE} v${PLATFORM_MARKETING_NOTICE_V1_VERSION}).`,
        );
      }
    } catch (error) {
      // Never block boot on registry content (e.g. migration not yet applied).
      this.logger.warn(
        `Neutral telemetry notice seed skipped: ${(error as Error).message}`,
      );
    }
  }

  /**
   * Idempotent. Returns `unchanged` when the row already exists — including
   * when its stored body differs from the constant, because rewriting a
   * notice that consents already point at is exactly what D-4 forbids.
   *
   * Seeds the CURRENT version — `PLATFORM_TELEMETRY_NOTICE_VERSION` (3, since
   * the Google OAuth review) — never the original v1. `seedV1` below is what keeps v1 present for
   * a deployment that has never booted this service before; it is a distinct
   * method rather than a loop over versions so that "the version this seeds"
   * is never ambiguous from the call site.
   */
  async seed(): Promise<PlatformTelemetryNoticeSeedResult> {
    return this.seedVersion({
      version: PLATFORM_TELEMETRY_NOTICE_VERSION,
      title: PLATFORM_TELEMETRY_NOTICE_TITLE,
      body: PLATFORM_TELEMETRY_NOTICE_BODY,
      contentHash: platformTelemetryNoticeContentHash(),
      categories: PLATFORM_TELEMETRY_NOTICE_CATEGORIES,
      retentionDays: PLATFORM_TELEMETRY_NOTICE_RETENTION_DAYS,
      kAnonymityThreshold: PLATFORM_TELEMETRY_NOTICE_K_ANONYMITY,
      // I6.2: live enough for an explicit user opt-in, not yet formally
      // cleared by legal. `isNoticeClearedForConsent` treats this exactly
      // like `'approved'` for both `optIn` and `collectSnapshot` — the
      // platform gate (`LEADFLOW_PRODUCT_TELEMETRY_ENABLED`), which stays
      // off, is what actually keeps production from collecting before formal
      // sign-off. Flipping this to `'approved'` remains a legal decision,
      // never a code change.
      legalReviewStatus: 'provisional',
    });
  }

  /**
   * Seeds the original version 1 row, exactly as migration 1788200000000's
   * sibling would have written it, so a fresh environment still has it present
   * as history even though it is no longer the version anyone resolves
   * against for a new acceptance.
   */
  /** Version 2, exactly as I6.2 shipped it, kept present as history. */
  private async seedV2(): Promise<PlatformTelemetryNoticeSeedResult> {
    return this.seedVersion({
      version: PLATFORM_TELEMETRY_NOTICE_V2_VERSION,
      title: PLATFORM_TELEMETRY_NOTICE_V2_TITLE,
      body: PLATFORM_TELEMETRY_NOTICE_V2_BODY,
      contentHash: platformTelemetryNoticeV2ContentHash(),
      categories: PLATFORM_TELEMETRY_NOTICE_CATEGORIES,
      retentionDays: PLATFORM_TELEMETRY_NOTICE_RETENTION_DAYS,
      kAnonymityThreshold: PLATFORM_TELEMETRY_NOTICE_K_ANONYMITY,
      legalReviewStatus: 'provisional',
    });
  }

  /**
   * Client-area essential notice v2: the v1 placeholder plus the provider
   * restriction clause. Still `pending`: the essential text awaits legal
   * approval (EXT-CA-4) and only `approved` releases its acceptance.
   */
  async seedEssentialNotice(): Promise<PlatformTelemetryNoticeSeedResult> {
    return this.seedVersion({
      purposeKey: CLIENT_AREA_ESSENTIAL_PURPOSE_KEY,
      version: CLIENT_AREA_ESSENTIAL_NOTICE_VERSION,
      title: CLIENT_AREA_ESSENTIAL_NOTICE_TITLE,
      body: CLIENT_AREA_ESSENTIAL_NOTICE_BODY,
      contentHash: clientAreaEssentialNoticeContentHash(),
      categories: [],
      retentionDays: 365,
      kAnonymityThreshold: 5,
      legalReviewStatus: 'pending',
    });
  }

  /**
   * PRIV-01 — the canonical essential notice (LeadFlow + Social), `pending`.
   * Never `approved` from code: approval is a legal act recorded in data.
   */
  async seedPlatformEssentialNotice(): Promise<PlatformTelemetryNoticeSeedResult> {
    return this.seedVersion({
      purposeKey: PLATFORM_ESSENTIAL_PURPOSE_KEY,
      version: PLATFORM_ESSENTIAL_NOTICE_VERSION,
      title: PLATFORM_ESSENTIAL_NOTICE_TITLE,
      body: PLATFORM_ESSENTIAL_NOTICE_BODY,
      contentHash: platformEssentialNoticeContentHash(),
      categories: [],
      retentionDays: 365,
      kAnonymityThreshold: 5,
      legalReviewStatus: 'pending',
    });
  }

  /**
   * PRIV-03 — shared essential notice (LeadFlow + Social), editorial base under
   * legal review. `provisional`: acceptable only in an isolated non-production
   * environment that opts in; never in production (`isNoticeLegallyEligible`).
   */
  async seedPlatformEssentialNoticeV2(): Promise<PlatformTelemetryNoticeSeedResult> {
    return this.seedVersion({
      purposeKey: PLATFORM_ESSENTIAL_PURPOSE_KEY,
      version: PLATFORM_ESSENTIAL_NOTICE_V2_VERSION,
      title: PLATFORM_ESSENTIAL_NOTICE_V2_TITLE,
      body: PLATFORM_ESSENTIAL_NOTICE_V2_BODY,
      contentHash: noticeBodyContentHash(PLATFORM_ESSENTIAL_NOTICE_V2_BODY),
      categories: [],
      retentionDays: 365,
      kAnonymityThreshold: PLATFORM_CONTRIBUTION_NOTICE_V4_MIN_COMPANIES,
      legalReviewStatus: 'provisional',
    });
  }

  /**
   * PRIV-03 — contribution notice v4: categories = the PRIV-02 allowlists
   * (automation metrics included), real disclosure parameters, 90-day
   * retention, commercial use of statistical products. `provisional`.
   */
  async seedContributionNoticeV4(): Promise<PlatformTelemetryNoticeSeedResult> {
    return this.seedVersion({
      version: PLATFORM_CONTRIBUTION_NOTICE_V4_VERSION,
      title: PLATFORM_CONTRIBUTION_NOTICE_V4_TITLE,
      body: PLATFORM_CONTRIBUTION_NOTICE_V4_BODY,
      contentHash: noticeBodyContentHash(PLATFORM_CONTRIBUTION_NOTICE_V4_BODY),
      categories: PLATFORM_CONTRIBUTION_NOTICE_V4_CATEGORIES,
      retentionDays: PLATFORM_CONTRIBUTION_NOTICE_V4_RETENTION_DAYS,
      kAnonymityThreshold: PLATFORM_CONTRIBUTION_NOTICE_V4_MIN_COMPANIES,
      legalReviewStatus: 'provisional',
    });
  }

  /** PRIV-D21 — essential v3: v2 + the Terms/Policy declaration. Approved. */
  async seedPlatformEssentialNoticeV3(): Promise<PlatformTelemetryNoticeSeedResult> {
    return this.seedVersion({
      purposeKey: PLATFORM_ESSENTIAL_PURPOSE_KEY,
      version: PLATFORM_ESSENTIAL_NOTICE_V3_VERSION,
      title: PLATFORM_ESSENTIAL_NOTICE_V3_TITLE,
      body: PLATFORM_ESSENTIAL_NOTICE_V3_BODY,
      contentHash: noticeBodyContentHash(PLATFORM_ESSENTIAL_NOTICE_V3_BODY),
      categories: [],
      retentionDays: 365,
      kAnonymityThreshold: PLATFORM_CONTRIBUTION_NOTICE_V4_MIN_COMPANIES,
      legalReviewStatus: 'approved',
    });
  }

  /**
   * PRIV-D21 — contribution v4, same text and hash, legally approved: creates
   * it approved on a fresh database, promotes the `provisional` row otherwise.
   */
  async seedContributionNoticeV4Approved(): Promise<PlatformTelemetryNoticeSeedResult> {
    return this.seedVersion({
      version: PLATFORM_CONTRIBUTION_NOTICE_V4_VERSION,
      title: PLATFORM_CONTRIBUTION_NOTICE_V4_TITLE,
      body: PLATFORM_CONTRIBUTION_NOTICE_V4_BODY,
      contentHash: noticeBodyContentHash(PLATFORM_CONTRIBUTION_NOTICE_V4_BODY),
      categories: PLATFORM_CONTRIBUTION_NOTICE_V4_CATEGORIES,
      retentionDays: PLATFORM_CONTRIBUTION_NOTICE_V4_RETENTION_DAYS,
      kAnonymityThreshold: PLATFORM_CONTRIBUTION_NOTICE_V4_MIN_COMPANIES,
      legalReviewStatus: 'approved',
    });
  }

  /** PRIV-D21 — optional marketing opt-in, approved. */
  async seedMarketingNoticeV1(): Promise<PlatformTelemetryNoticeSeedResult> {
    return this.seedVersion({
      purposeKey: PLATFORM_MARKETING_COMMUNICATIONS_PURPOSE,
      version: PLATFORM_MARKETING_NOTICE_V1_VERSION,
      title: PLATFORM_MARKETING_NOTICE_V1_TITLE,
      body: PLATFORM_MARKETING_NOTICE_V1_BODY,
      contentHash: noticeBodyContentHash(PLATFORM_MARKETING_NOTICE_V1_BODY),
      categories: [],
      retentionDays: 365,
      kAnonymityThreshold: PLATFORM_CONTRIBUTION_NOTICE_V4_MIN_COMPANIES,
      legalReviewStatus: 'approved',
    });
  }

  private async seedV1(): Promise<PlatformTelemetryNoticeSeedResult> {
    return this.seedVersion({
      version: V1_VERSION,
      title: PLATFORM_TELEMETRY_NOTICE_V1_TITLE,
      body: PLATFORM_TELEMETRY_NOTICE_V1_BODY,
      contentHash: platformTelemetryNoticeV1ContentHash(),
      categories: PLATFORM_TELEMETRY_NOTICE_V1_CATEGORIES,
      retentionDays: V1_RETENTION_DAYS,
      kAnonymityThreshold: V1_K_ANONYMITY,
      legalReviewStatus: 'pending',
    });
  }

  private async seedVersion(input: {
    purposeKey?: string;
    version: number;
    title: string;
    body: string;
    contentHash: string;
    categories: readonly string[];
    retentionDays: number;
    kAnonymityThreshold: number;
    legalReviewStatus: 'pending' | 'provisional' | 'approved' | 'rejected';
  }): Promise<PlatformTelemetryNoticeSeedResult> {
    const purposeKey = input.purposeKey ?? PLATFORM_PRODUCT_TELEMETRY_PURPOSE;
    const existing = await this.notices.findOne({
      where: {
        purposeKey,
        version: input.version,
        locale: PLATFORM_TELEMETRY_NOTICE_LOCALE,
      },
    });

    if (existing) {
      if (existing.contentHash !== input.contentHash) {
        this.logger.warn(
          `Neutral telemetry notice v${input.version} exists with a different content hash. ` +
            'Leaving the stored row untouched — a text change must ship as a new version, ' +
            'never as an in-place rewrite of a notice consents already reference.',
        );
        return { action: 'unchanged' };
      }
      // Approval is the only in-place change, and only forward: the same
      // text (same hash) moves from pending/provisional to approved. Never
      // demotes, never touches a `rejected` row.
      if (
        input.legalReviewStatus === 'approved' &&
        (existing.legalReviewStatus === 'pending' ||
          existing.legalReviewStatus === 'provisional')
      ) {
        await this.notices.update(
          { id: existing.id },
          { legalReviewStatus: 'approved' },
        );
        return { action: 'approved' };
      }
      return { action: 'unchanged' };
    }

    await this.notices.save(
      this.notices.create({
        purposeKey,
        version: input.version,
        locale: PLATFORM_TELEMETRY_NOTICE_LOCALE,
        title: input.title,
        body: input.body,
        contentHash: input.contentHash,
        categories: [...input.categories],
        retentionDays: input.retentionDays,
        kAnonymityThreshold: input.kAnonymityThreshold,
        legalReviewStatus: input.legalReviewStatus,
        status: 'active',
        effectiveAt: new Date(),
      }),
    );

    return { action: 'created' };
  }
}

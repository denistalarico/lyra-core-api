// PRIV-03 — the shared notices must stay true to the implementation. Every
// assertion here ties a sentence of the legal text to the code that makes it
// true, so a configuration or policy change that would make the notice in
// force materially wrong breaks the build instead of shipping silently.

import { BENCHMARK_DISCLOSURE_POLICY } from '../../common/intelligence/intelligence-benchmark';
import {
  CONTRIBUTION_DIMENSION_CATEGORIES,
  CONTRIBUTION_DISCLOSURE_FLOOR,
  CONTRIBUTION_NOTICE_CATEGORIES,
  CONTRIBUTION_SOURCE_POLICIES,
  contributionRetentionDays,
  DEFAULT_CONTRIBUTION_RETENTION_DAYS,
  getPrivacyPurpose,
  isNoticeLegallyEligible,
  LEADFLOW_AUTOMATION_METRIC_KEYS,
  MAX_CONTRIBUTION_RETENTION_DAYS,
  PLATFORM_MODEL_LEARNING_PURPOSE,
  privacyActorNameResolver,
  privacyExperience,
  privacyLegalReferences,
  toPrivacyHistoryEvent,
} from './privacy-core';
import {
  NOTICE_DECLARATION_HEADING,
  noticeBodyContentHash,
  PLATFORM_CONTRIBUTION_NOTICE_V4_BODY,
  PLATFORM_CONTRIBUTION_NOTICE_V4_CATEGORIES,
  PLATFORM_CONTRIBUTION_NOTICE_V4_MIN_COMPANIES,
  PLATFORM_CONTRIBUTION_NOTICE_V4_MIN_ORGANIZATIONS,
  PLATFORM_CONTRIBUTION_NOTICE_V4_RETENTION_DAYS,
  PLATFORM_CONTRIBUTION_NOTICE_V4_VERSION,
  PLATFORM_ESSENTIAL_NOTICE_V2_BODY,
  PLATFORM_ESSENTIAL_NOTICE_V2_VERSION,
  PLATFORM_ESSENTIAL_NOTICE_V3_BODY,
  PLATFORM_ESSENTIAL_TERMS_DECLARATION,
  PLATFORM_MARKETING_NOTICE_V1_BODY,
} from './privacy-notice-texts';
import { PLATFORM_TELEMETRY_NOTICE_VERSION } from './platform-telemetry-purpose';
import { PlatformTelemetryNoticeSeedService } from './services/platform-telemetry-notice-seed.service';

function noticesMock() {
  return {
    findOne: jest.fn().mockResolvedValue(null),
    create: jest.fn((value: Record<string, unknown>) => ({ ...value })),
    save: jest.fn((value: Record<string, unknown>) => Promise.resolve(value)),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
  };
}

const BODIES = {
  essential: PLATFORM_ESSENTIAL_NOTICE_V3_BODY,
  contribution: PLATFORM_CONTRIBUTION_NOTICE_V4_BODY,
  marketing: PLATFORM_MARKETING_NOTICE_V1_BODY,
};

describe('PRIV-03 shared notices', () => {
  describe('versioning and immutability', () => {
    it('ships new versions above every earlier one (no retroactive rewrite)', () => {
      expect(PLATFORM_ESSENTIAL_NOTICE_V2_VERSION).toBe(2);
      expect(PLATFORM_CONTRIBUTION_NOTICE_V4_VERSION).toBeGreaterThan(
        PLATFORM_TELEMETRY_NOTICE_VERSION,
      );
    });

    it('pins the hash of each body (a text edit must become a new version)', () => {
      expect(noticeBodyContentHash(PLATFORM_ESSENTIAL_NOTICE_V2_BODY)).toBe(
        'f08667fb3003b067618b96142be95a14bc84e7596bc9788a1f84cff05cb86119',
      );
      expect(noticeBodyContentHash(PLATFORM_CONTRIBUTION_NOTICE_V4_BODY)).toBe(
        'ed7a79a2cc816a74efd2a94c4ce3fd77e5419e98cdab378a3387e0b28e8330a2',
      );
      expect(noticeBodyContentHash(PLATFORM_ESSENTIAL_NOTICE_V3_BODY)).toBe(
        '8cbbb1a155511f2713f43043b05507b2a726463af37a34d9b480781e0409adc4',
      );
      expect(noticeBodyContentHash(PLATFORM_MARKETING_NOTICE_V1_BODY)).toBe(
        '843c30e2427fba93b35209cb795c73dc71b16f453671131aae8e67b77af87662',
      );
    });

    it('essential v3 is v2 plus a separate Terms/Policy declaration', () => {
      expect(PLATFORM_ESSENTIAL_NOTICE_V3_BODY).toBe(
        `${PLATFORM_ESSENTIAL_NOTICE_V2_BODY}\n\n${PLATFORM_ESSENTIAL_TERMS_DECLARATION}`,
      );
      expect(PLATFORM_ESSENTIAL_TERMS_DECLARATION).toContain('Termos de Uso');
      expect(PLATFORM_ESSENTIAL_TERMS_DECLARATION).toContain(
        'Política de Privacidade',
      );
    });

    it('PRIV-D21: seeds the approved set and promotes contribution v4 in place', async () => {
      const notices = noticesMock();
      const service = new PlatformTelemetryNoticeSeedService(notices as never);
      await service.seedPlatformEssentialNoticeV3();
      await service.seedMarketingNoticeV1();
      const rows = (
        notices.save.mock.calls as Array<[Record<string, unknown>]>
      ).map(([row]) => row);
      expect(rows.map((row) => [row.purposeKey, row.version])).toEqual([
        ['platform_essential_processing', 3],
        ['platform_marketing_communications_v1', 1],
      ]);
      expect(rows.every((row) => row.legalReviewStatus === 'approved')).toBe(
        true,
      );

      const existing = {
        id: 'n-4',
        contentHash: noticeBodyContentHash(
          PLATFORM_CONTRIBUTION_NOTICE_V4_BODY,
        ),
        legalReviewStatus: 'provisional',
      };
      notices.findOne.mockResolvedValueOnce(existing);
      await expect(service.seedContributionNoticeV4Approved()).resolves.toEqual(
        {
          action: 'approved',
        },
      );
      expect(notices.update).toHaveBeenCalledWith(
        { id: 'n-4' },
        { legalReviewStatus: 'approved' },
      );

      // Never a rewrite of another text, never a promotion of a rejected row.
      notices.update.mockClear();
      notices.findOne.mockResolvedValueOnce({ ...existing, contentHash: 'x' });
      await service.seedContributionNoticeV4Approved();
      notices.findOne.mockResolvedValueOnce({
        ...existing,
        legalReviewStatus: 'rejected',
      });
      await service.seedContributionNoticeV4Approved();
      expect(notices.update).not.toHaveBeenCalled();
    });

    it('PRIV-03 seeders keep essential v2 and the original v4 provisional (history)', async () => {
      const notices = noticesMock();
      const service = new PlatformTelemetryNoticeSeedService(notices as never);
      await service.seedPlatformEssentialNoticeV2();
      await service.seedContributionNoticeV4();
      const rows = (
        notices.save.mock.calls as Array<[Record<string, unknown>]>
      ).map(([row]) => row);
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.legalReviewStatus).toBe('provisional');
        expect(row.contentHash).toBe(noticeBodyContentHash(row.body as string));
      }
      expect(rows[0]).toMatchObject({
        purposeKey: 'platform_essential_processing',
        version: 2,
        categories: [],
      });
      expect(rows[1]).toMatchObject({
        purposeKey: 'platform_product_improvement_v1',
        version: 4,
        retentionDays: 90,
        kAnonymityThreshold: 10,
      });
    });

    it('never makes a provisional notice acceptable in production', () => {
      expect(
        isNoticeLegallyEligible('provisional', {
          NODE_ENV: 'production',
          PRIVACY_ALLOW_PROVISIONAL_NOTICES: 'true',
        }),
      ).toBe(false);
      expect(isNoticeLegallyEligible('provisional', {})).toBe(false);
      expect(
        isNoticeLegallyEligible('provisional', {
          NODE_ENV: 'test',
          PRIVACY_ALLOW_PROVISIONAL_NOTICES: 'true',
        }),
      ).toBe(true);
    });
  });

  describe('text ↔ code', () => {
    it('lists exactly the PRIV-02 allowlists, automation metrics included', () => {
      const allowlisted = [...CONTRIBUTION_SOURCE_POLICIES.values()].flatMap(
        (policy) => [...policy.metricKeys],
      );
      expect([...PLATFORM_CONTRIBUTION_NOTICE_V4_CATEGORIES].sort()).toEqual(
        [...allowlisted, ...CONTRIBUTION_DIMENSION_CATEGORIES].sort(),
      );
      expect([...CONTRIBUTION_NOTICE_CATEGORIES].sort()).toEqual(
        [...PLATFORM_CONTRIBUTION_NOTICE_V4_CATEGORIES].sort(),
      );
      for (const metric of LEADFLOW_AUTOMATION_METRIC_KEYS) {
        expect(PLATFORM_CONTRIBUTION_NOTICE_V4_CATEGORIES).toContain(metric);
      }
    });

    it('only ever allows Meta and internal LeadFlow origins (Google excluded)', () => {
      const origins = [...CONTRIBUTION_SOURCE_POLICIES.values()].flatMap(
        (policy) => [...policy.dataOrigins],
      );
      expect(origins.sort()).toEqual(['lyra_leadflow', 'meta_ads']);
      expect(BODIES.contribution).toContain(
        'Dados provenientes das integrações com serviços do Google.',
      );
    });

    it('states the disclosure parameters actually enforced', () => {
      expect(PLATFORM_CONTRIBUTION_NOTICE_V4_MIN_COMPANIES).toBe(
        BENCHMARK_DISCLOSURE_POLICY.minContributors,
      );
      expect(PLATFORM_CONTRIBUTION_NOTICE_V4_MIN_COMPANIES).toBe(
        CONTRIBUTION_DISCLOSURE_FLOOR,
      );
      expect(PLATFORM_CONTRIBUTION_NOTICE_V4_MIN_ORGANIZATIONS).toBe(
        BENCHMARK_DISCLOSURE_POLICY.minControlGroups,
      );
      expect(BODIES.contribution).toContain(
        'pelo menos 10 empresas pertencentes a 3 organizações independentes',
      );
      expect(BENCHMARK_DISCLOSURE_POLICY.maxControlGroupShare).toBeLessThan(1);
      expect(BENCHMARK_DISCLOSURE_POLICY.significantFigures).toBeGreaterThan(0);
    });

    it('states a retention no configuration can exceed', () => {
      expect(PLATFORM_CONTRIBUTION_NOTICE_V4_RETENTION_DAYS).toBe(
        DEFAULT_CONTRIBUTION_RETENTION_DAYS,
      );
      expect(MAX_CONTRIBUTION_RETENTION_DAYS).toBe(
        PLATFORM_CONTRIBUTION_NOTICE_V4_RETENTION_DAYS,
      );
      expect(BODIES.contribution).toContain('até 90 dias');
      expect(
        contributionRetentionDays({
          LEADFLOW_PRODUCT_TELEMETRY_RETENTION_DAYS: '365',
        }),
      ).toBe(90);
      expect(
        contributionRetentionDays({
          LEADFLOW_PRODUCT_TELEMETRY_RETENTION_DAYS: '91',
        }),
      ).toBe(90);
      expect(
        contributionRetentionDays({
          LEADFLOW_PRODUCT_TELEMETRY_RETENTION_DAYS: '30',
        }),
      ).toBe(30);
    });

    it('never claims anonymisation, absolute security or vendor guarantees', () => {
      for (const body of Object.values(BODIES)) {
        expect(body).not.toMatch(/an[oô]nim/i);
        expect(body).not.toMatch(/garant(imos|ia absoluta)|100%|jamais/i);
        expect(body).not.toMatch(/backups?/i);
      }
      expect(BODIES.contribution).toContain('pseudonimizada');
    });

    it('keeps training outside both notices and the purpose closed', () => {
      expect(BODIES.contribution).toContain(
        'Esta autorização não abrange o treinamento ou ajuste de modelos próprios',
      );
      expect(BODIES.essential).toContain(
        'não autoriza automaticamente a utilização dessas informações para inteligência coletiva ou treinamento',
      );
      expect(getPrivacyPurpose(PLATFORM_MODEL_LEARNING_PURPOSE)).toMatchObject({
        acceptsNewAcceptance: false,
        unavailableReason: 'governance_not_implemented',
      });
    });

    it('covers LeadFlow and Social in one essential notice', () => {
      expect(BODIES.essential.split('\n')[0]).toBe(
        'Lyra Platform — LeadFlow e Social.',
      );
      expect(BODIES.essential).toContain(
        'Este aviso abrange os produtos LeadFlow e Social',
      );
    });
  });

  describe('safe document format', () => {
    it('contains no markup that could execute', () => {
      for (const body of Object.values(BODIES)) {
        expect(body).not.toMatch(/[<>]/);
        expect(body).not.toMatch(/javascript:|\]\(|\bhref\b/i);
      }
    });

    it('ends with the declarations the checkboxes show (hashed with the text)', () => {
      for (const body of Object.values(BODIES)) {
        const index = body.lastIndexOf(`${NOTICE_DECLARATION_HEADING}\n\n`);
        expect(index).toBeGreaterThan(0);
        const declarations = body
          .slice(index + NOTICE_DECLARATION_HEADING.length + 2)
          .split('\n\n');
        for (const declaration of declarations) {
          expect(declaration.length).toBeGreaterThan(40);
          expect(declaration).not.toContain('\n');
        }
      }
      expect(
        BODIES.essential
          .slice(BODIES.essential.lastIndexOf('## '))
          .split('\n\n'),
      ).toHaveLength(3); // heading + two declarations
    });
  });

  describe('presentation contract', () => {
    it('never auto-opens the Wizard unless explicitly enabled', () => {
      expect(privacyExperience({})).toEqual({ wizardAutoOpen: false });
      expect(privacyExperience({ PRIVACY_WIZARD_ENABLED: 'true' })).toEqual({
        wizardAutoOpen: true,
      });
    });

    it('links the configured https pages, approved (PRIV-D21)', () => {
      const legal = privacyLegalReferences({});
      expect(legal.privacyContact).toBe('privacy@lyrasuite.com');
      expect(legal.documents.map((document) => document.url)).toEqual([
        'https://lyrasuite.com/terms/',
        'https://lyrasuite.com/privacy/',
      ]);
      expect(legal.documents.every((d) => d.legallyApproved)).toBe(true);
      expect(
        privacyLegalReferences({
          TERMS_OF_SERVICE_URL: 'https://www.lyrasuite.com/terms',
          PRIVACY_POLICY_URL: 'http://insecure.example/privacy',
        }).documents.map((document) => document.url),
      ).toEqual([
        'https://www.lyrasuite.com/terms',
        'https://lyrasuite.com/privacy/',
      ]);
      // A non-https override is ignored.
      expect(
        privacyLegalReferences({ PLATFORM_PUBLIC_SITE_URL: 'javascript:x' })
          .documents[0].url,
      ).toBe('https://lyrasuite.com/terms/');
    });

    it('shows the responsible person by name only, never the user id', async () => {
      const find = jest.fn().mockResolvedValue([
        { userId: 'u-1', displayName: '  Ana Owner ' },
        { userId: 'u-2', displayName: '' },
      ]);
      const resolve = privacyActorNameResolver(
        { getRepository: () => ({ find }) } as never,
        'tenant-1',
      );
      const names = await resolve(['u-1', 'u-2', null, 'u-1']);
      expect(names).toEqual({ 'u-1': 'Ana Owner' });
      const event = toPrivacyHistoryEvent(
        {
          id: 'row-1',
          purposeKey: 'platform_essential_processing',
          status: 'opted_in',
          reasonCode: null,
          actorUserId: 'u-1',
          actorSurface: 'agency',
          actorCapacity: 'agency_owner_own_context',
          noticeId: 'n-1',
          noticeVersion: 2,
          noticeContentHash: 'a'.repeat(64),
          occurredAt: new Date('2026-11-29T10:00:00.000Z'),
        } as never,
        names,
      );
      expect(event).toEqual({
        id: 'row-1',
        purposeKey: 'platform_essential_processing',
        status: 'opted_in',
        reasonCode: null,
        actorSurface: 'agency',
        actorCapacity: 'agency_owner_own_context',
        actorName: 'Ana Owner',
        noticeVersion: 2,
        occurredAt: '2026-11-29T10:00:00.000Z',
      });
      expect(JSON.stringify(event)).not.toContain('u-1');
      expect(JSON.stringify(event)).not.toContain('a'.repeat(64));
    });

    it('never fails a privacy read because a name cannot be resolved', async () => {
      const resolve = privacyActorNameResolver(
        {
          getRepository: () => {
            throw new Error('no metadata');
          },
        } as never,
        'tenant-1',
      );
      await expect(resolve(['u-1'])).resolves.toEqual({});
    });
  });
});

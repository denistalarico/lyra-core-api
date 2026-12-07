// agency-settings.service pulls otplib (ESM); the purge does not use it.
jest.mock('../agency/agency-settings.service', () => ({
  AgencySettingsService: class {},
}));

import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { describePostgresIntegration } from '../../testing/postgres-integration';
import { FinanceFiscalProfile } from '../finance/entities/finance-fiscal-profile.entity';
import { FiscalIntakeRequestEntity } from './entities/fiscal-intake-request.entity';
import { FiscalProfileAuditEventEntity } from './entities/fiscal-profile-audit-event.entity';
import { FiscalCertificateCrypto } from './fiscal-certificate.crypto';
import { FiscalIntakeService } from './fiscal-intake.service';

/**
 * FIS-05A, criterion 5: `purgeAbandonedCredentials` against real tables
 * (throwaway schema of the disposable database). The values below are
 * placeholders, not ciphertext of any real certificate or password.
 */
const run = describePostgresIntegration();

run('Fiscal intake credential purge (disposable PostgreSQL)', () => {
  const schema = `fiscal_purge_${randomUUID().replace(/-/g, '')}`;
  const connection = {
    type: 'postgres' as const,
    host: process.env.AGENCY_DB_HOST,
    port: Number(process.env.AGENCY_DB_PORT),
    username: process.env.AGENCY_DB_USERNAME,
    password: process.env.AGENCY_DB_PASSWORD,
    database: process.env.AGENCY_DB_NAME,
  };
  const ctx = { tenantId: randomUUID(), workspaceId: randomUUID() };
  const now = new Date('2026-12-07T06:30:00Z');
  const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);
  const PLACEHOLDER = {
    certificateEncrypted: Buffer.from('placeholder-certificate'),
    certificatePasswordEncrypted: 'placeholder-certificate-password',
    municipalPortalPasswordEncrypted: 'placeholder-portal-password',
  };

  let admin: DataSource;
  let db: DataSource;
  let service: FiscalIntakeService;
  const ids: Record<string, string> = {};

  const secretsOf = async (id: string) =>
    db
      .getRepository(FiscalIntakeRequestEntity)
      .createQueryBuilder('r')
      .addSelect([
        'r.certificateEncrypted',
        'r.certificatePasswordEncrypted',
        'r.municipalPortalPasswordEncrypted',
      ])
      .where('r.id = :id', { id })
      .getOneOrFail();

  beforeAll(async () => {
    admin = await new DataSource(connection).initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    db = await new DataSource({
      ...connection,
      schema,
      synchronize: true,
      entities: [
        FinanceFiscalProfile,
        FiscalIntakeRequestEntity,
        FiscalProfileAuditEventEntity,
      ],
    }).initialize();

    service = new FiscalIntakeService(
      db.getRepository(FiscalIntakeRequestEntity),
      db.getRepository(FiscalProfileAuditEventEntity),
      db.getRepository(FinanceFiscalProfile),
      {} as never,
      db,
      new FiscalCertificateCrypto(),
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    const requests = db.getRepository(FiscalIntakeRequestEntity);
    const request = (
      status: FiscalIntakeRequestEntity['status'],
      submittedAt: Date | null,
      secrets: Partial<typeof PLACEHOLDER>,
    ) =>
      requests.save(
        requests.create({
          ...ctx,
          status,
          submittedAt,
          tokenHash: randomUUID().replace(/-/g, ''),
          expiresAt: daysAgo(-7),
          certificateMeta: secrets.certificateEncrypted
            ? { cnpj: '12ABC34501DE35' }
            : null,
          ...secrets,
        } as Partial<FiscalIntakeRequestEntity>),
      );

    ids.stale = (await request('submitted', daysAgo(31), PLACEHOLDER)).id;
    ids.recent = (await request('submitted', daysAgo(5), PLACEHOLDER)).id;
    ids.approved = (
      await request('approved', daysAgo(40), {
        certificateEncrypted: PLACEHOLDER.certificateEncrypted,
        certificatePasswordEncrypted: PLACEHOLDER.certificatePasswordEncrypted,
      })
    ).id;
    ids.open = (await request('open', null, {})).id;

    const profiles = db.getRepository(FinanceFiscalProfile);
    ids.profile = (
      await profiles.save(
        profiles.create({
          ...ctx,
          certificateEncrypted: PLACEHOLDER.certificateEncrypted,
          certificatePasswordEncrypted:
            PLACEHOLDER.certificatePasswordEncrypted,
          municipalPortalPasswordEncrypted:
            PLACEHOLDER.municipalPortalPasswordEncrypted,
        }),
      )
    ).id;
  });

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.destroy();
    }
  });

  it('expires stale submissions, wipes leftovers and retires portal passwords', async () => {
    await expect(service.purgeAbandonedCredentials(now)).resolves.toEqual({
      expired: 1,
      requests: 2,
      profiles: 1,
    });

    const stale = await secretsOf(ids.stale);
    expect(stale.status).toBe('expired');
    expect(stale).toMatchObject({
      certificateEncrypted: null,
      certificatePasswordEncrypted: null,
      municipalPortalPasswordEncrypted: null,
    });
    expect(stale.certificateMeta).toEqual({ cnpj: '12ABC34501DE35' });

    // Still inside the review window: the certificate waits for review; only
    // the municipal password, which the national flow never uses, goes.
    const recent = await secretsOf(ids.recent);
    expect(recent.status).toBe('submitted');
    expect(recent.certificateEncrypted).toEqual(
      PLACEHOLDER.certificateEncrypted,
    );
    expect(recent.certificatePasswordEncrypted).toBe(
      PLACEHOLDER.certificatePasswordEncrypted,
    );
    expect(recent.municipalPortalPasswordEncrypted).toBeNull();

    const approved = await secretsOf(ids.approved);
    expect(approved.status).toBe('approved');
    expect(approved.certificateEncrypted).toBeNull();
    expect(approved.certificatePasswordEncrypted).toBeNull();

    const open = await secretsOf(ids.open);
    expect(open.status).toBe('open');

    const profile = await db
      .getRepository(FinanceFiscalProfile)
      .createQueryBuilder('p')
      .addSelect([
        'p.certificateEncrypted',
        'p.certificatePasswordEncrypted',
        'p.municipalPortalPasswordEncrypted',
      ])
      .where('p.id = :id', { id: ids.profile })
      .getOneOrFail();
    expect(profile.municipalPortalPasswordEncrypted).toBeNull();
    // The approved profile keeps its certificate: it is in use.
    expect(profile.certificateEncrypted).toEqual(
      PLACEHOLDER.certificateEncrypted,
    );
    expect(profile.certificatePasswordEncrypted).toBe(
      PLACEHOLDER.certificatePasswordEncrypted,
    );
  });

  it('leaves one system audit row per purge, without secret values', async () => {
    const events = await db
      .getRepository(FiscalProfileAuditEventEntity)
      .find({ where: { action: 'intake_credentials_purged' } });
    const reasons = Object.fromEntries(
      events.map((e) => [e.intakeRequestId ?? 'profile', e.details.reason]),
    );
    expect(reasons).toEqual({
      [ids.stale]: 'review_timeout',
      [ids.recent]: 'municipal_portal_password_retired',
      [ids.approved]: 'closed_request',
      profile: 'municipal_portal_password_retired',
    });
    for (const event of events) {
      expect(event).toMatchObject({
        ...ctx,
        actorKind: 'system',
        actorUserId: null,
      });
      expect(JSON.stringify(event.details)).not.toMatch(/placeholder/);
    }
  });

  it('is idempotent: a second run purges nothing', async () => {
    await expect(service.purgeAbandonedCredentials(now)).resolves.toEqual({
      expired: 0,
      requests: 0,
      profiles: 0,
    });
    expect(
      await db
        .getRepository(FiscalProfileAuditEventEntity)
        .count({ where: { action: 'intake_credentials_purged' } }),
    ).toBe(4);
  });
});

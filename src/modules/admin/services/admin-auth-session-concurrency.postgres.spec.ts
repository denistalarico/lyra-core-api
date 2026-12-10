import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { UnauthorizedException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { DataSource, type DataSourceOptions } from 'typeorm';
import {
  agencyEntities,
  getAgencyTypeOrmConfig,
} from '../../../config/typeorm.config';
import { describePostgresIntegration } from '../../../testing/postgres-integration';
import type { SettingsCryptoService } from '../../../common/crypto/settings-crypto.service';
import type { EmailService } from '../../email/email.service';
import type { AdminIdentityGateway } from '../contracts/admin-identity.gateway';
import {
  PlatformAdminAuditEventEntity,
  PlatformAdminSessionEntity,
  PlatformInternalAdminEntity,
} from '../entities';
import {
  PLATFORM_ADMIN_ROLE_PERMISSIONS,
  type AdminPrincipal,
  type PlatformAdminRoleKey,
} from '../types/admin-access.types';
import type { AdminAccessService } from './admin-access.service';
import { AdminAuthTokenService } from './admin-auth-token.service';
import { AdminAuditService } from './admin-audit.service';
import { AdminAuthService } from './admin-auth.service';

// otplib ships ESM only; this suite never exercises 2FA.
jest.mock('otplib', () => ({
  generateSecret: jest.fn(),
  generateURI: jest.fn(),
  verify: jest.fn(),
}));

const client = {
  ipAddress: '127.0.0.1',
  userAgent: 'Concurrency Spec',
  acceptLanguage: 'pt-BR',
  deviceFingerprint: 'fingerprint',
  deviceName: 'Browser · Test',
  location: 'Local',
};
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

type Deferred = { promise: Promise<void>; resolve: () => void };
const deferred = (): Deferred => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};

/**
 * Real PostgreSQL rows, deterministic interleavings: a "gate" parks one session
 * lookup *after* it has read the row, so the other request can run to
 * completion inside that window — the exact race of the F01 review finding.
 */
describePostgresIntegration()(
  'AD-02.3.3 admin session concurrency (lyra_agency_test only)',
  () => {
    let admin: DataSource;
    let db: DataSource;
    let service: AdminAuthService;
    let sessions: ReturnType<DataSource['getRepository']>;
    const schema = `ad0233_${randomUUID().replaceAll('-', '')}`;
    const gate: { next: null | { reached: Deferred; release: Deferred } } = {
      next: null,
    };
    const people = new Map<
      string,
      { adminId: string; userId: string; email: string }
    >();

    function park() {
      const reached = deferred();
      const release = deferred();
      gate.next = { reached, release };
      return { reached: reached.promise, release: release.resolve };
    }

    async function seedAdmin(
      roleKey: PlatformAdminRoleKey,
      name: string,
    ): Promise<string> {
      const tenantId = randomUUID();
      const userId = randomUUID();
      const email = `${name}-${randomUUID().slice(0, 8)}@example.test`;
      const entity = await db.getRepository(PlatformInternalAdminEntity).save(
        db.getRepository(PlatformInternalAdminEntity).create({
          identitySource: 'agency',
          identityTenantId: tenantId,
          userId,
          platformAdminIdentityId: null,
          status: 'active',
          roleKey,
          twoFactorRequired: false,
          metadata: {},
        }),
      );
      people.set(email, { adminId: entity.id, userId, email });
      people.set(entity.id, { adminId: entity.id, userId, email });
      return email;
    }

    const tokenService = new AdminAuthTokenService(
      new JwtService(),
      new ConfigService({ ADMIN_JWT_ACCESS_SECRET: randomUUID() }),
    );
    const login = (email: string) => service.login(email, 'pw', client);
    const refresh = (token: string) => service.refresh(token, client);
    const logout = async (token: string) =>
      service.logout(await tokenService.verifyLogoutToken(token), client);
    const authenticate = async (token: string) =>
      service.authenticateAccessToken(
        await tokenService.verifyAccessToken(token),
      );
    const session = (id: string) =>
      db.getRepository(PlatformAdminSessionEntity).findOneByOrFail({ id });
    const issued = async (email: string) => {
      const result = await login(email);
      if (!('refreshToken' in result)) throw new Error('expected a session');
      return {
        refreshToken: result.refreshToken,
        accessToken: result.accessToken,
        sessionId: result.user.sessionId,
      };
    };

    beforeAll(async () => {
      if (process.env.AGENCY_DB_NAME !== 'lyra_agency_test') {
        throw new Error('AD-02.3.3 requires lyra_agency_test');
      }
      const options = getAgencyTypeOrmConfig();
      admin = await new DataSource({
        ...options,
        name: 'ad0233-admin',
        migrationsRun: false,
        synchronize: false,
      } as DataSourceOptions).initialize();
      await admin.query(`CREATE SCHEMA "${schema}"`);
      for (const table of [
        'platform_admin_sessions',
        'platform_internal_admins',
        'platform_admin_audit_events',
      ]) {
        await admin.query(
          `CREATE TABLE "${schema}"."${table}" (LIKE public."${table}" INCLUDING ALL)`,
        );
      }
      db = await new DataSource({
        ...options,
        name: 'ad0233',
        schema,
        entities: agencyEntities,
        migrationsRun: false,
        synchronize: false,
        extra: { options: `-c search_path=${schema},public` },
      } as DataSourceOptions).initialize();

      const base = db.getRepository(PlatformAdminSessionEntity);
      sessions = base as never;
      const gated = new Proxy(base, {
        get(target, property) {
          if (property === 'findOne') {
            return async (...args: Parameters<typeof target.findOne>) => {
              const parked = gate.next;
              const row = await target.findOne(...args);
              if (parked) {
                gate.next = null;
                parked.reached.resolve();
                await parked.release.promise;
              }
              return row;
            };
          }
          const value = Reflect.get(target, property, target) as unknown;
          return (
            typeof value === 'function'
              ? (value as (...a: unknown[]) => unknown).bind(target)
              : value
          ) as unknown;
        },
      });

      const identityFor = (email: string) => ({
        email,
        displayName: email.split('@')[0],
        status: 'active' as const,
        passwordConfigured: true,
        twoFactorEnabled: false,
        twoFactorMethod: 'authenticator' as const,
      });
      const gateway = {
        findCandidatesByEmail: async (email: string) => {
          const admins = await db
            .getRepository(PlatformInternalAdminEntity)
            .find();
          const match = admins.find((a) => people.get(a.id)?.email === email);
          return match
            ? [
                {
                  ...identityFor(email),
                  tenantId: match.identityTenantId,
                  userId: match.userId,
                },
              ]
            : [];
        },
        verifyPassword: () => Promise.resolve(true),
        findByIdentity: async (tenantId: string, userId: string) => {
          const row = await db
            .getRepository(PlatformInternalAdminEntity)
            .findOneBy({ userId });
          return {
            ...identityFor(people.get(row!.id)!.email),
            tenantId,
            userId,
          };
        },
      } as unknown as AdminIdentityGateway;

      const accessService = {
        resolvePrincipal: async (
          adminId: string,
          sessionId: string,
        ): Promise<AdminPrincipal> => {
          const row = await db
            .getRepository(PlatformInternalAdminEntity)
            .findOneByOrFail({ id: adminId });
          const person = people.get(adminId)!;
          return {
            adminId,
            userId: row.userId,
            identityTenantId: row.identityTenantId,
            email: person.email,
            displayName: person.email.split('@')[0],
            roleKey: row.roleKey,
            permissions: PLATFORM_ADMIN_ROLE_PERMISSIONS[row.roleKey],
            sessionId,
            sessionContext: 'admin',
          };
        },
      } as unknown as AdminAccessService;

      service = new AdminAuthService(
        db.getRepository(PlatformInternalAdminEntity),
        gated,
        {} as never,
        {} as never,
        gateway,
        accessService,
        new AdminAuditService(db.getRepository(PlatformAdminAuditEventEntity)),
        tokenService,
        {} as SettingsCryptoService,
        {} as EmailService,
      );
    });

    afterAll(async () => {
      await db?.destroy();
      if (admin) {
        await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await admin.destroy();
      }
    });

    it('a signed logout still revokes after two refresh rotations', async () => {
      const email = await seedAdmin('super_admin', 'alice');
      const first = await issued(email);
      const rotated = await refresh(first.refreshToken);
      expect(rotated.refreshToken).not.toBe(first.refreshToken);

      const latest = await refresh(rotated.refreshToken);
      await logout(first.accessToken);
      await expect(refresh(latest.refreshToken)).rejects.toThrow(
        UnauthorizedException,
      );

      expect((await session(first.sessionId)).status).toBe('revoked');
      await expect(authenticate(rotated.accessToken)).rejects.toThrow(
        UnauthorizedException,
      );
      await expect(refresh(rotated.refreshToken)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('a refresh parked after reading the row cannot outlive a logout that completes meanwhile', async () => {
      const email = await seedAdmin('super_admin', 'bruno');
      const first = await issued(email);

      const parked = park();
      const pendingRefresh = refresh(first.refreshToken).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      await parked.reached;
      await logout(first.accessToken);
      parked.release();
      const outcome = await pendingRefresh;

      expect('error' in outcome).toBe(true);
      expect((await session(first.sessionId)).status).toBe('revoked');
      await expect(authenticate(first.accessToken)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('a logout parked after reading the row still revokes a rotation that lands first, and keeps the rotated hash', async () => {
      const email = await seedAdmin('super_admin', 'carla');
      const first = await issued(email);

      const parked = park();
      const pendingLogout = logout(first.accessToken);
      await parked.reached;
      const rotated = await refresh(first.refreshToken);
      parked.release();
      await pendingLogout;

      const row = await session(first.sessionId);
      expect(row.status).toBe('revoked');
      // The stale entity read by logout must not write the old hash back.
      expect(row.refreshTokenHash).toBe(sha(rotated.refreshToken));
      expect(row.previousRefreshTokenHash).toBe(sha(first.refreshToken));
      await expect(authenticate(rotated.accessToken)).rejects.toThrow(
        UnauthorizedException,
      );
      await expect(refresh(rotated.refreshToken)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('keeps refresh-token reuse detection: the old token revokes the whole session', async () => {
      const email = await seedAdmin('super_admin', 'diego');
      const first = await issued(email);
      const rotated = await refresh(first.refreshToken);

      await expect(refresh(first.refreshToken)).rejects.toThrow(
        UnauthorizedException,
      );
      expect((await session(first.sessionId)).status).toBe('revoked');
      await expect(authenticate(rotated.accessToken)).rejects.toThrow(
        UnauthorizedException,
      );
      await expect(refresh(rotated.refreshToken)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('two simultaneous refreshes with the same cookie never both succeed (why the browser serialises them)', async () => {
      const email = await seedAdmin('super_admin', 'elisa');
      const first = await issued(email);

      const parked = park();
      const slow = refresh(first.refreshToken).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      await parked.reached;
      const fast = await refresh(first.refreshToken);
      parked.release();
      const late = await slow;

      expect(fast.accessToken).toBeTruthy();
      expect('error' in late).toBe(true);
      expect((await session(first.sessionId)).status).toBe('revoked');
    });

    it('a stale logout never touches another administrator’s session', async () => {
      const aliceEmail = await seedAdmin('super_admin', 'fabio');
      const bobEmail = await seedAdmin('read_only', 'gina');
      const alice = await issued(aliceEmail);
      const bob = await issued(bobEmail);

      await refresh(alice.refreshToken);
      await logout(alice.accessToken);

      expect((await session(alice.sessionId)).status).toBe('revoked');
      expect((await session(bob.sessionId)).status).toBe('active');
      await expect(authenticate(bob.accessToken)).resolves.toMatchObject({
        roleKey: 'read_only',
      });
    });

    it('an arbitrary session id is rejected and a valid logout stays idempotent', async () => {
      const email = await seedAdmin('super_admin', 'hugo');
      const first = await issued(email);

      await expect(logout(first.sessionId)).rejects.toThrow(
        UnauthorizedException,
      );
      expect((await session(first.sessionId)).status).toBe('active');

      await logout(first.accessToken);
      await expect(logout(first.accessToken)).resolves.toEqual({
        success: true,
      });
      expect(await sessions.count()).toBeGreaterThan(0);
    });

    it('expiry is recorded without writing stale token hashes', async () => {
      const email = await seedAdmin('super_admin', 'iris');
      const first = await issued(email);
      await db
        .getRepository(PlatformAdminSessionEntity)
        .update({ id: first.sessionId }, { expiresAt: new Date(0) });

      await expect(refresh(first.refreshToken)).rejects.toThrow(
        UnauthorizedException,
      );
      const row = await session(first.sessionId);
      expect(row.status).toBe('expired');
      expect(row.refreshTokenHash).toBe(sha(first.refreshToken));
    });
  },
);

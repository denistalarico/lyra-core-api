import { BadRequestException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DataSource, In, type DataSourceOptions } from 'typeorm';
import { isActiveProductEntitlement } from '../../common/context/product-entitlement-availability';
import {
  agencyEntities,
  getAgencyTypeOrmConfig,
} from '../../config/typeorm.config';
import { describePostgresIntegration } from '../../testing/postgres-integration';
import { AgencyWorkspaceUserEntity } from '../agency/entities/agency-settings.entities';
import { AgencyClient } from '../clients/entities/agency-client.entity';
import { PlatformAccountEntity } from '../platform/entities/platform-account.entity';
import { TenantProductEntitlementEntity } from '../platform/entities/tenant-product-entitlement.entity';
import type { AdminIdentityGateway } from './contracts/admin-identity.gateway';
import {
  PlatformAdminAuditEventEntity,
  PlatformInternalAdminEntity,
} from './entities';
import { AdminAuditQueryService } from './services/admin-audit-query.service';
import { AdminAuditService } from './services/admin-audit.service';
import { encodeAdminCursor } from './utils/admin-keyset-cursor.util';
import { AdminCustomersService } from './services/admin-customers.service';
import { AdminProductsService } from './services/admin-products.service';
import {
  PLATFORM_ADMIN_ROLE_PERMISSIONS,
  type AdminPrincipal,
  type PlatformAdminRoleKey,
} from './types/admin-access.types';

const DAY = 86_400_000;
const SECRET = 'SECRET-UNMANAGED-CLIENT';

describePostgresIntegration()(
  'AD-02.3 read contracts (lyra_agency_test only)',
  () => {
    let admin: DataSource;
    let db: DataSource;
    let customers: AdminCustomersService;
    let products: AdminProductsService;
    let auditQuery: AdminAuditQueryService;
    let audit: AdminAuditService;
    const schema = `ad023_${randomUUID().replaceAll('-', '')}`;
    const t = {
      agencyA: randomUUID(),
      agencyB: randomUUID(),
      m1: randomUUID(),
      m2: randomUUID(),
      m3: randomUUID(),
      indie: randomUUID(),
      internal: randomUUID(),
      archivedClient: randomUUID(),
    };
    const adminIds = { alice: randomUUID(), ghost: randomUUID() };

    const principal = (role: PlatformAdminRoleKey): AdminPrincipal => ({
      adminId: adminIds.alice,
      userId: randomUUID(),
      identityTenantId: null,
      email: 'alice@example.test',
      displayName: 'Alice',
      roleKey: role,
      permissions: PLATFORM_ADMIN_ROLE_PERMISSIONS[role],
      sessionId: 's',
      sessionContext: 'admin',
    });

    beforeAll(async () => {
      if (process.env.AGENCY_DB_NAME !== 'lyra_agency_test') {
        throw new Error('AD-02.3 requires lyra_agency_test');
      }
      const options = getAgencyTypeOrmConfig();
      admin = await new DataSource({
        ...options,
        name: 'ad023-admin',
        migrationsRun: false,
        synchronize: false,
      } as DataSourceOptions).initialize();
      await admin.query(`CREATE SCHEMA "${schema}"`);
      for (const table of [
        'platform_accounts',
        'tenant_product_entitlements',
        'agency_clients',
        'workspace_users',
        'platform_admin_audit_events',
        'platform_internal_admins',
      ]) {
        await admin.query(
          `CREATE TABLE "${schema}"."${table}" (LIKE public."${table}" INCLUDING ALL)`,
        );
      }
      db = await new DataSource({
        ...options,
        name: 'ad023',
        schema,
        entities: agencyEntities,
        migrationsRun: false,
        synchronize: false,
        extra: { options: `-c search_path=${schema},public` },
      } as DataSourceOptions).initialize();

      const gateway = {
        findByReference: () => Promise.resolve({ displayName: 'Alice Admin' }),
      } as unknown as AdminIdentityGateway;
      audit = new AdminAuditService(
        db.getRepository(PlatformAdminAuditEventEntity),
      );
      auditQuery = new AdminAuditQueryService(
        db.getRepository(PlatformAdminAuditEventEntity),
        db.getRepository(PlatformInternalAdminEntity),
        gateway,
      );
      customers = new AdminCustomersService(
        db.getRepository(PlatformAccountEntity),
        db.getRepository(TenantProductEntitlementEntity),
        db.getRepository(AgencyWorkspaceUserEntity),
        db.getRepository(AgencyClient),
        auditQuery,
        audit,
      );
      products = new AdminProductsService(
        db.getRepository(TenantProductEntitlementEntity),
      );
      await seed();
    });

    afterAll(async () => {
      await db?.destroy();
      if (admin) {
        await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await admin.destroy();
      }
    });

    async function seed() {
      const base = Date.parse('2026-01-01T00:00:00Z');
      const account = (
        tenantId: string,
        accountType: string,
        displayName: string,
        extra: Partial<PlatformAccountEntity> = {},
      ) =>
        db.getRepository(PlatformAccountEntity).insert({
          tenantId,
          accountType: accountType as never,
          displayName,
          status: 'active' as never,
          createdAt: new Date(base),
          ...extra,
        } as never);
      await account(t.agencyA, 'agency', 'Agency Alpha');
      await account(t.agencyB, 'agency', 'Agency Beta');
      await account(t.m1, 'business', 'Managed One');
      await account(t.m2, 'business', 'Managed Two', {
        status: 'suspended' as never,
      });
      await account(t.m3, 'business', 'Managed Three');
      await account(t.indie, 'business', 'Independent 50%_Co');
      await account(t.internal, 'internal', 'Lyra Internal');

      const ent = (
        tenantId: string,
        productKey: string,
        status: string,
        window: Partial<TenantProductEntitlementEntity> = {},
      ) =>
        db.getRepository(TenantProductEntitlementEntity).insert({
          tenantId,
          productKey: productKey as never,
          status: status as never,
          source: 'manual' as never,
          ...window,
        } as never);
      const now = Date.now();
      await ent(t.agencyA, 'agency', 'active');
      await ent(t.agencyA, 'social', 'trial', {
        trialEndsAt: new Date(now + 5 * DAY),
      });
      await ent(t.agencyB, 'agency', 'active', { endsAt: new Date(now - DAY) }); // lapsed
      await ent(t.agencyB, 'leadflow', 'active', {
        startsAt: new Date(now + 3 * DAY),
      }); // scheduled
      await ent(t.m1, 'leadflow', 'suspended');
      await ent(t.m2, 'leadflow', 'active');
      await ent(t.m3, 'social', 'trial', { trialEndsAt: new Date(now - DAY) }); // trial over
      await ent(t.indie, 'agency', 'cancelled');

      const client = (
        tenantId: string,
        managed: string | null,
        extra: Partial<AgencyClient> = {},
      ) =>
        db.getRepository(AgencyClient).insert({
          tenantId,
          workspaceId: randomUUID(),
          displayName: managed ? 'private label' : SECRET,
          notes: `${SECRET}-note`,
          metadata: { token: SECRET },
          managedTenantId: managed,
          ...extra,
        } as never);
      await client(t.agencyA, t.m1);
      await client(t.agencyA, t.m2);
      await client(t.agencyA, null);
      await client(t.agencyA, t.archivedClient, { archivedAt: new Date() });
      await client(t.agencyB, t.m3);

      const wsA1 = randomUUID();
      const wsA2 = randomUUID();
      const user = (
        tenantId: string,
        workspaceId: string,
        name: string,
        email: string,
        status: string,
      ) =>
        db.getRepository(AgencyWorkspaceUserEntity).insert({
          tenantId,
          workspaceId,
          userId: randomUUID(),
          name,
          email,
          role: 'member',
          status: status as never,
          lastAccess: 'Agora',
        });
      await user(t.agencyA, wsA1, 'Ana', 'ana@example.test', 'active');
      await user(t.agencyA, wsA2, 'Ana', 'ANA@example.test', 'active'); // same person, 2nd workspace
      await user(t.agencyA, wsA1, 'Bruno', 'bruno@example.test', 'invited');
      await user(t.m1, randomUUID(), 'Carla', 'carla@example.test', 'active');
    }

    it('lists accounts, aggregates in batch and keeps unmanaged clients as counts only', async () => {
      const page = await customers.list({ limit: 100 });
      expect(page.meta.unavailableSources).toEqual([]);
      const byTenant = new Map(page.items.map((i) => [i.tenantId, i]));
      expect(page.items).toHaveLength(7);

      const a = byTenant.get(t.agencyA)!;
      expect(a.managedClients).toEqual({ managed: 2, unmanaged: 1 }); // archived link ignored
      expect(a.activeUsers).toBe(1); // Ana counted once (case-insensitive), invited excluded
      expect(a.products.map((p) => p.productKey).sort()).toEqual([
        'agency',
        'social',
      ]);
      expect(a.enforcement).toBe('not_implemented');

      expect(byTenant.get(t.agencyB)!.managedClients).toEqual({
        managed: 1,
        unmanaged: 0,
      });
      expect(byTenant.get(t.m1)!.managingAgency).toMatchObject({
        tenantId: t.agencyA,
        displayName: 'Agency Alpha',
        linkCount: 1,
      });
      expect(byTenant.get(t.m3)!.managingAgency?.tenantId).toBe(t.agencyB);
      expect(byTenant.get(t.indie)!.managingAgency).toBeNull();
      expect(byTenant.get(t.indie)!.managedClients).toBeNull(); // business
      expect(byTenant.get(t.indie)!.activeUsers).toBe(0);
      expect(byTenant.get(t.internal)!.accountType).toBe('internal');
      expect(JSON.stringify(page)).not.toContain(SECRET);
      expect(JSON.stringify(page)).not.toContain('private label');
    });

    it('applies combined filters, literal search and product filter', async () => {
      const res = (q: object) => customers.list({ limit: 100, ...q });
      expect(
        (await res({ type: 'business', status: 'suspended' })).items.map(
          (i) => i.tenantId,
        ),
      ).toEqual([t.m2]);
      expect(
        (await res({ product: 'leadflow' })).items
          .map((i) => i.tenantId)
          .sort(),
      ).toEqual([t.agencyB, t.m1, t.m2].sort());
      expect(
        (await res({ product: 'leadflow', type: 'business', q: 'managed' }))
          .items,
      ).toHaveLength(2);
      expect((await res({ q: '50%_' })).items.map((i) => i.tenantId)).toEqual([
        t.indie,
      ]); // % and _ are literal
      expect((await res({ q: '%' })).items.map((i) => i.tenantId)).toEqual([
        t.indie,
      ]);
      expect((await res({ q: t.m3 })).items.map((i) => i.tenantId)).toEqual([
        t.m3,
      ]);
      expect((await res({ q: 'nothing-here' })).items).toEqual([]);
    });

    it('paginates by cursor with identical timestamps: no duplicates, no gaps, stable order', async () => {
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await customers.list({ limit: 3, cursor });
        expect(page.items.length).toBeLessThanOrEqual(3);
        seen.push(...page.items.map((i) => i.tenantId));
        cursor = page.page.nextCursor ?? undefined;
        pages += 1;
      } while (cursor && pages < 10);
      expect(pages).toBe(3);
      expect(new Set(seen).size).toBe(7);
      const all = (await customers.list({ limit: 100 })).items.map(
        (i) => i.tenantId,
      );
      expect(seen).toEqual(all);
      await expect(
        customers.list({ limit: 3, cursor: 'garbage!' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('returns the ficha with entitlement semantics and no operational content', async () => {
      const detail = await customers.detail(
        principal('super_admin'),
        t.agencyA,
      );
      expect(detail.account).toMatchObject({
        tenantId: t.agencyA,
        accountType: 'agency',
        enforcement: 'not_implemented',
      });
      expect(detail.access).toEqual({
        users: true,
        auditHistory: true,
        auditIp: true,
      });
      expect(detail.managedClients!.counts).toEqual({
        managed: 2,
        unmanaged: 1,
      });
      expect(
        detail.managedClients!.managed.items.map((i) => i.displayName),
      ).toEqual(['Managed One', 'Managed Two']);
      expect(
        detail.managedClients!.managed.items.find((i) => i.tenantId === t.m2)!
          .accountStatus,
      ).toBe('suspended');
      expect(detail.workspaces).toMatchObject({
        total: 2,
        truncated: false,
        complete: false,
      });
      expect(detail.users.counts).toEqual({
        total: 3,
        active: 2,
        invited: 1,
        inactive: 0,
        distinctActive: 1,
      });
      expect(detail.users.items!.map((u) => u.email)).toEqual([
        'ana@example.test',
        'ANA@example.test',
        'bruno@example.test',
      ]);
      expect(detail.users.items!.every((u) => u.lastAccess === null)).toBe(
        true,
      );
      const json = JSON.stringify(detail);
      expect(json).not.toContain(SECRET);
      expect(json).not.toContain('private label');
      expect(json).not.toMatch(/password|hash|token|secret/i);

      const b = await customers.detail(principal('super_admin'), t.agencyB);
      const agency = b.entitlements.find((e) => e.productKey === 'agency')!;
      expect(agency).toMatchObject({
        status: 'active',
        entitledNow: false,
        availabilityReason: 'ended',
      });
      expect(
        b.entitlements.find((e) => e.productKey === 'leadflow'),
      ).toMatchObject({
        entitledNow: false,
        availabilityReason: 'not_started',
      });

      const m3 = await customers.detail(principal('super_admin'), t.m3);
      expect(m3.entitlements[0]).toMatchObject({
        status: 'trial',
        availabilityReason: 'trial_ended',
      });
      expect(m3.managingAgency).toMatchObject({ tenantId: t.agencyB });
      expect(m3.managedClients).toBeNull();

      // A paused account is reported as data, never as "blocked".
      const m2 = await customers.detail(principal('super_admin'), t.m2);
      expect(m2.account.accountStatus).toBe('suspended');
      expect(m2.account.enforcement).toBe('not_implemented');
      expect(m2.entitlements[0].entitledNow).toBe(true);

      const indie = await customers.detail(principal('super_admin'), t.indie);
      expect(indie.users).toMatchObject({ counts: { total: 0 }, items: [] });
      expect(indie.workspaces.items).toEqual([]);
    });

    it('omits personal data and history without the specific permissions', async () => {
      for (const role of [
        'billing_admin',
        'operations_admin',
        'read_only',
      ] as const) {
        const detail = await customers.detail(principal(role), t.agencyA);
        expect(detail.access.users).toBe(false);
        expect(detail.users.items).toBeNull();
        expect(detail.users.counts.total).toBe(3); // aggregate stays
        const json = JSON.stringify(detail);
        expect(json).not.toContain('example.test');
        expect(json).not.toContain('Bruno');
      }
      expect(
        (await customers.detail(principal('billing_admin'), t.agencyA)).history,
      ).toBeNull();
      expect(
        (await customers.detail(principal('support_admin'), t.agencyA)).history,
      ).toBeNull();
      expect(
        (await customers.detail(principal('support_admin'), t.agencyA)).users
          .items,
      ).toHaveLength(3);
      expect(
        (await customers.detail(principal('read_only'), t.agencyA)).history,
      ).not.toBeNull();
    });

    it('rejects unknown accounts without writing a view event', async () => {
      const before = await db
        .getRepository(PlatformAdminAuditEventEntity)
        .count();
      await expect(
        customers.detail(principal('super_admin'), randomUUID()),
      ).rejects.toThrow(NotFoundException);
      expect(
        await db.getRepository(PlatformAdminAuditEventEntity).count(),
      ).toBe(before);
    });

    it('audits each ficha view with actor and target, no data copy, and exposes IP only with permission', async () => {
      const target = t.m1;
      const alice = principal('super_admin');
      await customers.detail(alice, target, {
        ipAddress: '203.0.113.9',
        userAgent: 'UA-1',
      });
      await customers.detail(alice, target, {
        ipAddress: '203.0.113.9',
        userAgent: 'UA-1',
      });

      const stored = await db
        .getRepository(PlatformAdminAuditEventEntity)
        .find({
          where: { action: 'admin.customers.viewed', targetId: target },
        });
      expect(stored).toHaveLength(2); // one per read, legitimate repeats kept
      expect(stored[0]).toMatchObject({
        actorAdminId: alice.adminId,
        targetType: 'customer',
        outcome: 'success',
      });
      expect(JSON.stringify(stored[0].metadata)).not.toContain('carla');
      expect(JSON.stringify(stored[0].metadata)).not.toContain('Managed One');

      const withIp = await customers.detail(
        principal('operations_admin'),
        target,
      );
      expect(withIp.history!.items).toHaveLength(2);
      expect(withIp.history!.items[0].ipAddress).toBe('203.0.113.9');
      expect(withIp.history!.items[0].actor).toEqual({
        adminId: alice.adminId,
        displayName: null,
        roleKey: null,
        resolved: false, // admin row absent: resolves without breaking
      });

      const noIp = await customers.detail(principal('read_only'), target);
      expect(noIp.history!.items.length).toBeGreaterThanOrEqual(2);
      for (const item of noIp.history!.items) {
        expect('ipAddress' in item).toBe(false);
      }
      expect(JSON.stringify(noIp.history)).not.toContain('203.0.113.9');
      expect(JSON.stringify(noIp.history)).not.toContain('UA-1');
    });

    it('queries audit events: filters, deterministic order, projection, actors', async () => {
      await db.getRepository(PlatformInternalAdminEntity).insert({
        id: adminIds.alice,
        identitySource: 'platform_admin',
        platformAdminIdentityId: randomUUID(),
        status: 'active',
        roleKey: 'admin',
      });
      const ts = new Date('2026-06-01T00:00:00.000Z');
      const ids: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        const [row] = (await db
          .getRepository(PlatformAdminAuditEventEntity)
          .save([
            {
              actorAdminId: i % 2 ? adminIds.alice : adminIds.ghost,
              action:
                i < 3
                  ? 'admin.access.denied'
                  : 'admin.settings.profile_updated',
              targetType: 'admin_route',
              targetId: `GET /x/${i}`,
              outcome: i < 3 ? 'denied' : 'success',
              ipAddress: '198.51.100.7',
              userAgent: 'secret-agent',
              metadata: {
                reason: 'missing_permission',
                password: 'hunter2',
                email: 'leak@example.test',
                token: 'abc',
                nested: { deep: 'x' },
              },
              createdAt: ts, // same instant on purpose
            } as never,
          ])) as Array<{ id: string }>;
        ids.push(row.id);
      }
      const ops = principal('operations_admin');
      const ro = principal('read_only');

      const all: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await auditQuery.list(ro, {
          actionPrefix: 'admin.',
          from: '2026-05-31T00:00:00Z',
          to: '2026-06-02T00:00:00Z',
          limit: 2,
          cursor,
        });
        all.push(...page.items.map((i) => i.id));
        cursor = page.page.nextCursor ?? undefined;
      } while (cursor);
      expect(new Set(all).size).toBe(5);
      expect(all).toEqual([...ids].sort().reverse()); // same instant → id desc

      const denied = await auditQuery.list(ops, {
        outcome: 'denied',
        limit: 100,
      });
      expect(denied.items.map((i) => i.action)).toEqual(
        Array(3).fill('admin.access.denied'),
      );
      const exact = await auditQuery.list(ops, {
        action: 'admin.settings.profile_updated',
        targetId: 'GET /x/3',
        limit: 10,
      });
      expect(exact.items).toHaveLength(1);
      expect(exact.items[0].actor).toEqual({
        adminId: adminIds.alice,
        displayName: 'Alice Admin',
        roleKey: 'admin',
        resolved: true,
      });
      expect(exact.items[0].ipAddress).toBe('198.51.100.7');
      expect(exact.items[0].metadata).toEqual({ reason: 'missing_permission' });

      const hidden = await auditQuery.list(ro, {
        actorAdminId: adminIds.ghost,
        limit: 100,
      });
      expect(hidden.items.length).toBeGreaterThan(0);
      expect(hidden.items.every((i) => !('ipAddress' in i))).toBe(true);
      const json = JSON.stringify(hidden);
      for (const leak of [
        'hunter2',
        'leak@example',
        'abc',
        'secret-agent',
        '198.51.100.7',
        'deep',
      ]) {
        expect(json).not.toContain(leak);
      }
      expect(hidden.items[0].actor).toEqual({
        adminId: adminIds.ghost,
        displayName: null,
        roleKey: null,
        resolved: false,
      });
      await expect(
        auditQuery.list(ro, {
          from: '2026-06-02T00:00:00Z',
          to: '2026-06-01T00:00:00Z',
        }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        auditQuery.list(ro, { cursor: 'bad cursor' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('reports products from the code catalog with SQL counts equal to the canonical helper', async () => {
      const result = await products.list();
      expect(result.meta.catalog).toBe('code');
      expect(result.items.map((p) => p.productKey)).toEqual([
        'agency',
        'leadflow',
        'social',
      ]);
      expect(result.items[0].modules.length).toBeGreaterThan(0);

      const rows = await db
        .getRepository(TenantProductEntitlementEntity)
        .find();
      const now = new Date();
      for (const product of result.items) {
        const own = rows.filter(
          (r) => (r.productKey as string) === product.productKey,
        );
        expect(product.entitlements.total).toBe(own.length);
        expect(product.entitlements.entitledNow).toBe(
          own.filter((r) => isActiveProductEntitlement(r, now)).length,
        );
        for (const [status, n] of Object.entries(
          product.entitlements.byStatus,
        )) {
          expect(n).toBe(
            own.filter((r) => (r.status as string) === status).length,
          );
        }
      }
      const leadflow = result.items.find((p) => p.productKey === 'leadflow')!;
      expect(leadflow.entitlements).toMatchObject({
        total: 3,
        scheduled: 1,
        entitledNow: 1,
        lapsed: 0,
      });
      const agency = result.items.find((p) => p.productKey === 'agency')!;
      expect(agency.entitlements).toMatchObject({ total: 3, lapsed: 1 });
      for (const id of Object.values(t)) {
        expect(JSON.stringify(result)).not.toContain(id);
      }
    });

    it('F02: treats UUID spellings as one account, one audit target and one history', async () => {
      const lower = t.m3;
      const upper = t.m3.toUpperCase();
      const alice = principal('super_admin');
      const ctx = { ipAddress: '203.0.113.20', userAgent: 'UA-F02' };
      const viewed = () =>
        db.getRepository(PlatformAdminAuditEventEntity).find({
          where: {
            action: 'admin.customers.viewed',
            targetId: In([lower, upper]),
          },
        });
      const before = (await viewed()).length; // earlier tests already viewed this account

      const fromUpper = await customers.detail(alice, upper, ctx);
      const fromLower = await customers.detail(alice, lower, ctx);

      expect(fromUpper.account.tenantId).toBe(lower);
      expect(fromUpper.account.accountId).toBe(fromLower.account.accountId);
      expect(fromUpper.managingAgency).toMatchObject({
        tenantId: t.agencyB,
        displayName: 'Agency Beta',
        linkCount: 1,
      });
      expect(fromUpper.managingAgency).toEqual(fromLower.managingAgency);
      expect(fromUpper.entitlements).toEqual(fromLower.entitlements);
      expect(fromUpper.users.counts).toEqual(fromLower.users.counts);

      const stored = await viewed();
      expect(stored).toHaveLength(before + 2);
      expect(stored.every((event) => event.targetId === lower)).toBe(true);

      // The audit endpoint and the ficha history see the same single stream.
      const ops = principal('operations_admin');
      const byUpper = await auditQuery.list(ops, {
        targetType: 'customer',
        targetId: upper,
        limit: 50,
      });
      const byLower = await auditQuery.list(ops, {
        targetType: 'customer',
        targetId: lower,
        limit: 50,
      });
      expect(byUpper.items.map((i) => i.id)).toEqual(
        byLower.items.map((i) => i.id),
      );
      expect(byUpper.items).toHaveLength(before + 2);
      const history = (await customers.detail(ops, upper)).history!;
      expect(history.items.map((i) => i.id)).toEqual(
        expect.arrayContaining(byLower.items.map((i) => i.id)),
      );

      // Other target types keep their identifier verbatim (no blanket lower-casing).
      const verbatim = await auditQuery.list(ops, {
        targetType: 'admin_route',
        targetId: 'GET /X/3',
        limit: 5,
      });
      expect(verbatim.items).toHaveLength(0);
    });

    it('F03: projects metadata by validated value and IP by syntax, never by key name alone', async () => {
      const target = t.indie;
      await db.getRepository(PlatformAdminAuditEventEntity).save({
        actorAdminId: adminIds.alice,
        action: 'admin.access.denied',
        targetType: 'customer',
        targetId: target,
        outcome: 'denied',
        ipAddress: 'forwarded: 10.0.0.1, <script>x</script>',
        userAgent: 'UA-F03',
        metadata: {
          reason: 'Cliente João pediu o reembolso de R$ 10.000',
          result: 'denied',
          identitySource: 'https://evil.example',
          accountType: 'business',
          sections: ['summary', 'the user list of Acme', 'users'],
          requiredPermissions: ['admin.audit.read', 'not.a.permission'],
          roleKey: { nested: 'super_admin' },
          method: 'email',
          changedFields: ['displayName', 'free text here'],
        },
      } as never);
      await db.getRepository(PlatformAdminAuditEventEntity).save({
        actorAdminId: adminIds.alice,
        action: 'admin.access.denied',
        targetType: 'customer',
        targetId: target,
        outcome: 'denied',
        ipAddress: '2001:db8::1',
        userAgent: 'UA-F03',
        metadata: {},
      } as never);

      const ops = principal('operations_admin');
      const withIp = await auditQuery.list(ops, {
        targetType: 'customer',
        targetId: target,
        limit: 10,
      });
      const [v6, dirty] = withIp.items;
      expect(v6.ipAddress).toBe('2001:db8::1');
      expect(dirty.ipAddress).toBeNull();
      expect(dirty.metadata).toEqual({
        result: 'denied',
        accountType: 'business',
        sections: ['summary', 'users'],
        requiredPermissions: ['admin.audit.read'],
        method: 'email',
        changedFields: ['displayName'],
      });
      const json = JSON.stringify(withIp);
      for (const leak of [
        'reembolso',
        'evil.example',
        'Acme',
        '<script>',
        'free text',
      ]) {
        expect(json).not.toContain(leak);
      }

      const readOnly = await auditQuery.list(principal('read_only'), {
        targetType: 'customer',
        targetId: target,
        limit: 10,
      });
      expect(readOnly.items.every((item) => !('ipAddress' in item))).toBe(true);
      expect(JSON.stringify(readOnly)).not.toMatch(/2001:db8|10\.0\.0\.1/);
    });

    it('F04: an impossible calendar date in a cursor is a 400, not a database error', async () => {
      const impossible = encodeAdminCursor({
        ts: '2026-02-31T10:00:00.123456Z',
        id: randomUUID(),
      });
      const badHour = encodeAdminCursor({
        ts: '2026-12-09T24:00:00.000000Z',
        id: randomUUID(),
      });
      for (const cursor of [impossible, badHour]) {
        await expect(customers.list({ limit: 3, cursor })).rejects.toThrow(
          BadRequestException,
        );
        await expect(
          auditQuery.list(principal('read_only'), { cursor }),
        ).rejects.toThrow(BadRequestException);
      }
      // A valid leap day with microseconds still reaches PostgreSQL and pages.
      const leap = encodeAdminCursor({
        ts: '2024-02-29T23:59:59.999999Z',
        id: randomUUID(),
      });
      await expect(
        customers.list({ limit: 3, cursor: leap }),
      ).resolves.toMatchObject({ items: [] });
    });

    it('F05: links to different agencies are reported as ambiguous, links to one agency are not', async () => {
      const conflict = randomUUID();
      const duplicate = randomUUID();
      const accounts = db.getRepository(PlatformAccountEntity);
      const links = db.getRepository(AgencyClient);
      const link = (tenantId: string, managed: string) =>
        links.insert({
          tenantId,
          workspaceId: randomUUID(),
          displayName: 'private label',
          managedTenantId: managed,
        } as never);
      for (const [tenantId, name] of [
        [conflict, 'Conflicted'],
        [duplicate, 'Duplicated'],
      ]) {
        await accounts.insert({
          tenantId,
          accountType: 'business' as never,
          displayName: name,
          status: 'active' as never,
          createdAt: new Date(Date.parse('2026-01-02T00:00:00Z')),
        } as never);
      }
      try {
        await link(t.agencyA, conflict);
        await link(t.agencyB, conflict); // a different agency claims it too
        await link(t.agencyA, duplicate);
        await link(t.agencyA, duplicate); // the same agency, twice

        const page = await customers.list({ limit: 100 });
        const byTenant = new Map(page.items.map((i) => [i.tenantId, i]));
        expect(byTenant.get(conflict)!.managingAgency).toMatchObject({
          linkCount: 2,
          ambiguous: true,
        });
        expect(byTenant.get(duplicate)!.managingAgency).toMatchObject({
          tenantId: t.agencyA,
          linkCount: 2,
          ambiguous: false,
        });
        expect(byTenant.get(t.m1)!.managingAgency).toMatchObject({
          linkCount: 1,
          ambiguous: false,
        });

        const detail = await customers.detail(
          principal('super_admin'),
          conflict,
        );
        expect(detail.managingAgency).toMatchObject({
          linkCount: 2,
          ambiguous: true,
        });
        const duplicated = await customers.detail(
          principal('super_admin'),
          duplicate,
        );
        expect(duplicated.managingAgency).toMatchObject({
          linkCount: 2,
          ambiguous: false,
        });
        // Nothing is repaired, moved or deleted by reading.
        expect(
          await links.count({ where: { managedTenantId: conflict } }),
        ).toBe(2);
      } finally {
        await links.delete({ managedTenantId: In([conflict, duplicate]) });
        await accounts.delete({ tenantId: In([conflict, duplicate]) });
      }
    });

    it('does not turn an unavailable source into zero', async () => {
      const spy = jest
        .spyOn(
          db.getRepository(AgencyWorkspaceUserEntity),
          'createQueryBuilder',
        )
        .mockImplementation(() => {
          throw new Error('source down');
        });
      try {
        const page = await customers.list({ limit: 100 });
        expect(page.meta.unavailableSources).toEqual(['workspace_users']);
        expect(page.items.every((i) => i.activeUsers === null)).toBe(true);
        expect(
          page.items.find((i) => i.tenantId === t.agencyA)!.managedClients,
        ).not.toBeNull();
      } finally {
        spy.mockRestore();
      }
    });
  },
);

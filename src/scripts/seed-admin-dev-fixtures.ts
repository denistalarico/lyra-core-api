import 'reflect-metadata';
import * as argon2 from 'argon2';
import { createHash } from 'crypto';
import { DataSource } from 'typeorm';
import { agencyEntities } from '../config/typeorm.config';
import { AgencyClient } from '../modules/clients/entities/agency-client.entity';
import { AdminBootstrapService } from '../modules/admin/services/admin-bootstrap.service';
import { AgencyAdminIdentityAdapter } from '../modules/admin/adapters/agency-admin-identity.adapter';
import type { PlatformAdminRoleKey } from '../modules/admin/types/admin-access.types';
import { AgencyUserSecuritySettingsEntity } from '../modules/agency/entities/agency-auth.entities';
import {
  AgencyUserPreferencesEntity,
  AgencyUserProfileEntity,
  AgencyWorkspaceCompanySettingsEntity,
  AgencyWorkspaceUserEntity,
  type AgencyWorkspaceRole,
} from '../modules/agency/entities/agency-settings.entities';
import { PlatformAccountEntity } from '../modules/platform/entities/platform-account.entity';
import { TenantProductEntitlementEntity } from '../modules/platform/entities/tenant-product-entitlement.entity';
import {
  PlatformAccountStatus,
  PlatformAccountType,
  PlatformOnboardingMode,
} from '../modules/platform/enums/platform-account.enums';
import {
  PlatformProductKey,
  ProductEntitlementSource,
  ProductEntitlementStatus,
} from '../modules/platform/enums/platform-product.enums';
import { assertDisposableDevDatabase } from './dev-database-guard';

/**
 * Fictitious data for the functional Admin dev environment. Idempotent
 * (deterministic ids). Only runs against a disposable local database.
 * Every identity is @example.test with the shared development password.
 */

const DEFAULT_PASSWORD = 'LyraDev-2026!';

/** Deterministic UUID-shaped id, so reruns update instead of duplicating. */
function stableId(name: string): string {
  const h = createHash('sha1').update(`lyra-admin-dev:${name}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const AGENCY_TENANT = stableId('tenant:agencia-demo');
const AGENCY_WORKSPACE = stableId('workspace:agencia-demo');

type DemoUser = {
  key: string;
  name: string;
  email: string;
  workspaceRole: AgencyWorkspaceRole;
  adminRole?: PlatformAdminRoleKey;
};

export const DEV_USERS: readonly DemoUser[] = [
  {
    key: 'owner',
    name: 'Dona Demo',
    email: 'owner@agencia-demo.example.test',
    workspaceRole: 'owner',
    adminRole: 'super_admin',
  },
  {
    key: 'limited',
    name: 'Leitor Demo',
    email: 'leitor@agencia-demo.example.test',
    workspaceRole: 'manager',
    adminRole: 'read_only',
  },
  {
    key: 'agency-only',
    name: 'Membro Demo',
    email: 'membro@agencia-demo.example.test',
    workspaceRole: 'member',
  },
];

const MANAGED_CLIENTS = [
  {
    key: 'padaria',
    name: 'Padaria Demo',
    status: 'active',
    entitlements: [
      ['leadflow', 'active'],
      ['social', 'active'],
    ],
  },
  {
    key: 'clinica',
    name: 'Clínica Demo',
    status: 'onboarding',
    entitlements: [
      ['leadflow', 'trial'],
      ['social', 'suspended'],
    ],
  },
  {
    key: 'oficina',
    name: 'Oficina Demo',
    status: 'paused',
    entitlements: [['leadflow', 'expired']],
  },
] as const;

async function seedUser(ds: DataSource, user: DemoUser, password: string) {
  const userId = stableId(`user:${user.key}`);
  const base = { tenantId: AGENCY_TENANT, userId };

  await ds.getRepository(AgencyUserSecuritySettingsEntity).save({
    id: stableId(`security:${user.key}`),
    ...base,
    currentEmail: user.email,
    passwordHash: await argon2.hash(password),
    passwordUpdatedAt: new Date(),
    twoFactorEnabled: false,
    twoFactorMethod: 'authenticator',
    loginAlertsEnabled: false,
    trustedDevicesEnabled: false,
  });
  await ds.getRepository(AgencyWorkspaceUserEntity).save({
    id: stableId(`workspace-user:${user.key}`),
    ...base,
    workspaceId: AGENCY_WORKSPACE,
    name: user.name,
    email: user.email,
    role: user.workspaceRole,
    status: 'active',
    lastAccess: '',
  });
  await ds.getRepository(AgencyUserProfileEntity).save({
    id: stableId(`profile:${user.key}`),
    ...base,
    displayName: user.name,
    email: user.email,
    phone: null,
    jobTitle: 'Demo',
    avatarUrl: null,
    avatarPath: null,
  });
  await ds.getRepository(AgencyUserPreferencesEntity).save({
    id: stableId(`preferences:${user.key}`),
    ...base,
    themePreference: 'system',
    locale: 'pt-BR',
    timezone: 'America/Sao_Paulo',
    dateFormat: 'dd/MM/yyyy',
    timeFormat: '24h',
    sidebarCollapsed: false,
  });
}

async function seedAccount(
  ds: DataSource,
  key: string,
  tenantId: string,
  displayName: string,
  type: PlatformAccountType,
  mode: PlatformOnboardingMode,
  entitlements: ReadonlyArray<readonly [string, string]>,
) {
  await ds.getRepository(PlatformAccountEntity).save({
    id: stableId(`account:${key}`),
    tenantId,
    accountType: type,
    status: PlatformAccountStatus.Active,
    displayName,
    onboardingMode: mode,
    settings: { devFixture: true },
  });
  for (const [product, status] of entitlements) {
    await ds.getRepository(TenantProductEntitlementEntity).save({
      id: stableId(`entitlement:${key}:${product}`),
      tenantId,
      productKey: product as PlatformProductKey,
      status: status as ProductEntitlementStatus,
      source: ProductEntitlementSource.Manual,
      planKey: null,
      startsAt: new Date('2026-01-01T00:00:00Z'),
      endsAt: null,
      trialEndsAt: status === 'trial' ? new Date('2026-12-31T00:00:00Z') : null,
      settings: { devFixture: true },
    });
  }
}

export async function seedAdminDevFixtures(env: NodeJS.ProcessEnv) {
  assertDisposableDevDatabase(env);
  const password = env.ADMIN_DEV_PASSWORD?.trim() || DEFAULT_PASSWORD;

  const ds = new DataSource({
    type: 'postgres',
    host: env.AGENCY_DB_HOST,
    port: Number(env.AGENCY_DB_PORT),
    username: env.AGENCY_DB_USERNAME,
    password: env.AGENCY_DB_PASSWORD,
    database: env.AGENCY_DB_NAME,
    synchronize: false,
    logging: false,
    entities: agencyEntities,
  });
  await ds.initialize();

  try {
    for (const user of DEV_USERS) await seedUser(ds, user, password);

    await ds.getRepository(AgencyWorkspaceCompanySettingsEntity).save({
      id: stableId('company:agencia-demo'),
      tenantId: AGENCY_TENANT,
      workspaceId: AGENCY_WORKSPACE,
      legalName: 'Agência Demo Ltda',
      tradeName: 'Agência Demo',
      workspaceName: 'Agência Demo',
      taxIdType: 'CNPJ',
      taxId: '',
      country: 'BR',
      currency: 'BRL',
      defaultLocale: 'pt-BR',
      timezone: 'America/Sao_Paulo',
      metadata: { devFixture: true },
    });

    await seedAccount(
      ds,
      'agencia-demo',
      AGENCY_TENANT,
      'Agência Demo',
      PlatformAccountType.Agency,
      PlatformOnboardingMode.Agency,
      [
        ['agency', 'active'],
        ['leadflow', 'active'],
        ['social', 'trial'],
      ],
    );

    for (const client of MANAGED_CLIENTS) {
      const managedTenantId = stableId(`tenant:managed:${client.key}`);
      await ds.getRepository(AgencyClient).save({
        id: stableId(`client:${client.key}`),
        tenantId: AGENCY_TENANT,
        workspaceId: AGENCY_WORKSPACE,
        displayName: client.name,
        status: client.status,
        managedTenantId,
        metadata: { devFixture: true },
      } as Partial<AgencyClient>);
      await seedAccount(
        ds,
        `managed:${client.key}`,
        managedTenantId,
        client.name,
        PlatformAccountType.Business,
        PlatformOnboardingMode.Agency,
        client.entitlements,
      );
    }
    await seedAccount(
      ds,
      'business-independente',
      stableId('tenant:business-independente'),
      'Loja Independente Demo',
      PlatformAccountType.Business,
      PlatformOnboardingMode.OwnBusiness,
      [['leadflow', 'active']],
    );

    const bootstrap = new AdminBootstrapService(
      ds,
      new AgencyAdminIdentityAdapter(
        ds.getRepository(AgencyUserSecuritySettingsEntity),
        ds.getRepository(AgencyWorkspaceUserEntity),
        ds.getRepository(AgencyUserProfileEntity),
      ),
    );
    for (const user of DEV_USERS) {
      if (!user.adminRole) continue;
      const result = await bootstrap.bootstrap({
        email: user.email,
        requestedRole: user.adminRole,
        allowRoleChange: false,
      });
      console.log(`admin ${user.adminRole}: ${user.email} (${result.result})`);
    }
    console.log(
      `agency-only user: ${DEV_USERS.find((u) => !u.adminRole)?.email}`,
    );
  } finally {
    await ds.destroy();
  }
}

if (require.main === module) {
  seedAdminDevFixtures(process.env).catch((error: unknown) => {
    console.error(
      'Admin dev fixtures failed:',
      error instanceof Error ? error.message : 'unknown_error',
    );
    process.exitCode = 1;
  });
}

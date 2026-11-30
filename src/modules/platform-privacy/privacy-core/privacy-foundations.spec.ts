// PRIV-01 — Unified Privacy Foundations: the 20 mandatory scenarios (§13).
//
// The Agency service (LeadFlow + Social routes) and the Client Area service
// are wired to ONE in-memory store whose `where` matching honours `IsNull()`
// and `LessThanOrEqual()`, so a missing scope filter shows up as a wrong row —
// the failure mode these tests exist to catch.

import { AgencyUserProfileEntity } from '../../agency/entities/agency-settings.entities';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { ClientAreaMembershipEntity } from '../../client-area/entities/client-area-membership.entity';
import { ClientAreaConsentService } from '../../client-area/services/client-area-consent.service';
import {
  LeadFlowProductTelemetryDailyEntity,
  LeadFlowTelemetryAuditEventEntity,
  LeadFlowTelemetryConsentEntity,
  LeadFlowTelemetryConsentNoticeEntity,
  LeadFlowTelemetryIdentityLinkEntity,
} from '../../leadflow-privacy/entities';
import {
  LeadFlowTelemetryPrivacyService,
  type TelemetryPurpose,
} from '../../leadflow-privacy/services/leadflow-telemetry-privacy.service';
import { PrivacyDecisionDto } from '../dto/privacy-decision.dto';
import {
  derivePrivacyState,
  isNoticeLegallyEligible,
  LEGACY_LEADFLOW_PRODUCT_IMPROVEMENT_PURPOSE,
  PLATFORM_ESSENTIAL_PURPOSE,
  PLATFORM_MODEL_LEARNING_PURPOSE,
  PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
  resolvePrivacyAuthority,
  type PrivacyActor,
} from '.';

const TENANT = '3fcf6e35-9881-4713-b704-795956eec0c8';
const OTHER_TENANT = '6a1f0c2e-3b4d-4e5f-8a9b-0c1d2e3f4a5b';
const WS = 'b9c311c3-96e9-4bc4-b2a4-f02763063b1b';
const CLIENT_A = '2f0f1f4a-8f77-4a2f-9a6a-0f6f0b1c2d3e';
const CLIENT_B = '9e8d7c6b-5a49-4382-a716-0f1e2d3c4b5a';
const COMPANY_A1 = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const COMPANY_A2 = '1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e';
const COMPANY_B1 = 'c3d4e5f6-a7b8-4c9d-8e0f-1a2b3c4d5e6f';
const OWNER = 'c821ac23-bf9f-46aa-87b9-fe1b34351941';
const ADMIN = 'd932bd34-c0a0-47bb-98c0-0f2c45462a52';
const CLIENT_OWNER = 'e043ce45-d1b1-48cc-a9d1-1a3d56573b63';

const PLATFORM: TelemetryPurpose = {
  key: PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
  description: 'neutral',
};

type Row = Record<string, unknown>;

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, expected]) => {
    const actual = row[key];
    if (expected && typeof expected === 'object' && '_type' in expected) {
      const operator = expected as { _type: string; _value: unknown };
      if (operator._type === 'isNull')
        return actual === null || actual === undefined;
      if (operator._type === 'lessThanOrEqual')
        return (actual as Date) <= (operator._value as Date);
      throw new Error(`unsupported operator ${operator._type}`);
    }
    return actual === expected;
  });
}

function store(initial: Row[] = []) {
  const rows: Row[] = [...initial];
  let sequence = 0;
  const newestFirst = (a: Row, b: Row) =>
    (b.occurredAt as Date).getTime() - (a.occurredAt as Date).getTime() ||
    (b.seq as number) - (a.seq as number);
  return {
    rows,
    findOne: jest.fn(({ where }: { where: Row }) =>
      Promise.resolve(
        rows
          .filter((row) => matches(row, where))
          .sort((a, b) => {
            if ('version' in a)
              return (b.version as number) - (a.version as number);
            return newestFirst(a, b);
          })[0] ?? null,
      ),
    ),
    find: jest.fn(({ where }: { where: Row }) =>
      Promise.resolve(
        rows.filter((row) => matches(row, where)).sort(newestFirst),
      ),
    ),
    findAndCount: jest.fn(
      ({ where, skip, take }: { where: Row; skip: number; take: number }) => {
        const all = rows.filter((row) => matches(row, where)).sort(newestFirst);
        return Promise.resolve([all.slice(skip, skip + take), all.length]);
      },
    ),
    count: jest.fn().mockResolvedValue(0),
    create: jest.fn((value: Row) => ({ ...value })),
    save: jest.fn((value: Row) => {
      sequence += 1;
      const saved = {
        id: `row-${sequence}`,
        seq: sequence,
        createdAt: new Date(),
        ...value,
      };
      rows.push(saved);
      return Promise.resolve(saved);
    }),
    upsert: jest.fn().mockResolvedValue(undefined),
    // PRIV-02: really removes the matching rows, so erasure scope is provable.
    delete: jest.fn((where: Row) => {
      let affected = 0;
      for (let index = rows.length - 1; index >= 0; index -= 1) {
        if (matches(rows[index], where)) {
          rows.splice(index, 1);
          affected += 1;
        }
      }
      return Promise.resolve({ affected });
    }),
    remove: jest.fn((value: Row) => Promise.resolve(value)),
  };
}

function notice(
  purposeKey: string,
  overrides: Partial<Row> = {},
): Row & { id: string; contentHash: string } {
  const id = `${purposeKey}-v${(overrides.version as number) ?? 1}`;
  return {
    id,
    purposeKey,
    version: 1,
    locale: 'pt-BR',
    jurisdiction: 'BR',
    title: purposeKey,
    body: `texto ${purposeKey}`,
    contentHash: (overrides.contentHash as string) ?? 'a'.repeat(64),
    categories: [],
    retentionDays: 90,
    kAnonymityThreshold: 5,
    legalReviewStatus: 'approved',
    status: 'active',
    effectiveAt: new Date('2026-11-01T00:00:00.000Z'),
    ...overrides,
  } as Row & { id: string; contentHash: string };
}

function world(
  options: {
    notices?: Row[];
    clientOwnerActive?: boolean;
  } = {},
) {
  const notices = store(
    options.notices ?? [
      notice(PLATFORM_ESSENTIAL_PURPOSE),
      notice(PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE),
      notice(LEGACY_LEADFLOW_PRODUCT_IMPROVEMENT_PURPOSE),
    ],
  );
  const consents = store();
  const identities = store();
  const dailyFacts = store();
  const audit = store();
  const memberships = {
    findOne: jest.fn(({ where }: { where: Row }) =>
      Promise.resolve(
        options.clientOwnerActive !== false && where.role === 'client_owner'
          ? { id: where.id }
          : null,
      ),
    ),
  };
  const repositories = new Map<unknown, unknown>([
    [LeadFlowTelemetryConsentNoticeEntity, notices],
    [LeadFlowTelemetryConsentEntity, consents],
    [LeadFlowTelemetryIdentityLinkEntity, identities],
    [LeadFlowProductTelemetryDailyEntity, dailyFacts],
    [LeadFlowTelemetryAuditEventEntity, audit],
    [ClientAreaMembershipEntity, memberships],
  ]);
  const touched = new Set<unknown>();
  const manager = {
    getRepository: (entity: unknown) => {
      touched.add(entity);
      const repository = repositories.get(entity);
      if (!repository) throw new Error('unexpected repository');
      return repository;
    },
    query: jest.fn().mockResolvedValue([]),
    delete: jest.fn().mockResolvedValue({ affected: 0 }),
  };
  const dataSource = {
    manager,
    query: jest.fn().mockResolvedValue([]),
    transaction: (fn: (m: typeof manager) => unknown) => fn(manager),
  };
  const agency = new LeadFlowTelemetryPrivacyService(
    dataSource as never,
    notices as never,
    consents as never,
    identities as never,
    dailyFacts as never,
    audit as never,
  );
  const clientArea = new ClientAreaConsentService(
    dataSource as never,
    { record: jest.fn() } as never,
  );
  return { agency, clientArea, notices, consents, identities, touched };
}

function agencyCtx(
  input: {
    role?: string;
    userId?: string;
    product?: 'leadflow' | 'social';
    clientId?: string | null;
    companyContextId?: string | null;
    tenantId?: string;
  } = {},
) {
  const client = input.clientId ?? null;
  return {
    tenantId: input.tenantId ?? TENANT,
    workspaceId: WS,
    userId: input.userId ?? OWNER,
    role: input.role ?? 'owner',
    managedContext: {
      productKey: input.product ?? 'social',
      operatingMode: client ? ('client' as const) : ('agency' as const),
      clientId: client,
      companyContextId:
        input.companyContextId === undefined
          ? client
            ? COMPANY_A1
            : null
          : input.companyContextId,
      managedTenantId: null,
    },
  };
}

function clientCtx(
  input: {
    role?: string;
    clientId?: string;
    companyContextId?: string;
  } = {},
) {
  return {
    surface: 'client_area',
    tenantId: TENANT,
    workspaceId: WS,
    agencyClientId: input.clientId ?? CLIENT_A,
    companyContextId: input.companyContextId ?? COMPANY_A1,
    userId: CLIENT_OWNER,
    membershipId: 'membership-1',
    role: input.role ?? 'client_owner',
  } as never;
}

const ACCEPT_PLATFORM = {
  noticeId: `${PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE}-v1`,
  contentHash: 'a'.repeat(64),
  purposeKey: PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE as never,
};

async function agencyState(
  w: ReturnType<typeof world>,
  ctx: ReturnType<typeof agencyCtx>,
) {
  return (await w.agency.getStatus(ctx as never, PLATFORM)).consent
    .decisionState;
}

async function clientState(
  w: ReturnType<typeof world>,
  purposeKey = PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
  ctx = clientCtx(),
) {
  const overview = await w.clientArea.get(ctx);
  return overview.privacy.purposes.find((p) => p.purposeKey === purposeKey)!
    .state;
}

const managedA1 = agencyCtx({ clientId: CLIENT_A });

describe('PRIV-01 — unified privacy foundations', () => {
  const previousGate = process.env.LEADFLOW_PRODUCT_TELEMETRY_ENABLED;
  afterEach(() => {
    if (previousGate === undefined)
      delete process.env.LEADFLOW_PRODUCT_TELEMETRY_ENABLED;
    else process.env.LEADFLOW_PRODUCT_TELEMETRY_ENABLED = previousGate;
  });

  it('1: Agency and Client Area read and write the same rows for the same company', async () => {
    const w = world();
    await w.agency.optIn(managedA1 as never, ACCEPT_PLATFORM, PLATFORM);
    expect(await clientState(w)).toBe('accepted');

    const w2 = world();
    await w2.clientArea.decide(clientCtx(), {
      purposeKey: PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
      decision: 'accept',
      noticeId: ACCEPT_PLATFORM.noticeId,
      contentHash: ACCEPT_PLATFORM.contentHash,
    });
    expect(await agencyState(w2, managedA1)).toBe('accepted');
    expect(w2.consents.rows).toHaveLength(1);
    expect(w2.consents.rows[0]).toMatchObject({
      companyContextId: COMPANY_A1,
      agencyClientId: CLIENT_A,
    });
  });

  it('2: one acceptance serves LeadFlow and Social (no per-product acceptance)', async () => {
    const w = world();
    await w.agency.optIn(
      agencyCtx({ product: 'leadflow' }) as never,
      ACCEPT_PLATFORM,
      PLATFORM,
    );
    expect(await agencyState(w, agencyCtx({ product: 'social' }))).toBe(
      'accepted',
    );
    expect(w.consents.rows).toHaveLength(1);
  });

  it('3: companies of different tenants are isolated', async () => {
    const w = world();
    await w.agency.optIn(agencyCtx() as never, ACCEPT_PLATFORM, PLATFORM);
    expect(await agencyState(w, agencyCtx({ tenantId: OTHER_TENANT }))).toBe(
      'not_configured',
    );
  });

  it('4: managed clients and their companies are isolated from each other and from the agency', async () => {
    const w = world();
    await w.agency.optIn(managedA1 as never, ACCEPT_PLATFORM, PLATFORM);
    expect(
      await agencyState(
        w,
        agencyCtx({ clientId: CLIENT_A, companyContextId: COMPANY_A2 }),
      ),
    ).toBe('not_configured');
    expect(
      await agencyState(
        w,
        agencyCtx({ clientId: CLIENT_B, companyContextId: COMPANY_B1 }),
      ),
    ).toBe('not_configured');
    expect(await agencyState(w, agencyCtx())).toBe('not_configured');
    expect(
      await clientState(
        w,
        PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
        clientCtx({ clientId: CLIENT_B, companyContextId: COMPANY_B1 }),
      ),
    ).toBe('not_configured');
  });

  it('5: Agency Owner holds every operation in its own context', async () => {
    const w = world();
    const own = agencyCtx();
    await w.agency.optIn(own as never, ACCEPT_PLATFORM, PLATFORM);
    await w.agency.optOut(
      own as never,
      { reasonCode: 'preference_changed' },
      PLATFORM,
    );
    expect(await agencyState(w, own)).toBe('revoked');
    await w.agency.eraseContribution(
      own as never,
      { reasonCode: 'user_request' },
      PLATFORM,
    );
    expect(await agencyState(w, own)).toBe('erased');
    expect(w.consents.rows.map((row) => row.actorCapacity)).toEqual([
      'agency_owner_own_context',
      'agency_owner_own_context',
      'agency_owner_own_context',
    ]);
  });

  it('6: Agency Owner may decide for a valid managed client, recorded as on behalf', async () => {
    const w = world();
    await w.agency.optIn(managedA1 as never, ACCEPT_PLATFORM, PLATFORM);
    await w.agency.decidePurpose(
      managedA1 as never,
      PLATFORM_ESSENTIAL_PURPOSE,
      {
        operation: 'accept',
        noticeId: `${PLATFORM_ESSENTIAL_PURPOSE}-v1`,
        contentHash: 'a'.repeat(64),
      },
    );
    await w.agency.optOut(
      managedA1 as never,
      { reasonCode: 'other' },
      PLATFORM,
    );
    expect(w.consents.rows.map((row) => row.actorCapacity)).toEqual([
      'agency_owner_on_behalf_of_client',
      'agency_owner_on_behalf_of_client',
      'agency_owner_on_behalf_of_client',
    ]);
  });

  it('7: Agency Admin may accept on behalf of a managed client only', async () => {
    const w = world();
    const admin = agencyCtx({
      role: 'admin',
      userId: ADMIN,
      clientId: CLIENT_A,
    });
    await w.agency.optIn(admin as never, ACCEPT_PLATFORM, PLATFORM);
    expect(w.consents.rows[0]).toMatchObject({
      status: 'opted_in',
      actorCapacity: 'agency_admin_on_behalf_of_client',
      actorUserId: ADMIN,
    });
    // ... and never in the agency's own context.
    await expect(
      w.agency.optIn(
        agencyCtx({ role: 'admin', userId: ADMIN }) as never,
        ACCEPT_PLATFORM,
        PLATFORM,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('8: Agency Admin can neither revoke, decline nor erase', async () => {
    const w = world();
    await w.agency.optIn(managedA1 as never, ACCEPT_PLATFORM, PLATFORM);
    const admin = agencyCtx({
      role: 'admin',
      userId: ADMIN,
      clientId: CLIENT_A,
    });
    await expect(
      w.agency.optOut(admin as never, { reasonCode: 'other' }, PLATFORM),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      w.agency.eraseContribution(
        admin as never,
        { reasonCode: 'user_request' },
        PLATFORM,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      w.agency.decidePurpose(
        admin as never,
        PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
        {
          operation: 'decline',
        },
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(await agencyState(w, managedA1)).toBe('accepted');
  });

  it('9: Client Owner manages its own company preferences', async () => {
    const w = world();
    const owner = clientCtx();
    await w.clientArea.decide(owner, {
      purposeKey: PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
      decision: 'accept',
      noticeId: ACCEPT_PLATFORM.noticeId,
      contentHash: ACCEPT_PLATFORM.contentHash,
    });
    await w.clientArea.decide(owner, {
      purposeKey: PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
      decision: 'revoke',
    });
    expect(await clientState(w)).toBe('revoked');
    await w.clientArea.requestErasure(owner, {
      purposeKey: PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
      reasonCode: 'user_request',
    });
    expect(await clientState(w)).toBe('erased');
    expect(
      w.consents.rows.every(
        (row) => row.actorCapacity === 'client_owner_own_company',
      ),
    ).toBe(true);
  });

  it('10: Managers, Members and non-owner client users cannot change any decision', async () => {
    const w = world();
    for (const role of ['manager', 'member']) {
      await expect(
        w.agency.optIn(
          agencyCtx({ role, clientId: CLIENT_A }) as never,
          ACCEPT_PLATFORM,
          PLATFORM,
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(
        w.agency.optOut(
          agencyCtx({ role }) as never,
          { reasonCode: 'other' },
          PLATFORM,
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    }
    for (const role of ['client_member', 'client_admin', 'client_operator']) {
      await expect(
        w.clientArea.decide(clientCtx({ role }), {
          purposeKey: PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
          decision: 'accept',
          noticeId: ACCEPT_PLATFORM.noticeId,
          contentHash: ACCEPT_PLATFORM.contentHash,
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(
        w.clientArea.requestErasure(clientCtx({ role }), {
          purposeKey: PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
          reasonCode: 'user_request',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    }
    // A Client Owner whose ownership changed meanwhile is re-checked under lock.
    const stale = world({ clientOwnerActive: false });
    await expect(
      stale.clientArea.decide(clientCtx(), {
        purposeKey: PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
        decision: 'accept',
        noticeId: ACCEPT_PLATFORM.noticeId,
        contentHash: ACCEPT_PLATFORM.contentHash,
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(w.consents.rows).toHaveLength(0);
    expect(stale.consents.rows).toHaveLength(0);
  });

  it('11: the company cannot be chosen by the body, and client mode never degrades to client-wide', async () => {
    const dto = plainToInstance(PrivacyDecisionDto, {
      purposeKey: PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
      decision: 'accept',
      noticeId: '83f31024-cce4-4397-87ea-3527a9e9aa73',
      contentHash: 'a'.repeat(64),
      companyContextId: COMPANY_B1,
      agencyClientId: CLIENT_B,
      tenantId: OTHER_TENANT,
    });
    expect(
      validateSync(dto, { whitelist: true, forbidNonWhitelisted: true }).map(
        (error) => error.property,
      ),
    ).toEqual(
      expect.arrayContaining([
        'companyContextId',
        'agencyClientId',
        'tenantId',
      ]),
    );

    const w = world();
    // Client mode without a validated company context → CC2G 400, no fallback.
    await expect(
      w.agency.optIn(
        agencyCtx({ clientId: CLIENT_A, companyContextId: null }) as never,
        ACCEPT_PLATFORM,
        PLATFORM,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    // The scope written is the server-resolved one, whatever else the input carries.
    await w.agency.optIn(
      managedA1 as never,
      { ...ACCEPT_PLATFORM, companyContextId: COMPANY_B1 } as never,
      PLATFORM,
    );
    expect(w.consents.rows[0]).toMatchObject({
      tenantId: TENANT,
      agencyClientId: CLIENT_A,
      companyContextId: COMPANY_A1,
    });
  });

  it('12: a Client Owner revocation is effective regardless of who accepted', async () => {
    const w = world();
    await w.agency.optIn(
      agencyCtx({ role: 'admin', userId: ADMIN, clientId: CLIENT_A }) as never,
      ACCEPT_PLATFORM,
      PLATFORM,
    );
    await w.clientArea.decide(clientCtx(), {
      purposeKey: PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
      decision: 'revoke',
    });
    expect(await agencyState(w, managedA1)).toBe('revoked');
    expect(await clientState(w)).toBe('revoked');
  });

  it('13: no silent reactivation after a revocation', async () => {
    const w = world();
    await w.agency.optIn(managedA1 as never, ACCEPT_PLATFORM, PLATFORM);
    await w.clientArea.decide(clientCtx(), {
      purposeKey: PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
      decision: 'revoke',
    });
    // The agency — even its Owner — cannot override the company's own withdrawal.
    await expect(
      w.agency.optIn(managedA1 as never, ACCEPT_PLATFORM, PLATFORM),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      w.agency.optIn(
        agencyCtx({
          role: 'admin',
          userId: ADMIN,
          clientId: CLIENT_A,
        }) as never,
        ACCEPT_PLATFORM,
        PLATFORM,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(await clientState(w)).toBe('revoked');
    // The company Owner can authorize again, explicitly and traceably.
    await w.clientArea.decide(clientCtx(), {
      purposeKey: PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
      decision: 'accept',
      noticeId: ACCEPT_PLATFORM.noticeId,
      contentHash: ACCEPT_PLATFORM.contentHash,
    });
    expect(w.consents.rows.at(-1)).toMatchObject({
      status: 'opted_in',
      reasonCode: 'reauthorized',
      actorSurface: 'client_area',
    });

    // An Admin cannot reverse an agency Owner's revocation either.
    const w2 = world();
    await w2.agency.optIn(managedA1 as never, ACCEPT_PLATFORM, PLATFORM);
    await w2.agency.optOut(
      managedA1 as never,
      { reasonCode: 'other' },
      PLATFORM,
    );
    await expect(
      w2.agency.optIn(
        agencyCtx({
          role: 'admin',
          userId: ADMIN,
          clientId: CLIENT_A,
        }) as never,
        ACCEPT_PLATFORM,
        PLATFORM,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('14: essential and optional purposes are separate', async () => {
    const w = world();
    await w.clientArea.decide(clientCtx(), {
      purposeKey: PLATFORM_ESSENTIAL_PURPOSE,
      decision: 'accept',
      noticeId: `${PLATFORM_ESSENTIAL_PURPOSE}-v1`,
      contentHash: 'a'.repeat(64),
    });
    expect(await clientState(w, PLATFORM_ESSENTIAL_PURPOSE)).toBe('accepted');
    expect(await clientState(w)).toBe('not_configured');
    for (const decision of ['decline', 'revoke'] as const)
      await expect(
        w.clientArea.decide(clientCtx(), {
          purposeKey: PLATFORM_ESSENTIAL_PURPOSE,
          decision,
        }),
      ).rejects.toBeInstanceOf(ConflictException);
    await w.clientArea.decide(clientCtx(), {
      purposeKey: PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
      decision: 'decline',
    });
    expect(await clientState(w)).toBe('declined');
    expect(await clientState(w, PLATFORM_ESSENTIAL_PURPOSE)).toBe('accepted');
  });

  it('15: refusing or revoking the optional contribution never touches the essential gate or product data', async () => {
    const w = world();
    await w.clientArea.decide(clientCtx(), {
      purposeKey: PLATFORM_ESSENTIAL_PURPOSE,
      decision: 'accept',
      noticeId: `${PLATFORM_ESSENTIAL_PURPOSE}-v1`,
      contentHash: 'a'.repeat(64),
    });
    await w.clientArea.decide(clientCtx(), {
      purposeKey: PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
      decision: 'decline',
    });
    const scope = {
      tenantId: TENANT,
      workspaceId: WS,
      agencyClientId: CLIENT_A,
      companyContextId: COMPANY_A1,
    };
    expect((await w.clientArea.state(scope)).status).toBe('accepted');
    // Only privacy tables were touched: no entitlement, product or agent data.
    expect(
      [...w.touched].every((entity) =>
        [
          LeadFlowTelemetryConsentNoticeEntity,
          LeadFlowTelemetryConsentEntity,
          LeadFlowTelemetryIdentityLinkEntity,
          ClientAreaMembershipEntity,
          // PRIV-03: read-only lookup of the responsible person's display name.
          AgencyUserProfileEntity,
        ].includes(entity as never),
      ),
    ).toBe(true);
  });

  it('16: history is append-only and survives every transition', async () => {
    const w = world();
    await w.agency.optIn(managedA1 as never, ACCEPT_PLATFORM, PLATFORM);
    const first = { ...w.consents.rows[0] };
    await w.clientArea.decide(clientCtx(), {
      purposeKey: PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
      decision: 'revoke',
    });
    await w.clientArea.decide(clientCtx(), {
      purposeKey: PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
      decision: 'accept',
      noticeId: ACCEPT_PLATFORM.noticeId,
      contentHash: ACCEPT_PLATFORM.contentHash,
    });
    expect(w.consents.rows).toHaveLength(3);
    expect(w.consents.rows[0]).toEqual(first);
    const history = await w.clientArea.history(clientCtx(), 1, 50);
    expect(history.total).toBe(3);
    expect(history.events.map((event) => event.actorSurface).sort()).toEqual([
      'agency',
      'client_area',
      'client_area',
    ]);
    const agencyHistory = await w.agency.getHistory(managedA1 as never, 1, 50);
    expect(agencyHistory.events.map((event) => event.id)).toEqual(
      history.events.map((event) => event.id),
    );
  });

  it('17: a material notice change requires renewal and blocks collection until renewed', async () => {
    process.env.LEADFLOW_PRODUCT_TELEMETRY_ENABLED = 'true';
    const w = world();
    await w.agency.optIn(agencyCtx() as never, ACCEPT_PLATFORM, PLATFORM);
    w.notices.rows.push(
      notice(PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE, {
        version: 2,
        contentHash: 'b'.repeat(64),
      }),
    );
    const status = await w.agency.getStatus(agencyCtx() as never, PLATFORM);
    expect(status.consent.decisionState).toBe('requires_renewal');
    expect(status.collection.eligible).toBe(false);
    await expect(
      w.agency.collectSnapshot(agencyCtx() as never, {
        from: '2026-11-01T00:00:00.000Z',
        to: '2026-11-02T00:00:00.000Z',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    // The old version cannot be re-accepted; the new one can, as a renewal.
    await expect(
      w.agency.optIn(agencyCtx() as never, ACCEPT_PLATFORM, PLATFORM),
    ).rejects.toBeInstanceOf(ConflictException);
    await w.agency.optIn(agencyCtx() as never, {
      ...ACCEPT_PLATFORM,
      noticeId: `${PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE}-v2`,
      contentHash: 'b'.repeat(64),
    });
    expect(w.consents.rows.at(-1)).toMatchObject({ reasonCode: 'renewed' });
  });

  it('18: notices that are not legally approved cannot receive acceptances on any surface', async () => {
    for (const legalReviewStatus of ['pending', 'rejected', 'provisional']) {
      const w = world({
        notices: [
          notice(PLATFORM_ESSENTIAL_PURPOSE, { legalReviewStatus }),
          notice(PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE, { legalReviewStatus }),
        ],
      });
      await expect(
        w.agency.optIn(agencyCtx() as never, ACCEPT_PLATFORM, PLATFORM),
      ).rejects.toBeInstanceOf(ConflictException);
      await expect(
        w.clientArea.decide(clientCtx(), {
          purposeKey: PLATFORM_ESSENTIAL_PURPOSE,
          decision: 'accept',
          noticeId: `${PLATFORM_ESSENTIAL_PURPOSE}-v1`,
          contentHash: 'a'.repeat(64),
        }),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          code: 'client_area_consent_legal_review_pending',
        }) as unknown,
      });
      const overview = await w.clientArea.get(clientCtx());
      expect(
        overview.privacy.purposes.every(
          (purpose) => purpose.notice?.legallyApproved !== true,
        ),
      ).toBe(true);
      expect(overview.consent.status).toBe('notice_unavailable');
      expect(w.consents.rows).toHaveLength(0);
    }
    expect(
      isNoticeLegallyEligible('provisional', {
        NODE_ENV: 'production',
        PRIVACY_ALLOW_PROVISIONAL_NOTICES: 'true',
      }),
    ).toBe(false);
    expect(
      isNoticeLegallyEligible('provisional', {
        NODE_ENV: 'production',
        PRIVACY_ALLOW_PROVISIONAL_NOTICES: 'true',
        PRIVACY_ALLOW_PROVISIONAL_NOTICES_IN_PRODUCTION: 'true',
      }),
    ).toBe(true);
    expect(
      isNoticeLegallyEligible('provisional', {
        NODE_ENV: 'production',
        PRIVACY_ALLOW_PROVISIONAL_NOTICES_IN_PRODUCTION: 'true',
      }),
    ).toBe(false);
    expect(
      isNoticeLegallyEligible('pending', {
        NODE_ENV: 'production',
        PRIVACY_ALLOW_PROVISIONAL_NOTICES: 'true',
        PRIVACY_ALLOW_PROVISIONAL_NOTICES_IN_PRODUCTION: 'true',
      }),
    ).toBe(false);
    expect(
      isNoticeLegallyEligible('provisional', {
        PRIVACY_ALLOW_PROVISIONAL_NOTICES: 'true',
      }),
    ).toBe(false);
    expect(
      isNoticeLegallyEligible('provisional', {
        NODE_ENV: 'test',
        PRIVACY_ALLOW_PROVISIONAL_NOTICES: 'true',
      }),
    ).toBe(true);
    // Withdrawal never depends on legal status.
    const w = world();
    await w.agency.optIn(agencyCtx() as never, ACCEPT_PLATFORM, PLATFORM);
    w.notices.rows[1].legalReviewStatus = 'pending';
    await w.agency.optOut(
      agencyCtx() as never,
      { reasonCode: 'other' },
      PLATFORM,
    );
    expect(await agencyState(w, agencyCtx())).toBe('revoked');
  });

  it('19: the model-learning purpose is unavailable even with an approved notice present', async () => {
    const w = world({
      notices: [
        notice(PLATFORM_ESSENTIAL_PURPOSE),
        notice(PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE),
        notice(PLATFORM_MODEL_LEARNING_PURPOSE),
      ],
    });
    await expect(
      w.clientArea.decide(clientCtx(), {
        purposeKey: PLATFORM_MODEL_LEARNING_PURPOSE,
        decision: 'accept',
        noticeId: `${PLATFORM_MODEL_LEARNING_PURPOSE}-v1`,
        contentHash: 'a'.repeat(64),
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      w.agency.decidePurpose(
        agencyCtx() as never,
        PLATFORM_MODEL_LEARNING_PURPOSE,
        {
          operation: 'accept',
          noticeId: `${PLATFORM_MODEL_LEARNING_PURPOSE}-v1`,
          contentHash: 'a'.repeat(64),
        },
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    process.env.LEADFLOW_PRODUCT_TELEMETRY_ENABLED = 'true';
    await expect(
      w.agency.collectSnapshot(
        agencyCtx() as never,
        // PRIV-02: collection takes no purpose argument any more — it is
        // always `platform_product_improvement_v1`, so model learning cannot
        // be used to collect even structurally.
        { from: '2026-11-01T00:00:00.000Z', to: '2026-11-02T00:00:00.000Z' },
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    const overview = await w.agency.getOverview(agencyCtx() as never);
    const learning = overview.purposes.find(
      (purpose) => purpose.purposeKey === PLATFORM_MODEL_LEARNING_PURPOSE,
    )!;
    expect(learning).toMatchObject({
      available: false,
      unavailableReason: 'governance_not_implemented',
    });
    expect(learning.allowedOperations.accept).toBe(false);
    // The Client Area reads the same contract: unavailable, never acceptable.
    const client = await w.clientArea.get(clientCtx());
    expect(
      client.privacy.purposes.find(
        (purpose) => purpose.purposeKey === PLATFORM_MODEL_LEARNING_PURPOSE,
      ),
    ).toMatchObject({ available: false, allowedOperations: { accept: false } });
    expect(w.consents.rows).toHaveLength(0);
  });

  it('20: accepting never activates collection by itself', async () => {
    delete process.env.LEADFLOW_PRODUCT_TELEMETRY_ENABLED;
    const w = world();
    await w.agency.optIn(agencyCtx() as never, ACCEPT_PLATFORM, PLATFORM);
    const status = await w.agency.getStatus(agencyCtx() as never, PLATFORM);
    expect(status.consent.decisionState).toBe('accepted');
    expect(status.collection.platformGateEnabled).toBe(false);
    expect(status.collection.eligible).toBe(false);
    expect(process.env.LEADFLOW_PRODUCT_TELEMETRY_ENABLED).toBeUndefined();
    await expect(
      w.agency.collectSnapshot(agencyCtx() as never, {
        from: '2026-11-01T00:00:00.000Z',
        to: '2026-11-02T00:00:00.000Z',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('PRIV-01 — authority matrix and state derivation', () => {
  const agency = (
    role: string,
    representation: 'own_context' | 'managed_client',
  ): PrivacyActor => ({ surface: 'agency', userId: 'u', role, representation });

  it.each([
    [
      agency('owner', 'own_context'),
      'agency_owner_own_context',
      [true, true, true, true],
    ],
    [
      agency('owner', 'managed_client'),
      'agency_owner_on_behalf_of_client',
      [true, true, true, true],
    ],
    [
      agency('admin', 'managed_client'),
      'agency_admin_on_behalf_of_client',
      [true, false, false, false],
    ],
    [
      agency('administrator', 'managed_client'),
      'agency_admin_on_behalf_of_client',
      [true, false, false, false],
    ],
    [agency('admin', 'own_context'), null, [false, false, false, false]],
    [agency('manager', 'managed_client'), null, [false, false, false, false]],
    [agency('member', 'own_context'), null, [false, false, false, false]],
    [agency('', 'own_context'), null, [false, false, false, false]],
    [
      {
        surface: 'client_area',
        userId: 'u',
        clientRole: 'client_owner',
      } as PrivacyActor,
      'client_owner_own_company',
      [true, true, true, true],
    ],
    [
      {
        surface: 'client_area',
        userId: 'u',
        clientRole: 'client_admin',
      } as PrivacyActor,
      null,
      [false, false, false, false],
    ],
    [
      {
        surface: 'client_area',
        userId: 'u',
        clientRole: 'client_member',
      } as PrivacyActor,
      null,
      [false, false, false, false],
    ],
  ])('%o → %s', (actor, capacity, [accept, decline, revoke, erase]) => {
    expect(resolvePrivacyAuthority(actor)).toEqual({
      capacity,
      operations: { accept, decline, revoke, request_erasure: erase },
    });
  });

  it('an anonymous actor holds nothing', () => {
    expect(
      resolvePrivacyAuthority({ ...agency('owner', 'own_context'), userId: '' })
        .operations.accept,
    ).toBe(false);
  });

  it('distinguishes initial refusal from later revocation', () => {
    const current = { id: 'n', contentHash: 'h' };
    const optedIn = {
      status: 'opted_in' as const,
      reasonCode: null,
      noticeId: 'n',
      noticeContentHash: 'h',
    };
    const optedOut = (reasonCode: string | null) => ({
      status: 'opted_out' as const,
      reasonCode,
      noticeId: 'n',
      noticeContentHash: 'h',
    });
    expect(derivePrivacyState([], current)).toBe('not_configured');
    expect(derivePrivacyState([optedOut(null)], current)).toBe('declined');
    expect(
      derivePrivacyState([optedOut('purpose_not_accepted')], current),
    ).toBe('declined');
    expect(
      derivePrivacyState([optedOut('preference_changed'), optedIn], current),
    ).toBe('revoked');
    expect(derivePrivacyState([optedOut('declined'), optedIn], current)).toBe(
      'declined',
    );
    expect(derivePrivacyState([optedIn], { id: 'n2', contentHash: 'h2' })).toBe(
      'requires_renewal',
    );
    expect(derivePrivacyState([optedIn], null)).toBe('requires_renewal');
    expect(
      derivePrivacyState([{ ...optedIn, status: 'erased' as const }], current),
    ).toBe('erased');
  });
});

describe('PRIV-02 — erasure and collection lock at the company grain', () => {
  const seedLinks = (w: ReturnType<typeof world>) => {
    for (const company of [COMPANY_A1, COMPANY_A2]) {
      w.identities.rows.push({
        id: `link-${company}`,
        tenantId: TENANT,
        workspaceId: WS,
        contextType: 'client',
        agencyClientId: CLIENT_A,
        companyContextId: company,
        scopePseudonym: `pseudonym-${company}`,
        optedOutAt: null,
        occurredAt: new Date(0),
        seq: 0,
      });
    }
  };
  const companies = (w: ReturnType<typeof world>) =>
    w.identities.rows.map((row) => row.companyContextId).sort();

  it('Client Area erasure of company A1 keeps the sibling company A2', async () => {
    const w = world();
    seedLinks(w);

    const result = await w.clientArea.requestErasure(clientCtx(), {
      purposeKey: PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
      reasonCode: 'user_request',
    });

    expect(companies(w)).toEqual([COMPANY_A2]);
    expect(result.erasure).toMatchObject({
      status: 'completed',
      deletedIdentityLinks: 1,
    });
  });

  it('Agency erasure of company A2 keeps company A1', async () => {
    const w = world();
    seedLinks(w);

    await w.agency.erasePurposeContributions(
      agencyCtx({ clientId: CLIENT_A, companyContextId: COMPANY_A2 }) as never,
      PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
      'user_request',
    );

    expect(companies(w)).toEqual([COMPANY_A1]);
  });

  it('a revocation locks only the revoking company', async () => {
    const w = world();
    seedLinks(w);
    const owner = clientCtx();
    await w.clientArea.decide(owner, {
      purposeKey: PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
      decision: 'accept',
      noticeId: ACCEPT_PLATFORM.noticeId,
      contentHash: ACCEPT_PLATFORM.contentHash,
    });
    await w.clientArea.decide(owner, {
      purposeKey: PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
      decision: 'revoke',
    });

    // (The in-memory `save` appends instead of updating, hence the Set.)
    const locked = new Set(
      w.identities.rows
        .filter((row) => row.optedOutAt)
        .map((row) => row.companyContextId),
    );
    expect([...locked]).toEqual([COMPANY_A1]);
    expect(locked.has(COMPANY_A2)).toBe(false);
  });

  it('legacy purposes are no longer erasable on their own', async () => {
    const w = world();
    await expect(
      w.clientArea.requestErasure(clientCtx(), {
        purposeKey: LEGACY_LEADFLOW_PRODUCT_IMPROVEMENT_PURPOSE,
        reasonCode: 'user_request',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('only an Owner may erase (Agency Admin on a managed company may not)', async () => {
    const w = world();
    seedLinks(w);
    await expect(
      w.agency.erasePurposeContributions(
        agencyCtx({ role: 'admin', clientId: CLIENT_A }) as never,
        PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
        'user_request',
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(companies(w)).toEqual([COMPANY_A1, COMPANY_A2].sort());
  });

  it('exposes the contribution summary without the pseudonym', async () => {
    const w = world();
    seedLinks(w);

    const overview = await w.clientArea.get(clientCtx());

    expect(overview.privacy.contribution).toMatchObject({
      purposeKey: PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
      retentionDays: 90,
      collectionLocked: false,
    });
    expect(JSON.stringify(overview)).not.toContain('pseudonym-');
  });
});

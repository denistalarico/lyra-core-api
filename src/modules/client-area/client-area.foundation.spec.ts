import { validateResponsibilities } from './client-area-access-validation';
import {
  CLIENT_AREA_ACCOUNT_ROLES,
  CLIENT_AREA_MODULE_KEYS,
} from './client-area.types';
import {
  resolveMemberAccess,
  memberResponsibilities,
  permissionsForMemberAccess,
} from './client-area-permissions.catalog';
import { NotFoundException } from '@nestjs/common';
import { isKnownPermissionKey } from '../permissions/catalog/permission-keys.catalog';
import { PlatformRoleKey } from '../permissions/enums/permission.enums';
import { ApprovalClientReviewService } from '../social-approvals/approval-client-review.service';
import type { SocialApprovalsService } from '../social-approvals/social-approvals.service';
import {
  CLIENT_AREA_ROLE_PERMISSIONS,
  permissionsForClientAreaRole,
} from './client-area-permissions.catalog';
import {
  assertClientAreaEnabled,
  isClientAreaEnabled,
  resolveClientAreaAccessSecret,
} from './client-area.config';
import { toCompanyAwareScope } from './client-area-scope';
import {
  CLIENT_AREA_PERMISSION_KEYS,
  CLIENT_AREA_ROLES,
  type ClientAreaContext,
} from './client-area.types';

const CLIENT_SECRET = 'client-area-secret-0123456789-abcdefghij';
const AGENCY_SECRET = 'agency-access-secret-0123456789-abcdefgh';

function config(values: Record<string, string | undefined>) {
  return { get: <T>(key: string) => values[key] as T | undefined };
}

describe('CA1 Client Area configuration (fail-closed)', () => {
  it('is OFF by default, with the flag alone, or with the secret alone', () => {
    expect(isClientAreaEnabled(config({}))).toBe(false);
    expect(isClientAreaEnabled(config({ CLIENT_AREA_ENABLED: 'true' }))).toBe(
      false,
    );
    expect(
      isClientAreaEnabled(
        config({ JWT_CLIENT_AREA_ACCESS_SECRET: CLIENT_SECRET }),
      ),
    ).toBe(false);
    expect(
      isClientAreaEnabled(
        config({
          CLIENT_AREA_ENABLED: 'yes',
          JWT_CLIENT_AREA_ACCESS_SECRET: CLIENT_SECRET,
        }),
      ),
    ).toBe(false);
    expect(
      isClientAreaEnabled(
        config({
          CLIENT_AREA_ENABLED: 'true',
          JWT_CLIENT_AREA_ACCESS_SECRET: CLIENT_SECRET,
        }),
      ),
    ).toBe(true);
  });

  it('never falls back to JWT_ACCESS_SECRET', () => {
    expect(
      resolveClientAreaAccessSecret(
        config({
          CLIENT_AREA_ENABLED: 'true',
          JWT_ACCESS_SECRET: AGENCY_SECRET,
        }),
      ),
    ).toBeNull();
  });

  it('refuses a secret equal to an Agency/2FA secret or shorter than 32 chars', () => {
    expect(
      resolveClientAreaAccessSecret(
        config({
          JWT_ACCESS_SECRET: AGENCY_SECRET,
          JWT_CLIENT_AREA_ACCESS_SECRET: AGENCY_SECRET,
        }),
      ),
    ).toBeNull();
    expect(
      resolveClientAreaAccessSecret(
        config({
          JWT_2FA_SECRET: CLIENT_SECRET,
          JWT_CLIENT_AREA_ACCESS_SECRET: CLIENT_SECRET,
        }),
      ),
    ).toBeNull();
    expect(
      resolveClientAreaAccessSecret(
        config({ JWT_CLIENT_AREA_ACCESS_SECRET: 'short' }),
      ),
    ).toBeNull();
  });

  it('answers a coded 404 while disabled', () => {
    expect(() => assertClientAreaEnabled(config({}))).toThrow(
      NotFoundException,
    );
    try {
      assertClientAreaEnabled(config({}));
    } catch (error) {
      expect((error as NotFoundException).getResponse()).toMatchObject({
        code: 'client_area_disabled',
      });
    }
  });
});

describe('CA1 Client Area permission catalog', () => {
  it('grants the CA0 presets with no bypass for client_admin', () => {
    // Kept exhaustive on purpose: this list is what makes an accidental
    // permission widening fail a test rather than ship. PD4 added
    // `client_area.self.overview.view` to all three presets (the self
    // overview is read-only and every self holder is already an Owner/Admin
    // who sees the same figures in the Agency surface).
    expect([...permissionsForClientAreaRole('client_admin')].sort()).toEqual([
      'client_area.approvals.comment',
      'client_area.approvals.decide',
      'client_area.approvals.edit_text',
      'client_area.approvals.view',
      'client_area.conversations.send',
      'client_area.conversations.view',
      'client_area.self.overview.view',
    ]);
    // CCOM1 — admin and operator hold the same preset, as they did for
    // approvals: the distinction between them is not about conversations.
    expect([...permissionsForClientAreaRole('client_operator')].sort()).toEqual(
      [
        'client_area.approvals.comment',
        'client_area.approvals.decide',
        'client_area.approvals.edit_text',
        'client_area.approvals.view',
        'client_area.conversations.send',
        'client_area.conversations.view',
        'client_area.self.overview.view',
      ],
    );
    expect(
      permissionsForClientAreaRole('client_viewer').has(
        'client_area.approvals.decide',
      ),
    ).toBe(false);
    expect(Object.isFrozen(CLIENT_AREA_ROLE_PERMISSIONS)).toBe(true);
  });

  /**
   * CCOM1 §18 — a viewer reads the thread and cannot write to it. Asserted
   * separately from the admin/operator presets because it is the one place
   * where conversations and approvals deliberately differ: a viewer may
   * comment on an approval (scoped to one artefact under review) but may not
   * open a message to the agency.
   */
  it('lets a viewer read conversations but not send', () => {
    const viewer = permissionsForClientAreaRole('client_viewer');

    expect(viewer.has('client_area.conversations.view')).toBe(true);
    expect(viewer.has('client_area.conversations.send')).toBe(false);
  });

  it('stays outside the Agency catalog and Agency role names', () => {
    for (const key of CLIENT_AREA_PERMISSION_KEYS) {
      expect(isKnownPermissionKey(key)).toBe(false);
    }
    const agencyRoles = Object.values(PlatformRoleKey) as string[];
    for (const role of CLIENT_AREA_ROLES) {
      expect(agencyRoles).not.toContain(role);
      expect(['owner', 'admin', 'manager', 'member']).not.toContain(role);
    }
  });
});

describe('CA1 toCompanyAwareScope → ApprovalClientReviewService', () => {
  const context: ClientAreaContext = {
    surface: 'client_area',
    userId: '00000000-0000-4000-8000-00000000000a',
    tenantId: '00000000-0000-4000-8000-000000000001',
    sessionId: '00000000-0000-4000-8000-00000000000b',
    membershipId: '00000000-0000-4000-8000-00000000000c',
    workspaceId: '00000000-0000-4000-8000-000000000002',
    agencyClientId: '00000000-0000-4000-8000-000000000003',
    companyContextId: '00000000-0000-4000-8000-000000000004',
    companyDisplayName: 'Empresa A',
    role: 'client_operator',
    permissions: permissionsForClientAreaRole('client_operator'),
    modules: { approvals: true, conversations: true },
  };

  it('produces a full company scope from the validated membership only', () => {
    expect(toCompanyAwareScope(context)).toEqual({
      tenantId: context.tenantId,
      workspaceId: context.workspaceId,
      agencyClientId: context.agencyClientId,
      companyContextId: context.companyContextId,
    });
  });

  it('is accepted by the approvals client boundary with the real person as actor', async () => {
    const approvals = {
      markClientViewed: jest.fn().mockResolvedValue({ id: 'approval' }),
      clientComment: jest.fn().mockResolvedValue({ id: 'comment' }),
      clientApprove: jest.fn().mockResolvedValue({ id: 'approval' }),
      clientRequestChanges: jest.fn().mockResolvedValue({ id: 'approval' }),
    };
    const review = new ApprovalClientReviewService(
      approvals as unknown as SocialApprovalsService,
    );
    const scope = toCompanyAwareScope(context);

    await review.view(scope, 'approval-id', context.userId);
    await review.approve(scope, 'approval-id', context.userId);

    expect(approvals.markClientViewed).toHaveBeenCalledWith(
      scope,
      'approval-id',
      context.userId,
    );
    expect(approvals.clientApprove).toHaveBeenCalledWith(scope, 'approval-id', {
      type: 'user',
      userId: context.userId,
    });
    // Never the membership, company or Agency Client as the actor.
    expect(JSON.stringify(approvals.clientApprove.mock.calls)).not.toContain(
      context.membershipId,
    );
  });
});

describe('CA7 exhaustive account roles and module permissions', () => {
  it('defines exactly two company account roles and the complete fourteen-module contract', () => {
    expect(CLIENT_AREA_ACCOUNT_ROLES).toEqual([
      'client_owner',
      'client_member',
    ]);
    expect(CLIENT_AREA_MODULE_KEYS).toEqual([
      'overview',
      'analytics',
      'agency_projects',
      'agency_billing',
      'conversations',
      'approvals',
      'social_planner',
      'social_creative_studio',
      'social_campaigns',
      'leadflow_inbox',
      'leadflow_crm',
      'leadflow_appointments',
      'leadflow_agents',
      'settings',
    ]);
    const enabled = Object.fromEntries(
      CLIENT_AREA_MODULE_KEYS.map((key) => [key, true]),
    );
    for (const role of CLIENT_AREA_ACCOUNT_ROLES)
      for (const level of ['viewer', 'operator', 'manager'] as const) {
        const access = resolveMemberAccess(role, enabled, {
          approvals: level,
          conversations: level,
        });
        expect([...permissionsForMemberAccess(access)].sort()).toEqual(
          role === 'client_owner' || level !== 'viewer'
            ? [
                ...(role === 'client_owner'
                  ? ['client_area.agency_billing.view']
                  : []),
                'client_area.approvals.comment',
                // F2: deciding takes Manager (or Aprovador, below).
                ...(role === 'client_owner' || level === 'manager'
                  ? ['client_area.approvals.decide']
                  : []),
                'client_area.approvals.edit_text',
                'client_area.approvals.view',
                'client_area.conversations.send',
                'client_area.conversations.view',
              ]
            : ['client_area.approvals.view', 'client_area.conversations.view'],
        );
      }
  });

  it('F2: Financeiro opens billing and Aprovador opens deciding, only with the company module on', () => {
    const decide = 'client_area.approvals.decide';
    const billing = 'client_area.agency_billing.view';
    const granted = { financeiro: true, aprovador: true };
    const levels = { approvals: 'operator' as const };
    const of = (
      modules: Record<string, boolean>,
      stored: Partial<typeof granted> = {},
    ) =>
      permissionsForMemberAccess(
        resolveMemberAccess('client_member', modules, levels, stored),
        'client_member',
        stored,
      );
    const on = { approvals: true, agency_billing: true };
    expect(of(on).has(decide)).toBe(false);
    expect(of(on).has(billing)).toBe(false);
    expect(of(on, granted).has(decide)).toBe(true);
    expect(of(on, granted).has(billing)).toBe(true);
    expect([...of({}, granted)]).toEqual([]);
    expect(memberResponsibilities('client_owner')).toEqual({
      financeiro: true,
      aprovador: true,
      publicador: true,
    });
    expect(validateResponsibilities({ publicador: true })).toEqual({
      publicador: true,
    });
    for (const bad of [{ dono: true }, { aprovador: 'sim' }, []])
      expect(() => validateResponsibilities(bad)).toThrow();
  });
});

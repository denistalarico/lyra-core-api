import { ClientAreaMembershipEntity } from '../client-area/entities/client-area-membership.entity';
import { SocialApprovalAuthorityService } from './social-approval-authority.service';

describe('F2 — a Member never approves their own piece', () => {
  const service = new SocialApprovalAuthorityService();
  const scope = {
    tenantId: 't',
    workspaceId: 'w',
    agencyClientId: 'c',
    companyContextId: 'x',
  };
  const settings = {
    internalApproverUserIds: [],
    clientApproverMembershipIds: ['m-author', 'm-other'],
    clientDecisionPolicy: 'all' as const,
  };
  const request = { subjectId: 'piece' } as never;
  const rows = [
    { id: 'm-owner', userId: 'owner', role: 'client_owner' },
    {
      id: 'm-author',
      userId: 'author',
      role: 'client_member',
      aprovador: true,
    },
    { id: 'm-other', userId: 'other', role: 'client_member', aprovador: true },
  ];
  const manager = (approvalsManager = false) =>
    ({
      query: () => Promise.resolve([{ userId: 'author' }]),
      getRepository: (entity: unknown) => ({
        find: ({ where }: { where: Record<string, any> }) => {
          if (entity === ClientAreaMembershipEntity)
            return Promise.resolve(
              rows.filter((row) =>
                where.id
                  ? where.id.value.includes(row.id)
                  : row.role === where.role,
              ),
            );
          const levels = [
            {
              membershipId: 'm-author',
              level: approvalsManager ? 'manager' : 'operator',
            },
            { membershipId: 'm-other', level: 'operator' },
          ];
          return Promise.resolve(
            levels.filter((row) => !where.level || row.level === where.level),
          );
        },
      }),
    }) as never;
  const ids = async (
    membershipIds: string[],
    asManager = false,
  ): Promise<string[]> =>
    (
      await service.approversFor(
        manager(asManager),
        scope,
        settings,
        request,
        membershipIds,
      )
    ).map((row) => row.userId);

  it('leaves the author out, keeps a Manager, and never ends with nobody', async () => {
    expect(await ids(['m-author', 'm-other'])).toEqual(['other']);
    expect(await ids(['m-author'])).toEqual(['owner']);
    expect(await ids(['m-author'], true)).toEqual(['author']);
  });
});

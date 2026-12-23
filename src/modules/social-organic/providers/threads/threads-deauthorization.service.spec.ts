import type { Repository } from 'typeorm';
import type { SocialOrganicAssetEntity } from '../../entities';
import type { SocialOrganicConnectionService } from '../../connections/social-organic-connection.service';
import { ThreadsDeauthorizationService } from './threads-deauthorization.service';

describe('ThreadsDeauthorizationService', () => {
  it('disconnects without cancelling the future publications (involuntary removal)', async () => {
    const assets = {
      find: jest.fn(async () => [
        {
          connectionId: 'connection-1',
          tenantId: 'tenant-a',
          workspaceId: 'workspace-a',
          agencyClientId: null,
          companyContextId: null,
        },
      ]),
    };
    const connections = { disconnect: jest.fn(async () => ({})) };
    const service = new ThreadsDeauthorizationService(
      assets as unknown as Repository<SocialOrganicAssetEntity>,
      connections as unknown as SocialOrganicConnectionService,
    );

    await expect(service.disconnectUser('threads-user')).resolves.toBe(1);

    expect(connections.disconnect).toHaveBeenCalledTimes(1);
    const [input] = connections.disconnect.mock.calls[0] as unknown as [
      Record<string, unknown>,
    ];
    expect(input.scheduledPublications).not.toBe('cancel');
    expect(input).not.toHaveProperty('revokeGlobalAuthorization');
  });
});

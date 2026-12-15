import { BadRequestException } from '@nestjs/common';
import type { RequestContext } from '../../common/context/request-context.interface';
import { WebchatService } from '../webchat/webchat.service';
import { InboxService } from './inbox.service';

const companyA: RequestContext = {
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  managedContext: {
    productKey: 'leadflow',
    operatingMode: 'client',
    clientId: 'client-1',
    companyContextId: 'company-a',
    managedTenantId: 'managed-tenant-1',
  },
};

const agents: Record<string, object> = {
  own: { agencyClientId: 'client-1', companyContextId: 'company-a' },
  other: { agencyClientId: 'client-1', companyContextId: 'company-b' },
  agency: { agencyClientId: null, companyContextId: null },
};

function fakeRepository(stored: object | null = null) {
  return {
    manager: {
      findOneBy: jest.fn((_entity: unknown, where: { id: string }) =>
        Promise.resolve(agents[where.id] ?? null),
      ),
    },
    create: jest.fn((value: object) => value),
    save: jest.fn((value: object) => Promise.resolve(value)),
    findOne: jest.fn().mockResolvedValue(stored),
  };
}

// Only the first repository is reached by these writes.
type WithRepository<T> = new (repository: unknown) => T;
const Inbox = InboxService as unknown as WithRepository<InboxService>;
const Webchat = WebchatService as unknown as WithRepository<WebchatService>;

describe('default agent of a channel or widget', () => {
  it.each(['other', 'agency', 'missing'])(
    'refuses the %s agent on channel and widget writes',
    async (defaultAgentId) => {
      const channels = fakeRepository();
      const widgets = fakeRepository({ id: 'widget-1', defaultAgentId: null });
      const inbox = new Inbox(channels);
      const webchat = new Webchat(widgets);
      const dto = { name: 'Site', defaultAgentId };

      await expect(inbox.createChannel(companyA, dto)).rejects.toThrow(
        BadRequestException,
      );
      await expect(webchat.createWidget(companyA, dto)).rejects.toThrow(
        BadRequestException,
      );
      await expect(
        webchat.patchWidget(companyA, 'widget-1', { defaultAgentId }),
      ).rejects.toThrow(BadRequestException);
      expect(channels.save).not.toHaveBeenCalled();
      expect(widgets.save).not.toHaveBeenCalled();
    },
  );

  it('accepts the company agent, looked up inside the workspace', async () => {
    const widgets = fakeRepository();
    const webchat = new Webchat(widgets);

    await expect(
      webchat.createWidget(companyA, { name: 'Site', defaultAgentId: 'own' }),
    ).resolves.toMatchObject({ defaultAgentId: 'own' });
    expect(widgets.manager.findOneBy).toHaveBeenCalledWith(expect.anything(), {
      id: 'own',
      tenantId: 'tenant-1',
      workspaceId: 'workspace-1',
    });
  });

  it('lets a widget keep an agent stored before the check', async () => {
    const widgets = fakeRepository({ id: 'widget-1', defaultAgentId: 'other' });
    const webchat = new Webchat(widgets);

    await expect(
      webchat.patchWidget(companyA, 'widget-1', { defaultAgentId: 'other' }),
    ).resolves.toMatchObject({ defaultAgentId: 'other' });
  });
});

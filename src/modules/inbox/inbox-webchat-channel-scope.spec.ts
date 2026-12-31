import { InboxService } from './inbox.service';

const scope = {
  tenantId: 'tenant-a',
  workspaceId: 'workspace-a',
  widgetId: 'widget-a',
  agencyClientId: 'client-a',
  companyContextId: 'company-a',
  scopeKind: 'company' as const,
  active: true,
};

/** Only the channel repository takes part, so the service is not constructed. */
function serviceWith(existing: Record<string, unknown> | null) {
  const channels = {
    findOne: jest.fn().mockResolvedValue(existing),
    create: jest.fn((value: object) => value),
    save: jest.fn((value: object) => Promise.resolve(value)),
  };
  const service = Object.create(InboxService.prototype) as InboxService;
  Object.assign(service, { channelsRepository: channels });
  return { service, channels };
}

describe('Webchat inbox channel scope', () => {
  it('stamps the client on a new client-company channel', async () => {
    const { service } = serviceWith(null);

    const channel = await service.syncWebchatChannel(scope);

    expect(channel.metadata).toMatchObject({
      operatingMode: 'client',
      clientId: 'client-a',
      companyContextId: 'company-a',
    });
  });

  it('repairs a channel created without the client', async () => {
    const { service, channels } = serviceWith({
      status: 'active',
      connectionStatus: 'connected',
      metadata: { webchatWidgetId: 'widget-a' },
    });

    const channel = await service.syncWebchatChannel(scope);

    expect(channels.save).toHaveBeenCalledTimes(1);
    expect(channel.metadata).toMatchObject({
      webchatWidgetId: 'widget-a',
      clientId: 'client-a',
    });
  });
});

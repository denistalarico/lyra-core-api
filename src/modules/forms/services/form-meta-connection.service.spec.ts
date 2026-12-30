import type { FormEntity } from '../entities/form.entity';
import { FormMetaConnectionService } from './form-meta-connection.service';

// Its import chain reaches an ESM-only package Jest does not transform.
jest.mock('../../agency/agency-settings.service', () => ({
  AgencySettingsService: class {},
}));

const FORM = {
  id: 'form-1',
  tenantId: 'tenant-1',
  workspaceId: 'ws-1',
  agencyClientId: 'client-1',
  companyContextId: 'ctx-1',
  type: 'lead_capture',
  status: 'draft',
  metaLeads: { enabled: true, pageIds: ['111'] },
} as unknown as FormEntity;

const SCOPE = {
  tenantId: 'tenant-1',
  workspaceId: 'ws-1',
  agencyClientId: 'client-1',
  companyContextId: 'ctx-1',
};

function setup(pages: unknown[] = []) {
  const oauth = {
    start: jest.fn().mockResolvedValue({
      connectionId: 'c-1',
      authorizationUrl: 'https://meta.example.test/dialog',
    }),
    select: jest.fn().mockResolvedValue({}),
  };
  const connections = {
    list: jest.fn().mockResolvedValue([
      {
        id: 'c-1',
        availableAssets: [
          {
            externalAssetId: '111',
            assetType: 'facebook_page',
            displayName: 'Já conectada',
          },
          {
            externalAssetId: '222',
            assetType: 'facebook_page',
            displayName: 'Nova',
          },
        ],
      },
    ]),
    disconnect: jest.fn().mockResolvedValue({}),
  };
  const metaLeads = {
    listPages: jest.fn().mockResolvedValue(pages),
    updateSettings: jest.fn().mockResolvedValue({}),
  };
  const service = new FormMetaConnectionService(
    oauth as never,
    connections as never,
    metaLeads as never,
  );
  return { service, oauth, connections, metaLeads };
}

describe('FormMetaConnectionService', () => {
  it("starts a leads-only login in the form's company", async () => {
    const { service, oauth } = setup();
    await expect(service.start(FORM, 'user-1')).resolves.toEqual({
      authorizationUrl: 'https://meta.example.test/dialog',
    });
    expect(oauth.start).toHaveBeenCalledWith({
      ...SCOPE,
      userId: 'user-1',
      provider: 'meta',
      connectionMode: 'facebook',
      allowedAssetTypes: ['facebook_page'],
      leadAdsFormId: 'form-1',
    });
  });

  it('offers only Pages the company does not have yet', async () => {
    const { service, connections } = setup([{ pageId: '111' }]);
    await expect(service.candidates(FORM, 'c-1')).resolves.toEqual([
      { pageId: '222', name: 'Nova' },
    ]);
    expect(connections.list).toHaveBeenCalledWith(SCOPE);
  });

  it('links the chosen Page to the form', async () => {
    const { service, metaLeads } = setup([
      { pageId: '111' },
      { pageId: '222' },
    ]);
    await service.select(FORM, 'user-1', 'c-1', ['222']);
    expect(metaLeads.updateSettings).toHaveBeenCalledWith(FORM, {
      pageIds: ['111', '222'],
    });
  });

  it('disconnects a leads-only Page and unlinks it', async () => {
    const { service, connections, metaLeads } = setup([
      { pageId: '111', connectionId: 'c-1', leadAdsOnly: true },
    ]);
    await service.disconnect(FORM, 'user-1', 'c-1');
    expect(connections.disconnect).toHaveBeenCalledWith({
      ...SCOPE,
      connectionId: 'c-1',
      actorUserId: 'user-1',
    });
    expect(metaLeads.updateSettings).toHaveBeenCalledWith(FORM, {
      pageIds: [],
    });
  });

  it('never disconnects a connection made in Social', async () => {
    const { service, connections } = setup([
      { pageId: '111', connectionId: 'c-1', leadAdsOnly: false },
    ]);
    await expect(service.disconnect(FORM, 'user-1', 'c-1')).rejects.toThrow(
      'connection_not_found',
    );
    expect(connections.disconnect).not.toHaveBeenCalled();
  });
});

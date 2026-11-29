import { ForbiddenException } from '@nestjs/common';
import { PlatformPrivacyCenterController } from './platform-privacy-center.controller';

function setup() {
  const privacy = {
    getOverview: jest.fn().mockResolvedValue({ ok: true }),
    getHistory: jest.fn().mockResolvedValue({ events: [] }),
    decidePurpose: jest.fn().mockResolvedValue(undefined),
    eraseContribution: jest.fn().mockResolvedValue(undefined),
  };
  const permissionService = {
    assertCan: jest.fn().mockResolvedValue(undefined),
  };
  const controller = new PlatformPrivacyCenterController(
    privacy as never,
    permissionService as never,
  );
  return { controller, privacy, permissionService };
}

const ctx = (productKey: 'leadflow' | 'social' | 'agency') =>
  ({
    tenantId: 't',
    workspaceId: 'w',
    userId: 'u',
    role: 'admin',
    managedContext: { productKey },
  }) as never;

describe('PlatformPrivacyCenterController (PRIV-01)', () => {
  it('binds view/manage to the key of the product the request operates', async () => {
    const { controller, permissionService } = setup();
    await controller.overview(ctx('social'));
    await controller.decide(ctx('leadflow'), {
      purposeKey: 'platform_product_improvement_v1',
      decision: 'revoke',
    });
    expect(
      (permissionService.assertCan.mock.calls as unknown[][]).map(
        (call) => call[1],
      ),
    ).toEqual([
      'social.settings.telemetry.view.admin',
      'leadflow.settings.telemetry.manage.owner_only',
    ]);
  });

  it('refuses a request without a product context instead of guessing one', async () => {
    const { controller, privacy } = setup();
    await expect(controller.overview(ctx('agency'))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(privacy.getOverview).not.toHaveBeenCalled();
  });

  it('never forwards a scope from the body; only purpose and decision', async () => {
    const { controller, privacy } = setup();
    await controller.decide(ctx('social'), {
      purposeKey: 'platform_essential_processing',
      decision: 'accept',
      noticeId: 'n',
      contentHash: 'h',
    });
    expect(privacy.decidePurpose).toHaveBeenCalledWith(
      expect.anything(),
      'platform_essential_processing',
      { operation: 'accept', noticeId: 'n', contentHash: 'h' },
    );
  });
});

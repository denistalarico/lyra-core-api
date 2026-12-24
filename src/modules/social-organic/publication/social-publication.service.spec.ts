/* eslint-disable @typescript-eslint/unbound-method -- Jest mock methods asserted via expect(x.method).toHaveBeenCalledWith(...) are never invoked unbound. */
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { IsNull, type Repository } from 'typeorm';
import type { MediaAssetResolverService } from '../../../common/media-assets';
import { SocialContentDestinationEntity } from '../../social-planner/entities/social-content-destination.entity';
import { SocialContentItemEntity } from '../../social-planner/entities/social-content-item.entity';
import { SocialOrganicAssetEntity } from '../entities/social-organic-asset.entity';
import type { PublisherCapabilities } from '../providers/provider-capabilities';
import type {
  SocialPublisherAdapter,
  ValidationResult,
} from '../providers/social-publisher.adapter';
import type { SocialPublisherRegistry } from '../providers/social-publisher.registry';
import { SocialPublicationEntity } from './entities/social-publication.entity';
import { SocialPublicationMediaEntity } from './entities/social-publication-media.entity';
import {
  SocialPublicationService,
  type SocialPublicationScope,
} from './social-publication.service';

type RepositoryMock = {
  find: jest.Mock;
  findOne: jest.Mock;
  create: jest.Mock;
  save: jest.Mock;
  update: jest.Mock;
  delete: jest.Mock;
  findOneByOrFail?: jest.Mock;
  manager: { transaction: jest.Mock };
};

function createRepositoryMock(): RepositoryMock {
  return {
    find: jest.fn().mockResolvedValue([]),
    findOne: jest.fn(),
    create: jest.fn((value) => value),
    save: jest.fn((value) => Promise.resolve(value)),
    update: jest.fn(() => Promise.resolve({ affected: 1 })),
    delete: jest.fn(() => Promise.resolve({ affected: 1 })),
    manager: { transaction: jest.fn() },
  };
}

const IMAGE_CAPABILITIES: PublisherCapabilities = {
  provider: 'meta',
  assetType: 'facebook_page',
  placements: ['feed'],
  media: {
    feed: {
      acceptedMimeTypes: ['image/jpeg'],
      maxBytes: 10_000_000,
      aspectRatios: ['1:1'],
    },
  },
  supportsScheduling: true,
  supportsCaption: true,
  supportsFirstComment: true,
  supportsHashtags: true,
  requiresReconciliation: false,
  supportsRemoval: false,
};

function buildAdapter(
  overrides: Partial<SocialPublisherAdapter> = {},
): SocialPublisherAdapter {
  return {
    provider: 'meta',
    assetTypes: ['facebook_page'],
    retrySafety: 'provider_idempotency_key',
    capabilities: jest.fn(() => IMAGE_CAPABILITIES),
    validate: jest.fn((): ValidationResult => ({ valid: true })),
    prepareMedia: jest.fn(() =>
      Promise.resolve({ providerMediaRef: 'ref-1', expiresAt: null }),
    ),
    publish: jest.fn(() =>
      Promise.resolve({
        outcome: 'published' as const,
        externalPublicationId: 'ext-1',
        externalPermalink: null,
        publishedAt: new Date('2026-09-07T12:00:00Z'),
        providerMetadata: {},
      }),
    ),
    ...overrides,
  };
}

const VALID_RESOLVED_MEDIA = {
  id: 'media-asset-1',
  storagePath: 'tenant-1/workspace-1/media/asset.jpg',
  mimeType: 'image/jpeg',
  byteSize: '1000',
  width: 1080,
  height: 1080,
  durationMs: null,
  codec: null,
};

describe('SocialPublicationService', () => {
  let service: SocialPublicationService;

  let publicationsRepository: RepositoryMock;
  let publicationMediaRepository: RepositoryMock;
  let contentRepository: RepositoryMock;
  let destinationsRepository: RepositoryMock;
  let assetsRepository: RepositoryMock;
  let mediaAssetResolver: { resolve: jest.Mock };
  let publisherRegistry: { resolve: jest.Mock; has: jest.Mock };
  let adapter: SocialPublisherAdapter;

  const agencyScope: SocialPublicationScope = {
    tenantId: '11111111-1111-4111-8111-111111111111',
    workspaceId: '22222222-2222-4222-8222-222222222222',
    agencyClientId: null,
  };

  const otherTenantScope: SocialPublicationScope = {
    tenantId: '99999999-9999-4999-8999-999999999999',
    workspaceId: '22222222-2222-4222-8222-222222222222',
    agencyClientId: null,
  };

  const contentItemId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const destinationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const assetId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const actorUserId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

  const contentItem: Partial<SocialContentItemEntity> = {
    id: contentItemId,
    caption: 'caption text',
    copy: 'copy text',
    cta: 'Saiba mais',
    hashtags: ['#lyra'],
    firstComment: null,
  };

  const destination: Partial<SocialContentDestinationEntity> = {
    id: destinationId,
    contentItemId,
    channel: 'instagram',
    placement: 'feed',
  };

  const asset: Partial<SocialOrganicAssetEntity> = {
    id: assetId,
    provider: 'meta',
    assetType: 'facebook_page',
    connectionId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    externalAssetId: 'external-asset-1',
    status: 'active',
    isPublishEnabled: true,
  };

  const mediaAssetId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

  beforeEach(() => {
    publicationsRepository = createRepositoryMock();
    publicationMediaRepository = createRepositoryMock();
    publicationsRepository.save.mockImplementation((value: object) =>
      Promise.resolve({ id: '99999999-9999-4999-8999-999999999999', ...value }),
    );
    publicationsRepository.manager.transaction.mockImplementation(
      (
        callback: (manager: {
          getRepository: (entity: unknown) => RepositoryMock;
        }) => unknown,
      ) =>
        callback({
          getRepository: (entity: unknown) =>
            entity === SocialPublicationEntity
              ? publicationsRepository
              : publicationMediaRepository,
        }),
    );
    contentRepository = createRepositoryMock();
    destinationsRepository = createRepositoryMock();
    assetsRepository = createRepositoryMock();
    mediaAssetResolver = {
      resolve: jest.fn().mockResolvedValue(VALID_RESOLVED_MEDIA),
    };
    adapter = buildAdapter();
    publisherRegistry = {
      resolve: jest.fn(() => adapter),
      has: jest.fn(() => true),
    };

    service = new SocialPublicationService(
      publicationsRepository as unknown as Repository<SocialPublicationEntity>,
      contentRepository as unknown as Repository<SocialContentItemEntity>,
      destinationsRepository as unknown as Repository<SocialContentDestinationEntity>,
      assetsRepository as unknown as Repository<SocialOrganicAssetEntity>,
      mediaAssetResolver as unknown as MediaAssetResolverService,
      publisherRegistry as unknown as SocialPublisherRegistry,
    );

    contentRepository.findOne.mockResolvedValue(contentItem);
    destinationsRepository.findOne.mockResolvedValue(destination);
    assetsRepository.findOne.mockResolvedValue(asset);
  });

  describe('create', () => {
    const tiktokOptions = {
      privacyLevel: 'SELF_ONLY',
      disableComment: true,
      disableDuet: false,
      disableStitch: true,
    };
    it('requires explicit creator choices for TikTok before creating a row', async () => {
      assetsRepository.findOne.mockResolvedValue({
        ...asset,
        provider: 'tiktok',
        assetType: 'tiktok_account',
      });
      await expect(
        service.create(agencyScope, actorUserId, {
          contentItemId,
          destinationId,
          assetId,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(publicationsRepository.save).not.toHaveBeenCalled();
    });
    it('snapshots TikTok choices while keeping editorial content server-owned', async () => {
      assetsRepository.findOne.mockResolvedValue({
        ...asset,
        provider: 'tiktok',
        assetType: 'tiktok_account',
      });
      const result = await service.create(agencyScope, actorUserId, {
        contentItemId,
        destinationId,
        assetId,
        providerOptions: tiktokOptions,
      });
      expect(result.payloadSnapshot).toEqual(
        expect.objectContaining({
          providerOptions: tiktokOptions,
          caption: contentItem.caption,
        }),
      );
    });
    it('snapshots the YouTube destination options and keeps the caption off a Short', async () => {
      assetsRepository.findOne.mockResolvedValue({
        ...asset,
        provider: 'youtube',
        assetType: 'youtube_channel',
      });
      destinationsRepository.findOne.mockResolvedValue({
        ...destination,
        channel: 'youtube',
        placement: 'short',
        options: { title: 'Título do Short', privacyStatus: 'unlisted' },
      });
      const result = await service.create(agencyScope, actorUserId, {
        contentItemId,
        destinationId,
        assetId,
      });
      expect(result.payloadSnapshot).toEqual(
        expect.objectContaining({
          caption: null,
          providerOptions: {
            title: 'Título do Short',
            privacyStatus: 'unlisted',
            madeForKids: false,
          },
        }),
      );
    });
    it('uses the caption override of the destination', async () => {
      destinationsRepository.findOne.mockResolvedValue({
        ...destination,
        options: { caption: 'Legenda curta' },
      });
      const result = await service.create(agencyScope, actorUserId, {
        contentItemId,
        destinationId,
        assetId,
      });
      expect(result.payloadSnapshot).toEqual(
        expect.objectContaining({ caption: 'Legenda curta' }),
      );
    });
    it('snapshots TikTok for Business choices with disclosures and no privacy level', async () => {
      assetsRepository.findOne.mockResolvedValue({
        ...asset,
        provider: 'tiktok_business',
        assetType: 'tiktok_business_account',
      });
      const result = await service.create(agencyScope, actorUserId, {
        contentItemId,
        destinationId,
        assetId,
        providerOptions: {
          disableComment: false,
          disableDuet: true,
          disableStitch: true,
          isBrandOrganic: true,
        },
      });
      expect(result.payloadSnapshot).toEqual(
        expect.objectContaining({
          providerOptions: {
            disableComment: false,
            disableDuet: true,
            disableStitch: true,
            isBrandOrganic: true,
            isBrandedContent: false,
            isAiGenerated: false,
          },
        }),
      );
    });
    it('requires the TikTok for Business choices', async () => {
      assetsRepository.findOne.mockResolvedValue({
        ...asset,
        provider: 'tiktok_business',
        assetType: 'tiktok_business_account',
      });
      await expect(
        service.create(agencyScope, actorUserId, {
          contentItemId,
          destinationId,
          assetId,
        }),
      ).rejects.toThrow('tiktok_provider_options_required_or_invalid');
    });
    it('rejects public TikTok choices before the client audit', async () => {
      assetsRepository.findOne.mockResolvedValue({
        ...asset,
        provider: 'tiktok',
        assetType: 'tiktok_account',
      });
      await expect(
        service.create(agencyScope, actorUserId, {
          contentItemId,
          destinationId,
          assetId,
          providerOptions: {
            ...tiktokOptions,
            privacyLevel: 'PUBLIC_TO_EVERYONE',
          },
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
    it('refuses TikTok choices on another provider', async () => {
      await expect(
        service.create(agencyScope, actorUserId, {
          contentItemId,
          destinationId,
          assetId,
          providerOptions: tiktokOptions,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects a destination that already published without creating another queue row', async () => {
      publicationsRepository.find.mockResolvedValue([
        { status: 'published', mediaAssetId },
      ]);
      await expect(
        service.create(agencyScope, actorUserId, {
          contentItemId,
          destinationId,
          assetId,
          mediaAssetId,
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(publicationsRepository.save).not.toHaveBeenCalled();
    });

    it('allows a missing Story frame but rejects an already published frame', async () => {
      destinationsRepository.findOne.mockResolvedValue({
        ...destination,
        placement: 'story',
      });
      publicationsRepository.find.mockResolvedValue([
        { status: 'published', mediaAssetId: 'another-frame' },
      ]);
      await expect(
        service.create(agencyScope, actorUserId, {
          contentItemId,
          destinationId,
          assetId,
        }),
      ).resolves.toBeDefined();
      publicationsRepository.find.mockResolvedValue([
        { status: 'published', mediaAssetId },
      ]);
      await expect(
        service.create(agencyScope, actorUserId, {
          contentItemId,
          destinationId,
          assetId,
          mediaAssetId,
        }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('builds payload_snapshot from the content item, never from the request body (text-only)', async () => {
      const result = await service.create(agencyScope, actorUserId, {
        contentItemId,
        destinationId,
        assetId,
      });

      expect(publicationsRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: agencyScope.tenantId,
          workspaceId: agencyScope.workspaceId,
          agencyClientId: null,
          contentItemId,
          destinationId,
          provider: 'meta',
          connectionId: asset.connectionId,
          assetId,
          externalAssetId: 'external-asset-1',
          status: 'scheduled',
          mediaAssetId: null,
          payloadSnapshot: {
            placement: 'feed',
            caption: 'caption text',
            copy: 'copy text',
            cta: 'Saiba mais',
            hashtags: ['#lyra'],
            firstComment: null,
            mediaAssetId: null,
            mediaAssetIds: [],
          },
          createdById: actorUserId,
        }),
      );
      expect(typeof result.payloadHash).toBe('string');
      expect(result.idempotencyKey).toBeTruthy();
      expect(mediaAssetResolver.resolve).not.toHaveBeenCalled();
      expect(publisherRegistry.resolve).not.toHaveBeenCalled();
    });

    it('CS3.1.1: resolves the mediaAssetId in the caller company, so B cannot schedule media of A', async () => {
      const companyScope: SocialPublicationScope = {
        ...agencyScope,
        agencyClientId: '33333333-3333-4333-8333-333333333333',
        companyContextId: '44444444-4444-4444-8444-44444444444b',
      };
      mediaAssetResolver.resolve.mockRejectedValueOnce(
        new NotFoundException('Media asset not found.'),
      );

      await expect(
        service.create(companyScope, actorUserId, {
          contentItemId,
          destinationId,
          assetId,
          mediaAssetId,
        }),
      ).rejects.toThrow(NotFoundException);
      expect(mediaAssetResolver.resolve).toHaveBeenCalledWith({
        tenantId: companyScope.tenantId,
        workspaceId: companyScope.workspaceId,
        agencyClientId: companyScope.agencyClientId,
        companyContextId: companyScope.companyContextId,
        mediaAssetId,
      });
      expect(publicationsRepository.save).not.toHaveBeenCalled();
    });

    it('resolves and validates a scoped mediaAssetId, persisting only the reference', async () => {
      const result = await service.create(agencyScope, actorUserId, {
        contentItemId,
        destinationId,
        assetId,
        mediaAssetId,
      });

      expect(mediaAssetResolver.resolve).toHaveBeenCalledWith({
        tenantId: agencyScope.tenantId,
        workspaceId: agencyScope.workspaceId,
        agencyClientId: agencyScope.agencyClientId,
        companyContextId: null,
        mediaAssetId,
      });
      expect(publisherRegistry.resolve).toHaveBeenCalledWith(
        'meta',
        'facebook_page',
      );
      expect(adapter.capabilities).toHaveBeenCalledWith('facebook_page');
      expect(publicationsRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          mediaAssetId,
          payloadSnapshot: expect.objectContaining({ mediaAssetId }),
        }),
      );
      expect(result.mediaAssetId).toBe(mediaAssetId);
    });

    it('persists ordered media evidence for a carousel publication', async () => {
      const secondMediaAssetId = 'abababab-abab-4bab-8bab-abababababab';
      await service.create(agencyScope, actorUserId, {
        contentItemId,
        destinationId,
        assetId,
        mediaAssetIds: [mediaAssetId, secondMediaAssetId],
      });

      expect(mediaAssetResolver.resolve).toHaveBeenCalledTimes(2);
      expect(publicationsRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          mediaAssetId,
          payloadSnapshot: expect.objectContaining({
            mediaAssetIds: [mediaAssetId, secondMediaAssetId],
          }),
        }),
      );
      expect(publicationMediaRepository.save).toHaveBeenCalledWith([
        expect.objectContaining({ mediaAssetId, role: 'slide', sortOrder: 0 }),
        expect.objectContaining({
          mediaAssetId: secondMediaAssetId,
          role: 'slide',
          sortOrder: 1,
        }),
      ]);
    });

    it('never generates a presigned URL and never calls prepareMedia/publish at schedule time', async () => {
      await service.create(agencyScope, actorUserId, {
        contentItemId,
        destinationId,
        assetId,
        mediaAssetId,
      });

      expect(adapter.prepareMedia).not.toHaveBeenCalled();
      expect(adapter.publish).not.toHaveBeenCalled();
    });

    it('propagates not-found when mediaAssetId is out of scope (wrong tenant/workspace/client, or deleted)', async () => {
      mediaAssetResolver.resolve.mockRejectedValue(
        new NotFoundException('Media asset not found.'),
      );

      await expect(
        service.create(agencyScope, actorUserId, {
          contentItemId,
          destinationId,
          assetId,
          mediaAssetId,
        }),
      ).rejects.toThrow(NotFoundException);
      expect(publicationsRepository.save).not.toHaveBeenCalled();
    });

    it('rejects a MIME type incompatible with the destination capabilities before saving', async () => {
      mediaAssetResolver.resolve.mockResolvedValue({
        ...VALID_RESOLVED_MEDIA,
        mimeType: 'image/png',
      });

      await expect(
        service.create(agencyScope, actorUserId, {
          contentItemId,
          destinationId,
          assetId,
          mediaAssetId,
        }),
      ).rejects.toThrow(BadRequestException);
      expect(publicationsRepository.save).not.toHaveBeenCalled();
      expect(publicationsRepository.create).not.toHaveBeenCalled();
      expect(adapter.prepareMedia).not.toHaveBeenCalled();
      expect(adapter.publish).not.toHaveBeenCalled();
    });

    it('rejects an incompatible aspect ratio before saving', async () => {
      mediaAssetResolver.resolve.mockResolvedValue({
        ...VALID_RESOLVED_MEDIA,
        width: 1920,
        height: 1080,
      });

      await expect(
        service.create(agencyScope, actorUserId, {
          contentItemId,
          destinationId,
          assetId,
          mediaAssetId,
        }),
      ).rejects.toThrow(BadRequestException);
      expect(publicationsRepository.save).not.toHaveBeenCalled();
    });

    it('rejects an incompatible video (duration/mime) before saving', async () => {
      const videoAdapter = buildAdapter({
        capabilities: jest.fn(() => ({
          ...IMAGE_CAPABILITIES,
          media: {
            feed: {
              acceptedMimeTypes: ['video/mp4'],
              maxBytes: 50_000_000,
              minDurationSeconds: 3,
              maxDurationSeconds: 60,
              aspectRatios: ['9:16'],
            },
          },
        })),
      });
      publisherRegistry.resolve.mockReturnValue(videoAdapter);
      mediaAssetResolver.resolve.mockResolvedValue({
        ...VALID_RESOLVED_MEDIA,
        mimeType: 'video/mp4',
        durationMs: '120000',
        width: 1080,
        height: 1080,
      });

      await expect(
        service.create(agencyScope, actorUserId, {
          contentItemId,
          destinationId,
          assetId,
          mediaAssetId,
        }),
      ).rejects.toThrow(BadRequestException);
      expect(publicationsRepository.save).not.toHaveBeenCalled();
      expect(videoAdapter.prepareMedia).not.toHaveBeenCalled();
      expect(videoAdapter.publish).not.toHaveBeenCalled();
    });

    it('fails safe when metadata (dimensions) is missing rather than assuming defaults', async () => {
      mediaAssetResolver.resolve.mockResolvedValue({
        ...VALID_RESOLVED_MEDIA,
        width: null,
        height: null,
      });

      await expect(
        service.create(agencyScope, actorUserId, {
          contentItemId,
          destinationId,
          assetId,
          mediaAssetId,
        }),
      ).rejects.toThrow(BadRequestException);
      expect(publicationsRepository.save).not.toHaveBeenCalled();
    });

    it('rejects when the destination provider has no registered adapter', async () => {
      publisherRegistry.has.mockReturnValue(false);

      await expect(
        service.create(agencyScope, actorUserId, {
          contentItemId,
          destinationId,
          assetId,
          mediaAssetId,
        }),
      ).rejects.toThrow(BadRequestException);
      expect(publisherRegistry.resolve).not.toHaveBeenCalled();
      expect(publicationsRepository.save).not.toHaveBeenCalled();
    });

    it('defaults scheduledAt to now when omitted', async () => {
      const before = Date.now();

      await service.create(agencyScope, actorUserId, {
        contentItemId,
        destinationId,
        assetId,
      });

      const created = publicationsRepository.create.mock
        .calls[0][0] as SocialPublicationEntity;
      expect(created.scheduledAt.getTime()).toBeGreaterThanOrEqual(before);
    });

    it('rejects a request for a content item outside the caller scope (not-found, not 403)', async () => {
      contentRepository.findOne.mockResolvedValue(null);

      await expect(
        service.create(otherTenantScope, actorUserId, {
          contentItemId,
          destinationId,
          assetId,
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it('rejects an asset that is not active or not publish-enabled', async () => {
      assetsRepository.findOne.mockResolvedValue({
        ...asset,
        isPublishEnabled: false,
      });

      await expect(
        service.create(agencyScope, actorUserId, {
          contentItemId,
          destinationId,
          assetId,
        }),
      ).rejects.toThrow(ConflictException);
    });

    it('resolves mediaAssetId under the caller scope, not a cross-tenant/workspace/client one', async () => {
      mediaAssetResolver.resolve.mockRejectedValue(
        new NotFoundException('Media asset not found.'),
      );

      await expect(
        service.create(otherTenantScope, actorUserId, {
          contentItemId,
          destinationId,
          assetId,
          mediaAssetId,
        }),
      ).rejects.toThrow(NotFoundException);
      expect(mediaAssetResolver.resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: otherTenantScope.tenantId,
        }),
      );
    });
  });

  describe('cancel', () => {
    it('cancels a scheduled publication', async () => {
      publicationsRepository.findOne.mockResolvedValue({
        id: 'pub-1',
        status: 'scheduled',
        tenantId: agencyScope.tenantId,
        workspaceId: agencyScope.workspaceId,
        agencyClientId: null,
      });

      const result = await service.cancel(agencyScope, actorUserId, 'pub-1');

      expect(result.status).toBe('cancelled');
      expect(result.cancelledById).toBe(actorUserId);
      expect(result.cancelledAt).toBeInstanceOf(Date);
    });

    it('refuses to cancel a terminal publication', async () => {
      publicationsRepository.findOne.mockResolvedValue({
        id: 'pub-1',
        status: 'published',
        tenantId: agencyScope.tenantId,
        workspaceId: agencyScope.workspaceId,
        agencyClientId: null,
      });

      await expect(
        service.cancel(agencyScope, actorUserId, 'pub-1'),
      ).rejects.toThrow(ConflictException);
    });

    it('returns not-found for a publication outside the caller scope', async () => {
      publicationsRepository.findOne.mockResolvedValue(null);

      await expect(
        service.cancel(otherTenantScope, actorUserId, 'pub-1'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('publishNow', () => {
    it('brings a scheduled publication due time forward to now', async () => {
      const future = new Date(Date.now() + 60 * 60_000);
      publicationsRepository.findOne.mockResolvedValue({
        id: 'pub-1',
        status: 'scheduled',
        scheduledAt: future,
        availableAt: future,
        tenantId: agencyScope.tenantId,
        workspaceId: agencyScope.workspaceId,
        agencyClientId: null,
      });

      const before = Date.now();
      const result = await service.publishNow(agencyScope, 'pub-1');

      expect(result.scheduledAt.getTime()).toBeGreaterThanOrEqual(before);
      expect(result.availableAt.getTime()).toBeGreaterThanOrEqual(before);
    });

    it('refuses to publish now a publication that is not scheduled', async () => {
      publicationsRepository.findOne.mockResolvedValue({
        id: 'pub-1',
        status: 'queued',
        tenantId: agencyScope.tenantId,
        workspaceId: agencyScope.workspaceId,
        agencyClientId: null,
      });

      await expect(service.publishNow(agencyScope, 'pub-1')).rejects.toThrow(
        ConflictException,
      );
    });
  });

  describe('reschedule', () => {
    const TARGET = new Date('2026-10-01T18:00:00.000Z');

    function scheduledPublication(overrides: Record<string, unknown> = {}) {
      return {
        id: 'pub-1',
        status: 'scheduled',
        scheduledAt: new Date('2026-09-20T10:00:00.000Z'),
        availableAt: new Date('2026-09-20T10:00:00.000Z'),
        idempotencyKey: 'key-1',
        payloadHash: 'hash-1',
        tenantId: agencyScope.tenantId,
        workspaceId: agencyScope.workspaceId,
        agencyClientId: null,
        ...overrides,
      };
    }

    it('moves scheduledAt and availableAt together', async () => {
      publicationsRepository.findOne.mockResolvedValue(scheduledPublication());

      await service.reschedule(agencyScope, 'pub-1', TARGET);

      const [, values] = publicationsRepository.update.mock.calls[0] as [
        unknown,
        { scheduledAt: Date; availableAt: Date },
      ];

      expect(values.scheduledAt).toEqual(TARGET);
      expect(values.availableAt).toEqual(TARGET);
    });

    /**
     * Rotating the idempotency key would throw away the protection that stops
     * a provider retry from posting the same content twice. A reschedule moves
     * when the same post goes out, so the key and the payload must not change.
     */
    it('does not touch the payload, its hash or the idempotency key', async () => {
      publicationsRepository.findOne.mockResolvedValue(scheduledPublication());

      await service.reschedule(agencyScope, 'pub-1', TARGET);

      const [, values] = publicationsRepository.update.mock.calls[0] as [
        unknown,
        Record<string, unknown>,
      ];

      expect(values).not.toHaveProperty('idempotencyKey');
      expect(values).not.toHaveProperty('payloadHash');
      expect(values).not.toHaveProperty('payloadSnapshot');
      expect(values).not.toHaveProperty('status');
    });

    /**
     * The precondition travels in the WHERE clause, so PostgreSQL — not this
     * process — decides who wins against the scheduler.
     */
    it('carries scope, status and the absence of a lease into the update', async () => {
      publicationsRepository.findOne.mockResolvedValue(scheduledPublication());

      await service.reschedule(agencyScope, 'pub-1', TARGET);

      const [where] = publicationsRepository.update.mock.calls[0] as [
        Record<string, unknown>,
        unknown,
      ];

      expect(where.id).toBe('pub-1');
      expect(where.status).toBe('scheduled');
      expect(where.tenantId).toBe(agencyScope.tenantId);
      expect(where.agencyClientId).toEqual(IsNull());
      expect(where.lockedAt).toEqual(IsNull());
      expect(where.lockedBy).toEqual(IsNull());
    });

    it('reports a conflict when the scheduler wins the race', async () => {
      publicationsRepository.findOne.mockResolvedValue(scheduledPublication());
      publicationsRepository.update.mockResolvedValue({ affected: 0 });

      await expect(
        service.reschedule(agencyScope, 'pub-1', TARGET),
      ).rejects.toThrow(ConflictException);
    });

    it.each(['queued', 'processing', 'published', 'failed', 'cancelled'])(
      'refuses to reschedule a %s publication',
      async (status) => {
        publicationsRepository.findOne.mockResolvedValue(
          scheduledPublication({ status }),
        );

        await expect(
          service.reschedule(agencyScope, 'pub-1', TARGET),
        ).rejects.toThrow(ConflictException);

        expect(publicationsRepository.update).not.toHaveBeenCalled();
      },
    );

    it('answers not found for a publication in another scope', async () => {
      publicationsRepository.findOne.mockResolvedValue(null);

      await expect(
        service.reschedule(agencyScope, 'pub-1', TARGET),
      ).rejects.toThrow(NotFoundException);

      expect(publicationsRepository.update).not.toHaveBeenCalled();
    });

    /**
     * A past instant means "at the next scheduler tick". Rejecting it would
     * punish an operator moving a post to a minute from now, who would lose to
     * their own clock skew.
     */
    it('accepts a time in the past', async () => {
      publicationsRepository.findOne.mockResolvedValue(scheduledPublication());
      const past = new Date(Date.now() - 60_000);

      await expect(
        service.reschedule(agencyScope, 'pub-1', past),
      ).resolves.toBeDefined();
    });
  });

  describe('retry', () => {
    const original = {
      id: 'pub-1',
      tenantId: agencyScope.tenantId,
      workspaceId: agencyScope.workspaceId,
      agencyClientId: null,
      contentItemId,
      destinationId,
      provider: 'meta',
      connectionId: asset.connectionId,
      assetId,
      externalAssetId: 'external-asset-1',
      mediaAssetId: null as string | null,
      status: 'failed',
      payloadSnapshot: {
        placement: 'feed',
        mediaAssetId: null as string | null,
      },
      payloadHash: 'hash-1',
      idempotencyKey: 'original-key',
      maxAttempts: 5,
    };

    beforeEach(() => {
      publicationsRepository.update.mockResolvedValue({ affected: 1 });
      publicationsRepository.findOneByOrFail = jest.fn().mockResolvedValue({});
    });

    it('reopens the same row of a failed publication (text-only)', async () => {
      publicationsRepository.findOne.mockResolvedValue({ ...original });

      await service.retry(agencyScope, actorUserId, 'pub-1');

      expect(publicationsRepository.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'pub-1', status: 'failed' }),
        expect.objectContaining({ status: 'scheduled', attempts: 0 }),
      );
      expect(publicationsRepository.save).not.toHaveBeenCalled();
      expect(mediaAssetResolver.resolve).not.toHaveBeenCalled();
    });

    it('retries on the current connection of an asset that was reconnected', async () => {
      publicationsRepository.findOne.mockResolvedValue({
        ...original,
        connectionId: 'connection-before-reconnect',
      });

      await service.retry(agencyScope, actorUserId, 'pub-1');

      expect(publicationsRepository.update).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ connectionId: asset.connectionId }),
      );
    });

    it('re-validates a still-compatible mediaAssetId and reopens the row', async () => {
      publicationsRepository.findOne.mockResolvedValue({
        ...original,
        mediaAssetId,
        payloadSnapshot: { placement: 'feed', mediaAssetId },
      });

      await service.retry(agencyScope, actorUserId, 'pub-1');

      expect(mediaAssetResolver.resolve).toHaveBeenCalledWith({
        tenantId: agencyScope.tenantId,
        workspaceId: agencyScope.workspaceId,
        agencyClientId: agencyScope.agencyClientId,
        companyContextId: null,
        mediaAssetId,
      });
      expect(publicationsRepository.update).toHaveBeenCalled();
    });

    it('rejects retry when the media is now incompatible with declared capabilities', async () => {
      publicationsRepository.findOne.mockResolvedValue({
        ...original,
        mediaAssetId,
        payloadSnapshot: { placement: 'feed', mediaAssetId },
      });
      mediaAssetResolver.resolve.mockResolvedValue({
        ...VALID_RESOLVED_MEDIA,
        mimeType: 'image/png',
      });

      await expect(
        service.retry(agencyScope, actorUserId, 'pub-1'),
      ).rejects.toThrow(BadRequestException);
      expect(publicationsRepository.update).not.toHaveBeenCalled();
    });

    it('rejects a second retry that lost the race for the same row', async () => {
      publicationsRepository.findOne.mockResolvedValue({ ...original });
      publicationsRepository.update.mockResolvedValue({ affected: 0 });

      await expect(
        service.retry(agencyScope, actorUserId, 'pub-1'),
      ).rejects.toThrow(ConflictException);
    });

    it('refuses to retry a publication that has not failed', async () => {
      publicationsRepository.findOne.mockResolvedValue({
        id: 'pub-1',
        status: 'published',
        tenantId: agencyScope.tenantId,
        workspaceId: agencyScope.workspaceId,
        agencyClientId: null,
      });

      await expect(
        service.retry(agencyScope, actorUserId, 'pub-1'),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe('deleteFailed', () => {
    it('deletes only a failed attempt without an external publication', async () => {
      publicationsRepository.findOne.mockResolvedValue({
        id: 'pub-1',
        status: 'failed',
        externalPublicationId: null,
      });

      await expect(
        service.deleteFailed(agencyScope, 'pub-1'),
      ).resolves.toBeUndefined();

      expect(publicationsRepository.delete).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'pub-1',
          status: 'failed',
          tenantId: agencyScope.tenantId,
          agencyClientId: IsNull(),
          externalPublicationId: IsNull(),
        }),
      );
    });

    it.each([
      { status: 'published', externalPublicationId: 'provider-post-1' },
      { status: 'failed', externalPublicationId: 'provider-post-1' },
      { status: 'cancelled', externalPublicationId: null },
    ])('never deletes execution evidence (%o)', async (publication) => {
      publicationsRepository.findOne.mockResolvedValue({
        id: 'pub-1',
        ...publication,
      });

      await expect(service.deleteFailed(agencyScope, 'pub-1')).rejects.toThrow(
        ConflictException,
      );
      expect(publicationsRepository.delete).not.toHaveBeenCalled();
    });

    it('reports a conflict if the row changes before its conditional delete', async () => {
      publicationsRepository.findOne.mockResolvedValue({
        id: 'pub-1',
        status: 'failed',
        externalPublicationId: null,
      });
      publicationsRepository.delete.mockResolvedValue({ affected: 0 });

      await expect(service.deleteFailed(agencyScope, 'pub-1')).rejects.toThrow(
        ConflictException,
      );
    });
  });

  describe('list', () => {
    it('scopes the query to the caller tenant/workspace/client', async () => {
      publicationsRepository.find.mockResolvedValue([]);

      await service.list(agencyScope, {});

      expect(publicationsRepository.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            tenantId: agencyScope.tenantId,
            workspaceId: agencyScope.workspaceId,
            asset: expect.objectContaining({
              companyContextId: expect.anything(),
            }),
            contentItem: expect.objectContaining({
              planId: expect.anything(),
            }),
          }),
        }),
      );
    });
  });
});

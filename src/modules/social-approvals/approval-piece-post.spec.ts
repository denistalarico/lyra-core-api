import { In, IsNull, type EntityManager } from 'typeorm';
import { SocialOrganicAssetEntity } from '../social-organic/entities/social-organic-asset.entity';
import { SocialContentDestinationEntity } from '../social-planner/entities';
import { approvalPiecePost } from './approval-piece-post';

const piece = {
  kind: 'content_item' as const,
  sourceId: 'item',
  tenantId: 'tenant',
  workspaceId: 'workspace',
  agencyClientId: null,
  companyContextId: 'company',
};

describe('approvalPiecePost', () => {
  it('projects text-only and only public Story account fields from the piece scope', async () => {
    const find = jest
      .fn()
      .mockResolvedValueOnce([
        { channel: 'facebook', placement: 'story' },
        { channel: 'instagram', placement: 'stories' },
        {
          channel: 'threads',
          placement: 'feed',
          options: { textOnly: true, caption: 'Private draft' },
        },
      ])
      .mockResolvedValueOnce([
        {
          assetType: 'instagram_professional',
          username: '@perfil',
          displayName: 'Perfil',
          avatarUrl: null,
        },
        {
          assetType: 'facebook_page',
          username: 'handle',
          displayName: 'Página',
          avatarUrl: 'https://example.com/page.png',
        },
      ]);
    const manager = {
      find,
      findOne: jest.fn().mockResolvedValue({}),
    } as unknown as EntityManager;

    const post = await approvalPiecePost(manager, piece);

    expect(find).toHaveBeenNthCalledWith(1, SocialContentDestinationEntity, {
      where: {
        contentItemId: piece.sourceId,
        tenantId: piece.tenantId,
        workspaceId: piece.workspaceId,
        agencyClientId: IsNull(),
      },
    });
    expect(find).toHaveBeenNthCalledWith(2, SocialOrganicAssetEntity, {
      select: ['assetType', 'displayName', 'username', 'avatarUrl'],
      where: {
        tenantId: piece.tenantId,
        workspaceId: piece.workspaceId,
        agencyClientId: IsNull(),
        companyContextId: piece.companyContextId,
        assetType: In(['facebook_page', 'instagram_professional']),
        status: 'active',
        isPublishEnabled: true,
      },
      order: { createdAt: 'ASC' },
    });
    expect(post?.destinations).toEqual([
      {
        channel: 'facebook',
        placement: 'story',
        storyAccount: {
          name: 'Página',
          avatarUrl: 'https://example.com/page.png',
        },
      },
      {
        channel: 'instagram',
        placement: 'stories',
        storyAccount: { name: '@perfil', avatarUrl: null },
      },
      { channel: 'threads', placement: 'feed', textOnly: true },
    ]);
  });

  it('keeps a Story without a matching account and skips the account query for feed-only posts', async () => {
    const facebook = { channel: 'facebook', placement: 'story' };
    const instagram = { channel: 'instagram', placement: 'feed' };
    const find = jest
      .fn()
      .mockResolvedValueOnce([facebook])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([instagram]);
    const manager = {
      find,
      findOne: jest.fn().mockResolvedValue({}),
    } as unknown as EntityManager;

    expect((await approvalPiecePost(manager, piece))?.destinations).toEqual([
      facebook,
    ]);
    expect((await approvalPiecePost(manager, piece))?.destinations).toEqual([
      instagram,
    ]);
    expect(find).toHaveBeenCalledTimes(3);
  });
});

import { In, IsNull, type EntityManager } from 'typeorm';
import { SocialOrganicAssetEntity } from '../social-organic/entities/social-organic-asset.entity';
import {
  SocialContentDestinationEntity,
  SocialContentItemEntity,
} from '../social-planner/entities';
import type { SocialApprovalPieceEntity } from './entities';

const STORY_ASSET_TYPES = {
  instagram: 'instagram_professional',
  facebook: 'facebook_page',
} as const;

function storyAssetType(destination: { channel: string; placement: string }) {
  const channel = destination.channel.trim().toLowerCase();
  if (!destination.placement.trim().toLowerCase().startsWith('stor'))
    return undefined;
  return channel === 'instagram' || channel === 'facebook'
    ? STORY_ASSET_TYPES[channel]
    : undefined;
}

/** Field by field: this object also reaches the client. */
export type ApprovalPiecePost = {
  contentType: string | null;
  creativeFormat: string | null;
  plannedDate: string | null;
  plannedAt: string | null;
  destinations: Array<{
    channel: string;
    placement: string;
    textOnly?: true;
    storyAccount?: { name: string; avatarUrl: string | null };
  }>;
};

/** Planning facts of a Planner piece, read live: they are not what is approved. */
export async function approvalPiecePost(
  manager: EntityManager,
  piece: Pick<
    SocialApprovalPieceEntity,
    | 'kind'
    | 'sourceId'
    | 'tenantId'
    | 'workspaceId'
    | 'agencyClientId'
    | 'companyContextId'
  >,
): Promise<ApprovalPiecePost | null> {
  if (piece.kind !== 'content_item' || !piece.sourceId) return null;
  const scope = {
    tenantId: piece.tenantId,
    workspaceId: piece.workspaceId,
    agencyClientId: piece.agencyClientId ?? IsNull(),
  };
  const [item, destinations] = await Promise.all([
    manager.findOne(SocialContentItemEntity, {
      where: { ...scope, id: piece.sourceId },
    }),
    manager.find(SocialContentDestinationEntity, {
      where: { ...scope, contentItemId: piece.sourceId },
    }),
  ]);
  if (!item) return null;
  const assetTypes = [
    ...new Set(
      destinations.map(storyAssetType).filter((type) => type !== undefined),
    ),
  ];
  const assets = assetTypes.length
    ? await manager.find(SocialOrganicAssetEntity, {
        select: ['assetType', 'displayName', 'username', 'avatarUrl'],
        where: {
          ...scope,
          companyContextId: piece.companyContextId ?? IsNull(),
          assetType: In(assetTypes),
          status: 'active',
          isPublishEnabled: true,
        },
        order: { createdAt: 'ASC' },
      })
    : [];
  const plannedAt =
    destinations
      .map((destination) => destination.plannedAt?.toISOString())
      .filter((value): value is string => Boolean(value))
      .sort()[0] ?? null;
  return {
    contentType: item.contentType,
    creativeFormat: item.creativeFormat,
    plannedDate: item.plannedDate,
    plannedAt,
    destinations: destinations.map((destination) => {
      const assetType = storyAssetType(destination);
      const asset = assets.find((entry) => entry.assetType === assetType);
      const name =
        assetType === STORY_ASSET_TYPES.instagram
          ? asset?.username || asset?.displayName
          : asset?.displayName || asset?.username;
      return {
        channel: destination.channel,
        placement: destination.placement,
        ...(destination.options?.textOnly === true
          ? { textOnly: true as const }
          : {}),
        ...(name && asset
          ? { storyAccount: { name, avatarUrl: asset.avatarUrl } }
          : {}),
      };
    }),
  };
}

import { type EntityManager, In, IsNull, Not } from 'typeorm';
import { clientAuthorship } from '../social-client-area/client-authorship';
import {
  SocialContentDestinationEntity,
  SocialContentItemEntity,
  SocialDestinationCreativeEntity,
} from '../social-planner/entities';
import { CreativeAssetVersionEntity } from '../social-creative-studio/entities';
import {
  SocialApprovalPieceEntity,
  SocialApprovalRequestEntity,
  SocialApprovalStepEntity,
} from './entities';

/**
 * F5 — what a reviewer was sent: the publishable fields of a content item and,
 * per `channel:placement`, the destination options and media. The media list
 * keeps the publishing order: a reordered carousel is another content.
 */
export type ReviewedContent = {
  copy: string | null;
  caption: string | null;
  script: string | null;
  cta: string | null;
  hashtags: string[];
  firstComment: string | null;
  destinations: Record<
    string,
    { options: Record<string, unknown>; media: string[] }
  >;
};

export const destinationKey = (destination: {
  channel: string;
  placement: string;
}) => `${destination.channel}:${destination.placement}`;

/** Key order never decides equality: jsonb does not keep it. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object' && !(value instanceof Date))
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(',')}}`;
  return JSON.stringify(value ?? null);
}

export async function reviewedContentOf(
  manager: EntityManager,
  item: SocialContentItemEntity,
): Promise<ReviewedContent> {
  const where = { tenantId: item.tenantId, contentItemId: item.id };
  const [destinations, creatives] = await Promise.all([
    manager.getRepository(SocialContentDestinationEntity).find({ where }),
    manager.getRepository(SocialDestinationCreativeEntity).find({ where }),
  ]);
  return {
    copy: item.copy,
    caption: item.caption,
    script: item.script,
    cta: item.cta,
    hashtags: item.hashtags,
    firstComment: item.firstComment,
    destinations: Object.fromEntries(
      destinations.map((destination) => [
        destinationKey(destination),
        {
          options: (destination.options ?? {}) as Record<string, unknown>,
          media: creatives
            .filter((entry) => entry.destinationId === destination.id)
            // The order the Planner lists and publishes them in.
            .sort(
              (left, right) =>
                left.sortOrder - right.sortOrder ||
                left.createdAt.getTime() - right.createdAt.getTime(),
            )
            .map((entry) => entry.mediaAssetId),
        },
      ]),
    ),
  };
}

/** The content item a request reviews, or null (tables, standalone files). */
export async function contentItemOfRequest(
  manager: EntityManager,
  request: Pick<SocialApprovalRequestEntity, 'tenantId' | 'stepId'>,
): Promise<SocialContentItemEntity | null> {
  if (!request.stepId) return null;
  const rows = await manager.query<{ id: string }[]>(
    `SELECT p.source_id AS id FROM social_approval_steps s
     JOIN social_approval_pieces p ON p.id = s.piece_id AND p.tenant_id = s.tenant_id
     WHERE s.tenant_id = $1 AND s.id = $2
       AND p.kind = 'content_item' AND p.source_id IS NOT NULL`,
    [request.tenantId, request.stepId],
  );
  if (!rows[0]) return null;
  return manager.getRepository(SocialContentItemEntity).findOne({
    where: { id: rows[0].id, tenantId: request.tenantId },
  });
}

/** §1.1 — created by someone with a membership in this company, ever. */
export async function isClientMade(
  manager: EntityManager,
  scope: { tenantId: string; companyContextId: string | null },
  contentItemId: string,
): Promise<boolean> {
  if (!scope.companyContextId) return false;
  const authorship = await clientAuthorship(manager, scope, [contentItemId]);
  return authorship.get(contentItemId)?.authored === true;
}

export type ApprovedContent = {
  /** Nothing pending on any part, and the current text is the approved one. */
  approved: boolean;
  /** Full snapshots of the current approved requests: what text may go out. */
  reviewed: ReviewedContent[];
  /**
   * The media the creative approval showed, per destination key; null when no
   * creative was approved, so no media may go out.
   */
  media: ((key: string) => string[]) | null;
  /**
   * The creative was a direct upload, so the reviewer saw the destination
   * files themselves: each destination must still have them, in that order.
   */
  exactMedia: boolean;
};

/** Read live: what of this content is approved right now. */
export async function approvedContentOf(
  manager: EntityManager,
  item: SocialContentItemEntity,
): Promise<ApprovedContent> {
  const none: ApprovedContent = {
    approved: false,
    reviewed: [],
    media: null,
    exactMedia: false,
  };
  if (item.archivedAt || item.deletedAt || item.planningStatus === 'cancelled')
    return none;
  const piece = await manager.getRepository(SocialApprovalPieceEntity).findOne({
    where: {
      tenantId: item.tenantId,
      kind: 'content_item',
      sourceId: item.id,
    },
  });
  if (!piece) return none;
  const steps = await manager
    .getRepository(SocialApprovalStepEntity)
    .find({ where: { pieceId: piece.id, tenantId: item.tenantId } });
  const ids = steps
    .map((step) => step.currentRequestId)
    .filter((id): id is string => Boolean(id));
  if (!ids.length) return none;
  const requests = await manager
    .getRepository(SocialApprovalRequestEntity)
    .find({ where: { id: In(ids), tenantId: item.tenantId } });
  if (
    !requests.length ||
    requests.some((request) => request.status !== 'approved')
  )
    return none;
  const requestOf = (kind: SocialApprovalStepEntity['kind']) => {
    const step = steps.find((entry) => entry.kind === kind);
    return requests.find((entry) => entry.id === step?.currentRequestId);
  };
  const copy = requestOf('copy');
  const creative = requestOf('creative');
  if (
    item.currentRevisionId &&
    copy?.subjectRevisionId !== item.currentRevisionId
  )
    return none;

  let media: ApprovedContent['media'] = null;
  let exactMedia = false;
  if (creative?.subjectType === 'creative_version') {
    // The reviewer saw the Studio version, not the destination files.
    const version = await manager
      .getRepository(CreativeAssetVersionEntity)
      .findOne({ where: { id: creative.subjectRevisionId } });
    if (version) media = () => [version.mediaAssetId];
  } else if (creative?.reviewedContent) {
    const reviewed = creative.reviewedContent;
    media = (key) => reviewed.destinations[key]?.media ?? [];
    exactMedia = true;
  }
  return {
    approved: true,
    reviewed: requests
      .map((request) => request.reviewedContent)
      .filter((value): value is ReviewedContent => Boolean(value)),
    media,
    exactMedia,
  };
}

/** Same texts, and every current destination has the options that were sent. */
export function sameWriting(
  current: ReviewedContent,
  reviewed: ReviewedContent,
): boolean {
  return (
    stableJson({ ...reviewed, destinations: null }) ===
      stableJson({ ...current, destinations: null }) &&
    Object.entries(current.destinations).every(
      ([key, value]) =>
        reviewed.destinations[key] &&
        stableJson(reviewed.destinations[key].options) ===
          stableJson(value.options),
    )
  );
}

/**
 * Every current destination shows only approved files; with `exact`, all of
 * them and in the approved order.
 */
export function sameFiles(
  current: ReviewedContent,
  approved: (key: string) => string[],
  exact: boolean,
): boolean {
  return Object.entries(current.destinations).every(([key, value]) => {
    const files = approved(key);
    return exact
      ? stableJson(value.media) === stableJson(files)
      : value.media.every((id) => files.includes(id));
  });
}

/** True when the item as it stands now is what was approved. */
export async function isCurrentContentApproved(
  manager: EntityManager,
  item: SocialContentItemEntity,
): Promise<boolean> {
  const approval = await approvedContentOf(manager, item);
  if (!approval.approved) return false;
  const current = await reviewedContentOf(manager, item);
  return (
    approval.reviewed.some((reviewed) => sameWriting(current, reviewed)) &&
    sameFiles(current, approval.media ?? (() => []), approval.exactMedia)
  );
}

/** For a cancellation: the piece did go through an approval at some point. */
export async function wasEverApproved(
  manager: EntityManager,
  tenantId: string,
  contentItemId: string,
): Promise<boolean> {
  const piece = await manager.getRepository(SocialApprovalPieceEntity).findOne({
    where: { tenantId, kind: 'content_item', sourceId: contentItemId },
  });
  if (!piece) return false;
  const steps = await manager
    .getRepository(SocialApprovalStepEntity)
    .find({ where: { pieceId: piece.id, tenantId } });
  if (!steps.length) return false;
  return manager.getRepository(SocialApprovalRequestEntity).exists({
    where: {
      tenantId,
      stepId: In(steps.map((step) => step.id)),
      approvedAt: Not(IsNull()),
    },
  });
}

/** Which of these items (content of any company of the tenant) a client made. */
export async function clientMadeContentIds(
  db: { query<T>(sql: string, parameters?: unknown[]): Promise<T> },
  tenantId: string,
  contentItemIds: readonly string[],
): Promise<Set<string>> {
  if (!contentItemIds.length) return new Set();
  const rows = await db.query<{ id: string }[]>(
    `SELECT c.id FROM social_content_items c
     JOIN social_plans p ON p.id = c.plan_id AND p.tenant_id = c.tenant_id
     WHERE c.tenant_id = $1 AND c.id = ANY($2::uuid[]) AND EXISTS (
       SELECT 1 FROM client_area_memberships m
       WHERE m.tenant_id = c.tenant_id AND m.company_context_id = p.company_context_id
         AND m.user_id = c.created_by_id
     )`,
    [tenantId, [...contentItemIds]],
  );
  return new Set(rows.map((row) => row.id));
}

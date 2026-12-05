import type { ObjectLiteral, SelectQueryBuilder } from 'typeorm';
import { SocialAdEntity } from '../entities/social-ad-entity.entity';

/**
 * AR-13 — the joins `metaResultSql` needs, shared by the analytics read and the
 * campaigns hierarchy: each fact (alias `fact`) to its ad set (`adset`) and
 * campaign (`campaign`) in the mirror, under the full five-part identity. At
 * `level: 'ad'` the ad set is the ad's parent (`ad`).
 *
 * Left joins: an unmirrored ad set falls back to its campaign's objective, and
 * with neither it has no result.
 */
export function joinMetaResultHierarchy<T extends ObjectLiteral>(
  query: SelectQueryBuilder<T>,
  level: 'adset' | 'ad',
): SelectQueryBuilder<T> {
  const identity = (alias: string, entityLevel: string, externalId: string) =>
    [
      `${alias}.tenant_id = fact.tenant_id`,
      `${alias}.workspace_id = fact.workspace_id`,
      `${alias}.connection_id = fact.connection_id`,
      `${alias}.entity_level = '${entityLevel}'`,
      `${alias}.external_id = ${externalId}`,
    ].join(' AND ');

  if (level === 'ad')
    query
      .leftJoin(
        SocialAdEntity,
        'ad',
        identity('ad', 'ad', 'fact.entity_external_id'),
      )
      .leftJoin(
        SocialAdEntity,
        'adset',
        identity('adset', 'adset', 'ad.parent_external_id'),
      );
  else
    query.leftJoin(
      SocialAdEntity,
      'adset',
      identity('adset', 'adset', 'fact.entity_external_id'),
    );
  return query.leftJoin(
    SocialAdEntity,
    'campaign',
    identity('campaign', 'campaign', 'fact.campaign_external_id'),
  );
}

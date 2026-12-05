/**
 * AR-11 — Meta "Resultados" counted the way Ads Manager counts them: each ad
 * set reports the event it is optimized for.
 *
 * `conversions` only adds the lead, purchase and registration families (see
 * `meta-action-mapping.ts`). A messaging campaign therefore read 0 results
 * while it started dozens of conversations. Here the result of each ad set is
 * one fact value, chosen by its optimization goal and, when the goal is not
 * one of the mapped ones, by its campaign's objective. An ad set whose goal and
 * objective map to nothing (reach, profile visits…) has no result and its
 * spend stays out of the cost per result.
 *
 * One value per ad set, never two: on a messaging ad set the conversations
 * and the leads describe the same people, so only the goal's own event counts.
 *
 * AR-13 — every kind has a name (`MetaResultType`). Rows show any kind with
 * its name; the cards add up only the lead kinds, passed as `only`.
 *
 * Reach is deliberately absent: a REACH ad set's result is the people reached
 * in the period, which no sum of daily reaches gives.
 */

import type { MetaResultType } from '../../../common/analytics-contracts/meta-result-types';

export type { MetaResultType };

/** Ad-set optimization goals with a result, Ads Manager's own choice. */
export const META_RESULT_BY_OPTIMIZATION_GOAL: Readonly<
  Record<string, MetaResultType>
> = {
  CONVERSATIONS: 'messaging_conversations',
  LEAD_GENERATION: 'leads',
  QUALITY_LEAD: 'leads',
  OFFSITE_CONVERSIONS: 'conversions',
  VALUE: 'conversions',
  LINK_CLICKS: 'link_clicks',
  LANDING_PAGE_VIEWS: 'landing_page_views',
  POST_ENGAGEMENT: 'post_engagement',
  THRUPLAY: 'thruplays',
  IMPRESSIONS: 'impressions',
};

/** Campaign objectives, consulted when the ad set's goal maps to nothing. */
export const META_RESULT_BY_OBJECTIVE: Readonly<
  Record<string, MetaResultType>
> = {
  MESSAGES: 'messaging_conversations',
  LEAD_GENERATION: 'leads',
  OUTCOME_LEADS: 'leads',
  CONVERSIONS: 'conversions',
  OUTCOME_SALES: 'conversions',
  PRODUCT_CATALOG_SALES: 'conversions',
  LINK_CLICKS: 'link_clicks',
  OUTCOME_TRAFFIC: 'link_clicks',
  VIDEO_VIEWS: 'thruplays',
};

/**
 * The fact value of each kind. The ones without a column of their own are
 * read from the mapped action counts, where a missing key on a measured day
 * means none happened: zero, so the day's spend still counts in the cost.
 */
const VALUE_SQL: Readonly<Record<MetaResultType, (fact: string) => string>> = {
  messaging_conversations: (fact) => `${fact}.messaging_conversations`,
  leads: (fact) => `${fact}.leads`,
  conversions: (fact) => `${fact}.conversions`,
  link_clicks: (fact) => `${fact}.link_clicks`,
  landing_page_views: (fact) => actionCount(fact, 'landing_page_view'),
  post_engagement: (fact) => actionCount(fact, 'post_engagement'),
  thruplays: (fact) => `${fact}.thruplays`,
  impressions: (fact) => `${fact}.impressions`,
};

function actionCount(fact: string, key: string): string {
  return `COALESCE((${fact}.actions -> 'counts' ->> '${key}')::numeric, 0)`;
}

export function metaResultType(
  optimizationGoal: string | null | undefined,
  objective: string | null | undefined,
): MetaResultType | null {
  return (
    (optimizationGoal
      ? META_RESULT_BY_OPTIMIZATION_GOAL[optimizationGoal]
      : undefined) ??
    (objective ? META_RESULT_BY_OBJECTIVE[objective] : undefined) ??
    null
  );
}

const SAFE_KEY = /^[A-Z_]+$/;

function whenList(
  expression: string,
  map: Readonly<Record<string, MetaResultType>>,
  then: (type: MetaResultType) => string,
): string[] {
  return Object.entries(map).map(([key, type]) => {
    // The maps are constants of this file; the guard keeps it that way.
    if (!SAFE_KEY.test(key)) throw new Error(`Invalid Meta result key: ${key}`);
    return `WHEN ${expression} = '${key}' THEN ${then(type)}`;
  });
}

function caseSql(
  optimizationGoal: string,
  objective: string,
  then: (type: MetaResultType) => string,
): string {
  return [
    'CASE',
    ...whenList(optimizationGoal, META_RESULT_BY_OPTIMIZATION_GOAL, then),
    ...whenList(objective, META_RESULT_BY_OBJECTIVE, then),
    'END',
  ].join(' ');
}

/**
 * The same choice as `metaResultType`, as one SQL `CASE` over a fact row: the
 * value of the ad set's result. NULL when it has no result, so `SUM` and
 * `FILTER` can tell them apart.
 *
 * With `only`, a kind outside the list is NULL too. Its goal branch stays, so
 * a ThruPlay ad set in a messaging campaign is "not counted" rather than
 * falling through to the campaign's conversations.
 */
export function metaResultSql(
  fact: string,
  optimizationGoal: string,
  objective: string,
  only?: readonly MetaResultType[],
): string {
  return caseSql(optimizationGoal, objective, (type) =>
    !only || only.includes(type) ? VALUE_SQL[type](fact) : 'NULL',
  );
}

/** The kind `metaResultSql` chose, as a text `CASE`; NULL without a result. */
export function metaResultTypeSql(
  optimizationGoal: string,
  objective: string,
): string {
  return caseSql(optimizationGoal, objective, (type) => `'${type}'`);
}

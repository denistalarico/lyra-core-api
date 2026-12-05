/**
 * AR-11 — Meta "Resultados" counted the way Ads Manager counts them: each ad
 * set reports the event it is optimized for.
 *
 * `conversions` only adds the lead, purchase and registration families (see
 * `meta-action-mapping.ts`). A messaging campaign therefore read 0 results
 * while it started dozens of conversations. Here the result of each ad set is
 * one fact column, chosen by its optimization goal and, when the goal is not
 * one of the mapped ones, by its campaign's objective. An ad set whose goal and
 * objective map to nothing (reach, ThruPlay, engagement…) has no result and
 * its spend stays out of the cost per result.
 *
 * One column per ad set, never two: on a messaging ad set the conversations
 * and the leads describe the same people, so only the goal's own event counts.
 * Different ad sets are different deliveries and may be added together.
 */

export type MetaResultColumn =
  | 'messaging_conversations'
  | 'leads'
  | 'conversions'
  | 'link_clicks';

/** Ad-set optimization goals with a result column, Ads Manager's own choice. */
export const META_RESULT_BY_OPTIMIZATION_GOAL: Readonly<
  Record<string, MetaResultColumn>
> = {
  CONVERSATIONS: 'messaging_conversations',
  LEAD_GENERATION: 'leads',
  QUALITY_LEAD: 'leads',
  OFFSITE_CONVERSIONS: 'conversions',
  VALUE: 'conversions',
  LINK_CLICKS: 'link_clicks',
};

/** Campaign objectives, consulted when the ad set's goal maps to nothing. */
export const META_RESULT_BY_OBJECTIVE: Readonly<
  Record<string, MetaResultColumn>
> = {
  MESSAGES: 'messaging_conversations',
  LEAD_GENERATION: 'leads',
  OUTCOME_LEADS: 'leads',
  CONVERSIONS: 'conversions',
  OUTCOME_SALES: 'conversions',
  PRODUCT_CATALOG_SALES: 'conversions',
  LINK_CLICKS: 'link_clicks',
  OUTCOME_TRAFFIC: 'link_clicks',
};

export function metaResultColumn(
  optimizationGoal: string | null | undefined,
  objective: string | null | undefined,
): MetaResultColumn | null {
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
  map: Readonly<Record<string, MetaResultColumn>>,
  fact: string,
): string[] {
  return Object.entries(map).map(([key, column]) => {
    // The maps are constants of this file; the guard keeps it that way.
    if (!SAFE_KEY.test(key)) throw new Error(`Invalid Meta result key: ${key}`);
    return `WHEN ${expression} = '${key}' THEN ${fact}.${column}`;
  });
}

/**
 * The same choice as `metaResultColumn`, as one SQL `CASE` over a fact row.
 * NULL when the ad set has no result, so `SUM` and `FILTER` can tell them apart.
 */
export function metaResultSql(
  fact: string,
  optimizationGoal: string,
  objective: string,
): string {
  return [
    'CASE',
    ...whenList(optimizationGoal, META_RESULT_BY_OPTIMIZATION_GOAL, fact),
    ...whenList(objective, META_RESULT_BY_OBJECTIVE, fact),
    'END',
  ].join(' ');
}

import {
  META_RESULT_BY_OBJECTIVE,
  META_RESULT_BY_OPTIMIZATION_GOAL,
  metaResultSql,
  metaResultType,
  metaResultTypeSql,
} from './meta-ad-results';
import {
  META_LEAD_RESULT_TYPES,
  describeResultType,
} from '../../../common/analytics-contracts/meta-result-types';

describe('Meta results by optimization goal (AR-11)', () => {
  it('reads the ad set goal first', () => {
    expect(metaResultType('CONVERSATIONS', 'OUTCOME_ENGAGEMENT')).toBe(
      'messaging_conversations',
    );
    expect(metaResultType('LEAD_GENERATION', 'MESSAGES')).toBe('leads');
  });

  it('falls back to the campaign objective for an unmapped or missing goal', () => {
    expect(metaResultType('AUTOMATIC_OBJECTIVE', 'OUTCOME_SALES')).toBe(
      'conversions',
    );
    expect(metaResultType(null, 'MESSAGES')).toBe('messaging_conversations');
    expect(metaResultType(undefined, 'OUTCOME_TRAFFIC')).toBe('link_clicks');
  });

  it('AR-13: names the video, engagement and page-view goals', () => {
    expect(metaResultType('THRUPLAY', 'OUTCOME_ENGAGEMENT')).toBe('thruplays');
    expect(metaResultType(null, 'VIDEO_VIEWS')).toBe('thruplays');
    expect(metaResultType('POST_ENGAGEMENT', 'OUTCOME_ENGAGEMENT')).toBe(
      'post_engagement',
    );
    expect(metaResultType('LANDING_PAGE_VIEWS', 'OUTCOME_TRAFFIC')).toBe(
      'landing_page_views',
    );
  });

  it('has no result for reach, profile visits or an unknown pair', () => {
    expect(metaResultType('REACH', 'OUTCOME_AWARENESS')).toBeNull();
    expect(metaResultType('PROFILE_VISIT', 'OUTCOME_ENGAGEMENT')).toBeNull();
    expect(metaResultType(null, null)).toBeNull();
  });

  it('writes the same choice in SQL, goal branches before objective ones', () => {
    const sql = metaResultSql('fact', 'g', 'o');
    const goal = Object.keys(META_RESULT_BY_OPTIMIZATION_GOAL).map(
      (key) => `WHEN g = '${key}'`,
    );
    const objective = Object.keys(META_RESULT_BY_OBJECTIVE).map(
      (key) => `WHEN o = '${key}'`,
    );

    expect(sql.startsWith('CASE ')).toBe(true);
    expect(sql.endsWith(' END')).toBe(true);
    expect(sql).toContain(
      "WHEN g = 'CONVERSATIONS' THEN fact.messaging_conversations",
    );
    expect(sql).toContain("WHEN g = 'THRUPLAY' THEN fact.thruplays");
    expect(sql).toContain(
      "WHEN g = 'POST_ENGAGEMENT' THEN COALESCE((fact.actions -> 'counts' ->> 'post_engagement')::numeric, 0)",
    );
    expect(sql).toContain("WHEN o = 'OUTCOME_LEADS' THEN fact.leads");
    expect(sql.indexOf(goal.at(-1)!)).toBeLessThan(sql.indexOf(objective[0]));
  });

  it('AR-13: the lead-only CASE keeps the other goals as NULL instead of falling through', () => {
    const sql = metaResultSql('fact', 'g', 'o', META_LEAD_RESULT_TYPES);
    expect(sql).toContain("WHEN g = 'THRUPLAY' THEN NULL");
    expect(sql).toContain("WHEN g = 'LINK_CLICKS' THEN NULL");
    expect(sql).toContain(
      "WHEN o = 'MESSAGES' THEN fact.messaging_conversations",
    );
    expect(sql.indexOf("WHEN g = 'THRUPLAY'")).toBeLessThan(
      sql.indexOf("WHEN o = 'MESSAGES'"),
    );
  });

  it('AR-13: names the kind in SQL and in Portuguese', () => {
    expect(metaResultTypeSql('g', 'o')).toContain(
      "WHEN g = 'THRUPLAY' THEN 'thruplays'",
    );
    expect(describeResultType('thruplays', '12137')).toBe('ThruPlays');
    expect(describeResultType('messaging_conversations', '1')).toBe(
      'conversa iniciada',
    );
    expect(describeResultType('mixed', null)).toBe('vários tipos');
    expect(describeResultType(null, '3')).toBeNull();
  });
});

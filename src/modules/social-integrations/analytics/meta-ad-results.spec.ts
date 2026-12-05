import {
  META_RESULT_BY_OBJECTIVE,
  META_RESULT_BY_OPTIMIZATION_GOAL,
  metaResultColumn,
  metaResultSql,
} from './meta-ad-results';

describe('Meta results by optimization goal (AR-11)', () => {
  it('reads the ad set goal first', () => {
    expect(metaResultColumn('CONVERSATIONS', 'OUTCOME_ENGAGEMENT')).toBe(
      'messaging_conversations',
    );
    expect(metaResultColumn('LEAD_GENERATION', 'MESSAGES')).toBe('leads');
  });

  it('falls back to the campaign objective for an unmapped or missing goal', () => {
    expect(metaResultColumn('AUTOMATIC_OBJECTIVE', 'OUTCOME_SALES')).toBe(
      'conversions',
    );
    expect(metaResultColumn(null, 'MESSAGES')).toBe('messaging_conversations');
    expect(metaResultColumn(undefined, 'OUTCOME_TRAFFIC')).toBe('link_clicks');
  });

  it('has no result for awareness, engagement or video goals', () => {
    expect(metaResultColumn('REACH', 'OUTCOME_AWARENESS')).toBeNull();
    expect(
      metaResultColumn('POST_ENGAGEMENT', 'OUTCOME_ENGAGEMENT'),
    ).toBeNull();
    expect(metaResultColumn('THRUPLAY', null)).toBeNull();
    expect(metaResultColumn(null, null)).toBeNull();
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
    expect(sql).toContain("WHEN o = 'OUTCOME_LEADS' THEN fact.leads");
    expect(sql.indexOf(goal.at(-1)!)).toBeLessThan(sql.indexOf(objective[0]));
  });
});

import {
  COMMEMORATIVE_DATES,
  easterSunday,
} from '../catalog/commemorative-dates.catalog';
import { LeadFlowBusinessMode } from '../../leadflow-settings/enums/leadflow-business-mode.enum';
import {
  resolveBusinessModeDates,
  resolveCommemorativeDates,
  resolveCommemorativeDatesByKey,
  resolveHolidays,
} from './commemorative-dates.resolver';

/**
 * The whole value of a rule-based catalog is that it is right for years nobody
 * checked by hand, so these assertions are against externally known dates
 * rather than against whatever the implementation happens to produce.
 */
describe('commemorative dates resolver', () => {
  describe('easterSunday', () => {
    // Published Gregorian Easter dates.
    it.each([
      [2024, 3, 31],
      [2025, 4, 20],
      [2026, 4, 5],
      [2027, 3, 28],
      [2030, 4, 21],
      [2038, 4, 25],
    ])('resolves %i', (year, month, day) => {
      expect(easterSunday(year)).toEqual({ month, day });
    });
  });

  it('derives Carnival and Corpus Christi from Easter', () => {
    const dates = resolveCommemorativeDates({
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      country: 'BR',
      businessMode: null,
    });

    // Easter 2026 is April 5th: Carnival is 47 days before, Corpus Christi 60 after.
    expect(dates.find((entry) => entry.key === 'br_carnival')?.date).toBe(
      '2026-02-17',
    );
    expect(dates.find((entry) => entry.key === 'br_corpus_christi')?.date).toBe(
      '2026-06-04',
    );
    expect(dates.find((entry) => entry.key === 'good_friday')?.date).toBe(
      '2026-04-03',
    );
  });

  it('resolves ordinal weekday rules, including counting from the end', () => {
    const dates = resolveCommemorativeDates({
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      country: 'US',
      businessMode: null,
    });

    const at = (key: string) =>
      dates.find((entry) => entry.key === key)?.date ?? null;

    // 2nd Sunday of May 2026.
    expect(at('us_mothers_day')).toBe('2026-05-10');
    // 3rd Sunday of June 2026.
    expect(at('us_fathers_day')).toBe('2026-06-21');
    // Last Monday of May 2026.
    expect(at('us_memorial_day')).toBe('2026-05-25');
    // 4th Thursday of November 2026, and the Friday after it.
    expect(at('us_thanksgiving')).toBe('2026-11-26');
    expect(at('black_friday')).toBe('2026-11-27');
  });

  it('resolves Brazilian second-Sunday rules', () => {
    const dates = resolveCommemorativeDates({
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      country: 'BR',
      businessMode: null,
    });

    expect(dates.find((entry) => entry.key === 'br_mothers_day')?.date).toBe(
      '2026-05-10',
    );
    expect(dates.find((entry) => entry.key === 'br_fathers_day')?.date).toBe(
      '2026-08-09',
    );
  });

  it('spans a year boundary', () => {
    const dates = resolveCommemorativeDates({
      periodStart: '2026-11-15',
      periodEnd: '2027-01-15',
      country: 'BR',
      businessMode: null,
    });

    const keys = dates.map((entry) => entry.key);
    expect(keys).toContain('christmas');
    expect(keys).toContain('new_year');
    expect(dates.find((entry) => entry.key === 'new_year')?.date).toBe(
      '2027-01-01',
    );
  });

  it('excludes dates outside the period', () => {
    const dates = resolveCommemorativeDates({
      periodStart: '2026-03-01',
      periodEnd: '2026-03-31',
      country: 'BR',
      businessMode: null,
    });

    expect(dates.every((entry) => entry.date.startsWith('2026-03'))).toBe(true);
    expect(dates.map((entry) => entry.key)).toContain('br_consumer_day');
  });

  it('keeps GLOBAL dates under any country filter', () => {
    const dates = resolveCommemorativeDates({
      periodStart: '2026-12-01',
      periodEnd: '2026-12-31',
      country: 'AR',
      businessMode: null,
    });

    expect(dates.map((entry) => entry.key)).toContain('christmas');
    // Another country's national date must not leak in.
    expect(dates.map((entry) => entry.key)).not.toContain('br_architect_day');
  });

  /**
   * The Brand Kit country is free text for historical rows, so it very often
   * arrives as NULL. Offering every country's dates in that case put US
   * national dates in a Brazilian operator's plan picker.
   */
  it('falls back to the default country instead of offering every country', () => {
    const dates = resolveCommemorativeDates({
      periodStart: '2026-11-01',
      periodEnd: '2026-11-30',
      country: null,
      businessMode: null,
    });

    const keys = dates.map((entry) => entry.key);
    expect(keys).not.toContain('us_thanksgiving');
    expect(keys).not.toContain('us_veterans_day');
    // The default country's own dates, and GLOBAL ones, still come through.
    expect(keys).toContain('br_republic');
    expect(keys).toContain('black_friday');
  });

  it('narrows sector dates by business mode but keeps untagged ones', () => {
    const dates = resolveCommemorativeDates({
      periodStart: '2026-10-01',
      periodEnd: '2026-10-31',
      country: 'BR',
      businessMode: 'clinics_esthetics',
    });

    const keys = dates.map((entry) => entry.key);
    expect(keys).toContain('br_dentist_day');
    expect(keys).toContain('br_childrens_day');
    expect(keys).not.toContain('br_mechanic_day');
  });

  it('sorts chronologically with national dates first within a day', () => {
    const dates = resolveCommemorativeDates({
      periodStart: '2026-10-01',
      periodEnd: '2026-10-31',
      country: 'BR',
      businessMode: null,
    });

    const sorted = [...dates].sort((left, right) =>
      left.date.localeCompare(right.date),
    );
    expect(dates.map((entry) => entry.date)).toEqual(
      sorted.map((entry) => entry.date),
    );

    // October 12th carries both a national holiday and Children's Day.
    const october12 = dates.filter((entry) => entry.date === '2026-10-12');
    expect(october12.length).toBeGreaterThan(1);
    expect(october12[0].significance).toBe('national');
  });

  it('re-derives picked keys without applying country or mode filters', () => {
    const dates = resolveCommemorativeDatesByKey(
      ['br_mechanic_day', 'christmas'],
      { periodStart: '2026-01-01', periodEnd: '2026-12-31' },
    );

    expect(dates.map((entry) => entry.key).sort()).toEqual([
      'br_mechanic_day',
      'christmas',
    ]);
  });

  it('drops unknown keys instead of failing', () => {
    const dates = resolveCommemorativeDatesByKey(['not_a_real_date'], {
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
    });

    expect(dates).toEqual([]);
  });

  it('returns nothing for an inverted or malformed period', () => {
    expect(
      resolveCommemorativeDates({
        periodStart: '2026-12-31',
        periodEnd: '2026-01-01',
        country: 'BR',
        businessMode: null,
      }),
    ).toEqual([]);

    expect(
      resolveCommemorativeDates({
        periodStart: 'not-a-date',
        periodEnd: '2026-01-01',
        country: 'BR',
        businessMode: null,
      }),
    ).toEqual([]);
  });

  it('does not run away on an absurdly long period', () => {
    const dates = resolveCommemorativeDates({
      periodStart: '2026-01-01',
      periodEnd: '2999-12-31',
      country: 'BR',
      businessMode: null,
    });

    // Capped at six years of expansion rather than a thousand.
    const years = new Set(dates.map((entry) => entry.date.slice(0, 4)));
    expect(years.size).toBeLessThanOrEqual(6);
  });

  describe('catalog coverage', () => {
    it('has unique keys', () => {
      const keys = COMMEMORATIVE_DATES.map((item) => item.key);
      expect(new Set(keys).size).toBe(keys.length);
    });

    /**
     * Every business mode must have dates of its own beyond the national
     * calendar — otherwise "datas do seu nicho" is just the holiday list.
     */
    it.each(Object.values(LeadFlowBusinessMode))(
      'gives %s at least three sector dates in Brazil',
      (mode) => {
        const own = COMMEMORATIVE_DATES.filter(
          (item) =>
            item.country !== 'US' &&
            item.businessModes?.includes(mode as never),
        );
        expect(own.length).toBeGreaterThanOrEqual(3);
      },
    );

    it('resolves the new rule-based sector date (World Habitat Day, 1st Monday of October)', () => {
      const dates = resolveCommemorativeDates({
        periodStart: '2026-10-01',
        periodEnd: '2026-10-31',
        country: 'BR',
        businessMode: 'real_estate',
      });
      expect(dates.find((entry) => entry.key === 'world_habitat_day')?.date).toBe('2026-10-05');
    });
  });

  describe('holidays (Agenda overlay)', () => {
    const year = (country: string, y = 2026) =>
      resolveHolidays({
        periodStart: `${y}-01-01`,
        periodEnd: `${y}-12-31`,
        country,
      });
    const pairs = (list: ReturnType<typeof year>) =>
      list.map((entry) => `${entry.date} ${entry.key} ${entry.holiday}`);

    it('locks the Brazilian list for 2026', () => {
      expect(pairs(year('BR'))).toEqual([
        '2026-01-01 new_year public',
        '2026-02-17 br_carnival optional',
        '2026-04-03 good_friday public',
        '2026-04-21 br_tiradentes public',
        '2026-05-01 br_labour_day public',
        '2026-06-04 br_corpus_christi optional',
        '2026-09-07 br_independence public',
        '2026-10-12 br_our_lady_aparecida public',
        '2026-11-02 br_all_souls public',
        '2026-11-15 br_republic public',
        '2026-11-20 br_black_awareness public',
        '2026-12-25 christmas public',
      ]);
    });

    it('locks the US federal list for 2026, with observed weekdays', () => {
      expect(
        year('US').map(
          (entry) => `${entry.date} ${entry.key}${entry.observed ? ' (obs)' : ''}`,
        ),
      ).toEqual([
        '2026-01-01 new_year',
        '2026-01-19 us_mlk_day',
        '2026-02-16 us_presidents_day',
        '2026-05-25 us_memorial_day',
        '2026-06-19 us_juneteenth',
        '2026-07-03 us_independence_day (obs)',
        '2026-07-04 us_independence_day',
        '2026-09-07 us_labor_day',
        '2026-10-12 us_columbus_day',
        '2026-11-11 us_veterans_day',
        '2026-11-26 us_thanksgiving',
        '2026-12-25 christmas',
      ]);
    });

    it('excludes commemorative dates that do not close the business', () => {
      const keys = year('BR').map((entry) => entry.key);
      expect(keys).not.toContain('br_mothers_day');
      expect(keys).not.toContain('br_valentines');
      expect(keys).not.toContain('easter');
      expect(year('US').map((entry) => entry.key)).not.toContain('good_friday');
    });

    it('moves a Sunday holiday to Monday and a Saturday one to Friday, across years', () => {
      // Dec 25 2022 is a Sunday; Jan 1 2022 is a Saturday, observed Dec 31 2021.
      const dec2022 = resolveHolidays({
        periodStart: '2022-12-01',
        periodEnd: '2022-12-31',
        country: 'US',
      });
      expect(dec2022.map((e) => `${e.date}${e.observed ? ' obs' : ''}`)).toEqual([
        '2022-12-25',
        '2022-12-26 obs',
      ]);
      const dec2021 = resolveHolidays({
        periodStart: '2021-12-30',
        periodEnd: '2021-12-31',
        country: 'US',
      });
      expect(dec2021.map((e) => e.date)).toEqual(['2021-12-31']);
      expect(dec2021[0]?.observed).toBe(true);
    });

    it('never shifts a Brazilian holiday', () => {
      expect(year('BR', 2022).some((entry) => entry.observed)).toBe(false);
    });

    it('falls back to Brazil and ignores malformed periods', () => {
      expect(year('').map((e) => e.key)).toContain('br_tiradentes');
      expect(
        resolveHolidays({
          periodStart: '2026-02-01',
          periodEnd: '2026-01-01',
          country: 'BR',
        }),
      ).toEqual([]);
    });
  });

  describe('business-mode dates', () => {
    it('lists only sector/commercial dates tagged for the mode', () => {
      const dates = resolveBusinessModeDates({
        periodStart: '2026-01-01',
        periodEnd: '2026-12-31',
        country: 'BR',
        businessMode: 'clinics_esthetics',
      });
      const keys = dates.map((entry) => entry.key);
      expect(keys).toContain('br_dentist_day');
      // Untagged commercial dates are not "of the mode".
      expect(keys).not.toContain('br_valentines');
      expect(keys).not.toContain('black_friday');
      expect(
        resolveBusinessModeDates({
          periodStart: '2026-01-01',
          periodEnd: '2026-12-31',
          country: 'BR',
          businessMode: null,
        }),
      ).toEqual([]);
    });
  });
});

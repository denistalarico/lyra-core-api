import {
  agendaLanguageOf,
  agendaRulesFromSettings,
  assigneeFor,
  candidateSlots,
  composeBookingReply,
  instantOfWallClock,
  isAvailabilityConfigured,
  normalizeAgendaAvailability,
  offerableSlots,
  parseSlotId,
  resolveSlot,
  slotLabel,
  wallClockOf,
  type AgendaAvailability,
  type BusyInterval,
} from './agent-appointment-availability';

const USER_A = '30000000-0000-4000-8000-00000000000a';
const USER_B = '30000000-0000-4000-8000-00000000000b';

const weekdays = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'];

function availability(
  overrides: Partial<AgendaAvailability> = {},
): AgendaAvailability {
  const days = Object.fromEntries(
    [
      'sunday',
      'monday',
      'tuesday',
      'wednesday',
      'thursday',
      'friday',
      'saturday',
    ].map((day) => [
      day,
      weekdays.includes(day) ? [{ start: '09:00', end: '12:00' }] : [],
    ]),
  ) as AgendaAvailability['days'];
  return {
    enabled: true,
    timezone: 'America/Sao_Paulo',
    days,
    slotMinutes: 60,
    minNoticeMinutes: 120,
    maxAdvanceDays: 14,
    assigneeUserIds: [],
    ...overrides,
  };
}

// Monday 2026-12-21, 08:00 in São Paulo (UTC-3) = 11:00Z.
const MONDAY_8H = new Date('2026-12-21T11:00:00Z');

describe('structured availability (AG7)', () => {
  describe('normalizeAgendaAvailability', () => {
    it('returns null when nothing usable was stored', () => {
      expect(normalizeAgendaAvailability(undefined)).toBeNull();
      expect(normalizeAgendaAvailability([])).toBeNull();
      expect(normalizeAgendaAvailability('x')).toBeNull();
    });

    it('cleans a hand-edited value into the full shape', () => {
      const clean = normalizeAgendaAvailability({
        enabled: true,
        timezone: 'Mars/Olympus',
        slotMinutes: 5,
        minNoticeMinutes: -10,
        maxAdvanceDays: 9999,
        assigneeUserIds: [USER_A, USER_A, 'not-a-uuid', 3],
        days: {
          monday: [
            { start: '14:00', end: '18:00' },
            { start: '09:00', end: '12:00' },
            { start: '11:00', end: '13:00' }, // overlaps the 09-12 range: dropped
            { start: '25:00', end: '26:00' },
            { start: '10:00', end: '10:00' },
          ],
          funday: [{ start: '09:00', end: '10:00' }],
        },
      });
      expect(clean).toMatchObject({
        enabled: true,
        timezone: 'America/Sao_Paulo',
        slotMinutes: 10,
        minNoticeMinutes: 0,
        maxAdvanceDays: 180,
        assigneeUserIds: [USER_A],
      });
      expect(clean?.days.monday).toEqual([
        { start: '09:00', end: '12:00' },
        { start: '14:00', end: '18:00' },
      ]);
      expect(clean?.days.sunday).toEqual([]);
    });

    it('is configured only when switched on and with at least one range', () => {
      expect(isAvailabilityConfigured(availability())).toBe(true);
      expect(isAvailabilityConfigured(availability({ enabled: false }))).toBe(
        false,
      );
      expect(
        isAvailabilityConfigured(
          normalizeAgendaAvailability({ enabled: true, days: {} }),
        ),
      ).toBe(false);
      expect(isAvailabilityConfigured(null)).toBe(false);
    });

    it('reads the rules from the settings metadata, with the closed days', () => {
      const rules = agendaRulesFromSettings({
        agendaAvailability: availability(),
        appointmentsCalendar: {
          closedDates: [
            { date: '2026-12-25', name: 'Natal' },
            { date: 'bad' },
            null,
          ],
        },
      });
      expect(rules.availability?.timezone).toBe('America/Sao_Paulo');
      expect(rules.closedDates.has('2026-12-25')).toBe(true);
      expect(rules.closedDates.has('2026-12-24')).toBe(false);
      // National holidays and the recess close days nobody registered.
      expect(rules.closedDates.has('2027-01-01')).toBe(true);
      const recess = agendaRulesFromSettings({
        appointmentsCalendar: {
          recessActive: true,
          recessReturnsOn: '2027-01-11',
          worksOnHolidays: true,
        },
      }).closedDates;
      expect(recess.has('2027-01-08')).toBe(true);
      expect(recess.has('2027-01-11')).toBe(false);
      expect(agendaRulesFromSettings({}).availability).toBeNull();
      expect(
        agendaRulesFromSettings({
          agendaAvailability: { ...availability(), enabled: false },
        }).availability,
      ).toBeNull();
    });
  });

  describe('time zones', () => {
    it('converts a wall clock to the instant it has in the zone', () => {
      expect(
        instantOfWallClock(
          { year: 2026, month: 12, day: 21, hour: 9, minute: 0 },
          'America/Sao_Paulo',
        )?.toISOString(),
      ).toBe('2026-12-21T12:00:00.000Z');
      expect(
        instantOfWallClock(
          { year: 2026, month: 12, day: 21, hour: 9, minute: 0 },
          'Asia/Tokyo',
        )?.toISOString(),
      ).toBe('2026-12-21T00:00:00.000Z');
    });

    it('follows daylight saving: the same wall clock, two offsets', () => {
      const winter = instantOfWallClock(
        { year: 2026, month: 1, day: 15, hour: 9, minute: 0 },
        'America/New_York',
      );
      const summer = instantOfWallClock(
        { year: 2026, month: 7, day: 15, hour: 9, minute: 0 },
        'America/New_York',
      );
      expect(winter?.toISOString()).toBe('2026-01-15T14:00:00.000Z');
      expect(summer?.toISOString()).toBe('2026-07-15T13:00:00.000Z');
    });

    it('has no instant for the hour a daylight-saving jump skips', () => {
      expect(
        instantOfWallClock(
          { year: 2026, month: 3, day: 8, hour: 2, minute: 30 },
          'America/New_York',
        ),
      ).toBeNull();
      expect(
        instantOfWallClock(
          { year: 2026, month: 3, day: 8, hour: 3, minute: 0 },
          'America/New_York',
        )?.toISOString(),
      ).toBe('2026-03-08T07:00:00.000Z');
    });

    it('reads the weekday in the zone, not in UTC', () => {
      // 01:00Z on Tuesday is still Monday evening in São Paulo.
      const wall = wallClockOf(
        new Date('2026-12-22T01:00:00Z'),
        'America/Sao_Paulo',
      );
      expect(wall).toMatchObject({ day: 21, hour: 22, weekday: 1 });
    });

    it('skips the skipped hour when generating slots', () => {
      const days = availability().days;
      const rules = {
        availability: availability({
          timezone: 'America/New_York',
          days: { ...days, sunday: [{ start: '01:00', end: '05:00' }] },
          minNoticeMinutes: 0,
          maxAdvanceDays: 3,
        }),
        now: new Date('2026-03-07T12:00:00Z'),
      };
      const ids = candidateSlots(rules)
        .map((slot) => slot.id)
        .filter((id) => id.startsWith('2026-03-08'));
      expect(ids).toEqual([
        '2026-03-08T01:00',
        '2026-03-08T03:00',
        '2026-03-08T04:00',
      ]);
    });
  });

  describe('slots', () => {
    const rules = (overrides: Partial<AgendaAvailability> = {}) => ({
      availability: availability(overrides),
      now: MONDAY_8H,
    });

    it('offers only starts inside the ranges, one slot long, after the notice', () => {
      // Notice 120 min from 08:00 -> the first start is 10:00.
      const ids = candidateSlots(rules())
        .map((slot) => slot.id)
        .filter((id) => id.startsWith('2026-12-21'));
      expect(ids).toEqual(['2026-12-21T10:00', '2026-12-21T11:00']);
    });

    it('keeps weekends closed and honours the horizon', () => {
      const all = candidateSlots(rules({ maxAdvanceDays: 7 }));
      expect(all.some((slot) => /2026-12-(26|27)T/.test(slot.id))).toBe(false);
      // The horizon is in instants: 7 days from Monday 08:00 is Monday 08:00.
      expect(all.at(-1)?.id).toBe('2026-12-25T11:00');
      expect(all.some((slot) => slot.id.startsWith('2026-12-28'))).toBe(false);
    });

    it('applies the minimum notice exactly: a start at the limit is allowed', () => {
      const exact = candidateSlots({
        availability: availability({ minNoticeMinutes: 60 }),
        now: new Date('2026-12-21T11:00:00Z'), // 08:00 local
      }).map((slot) => slot.id);
      expect(exact).toContain('2026-12-21T09:00');
      const late = candidateSlots({
        availability: availability({ minNoticeMinutes: 61 }),
        now: new Date('2026-12-21T11:00:00Z'),
      }).map((slot) => slot.id);
      expect(late).not.toContain('2026-12-21T09:00');
    });

    it('skips the days the company does not serve', () => {
      const ids = candidateSlots({
        ...rules(),
        closedDates: new Set(['2026-12-22']),
      }).map((slot) => slot.id);
      expect(ids.some((id) => id.startsWith('2026-12-22'))).toBe(false);
      expect(ids.some((id) => id.startsWith('2026-12-23'))).toBe(true);
    });

    it('splits a range by the duration and drops the part that does not fit', () => {
      const days = availability().days;
      const ids = candidateSlots({
        availability: availability({
          slotMinutes: 45,
          days: { ...days, monday: [{ start: '14:00', end: '16:00' }] },
          minNoticeMinutes: 0,
        }),
        now: MONDAY_8H,
      })
        .map((slot) => slot.id)
        .filter((id) => id.startsWith('2026-12-21'));
      expect(ids).toEqual(['2026-12-21T14:00', '2026-12-21T14:45']);
    });

    it('resolves a slot id against the grid, never trusting the date it names', () => {
      const ok = resolveSlot(rules(), '2026-12-21T10:00');
      expect('slot' in ok && ok.slot.startAt.toISOString()).toBe(
        '2026-12-21T13:00:00.000Z',
      );
      for (const bad of [
        '2026-12-21T10:30', // off the grid
        '2026-12-21T07:00', // before the range
        '2026-12-21T09:00', // inside the notice
        '2026-12-26T10:00', // a Saturday
        '2027-06-01T10:00', // past the horizon
      ])
        expect(resolveSlot(rules(), bad)).toEqual({
          refusal: 'not_offerable',
        });
      for (const bad of ['', 'tomorrow', '2026-02-30T10:00', 7, null])
        expect(resolveSlot(rules(), bad)).toEqual({ refusal: 'invalid_slot' });
      expect(parseSlotId('2026-12-21T10:00')).toEqual({
        year: 2026,
        month: 12,
        day: 21,
        hour: 10,
        minute: 0,
      });
    });
  });

  describe('who can take a slot', () => {
    const slot = candidateSlots({
      availability: availability(),
      now: MONDAY_8H,
    })[0]; // 2026-12-21T10:00 local
    const busy = (
      assignedUserId: string | null,
      minutes = 60,
    ): BusyInterval => ({
      start: slot.startAt,
      end: new Date(slot.startAt.getTime() + minutes * 60_000),
      assignedUserId,
    });

    it('treats a company with no people as one calendar', () => {
      expect(assigneeFor(slot, [], [])).toEqual({
        free: true,
        assigneeUserId: null,
      });
      expect(assigneeFor(slot, [busy(USER_A)], []).free).toBe(false);
      expect(assigneeFor(slot, [busy(null)], []).free).toBe(false);
    });

    it('picks the preferred person first and the next one when taken', () => {
      expect(assigneeFor(slot, [], [USER_A, USER_B], USER_B)).toEqual({
        free: true,
        assigneeUserId: USER_B,
      });
      expect(
        assigneeFor(slot, [busy(USER_B)], [USER_A, USER_B], USER_B),
      ).toEqual({ free: true, assigneeUserId: USER_A });
      expect(
        assigneeFor(slot, [busy(USER_A), busy(USER_B)], [USER_A, USER_B]).free,
      ).toBe(false);
    });

    it('does not treat back-to-back commitments as a conflict', () => {
      const before: BusyInterval = {
        start: new Date(slot.startAt.getTime() - 3_600_000),
        end: slot.startAt,
        assignedUserId: USER_A,
      };
      const after: BusyInterval = {
        start: slot.endAt,
        end: new Date(slot.endAt.getTime() + 3_600_000),
        assignedUserId: USER_A,
      };
      expect(assigneeFor(slot, [before, after], [USER_A]).free).toBe(true);
    });

    it('offers free starts, spread over days, without the excluded one', () => {
      const offered = offerableSlots(
        { availability: availability(), now: MONDAY_8H },
        [busy(null)],
        { assignees: [], exclude: new Set(['2026-12-21T11:00']) },
      ).map((item) => item.id);
      // 10:00 is busy, 11:00 excluded: Monday has nothing left to offer.
      expect(offered.some((id) => id.startsWith('2026-12-21'))).toBe(false);
      expect(offered).toHaveLength(6);
      const perDay = offered.reduce<Record<string, number>>((counts, id) => {
        const day = id.slice(0, 10);
        counts[day] = (counts[day] ?? 0) + 1;
        return counts;
      }, {});
      expect(Math.max(...Object.values(perDay))).toBe(2);
    });
  });

  describe('wording', () => {
    const start = new Date('2026-12-22T17:30:00Z'); // 14:30 in São Paulo

    it('labels a slot in the zone and the language', () => {
      expect(slotLabel(start, 'America/Sao_Paulo', 'pt')).toBe(
        'terça-feira, 22/12 às 14h30',
      );
      expect(
        slotLabel(new Date('2026-12-22T17:00:00Z'), 'America/Sao_Paulo', 'pt'),
      ).toBe('terça-feira, 22/12 às 14h');
      expect(slotLabel(start, 'America/Sao_Paulo', 'en')).toBe(
        'Tuesday, 22/12 at 14:30',
      );
      expect(slotLabel(start, 'America/Sao_Paulo', 'es')).toBe(
        'martes, 22/12 a las 14:30',
      );
    });

    it('picks the language the way the goodbye does', () => {
      expect(agendaLanguageOf('en-US')).toBe('en');
      expect(agendaLanguageOf('es')).toBe('es');
      expect(agendaLanguageOf('pt-BR')).toBe('pt');
      expect(agendaLanguageOf(undefined)).toBe('pt');
    });

    it('says "confirmed" only in the booked text', () => {
      const booked = composeBookingReply(
        { kind: 'booked', label: 'terça-feira, 22/12 às 14h' },
        'pt',
      );
      expect(booked).toContain('Agendado!');
      expect(booked).toContain('terça-feira, 22/12 às 14h');
      for (const other of [
        composeBookingReply({ kind: 'alternatives', labels: ['a', 'b'] }, 'pt'),
        composeBookingReply({ kind: 'team_will_confirm' }, 'pt'),
      ])
        expect(other).not.toMatch(/agendad/i);
      expect(
        composeBookingReply({ kind: 'alternatives', labels: ['a', 'b'] }, 'en'),
      ).toContain('a; b');
    });
  });
});

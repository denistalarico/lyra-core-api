import { companyClosuresOf } from '../../appointments/company-closures';
import { closureNote, outOfHoursNotice } from './agent-handoff-hours';

const HOURS = [
  'monday: 09:00-17:00',
  'tuesday: 09:00-17:00',
  'wednesday: 09:00-17:00',
  'thursday: 09:00-17:00',
  'friday: 09:00-17:00',
  'saturday: closed',
  'sunday: closed',
].join('\n');

const calendar = (appointmentsCalendar: Record<string, unknown> = {}) =>
  companyClosuresOf({ appointmentsCalendar });

/** `local` is Brasília time. */
const notice = (
  local: string,
  over: Record<string, unknown> = {},
  settings: Record<string, unknown> = {},
) =>
  outOfHoursNotice({
    hours: HOURS,
    timezone: null,
    closures: calendar(settings),
    now: new Date(`${local}-03:00`),
    language: 'pt-BR',
    ...over,
  });

describe('outOfHoursNotice', () => {
  it('stays quiet while the company is open', () => {
    expect(notice('2026-12-30T09:00:00')).toBeNull();
    expect(notice('2026-12-30T16:59:00')).toBeNull();
  });

  it('says the hours and when the team is back', () => {
    expect(notice('2026-12-30T20:00:00')).toBe(
      'Só um aviso: agora estamos fora do horário de atendimento, que é de segunda a sexta-feira, das 9h às 17h, exceto feriados. A equipe vai responder por aqui a partir de amanhã (quinta-feira, 31/12), às 9h.',
    );
    expect(notice('2026-12-30T07:00:00')).toContain('a partir de hoje, às 9h.');
  });

  it('skips weekends, national holidays and registered days off', () => {
    // 01/01 is a holiday without anybody registering it.
    expect(notice('2026-12-31T18:00:00')).toContain(
      'a partir de segunda-feira (04/01), às 9h.',
    );
    expect(
      notice(
        '2026-12-30T10:00:00',
        {},
        { closedDates: [{ date: '2026-12-30' }] },
      ),
    ).toContain('amanhã');
  });

  it('keeps holidays for a company that works on them', () => {
    const settings = { worksOnHolidays: true };
    expect(notice('2027-01-01T10:00:00', {}, settings)).toBeNull();
    const text = notice('2026-12-31T18:00:00', {}, settings);
    expect(text).toContain('amanhã (sexta-feira, 01/01), às 9h.');
    expect(text).not.toContain('exceto feriados');
  });

  it('does not treat an optional holiday as one', () => {
    // Carnival Tuesday 2027.
    expect(notice('2027-02-09T10:00:00')).toBeNull();
  });

  it('announces the recess and when the team is back', () => {
    const settings = { recessActive: true, recessReturnsOn: '2027-01-11' };
    expect(notice('2026-12-30T10:00:00', {}, settings)).toBe(
      'Só um aviso: estamos em recesso. A equipe vai responder por aqui a partir de segunda-feira (11/01), às 9h.',
    );
    expect(notice('2027-01-11T10:00:00', {}, settings)).toBeNull();
    expect(notice('2026-12-30T10:00:00', { hours: '' }, settings)).toContain(
      'a partir de segunda-feira (11/01).',
    );
    expect(notice('2026-12-30T10:00:00', {}, { recessActive: true })).toContain(
      'assim que o recesso terminar.',
    );
  });

  it('tells the model only about days nobody works', () => {
    const note = (local: string, settings: Record<string, unknown> = {}) =>
      closureNote({
        hours: HOURS,
        timezone: null,
        closures: calendar(settings),
        now: new Date(`${local}-03:00`),
      });
    expect(note('2026-12-30T22:00:00')).toBeNull();
    expect(note('2027-01-01T10:00:00')).toContain('feriado');
    expect(
      note('2026-12-30T10:00:00', {
        recessActive: true,
        recessReturnsOn: '2027-01-11',
      }),
    ).toContain('volta em 11/01/2027');
  });

  it('reads the format the screens save, with more than one period', () => {
    const hours = [
      'Segunda-feira: 08:00 às 12:00, 13:30 às 18:00',
      'Sábado: 09:00 às 12:00',
      'Domingo: Fechado',
    ].join('\n');
    expect(notice('2026-12-30T10:00:00', { hours })).toContain(
      'que é segunda-feira, das 8h às 12h e das 13h30 às 18h; sábado, das 9h às 12h, exceto feriados.',
    );
  });

  it('says nothing when the hours are missing or cannot be read', () => {
    for (const hours of [undefined, '', 'Seg a sex, horário comercial'])
      expect(notice('2026-12-30T20:00:00', { hours })).toBeNull();
  });

  it('answers in the language of the agent', () => {
    expect(notice('2026-12-30T20:00:00', { language: 'en' })).toContain(
      '(Monday to Friday, 09:00–17:00, except public holidays)',
    );
    expect(notice('2026-12-30T20:00:00', { language: 'es' })).toContain(
      'de lunes a viernes, de 09:00 a 17:00',
    );
  });
});

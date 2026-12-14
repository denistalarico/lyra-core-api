/**
 * Versioned catalog of short refusal / wrong-contact messages (§8A.4 item 4).
 *
 * It only raises a suspicion: the follow-up is suspended at once and the agent,
 * reading the history, decides whether the lead refused the relationship or just
 * one offer. Nothing is closed nor marked lost on these words alone. Matching is
 * still conservative, because a suspended follow-up may stay that way when the
 * agent cannot answer:
 *
 *  - the whole message must be a refusal core, optionally wrapped in courtesy
 *    words ("não, obrigado, não preciso"). A refusal inside a longer sentence
 *    ("não quero esse sabor", "quero cancelar a consulta") never matches;
 *  - a core always carries its own negation ("não quero"), never a bare "não";
 *  - temporal softeners ("não quero agora", "no momento") are not in the list:
 *    that lead may still want a later contact.
 *
 * Bump the version when the lists change so a decision can be traced to the
 * rules that were in force.
 */
export const LEADFLOW_REFUSAL_CATALOG_VERSION = 5;

export type LeadFlowRefusalKind = 'no_longer_interested' | 'wrong_contact';

/** Words that may surround a core without changing its meaning. */
const COURTESY = [
  'oi',
  'ola',
  'bom dia',
  'boa tarde',
  'boa noite',
  'obrigado',
  'obrigada',
  'brigado',
  'valeu',
  'desculpe',
  'desculpa',
  'por favor',
];

const CORES: Record<LeadFlowRefusalKind, readonly string[]> = {
  no_longer_interested: [
    'nao tenho interesse',
    'nao temos interesse',
    'nao tenho mais interesse',
    'nao estou interessado',
    'nao estou interessada',
    'nao estamos interessados',
    'sem interesse',
    'nao quero',
    'nao quero nao',
    'nao quero mais',
    'nao quero nada',
    'nao quero nada nao',
    'nao quero contratar',
    'nao preciso',
    'nao preciso nao',
    'nao preciso mais',
    'nao precisamos',
  ],
  wrong_contact: [
    'cliquei sem querer',
    'foi sem querer',
    'foi engano',
    'foi um engano',
    'engano',
    'numero errado',
    'e numero errado',
    'enviei para o numero errado',
    'mandei para o numero errado',
    'enviei pro numero errado',
    'mandei pro numero errado',
  ],
};

const MAX_WORDS = 9;

const alternation = (items: readonly string[]) =>
  [...items]
    .sort((a, b) => b.length - a.length)
    .map((item) => item.replace(/\s+/g, '\\s+'))
    .join('|');

const COURTESY_PATTERN = `(?:${alternation(COURTESY)})`;
const SENTENCE_SEPARATOR = '\\s+\\.\\s+';
const COURTESY_SEPARATOR = `(?:${SENTENCE_SEPARATOR}|\\s+)`;
const MATCHERS: Array<[LeadFlowRefusalKind, RegExp]> = (
  Object.keys(CORES) as LeadFlowRefusalKind[]
).map((kind) => {
  const prefix = kind === 'no_longer_interested'
    ? `(?:nao${SENTENCE_SEPARATOR})?`
    : '';
  const core = alternation(CORES[kind]);
  return [
    kind,
    new RegExp(
      `^${prefix}(?:${COURTESY_PATTERN}${COURTESY_SEPARATOR})*(?:${core})(?:${COURTESY_SEPARATOR}${COURTESY_PATTERN})*$`,
    ),
  ];
});

export function normalizeRefusalText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLocaleLowerCase('pt-BR')
    .replace(/[.!…,;:\r\n\p{Pd}]+/gu, ' . ')
    .replace(/[^.\p{L}\p{N}\s]+/gu, ' ')
    .replace(/(?:\s*\.)+\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The refusal kind of a short message, or null when it is anything else. */
export function recognizeLeadFlowRefusal(
  value: string | null | undefined,
): LeadFlowRefusalKind | null {
  if (!value || /[?？]/u.test(value)) return null;
  const text = normalizeRefusalText(value);
  if (!text || text.split(/[.\s]+/).length > MAX_WORDS) return null;
  for (const [kind, matcher] of MATCHERS) {
    if (matcher.test(text)) return kind;
  }
  return null;
}

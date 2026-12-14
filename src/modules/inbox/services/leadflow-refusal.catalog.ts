/**
 * Versioned catalog of short refusal / wrong-contact messages (§8A.4 item 4).
 *
 * It is a safety net that only decides to STOP CONTACTING — it never closes a
 * conversation nor marks a lead lost (that is the existing exact-phrase path in
 * the ingestion and, later, the disposition policy). Because a false positive
 * silences a real lead, matching is conservative:
 *
 *  - the whole message must be a refusal core, optionally wrapped in courtesy
 *    words ("não, obrigado, não preciso"). A refusal inside a longer sentence
 *    ("não quero esse sabor", "quero cancelar a consulta") never matches;
 *  - a core always carries its own negation ("não quero"), never a bare "não";
 *  - temporal softeners ("não quero agora", "no momento") are not in the list:
 *    that lead may still want a later contact;
 *  - "não quero" / "não preciso" answering an offer ("quer uma bebida?") refuses
 *    the offer, not the relationship, so it does not match there. The other
 *    cores ("sem interesse", "número errado") match whatever was asked.
 *
 * Bump the version when the lists change so a decision can be traced to the
 * rules that were in force.
 */
export const LEADFLOW_REFUSAL_CATALOG_VERSION = 3;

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

/** Cores whose meaning depends on what the lead was just asked. */
const OFFER_DEPENDENT_CORE = /\bnao (?:quero|precis)/;

/** Words that make a question an offer, on normalized text. */
const OFFER_MARKERS = [
  'quer',
  'queres',
  'querem',
  'gostaria',
  'gostariam',
  'deseja',
  'desejam',
  'aceita',
  'aceitam',
  'precisa',
  'precisam',
  'prefere',
  'preferem',
  'posso',
  'podemos',
  'vamos',
  'que tal',
  'topa',
  'te interessa',
  'lhe interessa',
  'mais alguma',
  'mais algum',
  'algo mais',
  'mais algo',
];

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
    .replace(/[.!…,;:\r\n]+/gu, ' . ')
    .replace(/[^.\p{L}\p{N}\s]+/gu, ' ')
    .replace(/(?:\s*\.)+\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const OFFER_PATTERN = new RegExp(`\\b(?:${alternation(OFFER_MARKERS)})\\b`);

/** Whether a message we sent asks the lead about an offer. */
export function isLeadFlowOfferQuestion(
  value: string | null | undefined,
): boolean {
  if (!value) return false;
  return value
    .split(/(?<=[?？!\n])|(?<=\.)(?=\s)/u)
    .map((sentence) => sentence.trim())
    .some(
      (sentence) =>
        /[?？]$/u.test(sentence) &&
        OFFER_PATTERN.test(normalizeRefusalText(sentence)),
    );
}

/** The refusal kind of a short message, or null when it is anything else. */
export function recognizeLeadFlowRefusal(
  value: string | null | undefined,
  context?: { previousOutboundText?: string | null },
): LeadFlowRefusalKind | null {
  if (!value || /[?？]/u.test(value)) return null;
  const text = normalizeRefusalText(value);
  if (!text || text.split(/[.\s]+/).length > MAX_WORDS) return null;
  for (const [kind, matcher] of MATCHERS) {
    if (!matcher.test(text)) continue;
    return OFFER_DEPENDENT_CORE.test(text) &&
      isLeadFlowOfferQuestion(context?.previousOutboundText)
      ? null
      : kind;
  }
  return null;
}

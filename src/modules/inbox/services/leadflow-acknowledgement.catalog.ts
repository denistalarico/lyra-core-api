/**
 * Messages that only confirm, thank or say goodbye (§8A.6). After a
 * conversation ended they are kept and nothing else happens: no reopening, no
 * reply, no notification.
 *
 * Conservative on purpose: the whole message must be made of these words, so
 * anything with a request, a question or a greeting opens the conversation as
 * any other message and the model judges it. "sim", "não", "pode ser" and
 * "tudo bem" stay out: they answer or greet more often than they close.
 */
const CORES = [
  'ok',
  'okay',
  'okey',
  'okk',
  'combinado',
  'fechado',
  'certo',
  'certinho',
  'beleza',
  'blz',
  'perfeito',
  'otimo',
  'show',
  'show de bola',
  'top',
  'joia',
  'legal',
  'massa',
  'maravilha',
  'valeu',
  'vlw',
  'obrigado',
  'obrigada',
  'obg',
  'brigado',
  'brigada',
  'grato',
  'grata',
  'agradeco',
  'entendi',
  'entendido',
  'anotado',
  'ta bom',
  'ta bem',
  'ta certo',
  'ta ok',
  'tudo certo',
  'esta bem',
  'de nada',
  'tchau',
  'ate mais',
  'ate logo',
  'abraco',
  'abracos',
  'thanks',
  'thank you',
  'thx',
  'got it',
  'sounds good',
  'great',
  'perfect',
  'cool',
  '👍',
  '👌',
  '🙏',
  '👏',
  '🤝',
  '✅',
  '😊',
  '🙂',
  '😉',
  '😃',
  '😄',
  '🥰',
  '😍',
  '🤩',
  '❤',
];

/** Words that may go along with a core but never make an acknowledgement. */
const FILLERS = [
  'muito',
  'entao',
  'viu',
  'mesmo',
  'ai',
  'pela atencao',
  'pelo atendimento',
  'pela ajuda',
  'por tudo',
];

const MAX_CHARS = 60;

const alternation = (items: readonly string[]) =>
  [...items].sort((a, b) => b.length - a.length).join('|');

const ONLY_KNOWN_WORDS = new RegExp(
  `^(?:(?:${alternation([...CORES, ...FILLERS])})(?: |$))+$`,
  'u',
);
const HAS_CORE = new RegExp(`(?:^| )(?:${alternation(CORES)})(?: |$)`, 'u');

function normalize(value: string): string {
  return (
    value
      .normalize('NFD')
      // Accents, emoji variation selectors, joiners and skin tones.
      .replace(/[̀-ͯ️‍]|\p{Emoji_Modifier}/gu, '')
      .toLocaleLowerCase('pt-BR')
      .replace(/[.!…,;:()\p{Pd}]+/gu, ' ')
      // Each emoji is a word of its own.
      .replace(/(\p{Extended_Pictographic})/gu, ' $1 ')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

export function isLeadFlowAcknowledgement(
  value: string | null | undefined,
): boolean {
  if (!value || value.trim().length > MAX_CHARS || /[?？]/u.test(value))
    return false;
  const text = normalize(value);
  return ONLY_KNOWN_WORDS.test(text) && HAS_CORE.test(text);
}

/**
 * The one WhatsApp template of the "Primeiro contato" automation.
 *
 * Name, language and wording are fixed by the platform: each company creates the
 * same template in its own WhatsApp account, following the tutorial on the
 * automation screen (`firstContactTemplate.ts` in the agency web repeats these
 * values for the copy buttons — change both together).
 */
export const FIRST_CONTACT_RECIPE_KEY = 'lead_first_contact';

export const FIRST_CONTACT_TEMPLATE_NAME = 'lyra_primeiro_contato_formulario';
export const FIRST_CONTACT_TEMPLATE_LANGUAGE = 'pt_BR';
export const FIRST_CONTACT_TEMPLATE_BODY =
  'Olá, *{{1}}*! Aqui é *{{2}}*. Recebemos o seu pedido de contato pelo nosso formulário. Podemos continuar o atendimento por aqui?';
export const FIRST_CONTACT_TEMPLATE_FOOTER =
  'Enviado porque você preencheu nosso formulário.';
export const FIRST_CONTACT_TEMPLATE_BUTTONS = [
  'Sim, pode continuar',
  'Não quero receber',
] as const;

/** A lead without a name is greeted "Olá, tudo bem!". */
const NO_NAME_GREETING = 'tudo bem';

/** Body parameters `{{1}}`, `{{2}}`. One line each: Meta refuses line breaks. */
export function firstContactParameters(
  contactName: string | null | undefined,
  companyName: string,
): [string, string] {
  const firstName = contactName?.trim().split(/\s+/)[0];
  return [
    (firstName || NO_NAME_GREETING).slice(0, 60),
    companyName.trim().replace(/\s+/g, ' ').slice(0, 120),
  ];
}

/** The sentence the lead reads, without WhatsApp's bold markers. */
export function renderFirstContact(parameters: [string, string]): string {
  return FIRST_CONTACT_TEMPLATE_BODY.replace(/\*/g, '')
    .replace('{{1}}', () => parameters[0])
    .replace('{{2}}', () => parameters[1]);
}

/**
 * Digits of a WhatsApp number, or null when it cannot be one. A Brazilian
 * number typed without the country code (10–11 digits) gets 55 — the same rule
 * as the card's quick-contact link.
 */
export function firstContactPhone(
  phone: string | null | undefined,
): string | null {
  if (!phone) return null;
  let digits = phone.replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.length < 10 || digits.length > 15) return null;
  if (digits.length <= 11 && !phone.trim().startsWith('+'))
    digits = `55${digits}`;
  return digits;
}

/**
 * The spellings one Brazilian mobile may have: WhatsApp's `wa_id` often drops
 * the ninth digit the lead typed, and the other way around.
 */
export function phoneVariants(digits: string): string[] {
  if (!digits.startsWith('55')) return [digits];
  if (digits.length === 13 && digits[4] === '9')
    return [digits, digits.slice(0, 4) + digits.slice(5)];
  if (digits.length === 12 && /[6-9]/.test(digits[4]))
    return [digits, `${digits.slice(0, 4)}9${digits.slice(4)}`];
  return [digits];
}

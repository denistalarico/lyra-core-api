/**
 * CNPJ — the only backend implementation (F0.5-A, FIS-CNPJ).
 *
 * Since July 2026 new CNPJs are alphanumeric (IN RFB 2.229/2024): 12 characters
 * in [0-9A-Z] followed by 2 numeric check digits. Old numeric CNPJs stay valid
 * and are a subset of the same format. Never normalize a CNPJ with `\D`.
 *
 * Contract and shared fixtures: docs/sprints/fiscal/contracts/cnpj-contract.md
 * and cnpj-fixtures.v1.json (copied next to this file for the API specs).
 */

const CNPJ_SHAPE = /^[0-9A-Z]{12}\d{2}$/;
const SEPARATORS = /[\s./-]/g;
const FIRST_WEIGHTS = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
const SECOND_WEIGHTS = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];

/**
 * Canonical form (14 uppercase characters, no punctuation) when the value has
 * the CNPJ shape; null otherwise. Accepts dots, slash, hyphen and spaces as
 * separators and lowercase letters. Does not check the digits.
 */
export function normalizeCnpj(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const compact = value.trim().toUpperCase().replace(SEPARATORS, '');
  return CNPJ_SHAPE.test(compact) ? compact : null;
}

function checkDigit(base: string, weights: number[]): number {
  // Receita: each character weighs its ASCII code minus 48 ('0' = 0, 'A' = 17).
  const sum = [...base].reduce(
    (total, char, index) => total + (char.charCodeAt(0) - 48) * weights[index],
    0,
  );
  const remainder = sum % 11;
  return remainder < 2 ? 0 : 11 - remainder;
}

/** Valid shape and check digits; rejects one character repeated 14 times. */
export function isValidCnpj(value: unknown): boolean {
  const cnpj = normalizeCnpj(value);
  if (!cnpj || /^(.)\1{13}$/.test(cnpj)) return false;
  const base = cnpj.slice(0, 12);
  const first = checkDigit(base, FIRST_WEIGHTS);
  const second = checkDigit(`${base}${first}`, SECOND_WEIGHTS);
  return cnpj.slice(12) === `${first}${second}`;
}

/** Canonical form of a valid CNPJ; null for anything else. */
export function parseCnpj(value: unknown): string | null {
  return isValidCnpj(value) ? normalizeCnpj(value) : null;
}

/** Same CNPJ under the canonical form. Two invalid values are never equal. */
export function sameCnpj(a: unknown, b: unknown): boolean {
  const left = parseCnpj(a);
  return left !== null && left === parseCnpj(b);
}

/** `AA.AAA.AAA/AAAA-DD`, for display; null when the shape is wrong. */
export function formatCnpj(value: unknown): string | null {
  const c = normalizeCnpj(value);
  return c
    ? `${c.slice(0, 2)}.${c.slice(2, 5)}.${c.slice(5, 8)}/${c.slice(8, 12)}-${c.slice(12)}`
    : null;
}

/** Partial mask for public pages (first 2 and last 6 characters kept); null when the shape is wrong. */
export function maskCnpj(value: unknown): string | null {
  const c = normalizeCnpj(value);
  return c ? `${c.slice(0, 2)}.***.***/${c.slice(8, 12)}-${c.slice(12)}` : null;
}

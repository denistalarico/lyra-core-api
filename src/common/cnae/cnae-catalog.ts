import { BadRequestException } from '@nestjs/common';
import catalog from './cnae-subclasses-2.3.json';

export const MAX_SECONDARY_CNAES = 99;
const MAX_SELECTED_CNAES = MAX_SECONDARY_CNAES + 1;
const SEARCH_LIMIT = 20;

function normalizeText(value: string) {
  return value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function codeDigits(value: string) {
  return value.trim().replace(/[./\s-]/g, '');
}

export function normalizeCnae(value: unknown) {
  const code = typeof value === 'string' ? codeDigits(value) : '';
  return /^\d{7}$/.test(code) ? code : null;
}

const subclasses = catalog.subclasses.map((entry) => ({
  entry,
  searchText: normalizeText(entry.description),
}));
const byCode = new Map(catalog.subclasses.map((entry) => [entry.code, entry]));

export function requireOfficialCnae(value: string) {
  const code = normalizeCnae(value);
  if (!code || !byCode.has(code))
    throw new BadRequestException(
      'Selecione um código CNAE do catálogo oficial.',
    );
  return code;
}

function queryString(value: unknown, maxLength: number) {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.length > maxLength)
    throw new BadRequestException('Parâmetros de consulta de CNAE inválidos.');
  return value;
}

function codeList(value: unknown) {
  return queryString(value, MAX_SELECTED_CNAES * 8)
    .split(',', MAX_SELECTED_CNAES)
    .filter((code) => /^\d{7}$/.test(code));
}

export function queryCnaeCatalog(
  q?: unknown,
  codes?: unknown,
  exclude?: unknown,
) {
  const query = queryString(q, 160).trim();
  const excluded = new Set(codeList(exclude));
  if (!query) {
    return [...new Set(codeList(codes))].flatMap((code) => {
      const entry = byCode.get(code);
      return entry ? [entry] : [];
    });
  }

  const digits = codeDigits(query);
  if (/^\d+$/.test(digits)) {
    const exact = byCode.get(digits);
    if (exact) return excluded.has(digits) ? [] : [exact];

    return subclasses
      .filter(
        ({ entry }) =>
          !excluded.has(entry.code) && entry.code.startsWith(digits),
      )
      .slice(0, SEARCH_LIMIT)
      .map(({ entry }) => entry);
  }

  const searchText = normalizeText(query);
  if (!searchText) return [];
  return subclasses
    .filter(
      ({ entry, searchText: description }) =>
        !excluded.has(entry.code) && description.includes(searchText),
    )
    .slice(0, SEARCH_LIMIT)
    .map(({ entry }) => entry);
}

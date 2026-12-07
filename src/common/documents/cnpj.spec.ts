import { existsSync, readFileSync } from 'fs';
import { join, resolve } from 'path';
import {
  formatCnpj,
  isValidCnpj,
  maskCnpj,
  normalizeCnpj,
  parseCnpj,
  sameCnpj,
} from './cnpj';

type Fixtures = {
  version: number;
  valid: Array<{
    input: string;
    normalized: string;
    formatted: string;
    masked: string;
  }>;
  invalid: Array<{
    input: string;
    reason: 'check_digits' | 'repeated' | 'shape';
  }>;
};

const API_COPY = join(__dirname, 'cnpj.fixtures.v1.json');
const fixtures = JSON.parse(readFileSync(API_COPY, 'utf8')) as Fixtures;

describe('CNPJ (F0.5-A, FIS-CNPJ) — shared fixtures v1', () => {
  it.each(fixtures.valid)('accepts $input', (row) => {
    expect(normalizeCnpj(row.input)).toBe(row.normalized);
    expect(isValidCnpj(row.input)).toBe(true);
    expect(parseCnpj(row.input)).toBe(row.normalized);
    expect(formatCnpj(row.input)).toBe(row.formatted);
    expect(maskCnpj(row.input)).toBe(row.masked);
  });

  it.each(fixtures.invalid)('rejects "$input" ($reason)', (row) => {
    expect(isValidCnpj(row.input)).toBe(false);
    expect(parseCnpj(row.input)).toBeNull();
    if (row.reason === 'shape') expect(normalizeCnpj(row.input)).toBeNull();
    else expect(normalizeCnpj(row.input)).not.toBeNull();
  });

  it('compares under the canonical form and never matches invalid values', () => {
    expect(sameCnpj('12.abc.345/01de-35', '12ABC34501DE35')).toBe(true);
    expect(sameCnpj('11.222.333/0001-81', '11222333000181')).toBe(true);
    expect(sameCnpj('11222333000181', '12ABC34501DE35')).toBe(false);
    expect(sameCnpj('12ABC34501DE36', '12ABC34501DE36')).toBe(false);
    expect(sameCnpj(null, null)).toBe(false);
  });

  it('ignores non-string input instead of coercing it', () => {
    expect(normalizeCnpj(11222333000181)).toBeNull();
    expect(isValidCnpj(undefined)).toBe(false);
  });

  it('keeps the API copy identical to the canonical file in docs (when the monorepo is present)', () => {
    const canonical = resolve(
      __dirname,
      '../../../../../docs/sprints/fiscal/contracts/cnpj-fixtures.v1.json',
    );
    if (!existsSync(canonical)) return;
    expect(readFileSync(API_COPY, 'utf8')).toBe(
      readFileSync(canonical, 'utf8'),
    );
  });
});

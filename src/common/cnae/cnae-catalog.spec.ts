import { queryCnaeCatalog } from './cnae-catalog';
import catalog from './cnae-subclasses-2.3.json';

describe('catálogo oficial de CNAE', () => {
  it('contém as 1.332 subclasses da versão 2.3 com códigos únicos', () => {
    expect(catalog.version).toBe('2.3');
    expect(catalog.subclasses).toHaveLength(1332);
    expect(new Set(catalog.subclasses.map(({ code }) => code)).size).toBe(1332);
    expect(
      catalog.subclasses.every(
        ({ code, description }) =>
          /^\d{7}$/.test(code) && description.trim().length > 0,
      ),
    ).toBe(true);
  });

  it.each(['0111-3/01', '0111301', '01.11-3/01'])(
    'pesquisa o código exato %s',
    (query) => {
      expect(queryCnaeCatalog(query)).toEqual([
        { code: '0111301', description: 'Cultivo de arroz' },
      ]);
    },
  );

  it('pesquisa a descrição completa ou parcial, com ou sem acentuação', () => {
    const result = queryCnaeCatalog('cana-de-açúcar');
    expect(result).toEqual(queryCnaeCatalog('CANA DE ACUCAR'));
    expect(result).toContainEqual({
      code: '0113000',
      description: 'Cultivo de cana-de-açúcar',
    });
    expect(queryCnaeCatalog('Cultivo de cana-de-açúcar')).toEqual([
      { code: '0113000', description: 'Cultivo de cana-de-açúcar' },
    ]);
  });

  it('limita resultados e permite excluir códigos já selecionados', () => {
    const results = queryCnaeCatalog('comércio');
    expect(results).toHaveLength(20);
    expect(
      queryCnaeCatalog('comércio', undefined, results[0].code),
    ).toHaveLength(20);
    expect(
      queryCnaeCatalog('comércio', undefined, results[0].code),
    ).not.toContainEqual(results[0]);
    expect(queryCnaeCatalog('0111301', undefined, '0111301')).toEqual([]);
    expect(queryCnaeCatalog('lyra inexistente')).toEqual([]);
  });

  it('carrega até 100 descrições exatas e omite códigos históricos desconhecidos', () => {
    const codes = catalog.subclasses.slice(0, 100).map(({ code }) => code);
    expect(queryCnaeCatalog(undefined, codes.join(','))).toEqual(
      catalog.subclasses.slice(0, 100),
    );
    expect(queryCnaeCatalog(undefined, '0000000,0111301,0111301')).toEqual([
      { code: '0111301', description: 'Cultivo de arroz' },
    ]);
  });
});

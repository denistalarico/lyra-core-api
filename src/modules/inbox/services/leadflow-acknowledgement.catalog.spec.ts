import { isLeadFlowAcknowledgement } from './leadflow-acknowledgement.catalog';

describe('isLeadFlowAcknowledgement (§8A.6)', () => {
  it.each([
    'ok',
    'Ok!!',
    'ok ok',
    'Combinado.',
    'Muito obrigada!',
    'Obrigado pela atenção',
    'Tá bom então, valeu',
    'blz',
    'Perfeito 👏👏',
    '👍',
    '👍🏿',
    '❤️',
    'show de bola',
    'thanks',
  ])('accepts %j', (value) => {
    expect(isLeadFlowAcknowledgement(value)).toBe(true);
  });

  it.each([
    '',
    'ok?',
    'sim',
    'não',
    'pode ser',
    'tudo bem',
    'oi',
    'bom dia',
    'muito',
    '👎',
    'ok, mas quero trocar',
    'obrigado, quanto custa',
    'não, obrigado',
    'quero outro',
    'okapa',
    `${'ok '.repeat(30)}`,
  ])('rejects %j', (value) => {
    expect(isLeadFlowAcknowledgement(value)).toBe(false);
  });
});

import {
  loopFingerprint,
  matchAutoAttendant,
  matchFirstInbound,
} from './inbound-solicitation.catalog';

const match = (
  content: string,
  channelType = 'whatsapp',
  senderId = '5511999999999',
) => matchFirstInbound({ channelType, senderId, content });

describe('inbound solicitation catalog (§8B.3, strong rules)', () => {
  it.each([
    [
      'Oferta imperdível! Responda SAIR para não receber.',
      'marketing',
      'unsubscribe_footer',
    ],
    [
      'Black Friday. Para não receber mais ofertas, clique no link.',
      'marketing',
      'unsubscribe_footer',
    ],
    ['Acesse o link para se descadastrar', 'marketing', 'unsubscribe_footer'],
    [
      'Big sale today! Reply STOP to unsubscribe',
      'marketing',
      'unsubscribe_footer',
    ],
    ['Seu código de verificação é 482913', 'automated', 'one_time_code'],
    ['482913 é o seu código do Instagram.', 'automated', 'one_time_code'],
    ['Código 4821. Não compartilhe com ninguém.', 'automated', 'one_time_code'],
    [
      'Olá! Esta é uma mensagem automática, por favor não responda.',
      'automated',
      'automatic_message',
    ],
    [
      'Sua fatura está disponível: https://cobranca.example/f/1',
      'automated',
      'automatic_notice',
    ],
    ['Digite 1 para vendas ou 2 para suporte', 'automated', 'auto_attendant'],
    [
      'Este é um atendimento automático. Como podemos ajudar?',
      'automated',
      'auto_attendant',
    ],
  ])('flags %j as %s (%s)', (content, kind, signal) => {
    expect(match(content)).toEqual({ kind, signal });
  });

  it.each(['CLARO', '27182', 'Loja-X'])(
    'flags the SMS sender %s as a machine',
    (sender) => {
      expect(match('Aproveite', 'sms', sender)).toEqual({
        kind: 'automated',
        signal: 'bulk_sender_id',
      });
    },
  );

  it.each([
    'Quero a promoção do anúncio',
    // Pre-filled by a site or wa.me button: many leads send it word for word.
    'Olá! Vi o site de vocês e gostaria de receber um orçamento com as condições de pagamento, os prazos de entrega e as opções disponíveis.',
    'Olá! Tenho interesse e queria mais informações, por favor.',
    'Gostaria de apresentar nossos serviços de tráfego pago',
    'Quero parar de receber mensagens',
    'Como faço para descadastrar meu cartão?',
    'Vocês pedem para responder SAIR?',
    'Não recebi o código de verificação, pedido 48291',
    'Qual é o seu código de acesso, é 4821?',
    'Meu pedido 4821 saiu para entrega?',
    'Sua entrega foi enviada ontem?',
    'Recebi uma mensagem automática de vocês, o que faço?',
    'Segue o link do produto que vi: https://loja.example/p/1',
    'Meu boleto vence amanhã, podem reenviar?',
    'Quero falar com o atendimento',
    'oi',
  ])('leaves a lead alone: %j', (content) => {
    expect(match(content)).toBeNull();
    expect(match(content, 'sms', '+5511999999999')).toBeNull();
  });

  it('only auto attendant markers apply to a thread already under way', () => {
    expect(matchAutoAttendant('Responda SAIR para não receber')).toBeNull();
    expect(matchAutoAttendant('Escolha uma das opções abaixo')).not.toBeNull();
  });

  it('fingerprints only texts long enough to mean a loop', () => {
    expect(loopFingerprint('oi oi')).toBeNull();
    expect(loopFingerprint('Seu protocolo é 123. Aguarde um momento.')).toBe(
      loopFingerprint('Seu protocolo é 987, aguarde um momento!'),
    );
  });
});

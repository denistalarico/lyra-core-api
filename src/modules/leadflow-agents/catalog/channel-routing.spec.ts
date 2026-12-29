import {
  channelActivationRule,
  findChannelConflict,
  pickByActivation,
  type ChannelRoutingMember,
} from './channel-routing';

const rule = (trigger: string, extra: Record<string, unknown> = {}) => ({
  trigger,
  ...extra,
});
const member = (
  name: string,
  value: Record<string, unknown>,
  commentRule: Record<string, unknown> | null = null,
): ChannelRoutingMember => ({ name, rule: value, commentRule });

describe('channel routing (L3/D10)', () => {
  const every = { name: 'todas', rule: rule('every_eligible') };
  const keyword = {
    name: 'palavra',
    rule: rule('keywords', { keywords: ['orçamento'] }),
  };
  const ad = { name: 'anuncio', rule: rule('ad_referral') };
  const pick = (
    candidates: Array<{ name: string; rule: Record<string, unknown> }>,
    signal: Parameters<typeof pickByActivation>[2],
  ) => pickByActivation(candidates, (item) => item.rule, signal).name;

  it('takes the ad first, then the keyword, then any conversation', () => {
    const all = [every, keyword, ad];
    expect(
      pick(all, { messageText: 'quero ORCAMENTO', referralTrusted: true }),
    ).toBe('anuncio');
    expect(pick(all, { messageText: 'quero ORCAMENTO' })).toBe('palavra');
    expect(pick(all, { messageText: 'oi' })).toBe('todas');
    expect(pick([keyword, ad], { messageText: 'oi' })).toBe('palavra');
  });

  it('prefers the longer keyword and the narrower ad filter', () => {
    const phrase = {
      name: 'frase',
      rule: rule('keywords', {
        keywords: ['orçamento de lente'],
        keywordMode: 'phrase_contains',
      }),
    };
    expect(
      pick([keyword, phrase], { messageText: 'orçamento de lente, por favor' }),
    ).toBe('frase');
    const oneAd = {
      name: 'um anuncio',
      rule: rule('ad_referral', { adFilters: { adId: ['123'] } }),
    };
    expect(
      pick([ad, oneAd], { referralTrusted: true, referral: { adId: '123' } }),
    ).toBe('um anuncio');
    expect(
      pick([ad, oneAd], { referralTrusted: true, referral: { adId: '9' } }),
    ).toBe('anuncio');
  });

  it("reads the channel's own rule before the agent default", () => {
    const policy = {
      activationPolicy: rule('manual'),
      channelActivationPolicies: { c1: rule('every_eligible') },
    };
    expect(channelActivationRule(policy, 'c1').trigger).toBe('every_eligible');
    expect(channelActivationRule(policy, 'c2').trigger).toBe('manual');
    expect(channelActivationRule({}, 'c2').trigger).toBe('manual');
  });

  const whatsapp = { name: 'Loja', type: 'whatsapp' };
  const comments = { trigger: 'keywords', keywords: ['quero'] };

  it('never refuses a channel with a single agent', () => {
    expect(
      findChannelConflict(whatsapp, [member('A', rule('manual'))]),
    ).toBeNull();
  });

  it.each([
    ['manual', member('B', rule('manual')), 'ativação manual'],
    [
      'keywords without any keyword',
      member('B', rule('keywords', { keywords: [] })),
      'sem palavra-chave',
    ],
    [
      'a second every_eligible',
      member('B', rule('every_eligible')),
      'toda conversa elegível',
    ],
  ])('refuses %s on a shared channel', (_label, second, message) => {
    expect(
      findChannelConflict(whatsapp, [
        member('A', rule('every_eligible')),
        second,
      ]),
    ).toContain(message);
  });

  it('refuses a repeated keyword, ignoring case and accents', () => {
    expect(
      findChannelConflict(whatsapp, [
        member('A', rule('keywords', { keywords: ['Orçamento'] })),
        member('B', rule('keywords', { keywords: ['exame', 'ORCAMENTO '] })),
      ]),
    ).toContain('mesma palavra-chave «orcamento»');
  });

  it('refuses the same ad, but not a narrower one', () => {
    const any = member('A', rule('ad_referral'));
    const one = (name: string, id: string) =>
      member(name, rule('ad_referral', { adFilters: { adId: [id] } }));
    expect(
      findChannelConflict(whatsapp, [any, member('B', rule('ad_referral'))]),
    ).toContain('mesmo anúncio');
    expect(
      findChannelConflict(whatsapp, [one('A', '1'), one('B', '1')]),
    ).toContain('mesmo anúncio');
    expect(findChannelConflict(whatsapp, [any, one('B', '1')])).toBeNull();
    expect(
      findChannelConflict(whatsapp, [one('A', '1'), one('B', '2')]),
    ).toBeNull();
  });

  it('allows one comment agent per Meta channel', () => {
    const members = [
      member('A', rule('every_eligible'), comments),
      member('B', rule('keywords', { keywords: ['exame'] }), comments),
    ];
    expect(
      findChannelConflict({ name: 'Insta', type: 'instagram' }, members),
    ).toContain('respondem comentários');
    expect(findChannelConflict(whatsapp, members)).toBeNull();
  });
});

import {
  maskAgencyMentions,
  maskAgencyMetadata,
} from './client-conversation-team-mask';

describe('F6 — agency team mask (D15)', () => {
  const names = ['Ana', 'Ana Souza', 'ana@agencia.com', 'João (Mídia)', ''];

  it.each([
    ['Oi @Ana Souza, tudo bem?', 'Oi @Equipe, tudo bem?'],
    ['(@ana) e @JOÃO (MÍDIA).', '(@Equipe) e @Equipe.'],
    ['Fala com @ana@agencia.com', 'Fala com @Equipe'],
    // Somebody else's name, and an address that only looks like a mention.
    ['@Anabela mandou para x@ana', '@Anabela mandou para x@ana'],
  ])('rewrites %s', (input, expected) => {
    expect(maskAgencyMentions(input, names)).toBe(expected);
  });

  it('leaves the text alone when there is nobody to hide', () => {
    expect(maskAgencyMentions('@Ana', [''])).toBe('@Ana');
  });

  it('renames agency seat keys one by one, without touching the client ones', () => {
    const stored = {
      reactionUsers: { a1: '👍', a2: '👍', c1: '🎉' },
      pinnedBySeatId: 'c1',
    };
    expect(maskAgencyMetadata(stored, new Set(['a1', 'a2']), null)).toEqual({
      reactionUsers: {
        'agency-team-1': '👍',
        'agency-team-2': '👍',
        c1: '🎉',
      },
      pinnedBySeatId: 'c1',
    });
    // The stored row is never changed.
    expect(stored.reactionUsers).toHaveProperty('a1');
  });
});

import {
  REPLY_EXCERPT_LENGTH,
  replyQuote,
  setPinned,
  toggleReaction,
} from './client-conversation-message-actions';

describe('client conversation message actions', () => {
  it('adds, replaces and removes one reaction per seat', () => {
    const first = toggleReaction(null, 'seat-a', '👍');
    expect(first).toEqual({
      reactionUsers: { 'seat-a': '👍' },
      reactions: { '👍': 1 },
    });

    const second = toggleReaction(first, 'seat-b', '👍');
    expect(second?.reactions).toEqual({ '👍': 2 });

    const replaced = toggleReaction(second, 'seat-a', '🎉');
    expect(replaced?.reactions).toEqual({ '👍': 1, '🎉': 1 });

    const removed = toggleReaction(
      toggleReaction(replaced, 'seat-a', '🎉'),
      'seat-b',
      '👍',
    );
    expect(removed).toBeNull();
  });

  it('keeps unrelated metadata (cards, mentions) intact', () => {
    const next = toggleReaction({ assistantMention: 'orion' }, 'seat-a', '❤️');
    expect(next?.assistantMention).toBe('orion');
    expect(toggleReaction(next, 'seat-a', '❤️')).toEqual({
      assistantMention: 'orion',
    });
  });

  it('ignores a forged non-string reaction entry', () => {
    const next = toggleReaction(
      { reactionUsers: { 'seat-x': 42 } as never },
      'seat-a',
      '👍',
    );
    expect(next?.reactionUsers).toEqual({ 'seat-a': '👍' });
    expect(next?.reactions).toEqual({ '👍': 1 });
  });

  it('pins and unpins', () => {
    const now = new Date('2026-12-03T12:00:00.000Z');
    const pinned = setPinned(null, true, 'seat-a', now);
    expect(pinned).toEqual({
      pinned: true,
      pinnedAt: now.toISOString(),
      pinnedBySeatId: 'seat-a',
    });
    expect(setPinned(pinned, false, 'seat-a', now)).toBeNull();
  });

  it('quotes an excerpt of the target', () => {
    const long = 'a'.repeat(REPLY_EXCERPT_LENGTH + 50);
    const quote = replyQuote(
      { id: 'm1', body: long, hasAttachments: false },
      'Ana',
    );
    expect(quote.body).toHaveLength(REPLY_EXCERPT_LENGTH);
    expect(quote.senderDisplayName).toBe('Ana');
    expect(
      replyQuote({ id: 'm2', body: '', hasAttachments: true }, null).body,
    ).toBe('Anexo');
  });
});

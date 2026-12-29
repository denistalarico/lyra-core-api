/**
 * L3/D10: several agents on one Inbox channel.
 *
 * The rules are the ones each agent already has for a channel. This module says
 * which agent takes a message (ad → keyword → every eligible conversation) and
 * which combinations of rules may not live together on one channel. It is pure:
 * the reconciler, the activation policy and the save paths all read from here.
 */

export type ActivationSignal = {
  messageText?: string;
  referralTrusted?: boolean;
  referral?: Record<string, unknown>;
};

export type ActivationMatch = {
  trigger: string;
  matched: boolean;
  reason:
    | 'manual_required'
    | 'eligible_channel'
    | 'keyword_match'
    | 'keyword_missing'
    | 'trusted_ad_referral'
    | 'ad_referral_missing_or_untrusted';
  /** ad_referral 3, keywords 2, every_eligible 1, no match 0. */
  priority: number;
  /** Tie inside a priority: the longer keyword, the narrower ad filter. */
  weight: number;
};

export type ChannelRoutingMember = {
  name: string;
  rule: Record<string, unknown>;
  commentRule: Record<string, unknown> | null;
};

const AD_KEYS = ['accountId', 'campaignId', 'adId'] as const;
const COMMENT_CHANNEL_TYPES = ['instagram', 'facebook', 'facebook_messenger'];

/** The channel's own rule; without one, the agent's default rule. */
export function channelActivationRule(
  channelPolicy: unknown,
  channelId: string,
): Record<string, unknown> {
  const policy = asRecord(channelPolicy);
  return (
    asRecord(asRecord(policy?.channelActivationPolicies)?.[channelId]) ??
    asRecord(policy?.activationPolicy) ?? { trigger: 'manual' }
  );
}

export function commentActivationRule(
  channelPolicy: unknown,
): Record<string, unknown> | null {
  return asRecord(asRecord(channelPolicy)?.commentActivationPolicy);
}

export function answersComments(rule: Record<string, unknown> | null): boolean {
  return rule?.trigger === 'keywords' || rule?.trigger === 'ad_referral';
}

export function matchActivationRule(
  rule: Record<string, unknown>,
  signal: ActivationSignal,
): ActivationMatch {
  const trigger = typeof rule.trigger === 'string' ? rule.trigger : 'manual';
  if (trigger === 'every_eligible') {
    return {
      trigger,
      matched: true,
      reason: 'eligible_channel',
      priority: 1,
      weight: 0,
    };
  }
  if (trigger === 'keywords') {
    const length = matchedKeywordLength(rule, signal.messageText ?? '');
    return {
      trigger,
      matched: length > 0,
      reason: length > 0 ? 'keyword_match' : 'keyword_missing',
      priority: length > 0 ? 2 : 0,
      weight: length,
    };
  }
  if (trigger === 'ad_referral') {
    const matched = Boolean(
      signal.referralTrusted &&
      matchesReferralFilters(rule, signal.referral ?? {}),
    );
    return {
      trigger,
      matched,
      reason: matched
        ? 'trusted_ad_referral'
        : 'ad_referral_missing_or_untrusted',
      priority: matched ? 3 : 0,
      weight: matched ? adSpecificity(rule) : 0,
    };
  }
  return {
    trigger,
    matched: false,
    reason: 'manual_required',
    priority: 0,
    weight: 0,
  };
}

/**
 * The agent that takes this message. Candidates arrive in preference order (the
 * channel's primary agent first), which settles a full tie and also names the
 * agent reported when no rule matches.
 */
export function pickByActivation<T>(
  candidates: T[],
  ruleOf: (candidate: T) => Record<string, unknown>,
  signal: ActivationSignal,
): T {
  return candidates
    .map((candidate) => ({
      candidate,
      match: matchActivationRule(ruleOf(candidate), signal),
    }))
    .reduce((best, next) =>
      next.match.priority > best.match.priority ||
      (next.match.priority === best.match.priority &&
        next.match.weight > best.match.weight)
        ? next
        : best,
    ).candidate;
}

/**
 * Why these agents cannot share the channel, or null. A single agent is never
 * refused: a channel with one agent keeps every rule it could have before.
 */
export function findChannelConflict(
  channel: { name: string; type: string },
  members: ChannelRoutingMember[],
): string | null {
  if (members.length < 2) return null;
  const where = `No canal «${channel.name}»`;

  const manual = members.find((member) => !canTakeByRule(member.rule));
  if (manual) {
    return `${where}, o agente «${manual.name}» está em ativação manual ou sem palavra-chave. Com mais de um agente no canal, cada um precisa de palavra-chave, anúncio ou toda conversa elegível.`;
  }

  for (let i = 0; i < members.length; i += 1) {
    for (let j = i + 1; j < members.length; j += 1) {
      const a = members[i];
      const b = members[j];
      const pair = `«${a.name}» e «${b.name}»`;
      if (
        a.rule.trigger === 'every_eligible' &&
        b.rule.trigger === a.rule.trigger
      ) {
        return `${where}, ${pair} assumem toda conversa elegível. Só um agente pode.`;
      }
      if (a.rule.trigger === 'keywords' && b.rule.trigger === 'keywords') {
        const taken = new Set(keywordsOf(a.rule));
        const repeated = keywordsOf(b.rule).find((item) => taken.has(item));
        if (repeated) {
          return `${where}, ${pair} usam a mesma palavra-chave «${repeated}».`;
        }
      }
      if (
        a.rule.trigger === 'ad_referral' &&
        b.rule.trigger === 'ad_referral' &&
        sameAds(a.rule, b.rule)
      ) {
        return `${where}, ${pair} respondem ao mesmo anúncio.`;
      }
      if (
        COMMENT_CHANNEL_TYPES.includes(channel.type) &&
        answersComments(a.commentRule) &&
        answersComments(b.commentRule)
      ) {
        return `${where}, ${pair} respondem comentários. Só um agente por canal pode.`;
      }
    }
  }
  return null;
}

export function normalize(value: string) {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('pt-BR')
    .trim()
    .replace(/\s+/g, ' ');
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function keywordsOf(rule: Record<string, unknown>): string[] {
  return strings(rule.keywords).map(normalize).filter(Boolean);
}

/** Whole-word (default) or phrase match of the policy keywords; no regex. */
function matchedKeywordLength(
  rule: Record<string, unknown>,
  value: string,
): number {
  const text = normalize(value);
  const words = text.split(/[^\p{L}\p{N}_]+/u).filter(Boolean);
  const phrase = rule.keywordMode === 'phrase_contains';
  return keywordsOf(rule)
    .filter((target) =>
      phrase ? text.includes(target) : words.includes(target),
    )
    .reduce((longest, target) => Math.max(longest, target.length), 0);
}

function matchesReferralFilters(
  rule: Record<string, unknown>,
  referral: Record<string, unknown>,
) {
  const filters = asRecord(rule.adFilters) ?? {};
  return AD_KEYS.every((key) => {
    const allowed = strings(filters[key]);
    const value = referral[key];
    return (
      allowed.length === 0 ||
      (typeof value === 'string' && allowed.includes(value))
    );
  });
}

/** adId 3, campaignId 2, accountId 1, any ad 0. */
function adSpecificity(rule: Record<string, unknown>): number {
  const filters = asRecord(rule.adFilters) ?? {};
  for (let index = AD_KEYS.length - 1; index >= 0; index -= 1) {
    if (strings(filters[AD_KEYS[index]]).length) return index + 1;
  }
  return 0;
}

function sameAds(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): boolean {
  const level = adSpecificity(a);
  // A narrower filter wins over a wider one, so they do not collide.
  if (level !== adSpecificity(b)) return false;
  if (level === 0) return true;
  const key = AD_KEYS[level - 1];
  const taken = new Set(strings(asRecord(a.adFilters)?.[key]));
  return strings(asRecord(b.adFilters)?.[key]).some((item) => taken.has(item));
}

function canTakeByRule(rule: Record<string, unknown>): boolean {
  if (rule.trigger === 'keywords') return keywordsOf(rule).length > 0;
  return rule.trigger === 'every_eligible' || rule.trigger === 'ad_referral';
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

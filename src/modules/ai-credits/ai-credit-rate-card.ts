import { AI_FEATURES, type AiFeature } from '../ai-costs/ai-features';

/**
 * AI-ECO-E3.1 — what one delivered provider call costs in credits. A commercial
 * table, apart from the providers' USD catalog (`ai-price-catalog.ts`).
 *
 * Changing a rate = appending a version with a later `effectiveFrom`. Never
 * edit a published version: reservations carry its name and its rate.
 *
 * NO COMMERCIAL PRICE EXISTS YET: the list is empty, so nothing is debited.
 */
export const AI_CREDIT_UNITS = [
  'input_tokens',
  'output_tokens',
  'audio_seconds',
  'images',
] as const;

export type AiCreditUnit = (typeof AI_CREDIT_UNITS)[number];
export type AiCreditUnits = Partial<Record<AiCreditUnit, number>>;

export type AiCreditRate = {
  /** Charged per delivered call. */
  fixed?: number;
  /** Plus `credits` for every `size` of `unit`, rounded up. */
  per?: ReadonlyArray<{ unit: AiCreditUnit; credits: number; size: number }>;
};

export type AiCreditRateCard = {
  readonly version: string;
  readonly effectiveFrom: string;
  readonly rates: Partial<Record<AiFeature, AiCreditRate>>;
};

export const AI_CREDIT_RATE_CARDS: readonly AiCreditRateCard[] = [];

/** Injection token, so that tests can bring fictitious rates. */
export const AI_CREDIT_RATE_CARDS_TOKEN = Symbol('AI_CREDIT_RATE_CARDS');

/**
 * No debit while consumption cannot be determined safely: video has no ceiling
 * before it runs, and the platform's own operations have no beneficiary.
 */
export function isAiCreditBillable(feature: AiFeature): boolean {
  return (
    feature !== 'social.video_generation' &&
    AI_FEATURES[feature].economic !== 'platform'
  );
}

/** A rate card that cannot be trusted fails the boot. */
export function assertAiCreditRateCards(
  cards: readonly AiCreditRateCard[],
): void {
  const versions = new Set<string>();
  const positive = (value: unknown) =>
    Number.isSafeInteger(value) && (value as number) > 0;
  for (const card of cards) {
    if (!card.version || card.version.length > 60 || versions.has(card.version))
      throw new Error(`AI credit rate card version "${card.version}".`);
    versions.add(card.version);
    if (Number.isNaN(Date.parse(card.effectiveFrom)))
      throw new Error(`AI credit rate card ${card.version}: effectiveFrom.`);
    for (const [feature, rate] of Object.entries(card.rates)) {
      const at = `AI credit rate card ${card.version}, ${feature}`;
      if (!(feature in AI_FEATURES)) throw new Error(`${at}: unknown feature.`);
      if (!isAiCreditBillable(feature as AiFeature))
        throw new Error(`${at}: this feature cannot be debited.`);
      const per = rate.per ?? [];
      if (rate.fixed === undefined && !per.length)
        throw new Error(`${at}: empty rate.`);
      if (rate.fixed !== undefined && !positive(rate.fixed))
        throw new Error(`${at}: fixed must be a positive integer.`);
      for (const part of per) {
        if (!positive(part.credits) || !positive(part.size))
          throw new Error(`${at}: credits and size must be positive integers.`);
        if (!AI_CREDIT_UNITS.includes(part.unit))
          throw new Error(`${at}: unknown unit.`);
        // Image tokens of one attempt are not recoverable afterwards.
        if (
          (feature === 'social.image_generation') !==
          (part.unit === 'images')
        )
          throw new Error(`${at}: images are charged by image, and only them.`);
      }
    }
  }
}

/** The rate in force at `at`: the latest version already effective. */
export function findAiCreditRate(
  cards: readonly AiCreditRateCard[],
  feature: AiFeature,
  at: Date,
): { version: string; rate: AiCreditRate } | null {
  let current: AiCreditRateCard | null = null;
  for (const card of cards) {
    const from = Date.parse(card.effectiveFrom);
    if (from > at.getTime()) continue;
    if (!current || from >= Date.parse(current.effectiveFrom)) current = card;
  }
  const rate = current?.rates[feature];
  return current && rate ? { version: current.version, rate } : null;
}

/** Integer arithmetic. Null when a unit the rate needs is not known. */
export function creditsFor(
  rate: AiCreditRate,
  units: AiCreditUnits,
): bigint | null {
  let total = BigInt(rate.fixed ?? 0);
  for (const part of rate.per ?? []) {
    const quantity = units[part.unit];
    if (quantity === undefined || !Number.isFinite(quantity) || quantity < 0)
      return null;
    const size = BigInt(part.size);
    total +=
      (BigInt(Math.ceil(quantity)) * BigInt(part.credits) + size - 1n) / size;
  }
  return total;
}

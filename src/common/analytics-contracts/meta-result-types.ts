/**
 * AR-13 — the kinds of result a Meta ad set can report, shared by API and web.
 *
 * A campaign, ad set or ad row shows its result with its kind ("12.137
 * ThruPlays", "45 conversas iniciadas"), the way Ads Manager does. The
 * "Resultados" and CPR cards add up only the lead kinds: a ThruPlay and a
 * conversation are not the same thing, and adding them would bury the
 * conversations under the views and push the cost per result to cents.
 *
 * `mixed` marks a campaign whose ad sets report different kinds. Like Ads
 * Manager, it shows no number for it.
 */

export const META_RESULT_TYPES = [
  "messaging_conversations",
  "leads",
  "conversions",
  "link_clicks",
  "landing_page_views",
  "post_engagement",
  "thruplays",
  "impressions",
] as const;

export type MetaResultType = (typeof META_RESULT_TYPES)[number];

/** What a row's result is: one kind, several (`mixed`) or none (null). */
export type ResultType = MetaResultType | "mixed";

/** The kinds the "Resultados" and CPR cards add up: people who became leads. */
export const META_LEAD_RESULT_TYPES: readonly MetaResultType[] = [
  "messaging_conversations",
  "leads",
  "conversions",
];

const LABELS: Record<ResultType, { one: string; other: string }> = {
  messaging_conversations: {
    one: "conversa iniciada",
    other: "conversas iniciadas",
  },
  leads: { one: "lead", other: "leads" },
  conversions: { one: "conversão", other: "conversões" },
  link_clicks: { one: "clique no link", other: "cliques no link" },
  landing_page_views: {
    one: "visualização da página",
    other: "visualizações da página",
  },
  post_engagement: { one: "engajamento", other: "engajamentos" },
  thruplays: { one: "ThruPlay", other: "ThruPlays" },
  impressions: { one: "impressão", other: "impressões" },
  mixed: { one: "vários tipos", other: "vários tipos" },
};

/**
 * The caption under a row's result, singular for exactly one. Null for a row
 * without a kind (other providers, or no result).
 */
export function describeResultType(
  type: string | null | undefined,
  value: string | null | undefined,
): string | null {
  const label = type ? LABELS[type as ResultType] : undefined;
  if (!label) return null;
  return value !== null && value !== undefined && /^0*1(\.0*)?$/.test(value)
    ? label.one
    : label.other;
}

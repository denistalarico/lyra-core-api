/**
 * Every paid AI feature of the platform, once. A provider call is recorded
 * under one of these: it fixes the product, the ledger's source and logical
 * unit, and who the cost is economically about.
 *
 * `economic` is a classification for pricing studies, never an authorization
 * to charge anyone. `beneficiary` = `customer` when the operation serves a
 * client of the agency, `agency` when it is the agency's own.
 */
export type AiEconomicClass =
  | 'agency'
  | 'customer'
  | 'platform'
  | 'undetermined';

export type AiProduct = 'leadflow' | 'social' | 'agency' | 'orion';

type AiFeatureDefinition = {
  product: AiProduct;
  sourceDomain: string;
  logicalType: string;
  economic: 'beneficiary' | Exclude<AiEconomicClass, 'customer'>;
};

const define = (
  product: AiProduct,
  sourceDomain: string,
  logicalType: string,
  economic: AiFeatureDefinition['economic'],
): AiFeatureDefinition => ({ product, sourceDomain, logicalType, economic });

export const AI_FEATURES = {
  'leadflow.agent_decision': define(
    'leadflow',
    'leadflow.inbox',
    'inbox_batch',
    'beneficiary',
  ),
  'leadflow.transcription': define(
    'leadflow',
    'leadflow.inbox',
    'media_asset',
    'beneficiary',
  ),
  'leadflow.document_reading': define(
    'leadflow',
    'leadflow.inbox',
    'media_asset',
    'beneficiary',
  ),
  'leadflow.image_analysis': define(
    'leadflow',
    'leadflow.inbox',
    'media_asset',
    'beneficiary',
  ),
  'leadflow.comment_reply': define(
    'leadflow',
    'leadflow.comments',
    'comment_action',
    'beneficiary',
  ),
  'leadflow.agent_simulation': define(
    'leadflow',
    'leadflow.agents',
    'agent_simulation',
    'agency',
  ),
  'leadflow.flow_test': define(
    'leadflow',
    'leadflow.agents',
    'flow_test_message',
    'platform',
  ),
  'leadflow.attendance_review': define(
    'leadflow',
    'leadflow.agents',
    'attendance_review',
    'undetermined',
  ),
  'leadflow.flow_draft': define(
    'leadflow',
    'leadflow.agents',
    'flow_draft',
    'undetermined',
  ),
  'leadflow.briefing_extraction': define(
    'leadflow',
    'leadflow.briefing',
    'briefing_extraction_job',
    'agency',
  ),
  'social.copy': define(
    'social',
    'social.planner',
    'copy_generation_run',
    'beneficiary',
  ),
  'social.plan_grid': define(
    'social',
    'social.planner',
    'copy_generation_run',
    'beneficiary',
  ),
  'social.campaign_recommendation': define(
    'social',
    'social.campaigns',
    'campaign_recommendation',
    'beneficiary',
  ),
  'social.analytics_insight': define(
    'social',
    'social.analytics',
    'analytics_insight',
    'beneficiary',
  ),
  // Creative Studio: successful operations reach the ledger through its
  // materializer; only attempts the materializer cannot see are recorded live.
  'social.image_generation': define(
    'social',
    'social.creative_studio',
    'image_generation',
    'beneficiary',
  ),
  'social.video_generation': define(
    'social',
    'social.creative_studio',
    'video_generation',
    'beneficiary',
  ),
  'agency.contract_assist': define(
    'agency',
    'agency.contracts',
    'contract_template_ai_assist',
    'agency',
  ),
  'agency.meeting_transcription': define(
    'agency',
    'agency.meetings',
    'meeting_analysis',
    'agency',
  ),
  'agency.meeting_summary': define(
    'agency',
    'agency.meetings',
    'meeting_analysis',
    'agency',
  ),
  'agency.form_email_extraction': define(
    'agency',
    'agency.forms',
    'form_submission',
    'platform',
  ),
  'orion.chat': define('orion', 'orion', 'orion_turn', 'undetermined'),
  'orion.classification': define(
    'orion',
    'orion',
    'orion_turn',
    'undetermined',
  ),
  'orion.analysis': define('orion', 'orion', 'orion_analysis', 'undetermined'),
} as const satisfies Record<string, AiFeatureDefinition>;

export type AiFeature = keyof typeof AI_FEATURES;

export function economicClassOf(
  feature: AiFeature,
  input: { agencyClientId: string | null; clientUnresolved?: boolean },
): AiEconomicClass {
  const rule: AiFeatureDefinition['economic'] = AI_FEATURES[feature].economic;
  if (rule !== 'beneficiary') return rule;
  if (input.agencyClientId) return 'customer';
  return input.clientUnresolved ? 'undetermined' : 'agency';
}

/** Who the consumption happened for, as the ledger tells it apart. */
export type AiConsumptionContext =
  | 'agency_internal'
  | 'agency_for_client'
  | 'client_direct'
  | 'platform'
  | 'undetermined';

/**
 * What each ledger row says about who consumed and who pays, stamped when it is
 * written. TEMPORARY POLICY (AI-ECO-E2 until E3/E4): the agency funds what its
 * clients consume. `potentiallyBillable` is a label for that future pricing: it
 * creates no debt, balance or charge.
 */
export function consumptionOf(input: {
  economicClass: unknown;
  agencyClientId: string | null;
  clientUnresolved: boolean;
  byClient: boolean;
}): {
  consumptionContext: AiConsumptionContext;
  fundedBy: 'agency' | 'platform';
  potentiallyBillable: boolean;
} {
  const platform = input.economicClass === 'platform';
  const consumptionContext = input.byClient
    ? 'client_direct'
    : platform
      ? 'platform'
      : input.agencyClientId
        ? 'agency_for_client'
        : input.clientUnresolved
          ? 'undetermined'
          : 'agency_internal';
  return {
    consumptionContext,
    fundedBy: platform ? 'platform' : 'agency',
    potentiallyBillable:
      !platform && (input.byClient || input.economicClass === 'customer'),
  };
}

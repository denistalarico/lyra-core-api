/**
 * AI-ECO-E1 — which part of the ledger is the agency's cost.
 *
 * The ledger is telemetry: every paid call, one row per attempt. Finance and
 * Profitability must not treat that as expense until an allocation policy says
 * so. Until then they read this view, which is what they showed before E1:
 *
 * - rows written by the domains themselves (Creative Studio materializer and
 *   everything recorded before E1), untouched;
 * - Orion, one row per turn with the measured amount;
 * - contracts and form e-mail extraction, one row per run with no amount
 *   (before E1 their price was unknown);
 * - an image generation whose only trace is an ambiguous attempt.
 *
 * Any other telemetry is left out. It stays whole in `report()`.
 */
const TELEMETRY = `('provider_attempt', 'image_generation_attempt')`;

export const AI_ALLOCATED_ROWS = `(
  SELECT id, tenant_id, workspace_id, agency_client_id, company_context_id,
         source_domain, source_type, source_id, logical_type, logical_id,
         operation_kind, provider, model, outcome, usage_unit, usage_quantity,
         unit_price, pricing_version, cost_status, provider_cost,
         provider_currency, cost_source, unknown_reason, occurred_at,
         content_item_id, project_id, task_id, correlated_at, metadata
    FROM ai_operational_costs
   WHERE source_type NOT IN ${TELEMETRY}
  UNION ALL
  SELECT (array_agg(a.id ORDER BY a.occurred_at, a.id))[1],
         a.tenant_id, a.workspace_id, a.agency_client_id, a.company_context_id,
         a.source_domain, a.unit_type, a.unit_id, a.logical_type, a.logical_id,
         CASE a.unit_type
           WHEN 'orion_turn' THEN CASE a.logical_type
             WHEN 'orion_analysis' THEN 'analysis' ELSE 'chat_completion' END
           WHEN 'template_ai_assist_run' THEN 'variable_mapping'
           WHEN 'form_email_ai_extraction' THEN 'lead_extraction'
           ELSE min(a.operation_kind) END,
         min(a.provider), min(a.model),
         CASE WHEN bool_or(a.outcome = 'succeeded')
              THEN 'succeeded' ELSE 'failed' END,
         max(a.usage_unit), sum(a.usage_quantity), NULL::numeric,
         max(a.pricing_version) FILTER (WHERE NOT a.unpriced),
         CASE WHEN count(a.provider_cost) FILTER (WHERE NOT a.unpriced) > 0
              THEN 'known' ELSE 'unknown' END,
         sum(a.provider_cost) FILTER (WHERE NOT a.unpriced),
         max(a.provider_currency) FILTER (WHERE NOT a.unpriced),
         max(a.cost_source) FILTER (WHERE NOT a.unpriced),
         CASE WHEN count(a.provider_cost) FILTER (WHERE NOT a.unpriced) > 0
                THEN NULL
              WHEN bool_or(a.unpriced) THEN 'unpriced'
              ELSE min(a.unknown_reason) END,
         min(a.occurred_at),
         (array_agg(a.content_item_id ORDER BY a.occurred_at, a.id))[1],
         (array_agg(a.project_id ORDER BY a.occurred_at, a.id))[1],
         (array_agg(a.task_id ORDER BY a.occurred_at, a.id))[1],
         max(a.correlated_at),
         (array_agg(a.metadata ORDER BY a.occurred_at, a.id))[1]
    FROM (
      SELECT t.*,
             CASE
               WHEN t.source_type = 'image_generation_attempt' THEN 'image_generation'
               WHEN t.metadata->>'feature' = 'agency.contract_assist' THEN 'template_ai_assist_run'
               WHEN t.metadata->>'feature' = 'agency.form_email_extraction' THEN 'form_email_ai_extraction'
               ELSE 'orion_turn' END AS unit_type,
             COALESCE(
               CASE WHEN t.metadata->>'feature' LIKE 'orion.%'
                    THEN t.metadata->>'turnId' END,
               t.logical_id) AS unit_id,
             COALESCE(t.metadata->>'feature' IN
               ('agency.contract_assist', 'agency.form_email_extraction'), false)
               AS unpriced
        FROM ai_operational_costs t
       WHERE t.source_type = 'image_generation_attempt'
          OR (t.source_type = 'provider_attempt' AND t.metadata->>'feature' IN (
                'orion.chat', 'orion.classification', 'orion.analysis',
                'agency.contract_assist', 'agency.form_email_extraction'))
    ) a
   -- A unit its domain already recorded is never counted a second time.
   WHERE NOT EXISTS (
     SELECT 1 FROM ai_operational_costs d
      WHERE d.source_domain = a.source_domain
        AND d.source_type = a.unit_type
        AND d.source_id = a.unit_id)
   GROUP BY a.tenant_id, a.workspace_id, a.agency_client_id,
            a.company_context_id, a.source_domain, a.unit_type, a.unit_id,
            a.logical_type, a.logical_id
) AS ai_operational_costs`;

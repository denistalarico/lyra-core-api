import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { CompanyAwareScope } from '../../../common/context/company-aware-scope';
import { SocialAnalyticsInsightConfigService } from './social-analytics-insight-config.service';
import {
  SocialAnalyticsInsightProvider,
  type InsightMetricInput,
} from './social-analytics-insight.provider';
import { isGoogleApiDataOrigin } from '../../../common/intelligence/intelligence-data-origin';
import { SocialAnalyticsInsightError } from './social-analytics-insight.errors';

export type SocialAnalyticsInsightRequest = {
  /** Dashboard section channel (`meta_ads`, `instagram`, `youtube`, ...). */
  channel: string;
  sectionTitle: string;
  channelLabel: string;
  since: string;
  until: string;
  metrics: InsightMetricInput[];
};

export type SocialAnalyticsInsightView = {
  body: string;
  generatedAt: string;
  model: string;
  promptVersion: string;
  /**
   * What the run cost, in cents, derived from the configured per-million rates.
   * Always an estimate — the provider reports tokens, not money — and flagged
   * as one so a future credit charge is not built on a number that pretends to
   * be an invoice line.
   */
  costCents: number;
  costIsEstimated: boolean;
};

/**
 * Generates one frozen insight for a dashboard section — Etapa 8.
 *
 * Nothing is persisted here. The card that holds the text is part of the layout
 * document, so the frontend writes it through the existing dashboard PATCH; a
 * second write path would mean two ways for a card to reach `layout` and two
 * places to keep the contract in sync.
 *
 * The scope is taken but not used for a query, deliberately: it is what the
 * AI cost ledger (written by the provider) and the log are keyed by.
 */
@Injectable()
export class SocialAnalyticsInsightService {
  private readonly logger = new Logger(SocialAnalyticsInsightService.name);

  constructor(
    private readonly config: SocialAnalyticsInsightConfigService,
    private readonly provider: SocialAnalyticsInsightProvider,
  ) {}

  get available(): boolean {
    return this.config.available;
  }

  async generate(
    scope: CompanyAwareScope,
    request: SocialAnalyticsInsightRequest,
    executorUserId?: string,
  ): Promise<SocialAnalyticsInsightView> {
    if (carriesGoogleApiData(request)) {
      throw new SocialAnalyticsInsightError('insight_source_restricted');
    }

    const requestId = randomUUID();
    const result = await this.provider.generate({
      usage: {
        tenantId: scope.tenantId,
        workspaceId: scope.workspaceId,
        agencyClientId: scope.agencyClientId,
        companyContextId: scope.companyContextId,
        logicalId: requestId,
        executorUserId,
      },
      idempotencyKey: requestId,
      sectionTitle: request.sectionTitle,
      channelLabel: request.channelLabel,
      period: { since: request.since, until: request.until },
      metrics: request.metrics,
    });

    const costCents = this.estimateCents(
      result.usage.inputTokens ?? 0,
      result.usage.outputTokens ?? 0,
    );

    this.logger.log(
      `social_analytics_insight tenant=${scope.tenantId} client=${
        scope.agencyClientId ?? '-'
      } company=${scope.companyContextId ?? '-'} model=${result.model} ` +
        `attempts=${result.attempts} latency_ms=${result.latencyMs} cost_cents=${costCents}`,
    );

    return {
      body: result.body,
      generatedAt: new Date().toISOString(),
      model: result.model,
      promptVersion: result.promptVersion,
      costCents,
      costIsEstimated: true,
    };
  }

  /**
   * Rounded up, never down.
   *
   * A run that cost a fraction of a cent still cost something, and a floor
   * would record a free run for every short generation — which is precisely the
   * population a retroactive charge would then miss.
   */
  private estimateCents(inputTokens: number, outputTokens: number): number {
    const cents =
      (inputTokens * this.config.inputCentsPerMillionTokens +
        outputTokens * this.config.outputCentsPerMillionTokens) /
      1_000_000;

    return cents > 0 ? Math.max(1, Math.ceil(cents)) : 0;
  }

  /** The HTTP status a failure code deserves. */
  static statusFor(error: SocialAnalyticsInsightError): number {
    switch (error.code) {
      case 'insight_provider_disabled':
      case 'insight_provider_unavailable':
      case 'insight_provider_timeout':
        return 503;
      case 'insight_provider_rate_limited':
        return 429;
      case 'insight_context_empty':
        return 400;
      case 'insight_source_restricted':
        return 422;
      default:
        return 502;
    }
  }

  /** The sentence the operator reads, per failure code. */
  static messageFor(error: SocialAnalyticsInsightError): string {
    switch (error.code) {
      case 'insight_provider_disabled':
        return 'A análise com o Orion não está habilitada neste ambiente.';
      case 'insight_provider_timeout':
        return 'O Orion demorou demais para responder. Tente novamente.';
      case 'insight_provider_rate_limited':
        return 'O Orion está recebendo muitas solicitações. Tente novamente em instantes.';
      case 'insight_context_empty':
        return 'Esta seção não tem métricas com valor para analisar.';
      case 'insight_source_restricted':
        return 'Dados de YouTube, Google Ads e Google Analytics não são enviados ao Orion.';
      default:
        return 'Não foi possível gerar a análise agora.';
    }
  }
}

/**
 * Google API data (YouTube, Google Ads, GA4) is never sent to the AI provider:
 * Google API Services User Data Policy (Limited Use, no transfers) and YouTube
 * API Services Developer Policies III.E.3. The cross-channel summary is refused
 * too, since it can mix those numbers in; labels are checked as a second net.
 */
function carriesGoogleApiData(request: SocialAnalyticsInsightRequest): boolean {
  if (request.channel === 'summary' || isGoogleApiDataOrigin(request.channel)) {
    return true;
  }
  const texts = [
    request.sectionTitle,
    request.channelLabel,
    ...request.metrics.flatMap((metric) => [
      metric.label,
      metric.description ?? '',
    ]),
  ];
  return texts.some((text) => /youtube|google|\bga4\b/i.test(text));
}

import { Injectable, OnModuleInit } from '@nestjs/common';
import {
  resolveDispositionCloseMode,
  type DispositionCloseMode,
} from './agent-disposition';
import {
  resolveInboundClassifyMode,
  type InboundClassifyMode,
} from './inbound-classification';

export type InboxProviderMode = 'disabled' | 'mock' | 'live';

@Injectable()
export class InboxRuntimeConfigService implements OnModuleInit {
  readonly ingestionWorkerEnabled = enabled('INBOX_INGESTION_WORKER_ENABLED');
  readonly mediaWorkerEnabled = enabled('INBOX_MEDIA_WORKER_ENABLED');
  readonly decisionWorkerEnabled = enabled('INBOX_DECISION_WORKER_ENABLED');
  readonly outboxRelayEnabled = enabled('INBOX_OUTBOX_RELAY_ENABLED');
  readonly realtimeGatewayEnabled = enabled('INBOX_REALTIME_GATEWAY_ENABLED');
  readonly pilotMode = enabled('INBOX_PILOT_MODE');
  readonly decisionTriggerMode = triggerMode();
  readonly decisionWorkerConcurrency = decisionConcurrency();
  readonly transcriptionMode = mode('INBOX_TRANSCRIPTION_PROVIDER_MODE');
  readonly decisionMode = mode('INBOX_DECISION_PROVIDER_MODE');
  readonly multimodalEnabled = process.env.INBOX_MULTIMODAL_ENABLED !== 'false';
  readonly visionFallbackEnabled =
    process.env.INBOX_VISION_FALLBACK_ENABLED === 'true';
  readonly autoReplyEnabled = enabled('INBOX_AUTO_REPLY_ENABLED');
  readonly autoCrmEnabled = enabled('INBOX_AUTO_CRM_ENABLED');
  readonly autoHandoffEnabled = enabled('INBOX_AUTO_HANDOFF_ENABLED');
  readonly followUpEnabled = enabled('INBOX_FOLLOW_UP_ENABLED');
  /**
   * Whether the agent may end a conversation by itself (§8A.3): `shadow`
   * (default) records "would have closed" without effect, `live` closes and
   * marks the card lost, `off` ignores the disposition. Stopping the follow-up
   * is never gated by this.
   */
  readonly dispositionCloseMode: DispositionCloseMode =
    resolveDispositionCloseMode(process.env.LEADFLOW_DISPOSITION_CLOSE_MODE);
  /**
   * The model's marketing/spam classification (§8B.3, layer 2): `shadow`
   * (default) records "would have flagged" without effect, `live` flags and
   * silences, `off` ignores it. The deterministic rules are not gated by this.
   */
  readonly inboundClassifyMode: InboundClassifyMode =
    resolveInboundClassifyMode(process.env.LEADFLOW_INBOUND_CLASSIFY_MODE);
  /**
   * How long after a conversation ends an "ok, obrigado" is only kept (§8A.6):
   * no reopening, reply or notification. `0` turns it off.
   */
  readonly postCloseAckWindowHours = boundedNumber(
    'LEADFLOW_POST_CLOSE_ACK_WINDOW_HOURS',
    24,
    0,
    168,
  );
  readonly endpoint = (
    process.env.INBOX_PROVIDER_BASE_URL ?? 'https://api.openai.com/v1'
  ).replace(/\/$/, '');
  readonly apiKey = providerApiKey(this.endpoint);
  readonly transcriptionModel =
    process.env.INBOX_TRANSCRIPTION_MODEL ?? 'gpt-4o-mini-transcribe';
  readonly decisionModel = process.env.INBOX_DECISION_MODEL ?? 'gpt-6.1-terra';
  readonly visionModel = process.env.INBOX_VISION_MODEL ?? '';
  // Rare and quality-critical (D8): the most capable model, not the runtime's.
  readonly attendanceAnalysisModel =
    process.env.LEADFLOW_ATTENDANCE_ANALYSIS_MODEL || 'gpt-6.2-astra';
  readonly activationSessionId = process.env.INBOX_LIVE_SESSION_ID ?? '';
  readonly transcriptionProcessorVersion =
    process.env.INBOX_TRANSCRIPTION_PROCESSOR_VERSION ?? 'transcription-v1';
  readonly promptVersion =
    process.env.INBOX_DECISION_PROMPT_VERSION ?? 'agent-decision-v1';
  readonly visionProcessorVersion =
    process.env.INBOX_VISION_PROCESSOR_VERSION ?? 'vision-v1';
  readonly timeoutMs = boundedNumber(
    'INBOX_PROVIDER_TIMEOUT_MS',
    20_000,
    1_000,
    60_000,
  );
  readonly maxAudioBytes = boundedNumber(
    'INBOX_TRANSCRIPTION_MAX_BYTES',
    15 * 1024 * 1024,
    1024,
    25 * 1024 * 1024,
  );
  readonly maxImagesPerRun = boundedNumber('INBOX_MAX_IMAGES_PER_RUN', 3, 0, 5);
  readonly maxImageBytes = boundedNumber(
    'INBOX_MAX_IMAGE_BYTES',
    8 * 1024 * 1024,
    64 * 1024,
    10 * 1024 * 1024,
  );
  readonly imageDetail = imageDetail();
  readonly maxAttempts = boundedNumber('INBOX_PROVIDER_MAX_ATTEMPTS', 2, 1, 3);
  // Ceilings raised well past the pilot-phase defaults now that the product
  // is out of the restricted test window — still bounded (never truly
  // unlimited) so a runaway loop stays a finite bill, not an open tap.
  readonly budgetUsd = boundedDecimal(
    'INBOX_PROVIDER_BUDGET_USD',
    10,
    0.01,
    1_000_000,
  );
  readonly maxDecisionCalls = boundedNumber(
    'INBOX_MAX_DECISION_CALLS',
    200,
    1,
    10_000_000,
  );
  readonly maxTranscriptionCalls = boundedNumber(
    'INBOX_MAX_TRANSCRIPTION_CALLS',
    50,
    1,
    10_000_000,
  );
  readonly maxVisionCalls = boundedNumber(
    'INBOX_MAX_VISION_CALLS',
    50,
    0,
    10_000_000,
  );
  readonly maxImageInputs = boundedNumber(
    'INBOX_MAX_IMAGE_INPUTS',
    50,
    0,
    10_000_000,
  );
  readonly decisionReserveUsd = boundedDecimal(
    'INBOX_DECISION_RESERVE_USD',
    0.1,
    0.001,
    10,
  );
  readonly transcriptionReserveUsd = boundedDecimal(
    'INBOX_TRANSCRIPTION_RESERVE_USD',
    0.02,
    0.001,
    10,
  );
  readonly visionReserveUsd = boundedDecimal(
    'INBOX_VISION_RESERVE_USD',
    0.05,
    0.001,
    10,
  );
  readonly decisionInputUsdPerMillion = optionalDecimal(
    'INBOX_DECISION_INPUT_USD_PER_MILLION',
  );
  readonly decisionCachedInputUsdPerMillion = optionalDecimal(
    'INBOX_DECISION_CACHED_INPUT_USD_PER_MILLION',
  );
  readonly decisionOutputUsdPerMillion = optionalDecimal(
    'INBOX_DECISION_OUTPUT_USD_PER_MILLION',
  );
  readonly transcriptionUsdPerMinute = optionalDecimal(
    'INBOX_TRANSCRIPTION_USD_PER_MINUTE',
  );

  onModuleInit(): void {
    if (this.followUpEnabled)
      throw new Error('inbox_follow_up_requires_temporal');
    if (
      (this.autoReplyEnabled ||
        this.autoCrmEnabled ||
        this.autoHandoffEnabled) &&
      !this.pilotMode
    )
      throw new Error('inbox_automatic_effects_require_pilot_mode');
    if (
      (this.autoReplyEnabled ||
        this.autoCrmEnabled ||
        this.autoHandoffEnabled) &&
      this.decisionWorkerConcurrency !== 1
    )
      throw new Error('inbox_automatic_effects_require_concurrency_one');
    if (this.transcriptionMode === 'live')
      this.assertLive(this.transcriptionModel);
    if (this.decisionMode === 'live') this.assertLive(this.decisionModel);
    if (
      this.visionFallbackEnabled &&
      this.decisionMode === 'live' &&
      !this.visionModel
    )
      throw new Error('inbox_vision_model_missing');
  }

  private assertLive(model: string): void {
    if (!this.apiKey || !model || !this.activationSessionId)
      throw new Error('inbox_live_provider_configuration_missing');
    const parsed = new URL(this.endpoint);
    const local =
      parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    if (parsed.protocol !== 'https:' && !local)
      throw new Error('inbox_provider_endpoint_must_use_https');
  }
}

function enabled(name: string): boolean {
  const value = process.env[name] ?? 'false';
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(`${name.toLowerCase()}_invalid`);
}

function triggerMode(): 'manual' | 'continuous' {
  const value = process.env.INBOX_DECISION_TRIGGER_MODE ?? 'manual';
  if (value === 'manual' || value === 'continuous') return value;
  throw new Error('inbox_decision_trigger_mode_invalid');
}

function decisionConcurrency(): 1 {
  const raw = process.env.INBOX_DECISION_CONCURRENCY ?? '1';
  if (raw !== '1') throw new Error('inbox_decision_concurrency_invalid');
  return 1;
}

function providerApiKey(endpoint: string): string {
  const explicit = process.env.INBOX_PROVIDER_API_KEY?.trim();
  if (explicit) return explicit;

  try {
    const parsed = new URL(endpoint);
    if (parsed.hostname !== 'api.openai.com') return '';
  } catch {
    return '';
  }

  return process.env.OPENAI_API_KEY?.trim() ?? '';
}

function imageDetail(): 'low' | 'auto' | 'high' {
  const value = process.env.INBOX_IMAGE_DETAIL ?? 'low';
  if (value === 'low' || value === 'auto' || value === 'high') return value;
  throw new Error('inbox_image_detail_invalid');
}

function mode(name: string): InboxProviderMode {
  const value = process.env[name] ?? 'disabled';
  if (value === 'disabled' || value === 'mock' || value === 'live')
    return value;
  throw new Error(`${name.toLowerCase()}_invalid`);
}

function boundedNumber(
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function boundedDecimal(
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function optionalDecimal(name: string): number | null {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0)
    throw new Error(`${name.toLowerCase()}_invalid`);
  return value;
}

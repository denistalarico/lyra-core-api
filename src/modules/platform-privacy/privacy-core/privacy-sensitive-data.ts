// Sensitive personal data (LGPD art. 5º II / art. 11) handled by a Business
// Mode, and how long the media that carries it is kept.
//
// The mark belongs to the company, not to each conversation: a company whose
// LeadFlow Business Mode is listed here has every Inbox conversation treated
// as holding that category. It is read from `leadflow_client_settings`, the
// single source of the mode, so it holds for conversations the agent never
// touched (their own `business_mode` stays `general`) and follows a change of
// mode without a backfill.
//
// What the mark does today: the media received in those conversations (the
// prescription photo, an audio) and its derivatives (transcription, vision
// text) are erased after `sensitiveMediaRetentionDays()`. The message rows,
// their text and the AI decisions follow the general retention matrix
// (docs/legal/privacy-data-protection.md §11.2).

import { LeadFlowBusinessMode } from '../../leadflow-settings/enums/leadflow-business-mode.enum';

export type SensitiveDataCategory = 'health';

/**
 * Modes whose conversations hold sensitive data by their nature. Óticas
 * receive the eyeglass prescription (health data). Clinics are a separate
 * owner decision: listing them would start erasing their received media.
 */
export const SENSITIVE_DATA_BY_BUSINESS_MODE: Readonly<
  Partial<Record<LeadFlowBusinessMode, SensitiveDataCategory>>
> = {
  [LeadFlowBusinessMode.OpticalStore]: 'health',
};

export function sensitiveDataForBusinessMode(
  mode: string | null | undefined,
): SensitiveDataCategory | null {
  return mode
    ? (SENSITIVE_DATA_BY_BUSINESS_MODE[mode as LeadFlowBusinessMode] ?? null)
    : null;
}

export const SENSITIVE_BUSINESS_MODES: readonly string[] = Object.keys(
  SENSITIVE_DATA_BY_BUSINESS_MODE,
);

export const SENSITIVE_MEDIA_RETENTION_DEFAULT_DAYS = 90;
const SENSITIVE_MEDIA_RETENTION_MIN_DAYS = 7;
const SENSITIVE_MEDIA_RETENTION_MAX_DAYS = 365;

/**
 * Days a received media file of a sensitive conversation is kept, counted from
 * its arrival. `INBOX_SENSITIVE_MEDIA_RETENTION_DAYS` may set 7–365; anything
 * else (absent, not an integer, out of range) means the default of 90.
 */
export function sensitiveMediaRetentionDays(
  raw: string | undefined = process.env.INBOX_SENSITIVE_MEDIA_RETENTION_DAYS,
): number {
  const days = Number(raw);
  return Number.isInteger(days) &&
    days >= SENSITIVE_MEDIA_RETENTION_MIN_DAYS &&
    days <= SENSITIVE_MEDIA_RETENTION_MAX_DAYS
    ? days
    : SENSITIVE_MEDIA_RETENTION_DEFAULT_DAYS;
}

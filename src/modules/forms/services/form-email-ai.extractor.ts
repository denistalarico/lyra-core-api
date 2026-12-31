import type { AiSend } from '../../ai-costs/ai-usage-recorder.service';
import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { AiUsageRecorder } from '../../ai-costs/ai-usage-recorder.service';
import { normalizeEmail, normalizePhone } from '../form-submission.normalizer';
import type { NormalizedLead } from '../forms.types';

/**
 * F4 (§6.5.4, D-F12): AI fallback for e-mail leads the rules could not read.
 * Same provider style as the LeadFlow briefing extraction: OpenAI chat
 * completions with a strict JSON schema. Only the body text (≤ 8 KB) leaves.
 *
 * Env: FORMS_EMAIL_AI_MODE (live|disabled; default live when OPENAI_API_KEY
 * exists), FORMS_EMAIL_AI_MODEL, FORMS_EMAIL_AI_DAILY_LIMIT (provider attempts
 * per workspace and day, failed ones included; `normalized.aiAttempted`).
 */

const MAX_INPUT = 8_000;
const TIMEOUT_MS = 20_000;

export type AiLeadResult = { lead: NormalizedLead; message: string | null };

type Scope = {
  tenantId: string;
  workspaceId: string;
  agencyClientId: string | null;
  companyContextId: string | null;
};

const SCHEMA = {
  name: 'form_email_lead',
  strict: true,
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['name', 'email', 'phone', 'company', 'position', 'message'],
    properties: Object.fromEntries(
      ['name', 'email', 'phone', 'company', 'position', 'message'].map(
        (key) => [key, { type: ['string', 'null'] }],
      ),
    ),
  },
};

@Injectable()
export class FormEmailAiExtractor {
  private readonly logger = new Logger(FormEmailAiExtractor.name);
  readonly apiKey = process.env.OPENAI_API_KEY?.trim() ?? '';
  readonly mode =
    (process.env.FORMS_EMAIL_AI_MODE ?? (this.apiKey ? 'live' : 'disabled')) ===
      'live' && Boolean(this.apiKey)
      ? 'live'
      : 'disabled';
  readonly model = (process.env.FORMS_EMAIL_AI_MODEL ?? 'gpt-6.1-terra').trim();
  readonly dailyLimit = Math.max(
    0,
    Number(process.env.FORMS_EMAIL_AI_DAILY_LIMIT ?? 200) || 0,
  );

  constructor(
    @InjectDataSource('agency') private readonly dataSource: DataSource,
    private readonly aiUsage: AiUsageRecorder,
  ) {}

  get enabled() {
    return this.mode === 'live' && this.dailyLimit > 0;
  }

  /**
   * null when disabled, over the daily cap, or the provider failed (rules result
   * stays). `onAttempt` runs once the attempt is counted, so the caller keeps
   * the mark in whatever it saves afterwards.
   */
  async extract(
    text: string,
    scope: Scope,
    submissionId: string,
    onAttempt?: () => void,
  ): Promise<AiLeadResult | null> {
    if (!this.enabled || !text.trim()) return null;
    if (!(await this.claimAttempt(scope, submissionId))) return null;
    onAttempt?.();

    try {
      // A 2xx consumed provider work: the recorder keeps its cost even when
      // the answer cannot be parsed.
      return await this.aiUsage.track(
        {
          ...scope,
          feature: 'agency.form_email_extraction',
          logicalId: submissionId,
          metadata: { inputChars: Math.min(text.length, MAX_INPUT) },
        },
        this.model,
        (send) => this.call(text, send),
      );
    } catch (error) {
      this.logger.warn(
        `Form e-mail AI extraction failed: ${(error as Error).message}`,
      );
      return null;
    }
  }

  private async call(text: string, send: AiSend): Promise<AiLeadResult | null> {
    const response = await send('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      body: JSON.stringify({
        model: this.model,
        messages: [
          {
            role: 'system',
            content:
              'Extract the contact who filled a website form from this e-mail sent by the site. ' +
              'The sender address is usually the server, not the person. ' +
              'Return null for anything not written in the text. Never invent data. ' +
              '"message" is what the person wrote, if any.',
          },
          { role: 'user', content: text.slice(0, MAX_INPUT) },
        ],
        response_format: { type: 'json_schema', json_schema: SCHEMA },
      }),
    });
    const body = (await response.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!response.ok) return null;
    const content = (
      body?.choices as Array<{ message?: { content?: string } }> | undefined
    )?.[0]?.message?.content;
    const parsed = JSON.parse(content ?? 'null') as Record<
      string,
      string | null
    > | null;
    if (!parsed) return null;
    const clean = (value: string | null | undefined, max: number) =>
      typeof value === 'string' && value.trim()
        ? value.trim().slice(0, max)
        : null;
    return {
      lead: {
        name: clean(parsed.name, 200),
        email: parsed.email ? normalizeEmail(parsed.email) : null,
        phone: parsed.phone ? normalizePhone(parsed.phone) : null,
        company: clean(parsed.company, 200),
        position: clean(parsed.position, 120),
      },
      message: clean(parsed.message, 5000),
    };
  }

  /** Counts and marks under one lock, before the paid call. */
  private claimAttempt(scope: Scope, submissionId: string): Promise<boolean> {
    return this.dataSource.transaction(async (manager) => {
      await manager.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        `forms-ai:${scope.tenantId}:${scope.workspaceId}`,
      ]);
      const [{ count }] = await manager.query<{ count: number }[]>(
        `SELECT count(*)::int AS count FROM form_submissions
          WHERE tenant_id = $1 AND workspace_id = $2 AND source = 'email'
            AND (normalized->>'aiAttempted' = 'true'
              OR normalized->>'extractedBy' = 'ai')
            AND created_at >= date_trunc('day', now())`,
        [scope.tenantId, scope.workspaceId],
      );
      if (count >= this.dailyLimit) return false;
      await manager.query(
        `UPDATE form_submissions
            SET normalized = COALESCE(normalized, '{}'::jsonb) || '{"aiAttempted": true}'::jsonb
          WHERE id = $1 AND tenant_id = $2`,
        [submissionId, scope.tenantId],
      );
      return true;
    });
  }
}

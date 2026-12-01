import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';
import { upsertClientAreaIdentityAccess } from '../../client-area/client-area-identity-access';
import {
  CLIENT_AREA_ACCOUNT_AUDIENCE_MODULE,
  CLIENT_AREA_TWO_FACTOR_REMINDER_EVENT,
} from '../../notifications/catalog/agency-notification.catalog';
import {
  NotificationActorType,
  NotificationInterestReason,
  NotificationProductKey,
} from '../../notifications/enums';
import { NotificationEventProcessorService } from '../../notifications/services';

const REMINDER_INTERVAL_DAYS = 7;
const BATCH_LIMIT = 500;
const TITLE = 'Proteja sua conta com a verificação em duas etapas';
const BODY =
  'Ative a verificação em duas etapas em Configurações › Segurança: além da senha, um código confirma que é você.';

type DueIdentity = {
  tenant_id: string;
  workspace_id: string;
  user_id: string;
  company_context_id: string;
};

/**
 * 2026-12-01 — at most once a week, an in-app notification recommends 2FA to
 * every Client Area person who has not enabled it.
 *
 * - A person with an active membership, 2FA off, not reminded in the last
 *   7 days. A login the agency prepared and has not handed over yet is
 *   skipped: the agency is the one using it.
 * - Addressed to one company of the person (the oldest membership) only to
 *   give the feed item a scope; the deep link opens that company's security
 *   settings. `restrictToUserIds` keeps it to that one person.
 * - In-app only: a weekly security nudge must not become a weekly email.
 * - The event id carries the reminder date, so a retried run cannot
 *   duplicate it; the timestamp is only advanced after it was processed.
 */
@Injectable()
export class ClientTwoFactorReminderScheduler {
  private readonly logger = new Logger(ClientTwoFactorReminderScheduler.name);

  constructor(
    @InjectDataSource('agency') private readonly db: DataSource,
    private readonly notifications: NotificationEventProcessorService,
  ) {}

  // 10:00 in São Paulo, when people are at work.
  @Cron('0 13 * * *', { waitForCompletion: true })
  async tick() {
    try {
      await this.remindDue();
    } catch (error) {
      this.logger.warn(
        `2FA reminder run failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async remindDue(now = new Date()): Promise<number> {
    const due: DueIdentity[] = await this.db.query(
      `SELECT DISTINCT ON (m.tenant_id, m.user_id)
              m.tenant_id, m.workspace_id, m.user_id, m.company_context_id
         FROM client_area_memberships m
         JOIN user_security_settings s
           ON s.tenant_id = m.tenant_id AND s.user_id = m.user_id
    LEFT JOIN client_area_identity_preferences p
           ON p.tenant_id = m.tenant_id AND p.user_id = m.user_id
        WHERE m.status = 'active'
          AND s.two_factor_enabled = false
          AND (p.provisioned_at IS NULL OR p.credentials_sent_at IS NOT NULL)
          AND (p.two_factor_reminded_at IS NULL
               OR p.two_factor_reminded_at <= $1::timestamptz - make_interval(days => $2))
     ORDER BY m.tenant_id, m.user_id, m.granted_at ASC
        LIMIT $3`,
      [now.toISOString(), REMINDER_INTERVAL_DAYS, BATCH_LIMIT],
    );

    let sent = 0;
    for (const row of due) {
      try {
        const actionUrl = `/client-area/c/${encodeURIComponent(row.company_context_id)}/settings/security`;
        await this.notifications.process({
          eventId: `${CLIENT_AREA_TWO_FACTOR_REMINDER_EVENT}:${row.tenant_id}:${row.user_id}:${now.toISOString().slice(0, 10)}`,
          eventType: CLIENT_AREA_TWO_FACTOR_REMINDER_EVENT,
          tenantId: row.tenant_id,
          workspaceId: row.workspace_id,
          productKey: NotificationProductKey.PLATFORM,
          moduleKey: 'security',
          actorType: NotificationActorType.SYSTEM,
          resourceType: 'client_area_identity',
          resourceId: row.user_id,
          occurredAt: now.toISOString(),
          recipients: [],
          clientAudience: {
            companyContextId: row.company_context_id,
            requiredPermission: '',
            requiredModule: CLIENT_AREA_ACCOUNT_AUDIENCE_MODULE,
            interestReason: NotificationInterestReason.SECURITY_SUBJECT,
            actionUrl,
            title: TITLE,
            body: BODY,
            restrictToUserIds: [row.user_id],
          },
          payload: {
            title: TITLE,
            body: BODY,
            actionUrl,
            companyContextId: row.company_context_id,
            deliveryChannels: ['in_app'],
          },
        });
        await upsertClientAreaIdentityAccess(
          this.db.manager,
          { tenantId: row.tenant_id, userId: row.user_id },
          { twoFactorRemindedAt: now },
        );
        sent += 1;
      } catch (error) {
        this.logger.warn(
          `2FA reminder for ${row.tenant_id}:${row.user_id} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return sent;
  }
}

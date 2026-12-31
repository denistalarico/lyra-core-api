import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AgencyWorkspaceUserEntity } from '../../agency/entities/agency-settings.entities';
import {
  NotificationActorType,
  NotificationInterestReason,
  NotificationProductKey,
} from '../../notifications/enums';
import { NotificationEventProcessorService } from '../../notifications/services';
import type { NotificationExplicitRecipient } from '../../notifications/types';
import { PlatformPermissionService } from '../../permissions';
import { SocialPublicationEntity } from './entities/social-publication.entity';

const AGENCY_CONNECTION = 'agency';
const VIEW_PUBLICATION_PERMISSION =
  'social.publishing.publication.view.assigned';
type FailedSocialPublication = Pick<
  SocialPublicationEntity,
  | 'id'
  | 'tenantId'
  | 'workspaceId'
  | 'agencyClientId'
  | 'contentItemId'
  | 'failureReason'
  | 'idempotencyKey'
>;

/** What tells one failure apart from another: who, what and where. */
type FailureContext = {
  contentTitle: string | null;
  companyContextId: string | null;
  clientName: string | null;
  companyName: string | null;
  accountName: string | null;
  accountUsername: string | null;
  timezone: string | null;
  channel: string | null;
  provider: string | null;
  scheduledAt: Date | string | null;
};

const CHANNEL_LABELS: Record<string, string> = {
  facebook: 'Facebook',
  instagram: 'Instagram',
  linkedin: 'LinkedIn',
  meta: 'Meta',
  threads: 'Threads',
  tiktok: 'TikTok',
  tiktok_business: 'TikTok',
  x: 'X',
  youtube: 'YouTube',
};

const FAILURE_REASONS: Record<string, string> = {
  credential_expired: 'A autorização da conta expirou.',
  permission_lost: 'A conta perdeu uma permissão de publicação.',
  rate_limited: 'A rede limitou temporariamente as publicações.',
  media_rejected: 'A rede recusou a mídia.',
  payload_invalid: 'A rede recusou o formato ou o texto.',
  provider_unavailable: 'A rede social estava indisponível.',
  duplicate_content: 'A rede considerou o conteúdo duplicado.',
  asset_disabled: 'A conta está desativada para publicação.',
};

/**
 * Emits a terminal publication failure only to operators who can still open
 * that Social context. The worker remains durable if notification delivery is
 * unavailable: a failed queue row must never be retried only for an alert.
 */
@Injectable()
export class SocialPublicationNotificationPublisher {
  private readonly logger = new Logger(
    SocialPublicationNotificationPublisher.name,
  );

  constructor(
    @InjectRepository(AgencyWorkspaceUserEntity, AGENCY_CONNECTION)
    private readonly workspaceUsersRepository: Repository<AgencyWorkspaceUserEntity>,
    private readonly permissions: PlatformPermissionService,
    private readonly notificationEvents: NotificationEventProcessorService,
  ) {}

  async publishFailure(publication: FailedSocialPublication): Promise<void> {
    try {
      const recipients = await this.resolveRecipients(publication);
      if (recipients.length === 0) return;

      const context = await this.describe(publication);

      await this.notificationEvents.process({
        // A retry reuses the row; its new key lets a second failure notify.
        eventId: `social.publishing.publication_failed:${publication.id}:${publication.idempotencyKey}`,
        eventType: 'social.publishing.publication_failed',
        tenantId: publication.tenantId,
        workspaceId: publication.workspaceId,
        productKey: NotificationProductKey.SOCIAL,
        moduleKey: 'social',
        actorType: NotificationActorType.SYSTEM,
        resourceType: 'social_publication',
        resourceId: publication.id,
        occurredAt: new Date().toISOString(),
        recipients,
        payload: {
          ...this.message(publication, context),
          actionUrl: this.actionUrl(publication, context),
          publicationId: publication.id,
          contentItemId: publication.contentItemId,
          failureReason: publication.failureReason ?? 'unknown',
          clientId: publication.agencyClientId,
          companyContextId: context?.companyContextId ?? null,
        },
      });
    } catch (error) {
      this.logger.error(
        `Failed to emit publication failure notification for ${publication.id}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  /** An alert with less detail is still better than no alert. */
  private async describe(
    publication: FailedSocialPublication,
  ): Promise<FailureContext | null> {
    try {
      const rows = await this.workspaceUsersRepository.manager.query<
        FailureContext[]
      >(
        `SELECT item.title AS "contentTitle",
                plan.company_context_id AS "companyContextId",
                client.display_name AS "clientName",
                company.display_name AS "companyName",
                asset.display_name AS "accountName",
                asset.username AS "accountUsername",
                asset.asset_timezone AS "timezone",
                destination.channel AS "channel",
                publication.provider AS "provider",
                publication.scheduled_at AS "scheduledAt"
           FROM social_publications publication
           JOIN social_content_items item
             ON item.id = publication.content_item_id
            AND item.tenant_id = publication.tenant_id
           JOIN social_plans plan
             ON plan.id = item.plan_id AND plan.tenant_id = publication.tenant_id
           LEFT JOIN social_organic_assets asset
             ON asset.id = publication.asset_id
            AND asset.tenant_id = publication.tenant_id
           LEFT JOIN social_content_destinations destination
             ON destination.id = publication.destination_id
            AND destination.tenant_id = publication.tenant_id
           LEFT JOIN agency_clients client
             ON client.id = publication.agency_client_id
            AND client.tenant_id = publication.tenant_id
           LEFT JOIN agency_client_company_contexts company_context
             ON company_context.id = plan.company_context_id
            AND company_context.tenant_id = publication.tenant_id
           LEFT JOIN contacts company
             ON company.id = company_context.company_contact_id
            AND company.tenant_id = publication.tenant_id
          WHERE publication.id = $1
            AND publication.tenant_id = $2
            AND publication.workspace_id = $3`,
        [publication.id, publication.tenantId, publication.workspaceId],
      );
      return rows[0] ?? null;
    } catch (error) {
      this.logger.warn(
        `Failure context unavailable for ${publication.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  private message(
    publication: FailedSocialPublication,
    context: FailureContext | null,
  ) {
    if (!context) {
      return {
        title: 'Falha ao publicar conteúdo',
        body: 'Uma publicação programada não foi concluída. Revise o conteúdo e a integração.',
      };
    }

    const owner = publication.agencyClientId
      ? [context.clientName, context.companyName]
          .filter((name, index, names) => name && names.indexOf(name) === index)
          .join(' / ') || 'Cliente'
      : 'Agência';
    const key = context.channel || context.provider || '';
    const channel = CHANNEL_LABELS[key] ?? (key || 'rede social');
    const account = context.accountUsername
      ? `@${context.accountUsername.replace(/^@/, '')}`
      : context.accountName;
    const when = this.formatSchedule(context);

    return {
      title: `Falha ao publicar · ${owner}`,
      body: [
        `“${context.contentTitle ?? 'Conteúdo'}” não foi publicado no ${channel}`,
        account ? ` (${account})` : '',
        when ? `, programado para ${when}` : '',
        '.',
        FAILURE_REASONS[publication.failureReason ?? '']
          ? ` ${FAILURE_REASONS[publication.failureReason ?? '']}`
          : '',
      ].join(''),
    };
  }

  private formatSchedule(context: FailureContext): string | null {
    const date = context.scheduledAt ? new Date(context.scheduledAt) : null;
    if (!date || Number.isNaN(date.getTime())) return null;
    const format = (timeZone: string) =>
      new Intl.DateTimeFormat('pt-BR', {
        timeZone,
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      }).format(date);
    try {
      return format(context.timezone || 'America/Sao_Paulo');
    } catch {
      return format('America/Sao_Paulo');
    }
  }

  /**
   * The Planner opens an item inside the selected client/company, so the link
   * has to say which one; the web app switches to it before loading.
   */
  private actionUrl(
    publication: FailedSocialPublication,
    context: FailureContext | null,
  ): string {
    const query = new URLSearchParams(
      publication.agencyClientId
        ? { client: publication.agencyClientId }
        : { scope: 'agency' },
    );
    if (publication.agencyClientId && context?.companyContextId) {
      query.set('company', context.companyContextId);
    }
    return `/social/planner/content/${encodeURIComponent(publication.contentItemId)}?${query.toString()}`;
  }

  private async resolveRecipients(
    publication: FailedSocialPublication,
  ): Promise<NotificationExplicitRecipient[]> {
    const members = await this.workspaceUsersRepository.find({
      where: {
        tenantId: publication.tenantId,
        workspaceId: publication.workspaceId,
        status: 'active',
      },
    });

    const recipients = await Promise.all(
      members.map(async (member) => {
        if (!member.userId) return null;

        const context = {
          tenantId: publication.tenantId,
          workspaceId: publication.workspaceId,
          userId: member.userId,
          role: member.role,
        };

        const [canViewPublication, canAccessSocial] = await Promise.all([
          this.permissions.can(context, VIEW_PUBLICATION_PERMISSION),
          publication.agencyClientId
            ? this.permissions.canAccessClientProduct({
                ...context,
                clientId: publication.agencyClientId,
                productKey: 'social',
              })
            : this.permissions.canAccessProduct(context, 'social'),
        ]);

        if (!canViewPublication || !canAccessSocial) return null;

        return {
          userId: member.userId,
          interestReason: NotificationInterestReason.RESPONSIBLE_ROLE,
        };
      }),
    );

    return recipients.filter(
      (recipient): recipient is NotificationExplicitRecipient =>
        recipient !== null,
    );
  }
}

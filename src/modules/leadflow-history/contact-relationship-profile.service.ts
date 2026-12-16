import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import {
  resolveCompanyAwareScope,
  type CompanyAwareScope,
} from '../../common/context/company-aware-scope';
import type { RequestContext } from '../../common/context/request-context.interface';
import { assertLeadFlowContactCompany } from '../contacts/leadflow-contact-company-scope';
import { readFulfillment } from '../crm/catalog/fulfillment-status.catalog';
import { ContactRelationshipResolver } from '../inbox/services/contact-relationship.resolver';
import { ContactRelationship } from '../leadflow-agents/catalog/contact-relationship.catalog';
import {
  NOT_SPAM_CONVERSATION_SQL,
  NOT_SPAM_OPPORTUNITY_SQL,
} from '../leadflow-analytics/scope/leadflow-spam-exclusion.sql';
import {
  CUSTOMER_HISTORY_PURPOSE,
  CUSTOMER_HISTORY_PURPOSE_VERSION,
  CUSTOMER_HISTORY_SETTING_KEY,
  customerHistoryPolicy,
  isCustomerHistoryEnabled,
  type CustomerHistorySetting,
} from './catalog/customer-history-policy.catalog';
import {
  buildRelationshipProfile,
  type HistoryOpportunity,
  type RelationshipProfile,
} from './relationship-profile';

export type ContactHistoryResponse = {
  enabled: boolean;
  sensitive: boolean;
  /** Whether the mode allows more than the relationship (layer B). */
  commercial: boolean;
  purpose: string;
  profile: RelationshipProfile | null;
  unavailableReason: 'disabled' | 'not_configured' | 'internal_contact' | null;
};

type CompanySettings = {
  id: string;
  businessMode: string;
  metadata: Record<string, unknown> | null;
};

/** `$1..$4` of every query below: one company, or the agency's own records. */
const inScope = (alias: string) =>
  `${alias}.tenant_id = $1 AND ${alias}.workspace_id = $2
   AND ${alias}.agency_client_id IS NOT DISTINCT FROM $3
   AND ${alias}.company_context_id IS NOT DISTINCT FROM $4`;

const scopeValues = (scope: CompanyAwareScope) => [
  scope.tenantId,
  scope.workspaceId,
  scope.agencyClientId,
  scope.companyContextId,
];

/**
 * F5A (§8.3) — the relationship profile of one contact with one company,
 * derived at read time from the canonical records. Nothing is stored.
 */
@Injectable()
export class ContactRelationshipProfileService {
  constructor(
    @InjectDataSource('agency') private readonly dataSource: DataSource,
    private readonly relationship: ContactRelationshipResolver,
  ) {}

  async get(
    ctx: RequestContext,
    contactId: string,
  ): Promise<ContactHistoryResponse> {
    const scope = resolveCompanyAwareScope(ctx);
    await assertLeadFlowContactCompany(
      this.dataSource.manager,
      ctx,
      contactId,
      true,
    );
    return this.build(scope, contactId);
  }

  /**
   * For callers without a request (F5B, the agent runtime): the scope must be
   * the conversation's own, never one chosen by the message.
   */
  async build(
    scope: CompanyAwareScope,
    contactId: string,
    /**
     * The card being handled now. It is not history until it holds an order or
     * a reservation the team registered.
     */
    currentOpportunityId?: string | null,
  ): Promise<ContactHistoryResponse> {
    const [contact] = await this.dataSource.query<{ lifecycle: string }[]>(
      `SELECT lifecycle_stage AS lifecycle FROM contacts
        WHERE tenant_id = $1 AND workspace_id = $2 AND id = $3`,
      [scope.tenantId, scope.workspaceId, contactId],
    );
    if (!contact) throw new NotFoundException('Contact not found.');

    const settings = await this.findSettings(scope);
    const businessMode = settings?.businessMode ?? '';
    const policy = customerHistoryPolicy(businessMode);
    const response: ContactHistoryResponse = {
      enabled:
        settings !== null &&
        isCustomerHistoryEnabled(settings.metadata, businessMode),
      sensitive: policy.sensitive,
      commercial: policy.allowed.length > 0,
      purpose: CUSTOMER_HISTORY_PURPOSE,
      profile: null,
      unavailableReason: null,
    };
    if (!settings) return { ...response, unavailableReason: 'not_configured' };
    if (!response.enabled)
      return { ...response, unavailableReason: 'disabled' };
    if (contact.lifecycle === 'internal')
      return { ...response, unavailableReason: 'internal_contact' };

    const values = [...scopeValues(scope), contactId];
    const [conversations] = await this.dataSource.query<
      { count: number; firstAt: Date | null; lastAt: Date | null }[]
    >(
      `SELECT count(*)::int AS count,
              min(conversation.created_at) AS "firstAt",
              max(COALESCE(conversation.last_message_at, conversation.created_at)) AS "lastAt"
         FROM inbox_conversations conversation
        WHERE ${inScope('conversation')} AND conversation.contact_id = $5
          AND ${NOT_SPAM_CONVERSATION_SQL}`,
      values,
    );
    // ponytail: counts and favorites come from the newest 200 cards of one
    // contact; aggregate in SQL if a single contact ever goes past that.
    const opportunities = await this.dataSource.query<
      (HistoryOpportunity & { id: string })[]
    >(
      `SELECT opportunity.id, opportunity.status, opportunity.won_at AS "wonAt",
              opportunity.created_at AS "createdAt",
              opportunity.business_context AS "businessContext"
         FROM crm_opportunities opportunity
        WHERE ${inScope('opportunity')} AND opportunity.contact_id = $5
          AND opportunity.deleted_at IS NULL AND ${NOT_SPAM_OPPORTUNITY_SQL}
        ORDER BY opportunity.created_at DESC
        LIMIT 200`,
      values,
    );
    // Dates only: the title and service of an appointment are never read (§8.4).
    const [appointments] = await this.dataSource.query<
      { nextAt: Date | null; lastAttendedAt: Date | null }[]
    >(
      `SELECT min(item.start_at) FILTER (
                WHERE item.start_at > now()
                  AND item.status NOT IN ('completed', 'canceled', 'missed')
                  AND COALESCE(item.metadata ->> 'appointmentStatus', '')
                      NOT IN ('completed', 'canceled', 'no_show')
              ) AS "nextAt",
              max(item.start_at) FILTER (
                WHERE item.start_at <= now()
                  AND COALESCE(item.metadata ->> 'appointmentStatus', item.status) = 'completed'
              ) AS "lastAttendedAt"
         FROM scheduled_items item
        WHERE ${inScope('item')} AND item.contact_id = $5
          AND item.deleted_at IS NULL
          AND item.type IN ('event', 'meeting', 'call')`,
      values,
    );

    return {
      ...response,
      profile: buildRelationshipProfile({
        businessMode,
        linkedClient: await this.isLinkedClient(scope, contactId),
        conversations,
        opportunities: opportunities.filter(
          (card) =>
            card.id !== currentOpportunityId ||
            readFulfillment(card.businessContext),
        ),
        appointments,
      }),
    };
  }

  /** The company's switch. Turning it on in a sensitive mode records consent. */
  async setEnabled(
    ctx: RequestContext,
    input: { enabled: boolean; acknowledgePurpose?: boolean },
  ): Promise<{ enabled: boolean }> {
    const scope = resolveCompanyAwareScope(ctx);
    const settings = await this.findSettings(scope);
    if (!settings)
      throw new NotFoundException('Configurações da empresa não encontradas.');
    if (
      input.enabled &&
      customerHistoryPolicy(settings.businessMode).sensitive &&
      input.acknowledgePurpose !== true
    ) {
      throw new BadRequestException({
        code: 'LEADFLOW_HISTORY_PURPOSE_REQUIRED',
        message: 'Confirme a finalidade antes de ativar o histórico.',
      });
    }
    const setting: CustomerHistorySetting = {
      enabled: input.enabled,
      businessMode: settings.businessMode,
      purposeVersion: CUSTOMER_HISTORY_PURPOSE_VERSION,
      updatedAt: new Date().toISOString(),
      updatedById: ctx.userId ?? null,
    };
    await this.dataSource.query(
      `UPDATE leadflow_client_settings
          SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), ARRAY[$1::text], $2::jsonb),
              updated_at = now()
        WHERE id = $3 AND tenant_id = $4 AND workspace_id = $5`,
      [
        CUSTOMER_HISTORY_SETTING_KEY,
        JSON.stringify(setting),
        settings.id,
        scope.tenantId,
        scope.workspaceId,
      ],
    );
    return { enabled: input.enabled };
  }

  private async findSettings(
    scope: CompanyAwareScope,
  ): Promise<CompanySettings | null> {
    const [row] = await this.dataSource.query<CompanySettings[]>(
      `SELECT settings.id, settings.business_mode_key AS "businessMode", settings.metadata
         FROM leadflow_client_settings settings
        WHERE ${inScope('settings')} AND settings.context_type = $5`,
      [...scopeValues(scope), scope.agencyClientId ? 'client' : 'agency'],
    );
    return row ?? null;
  }

  /**
   * An `AgencyClient` is a customer of the agency. Inside a client company it
   * says nothing about that company, so it is only asked in the agency scope.
   */
  private async isLinkedClient(
    scope: CompanyAwareScope,
    contactId: string,
  ): Promise<boolean> {
    if (scope.agencyClientId) return false;
    const relationship = await this.relationship.resolve(
      this.dataSource.manager,
      {
        tenantId: scope.tenantId,
        workspaceId: scope.workspaceId,
        contactId,
        isInternalUser: false,
        qualificationStatus: '',
      },
    );
    return relationship === ContactRelationship.Customer;
  }
}

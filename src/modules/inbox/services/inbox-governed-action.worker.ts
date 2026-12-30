import { agentSendBlocked } from '../channels/agent-send-guard';
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, IsNull } from 'typeorm';
import { createHash } from 'crypto';
import { AgencyWorkspaceUserEntity as WorkspaceUserEntity } from '../../agency/entities/agency-settings.entities';
import { createAgentAppointmentRequest } from '../../appointments/agent-appointment-request';
import {
  agendaLanguageOf,
  agendaRulesFromSettings,
  composeBookingReply,
  slotLabel,
} from '../../appointments/agent-appointment-availability';
import { bookAgentAppointment } from '../../appointments/agent-appointment-booking';
import { LeadFlowClientSettingsEntity } from '../../leadflow-settings/entities/leadflow-client-settings.entity';
import { LeadFlowSettingsContextType } from '../../leadflow-settings/enums/leadflow-settings-context-type.enum';
import { ContactEntity } from '../../contacts/entities/contact.entity';
import { ContactMethodEntity } from '../../contacts/entities/contact-method.entity';
import { validContactName } from '../../contacts/contact-basic-data';
import { CrmOpportunityEntity } from '../../crm/entities/crm-opportunity.entity';
import { InboxAgentDecisionEntity } from '../entities/inbox-agent-decision.entity';
import { InboxConversationEntity } from '../entities/inbox-conversation.entity';
import { InboxChannelEntity } from '../entities/inbox-channel.entity';
import { InboxConversationEventEntity } from '../entities/inbox-conversation-event.entity';
import { InboxDomainOutboxEntity } from '../entities/inbox-domain-outbox.entity';
import { InboxGovernedActionEntity } from '../entities/inbox-governed-action.entity';
import { InboxMessageEntity } from '../entities/inbox-message.entity';
import { InboxChannelContactIdentityEntity } from '../entities/inbox-channel-contact-identity.entity';
import { InboxAutonomyControlEntity } from '../entities/inbox-autonomy-control.entity';
import { InboxRuntimeConfigService } from '../runtime/inbox-runtime-config.service';
import { resolveRoutedCrmTarget } from '../runtime/inbox-crm-target-resolver';
import { ensureLeadFlowContactMembership } from './inbox-leadflow-contact-membership';
import { inboxScopeRequestContext } from '../inbox-company-scope';
import { WhatsAppOutboundService } from '../channels/whatsapp/services/whatsapp-outbound.service';
import { InstagramOutboundService } from '../channels/instagram/services/instagram-outbound.service';
import { FacebookMessengerOutboundService } from '../channels/facebook-messenger/services/facebook-messenger-outbound.service';
import { SmsOutboundService } from '../channels/sms/sms-outbound.service';
import {
  ConversationOwnershipService,
  type HandoffRouting,
} from './conversation-ownership.service';
import {
  activeHandoffRoutes,
  pickHandoffRoute,
} from '../../leadflow-agents/catalog/agent-handoff-routes.catalog';
import { CrmOpportunityCommandService } from '../../crm/services/crm-opportunity-command.service';
import { CrmStageTransitionPolicyEntity } from '../../crm/entities/crm-stage-transition-policy.entity';
import { LeadFlowAgentEntity } from '../../leadflow-agents/entities/leadflow-agent.entity';
import { LeadFlowAgentStatus } from '../../leadflow-agents/enums/leadflow-agent-status.enum';
import { InstagramContactEnrichmentService } from '../channels/instagram/services/instagram-contact-enrichment.service';
import { FacebookMessengerContactEnrichmentService } from '../channels/facebook-messenger/services/facebook-messenger-contact-enrichment.service';

@Injectable()
export class InboxGovernedActionWorker
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(InboxGovernedActionWorker.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    @InjectDataSource('agency') private readonly dataSource: DataSource,
    private readonly config: InboxRuntimeConfigService,
    private readonly outbound: WhatsAppOutboundService,
    private readonly instagramOutbound: InstagramOutboundService,
    private readonly facebookMessengerOutbound: FacebookMessengerOutboundService,
    private readonly ownership: ConversationOwnershipService,
    @Optional()
    private readonly opportunityCommands?: CrmOpportunityCommandService,
    @Optional()
    private readonly instagramEnrichment?: InstagramContactEnrichmentService,
    @Optional()
    private readonly messengerEnrichment?: FacebookMessengerContactEnrichmentService,
    @Optional()
    private readonly smsOutbound?: SmsOutboundService,
  ) {}

  onModuleInit(): void {
    if (!this.effectsEnabled()) return;
    this.timer = setInterval(() => void this.tick(), 750);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async processOnce(workerId = `governed:${process.pid}`) {
    const actionId = await this.claim(workerId);
    if (!actionId) return null;
    let actionType = 'unknown';
    try {
      const action = await this.dataSource
        .getRepository(InboxGovernedActionEntity)
        .findOneBy({ id: actionId });
      if (!action) return null;
      actionType = action.actionType;
      if (!(await this.effectEnabled(action))) {
        await this.finish(action, 'blocked', 'effect_kill_switch', {});
        return action;
      }
      const decision = await this.dataSource
        .getRepository(InboxAgentDecisionEntity)
        .findOneBy({
          id: action.decisionId,
          tenantId: action.tenantId,
          workspaceId: action.workspaceId,
          conversationId: action.conversationId,
        });
      const conversation = await this.dataSource
        .getRepository(InboxConversationEntity)
        .findOneBy({
          id: action.conversationId,
          tenantId: action.tenantId,
          workspaceId: action.workspaceId,
        });
      // The goodbye of a conversation the agent itself closed (live close
      // mode) is the one reply that may leave a closed thread, at the exact
      // ownership version the close produced.
      const farewell =
        action.actionType === 'reply' &&
        decision?.policyResult?.farewell === true;
      if (
        !decision ||
        !conversation ||
        action.policyOutcome !== 'allowed' ||
        agentSendBlocked(conversation, {
          ownershipVersion: action.ownershipVersion,
          farewell,
        })
      ) {
        await this.finish(action, 'stale', 'ownership_or_decision_stale', {});
        return action;
      }
      if (action.actionType === 'reply') {
        // On a booking turn the contact reads what the server answered after
        // it tried to book, never the model's own words about it.
        const booked = await this.bookingReplyFor(action, decision);
        if (booked && 'pending' in booked) {
          // Another worker is still booking: wait for its outcome instead of
          // invalidating a reply that has not lost anything yet.
          await this.dataSource
            .getRepository(InboxGovernedActionEntity)
            .update(action.id, {
              status: 'planned',
              claimedAt: null,
              claimedBy: null,
              attempts: () => 'GREATEST(attempts - 1, 0)',
            });
          return action;
        }
        if (booked && 'unresolved' in booked) {
          await this.finish(action, 'invalid', 'schedule_unresolved', {});
          return action;
        }
        const reply = booked ? booked.text : decision.proposal.reply;
        if (
          typeof reply !== 'string' ||
          !reply.trim() ||
          !conversation.channelId ||
          !conversation.externalThreadId ||
          !decision.agentId
        ) {
          await this.finish(action, 'invalid', 'reply_payload_invalid', {});
          return action;
        }
        const channel = await this.dataSource
          .getRepository(InboxChannelEntity)
          .findOneBy({
            id: conversation.channelId,
            tenantId: action.tenantId,
            workspaceId: action.workspaceId,
          });
        // Explicit per-channel dispatch: an unknown channel type must fail the
        // action instead of silently sending through WhatsApp.
        const outbound = this.outboundForChannelType(channel?.type);
        if (!outbound) {
          await this.finish(action, 'invalid', 'channel_type_unsupported', {});
          return action;
        }
        const sent = await outbound.sendAgentText({
          // The conversation's own scope, so the channel service finds a
          // company-scoped channel in its company instead of refusing it.
          ctx: inboxScopeRequestContext(conversation),
          channelId: conversation.channelId,
          conversationId: conversation.id,
          to: conversation.externalThreadId,
          text: reply,
          agentId: decision.agentId,
          ownershipVersion: action.ownershipVersion,
          decisionId: decision.id,
          policyVersion: action.policyVersion,
          idempotencyKey: action.idempotencyKey,
          ...(farewell ? { farewell: true } : {}),
        });
        await this.finish(action, 'applied', null, {
          messageId: sent.message.id,
        });
      } else if (action.actionType === 'ensure_contact') {
        const result = await this.ensureContact(action, conversation);
        await this.finish(action, 'applied', null, result);
      } else if (action.actionType === 'ensure_opportunity') {
        const result = await this.ensureOpportunity(action, conversation);
        await this.finish(action, 'applied', null, result);
      } else if (action.actionType === 'request_appointment') {
        const result = await this.requestAppointment(
          action,
          decision,
          conversation,
        );
        await this.finish(action, 'applied', null, result);
      } else if (action.actionType === 'schedule_appointment') {
        const result = await this.scheduleAppointment(
          action,
          decision,
          conversation,
        );
        await this.finish(action, 'applied', null, result);
      } else if (action.actionType === 'handoff') {
        const planned = this.plannedAction(decision, action.actionKey);
        const transfer = await this.resolveHandoffTransfer(action, decision);
        const routing = await this.resolveHandoffRouting(action, decision);
        await this.ownership.requestHandoff(
          {
            tenantId: action.tenantId,
            workspaceId: action.workspaceId,
          },
          conversation.id,
          typeof planned?.value === 'string'
            ? planned.value
            : 'governed_handoff',
          transfer,
          routing,
        );
        await this.finish(action, 'applied', null, {
          conversationId: conversation.id,
        });
      } else {
        const result = await this.applyCrm(action, decision, conversation);
        await this.finish(action, 'applied', null, result);
      }
      return action;
    } catch (error) {
      await this.dataSource
        .getRepository(InboxGovernedActionEntity)
        .update(actionId, {
          status: 'failed',
          failedAt: new Date(),
          errorCode: safeErrorCode(error),
          applicationResult: safeEffectError(error),
        });
      this.logger.warn({
        actionType,
        errorClass: safeEffectError(error).errorClass,
        errorCode: safeErrorCode(error),
      });
      return null;
    }
  }

  private async tick() {
    if (this.running) return;
    this.running = true;
    try {
      await this.processOnce();
    } catch (error) {
      this.logger.warn(
        `Governed action worker failed: ${safeErrorCode(error)}`,
      );
    } finally {
      this.running = false;
    }
  }

  /**
   * A rota de transferência do handoff (agente de Recepção). Lida da linha
   * viva do agente, como o resto da política de handoff: o modelo só devolveu
   * o id de uma rota cadastrada, e o que vale é o que está cadastrado agora.
   * Id desconhecido ou ausente cai na rota padrão; sem rota padrão, no handoff
   * de sempre (undefined). A pessoa é conferida de novo no ownership.
   */
  private async resolveHandoffRouting(
    action: InboxGovernedActionEntity,
    decision: InboxAgentDecisionEntity,
  ): Promise<HandoffRouting | undefined> {
    if (!decision.agentId) return undefined;
    const agent = await this.dataSource
      .getRepository(LeadFlowAgentEntity)
      .findOneBy({
        id: decision.agentId,
        tenantId: decision.tenantId,
        workspaceId: decision.workspaceId,
        status: LeadFlowAgentStatus.Active,
      });
    if (!agent) return undefined;
    const picked = pickHandoffRoute(
      activeHandoffRoutes(agent.type, agent.handoffPolicy),
      (decision.proposal as { handoff_route_id?: unknown } | null)
        ?.handoff_route_id,
    );
    if (!picked.route || picked.source === 'none') return undefined;
    if (picked.route.targetType === 'pipeline') {
      return {
        routeId: picked.route.id,
        source: picked.source,
        targetType: 'pipeline',
        userId: null,
        pipelineId: picked.route.targetId,
        stageId: picked.route.stageId ?? null,
        idempotencyKey: `handoff:${action.id}:route-pipeline`,
        agentId: agent.id,
      };
    }
    return {
      routeId: picked.route.id,
      source: picked.source,
      targetType: 'user',
      userId: picked.route.targetId,
    };
  }

  private async resolveHandoffTransfer(
    action: InboxGovernedActionEntity,
    decision: InboxAgentDecisionEntity,
  ) {
    if (!decision.agentId) return undefined;
    const agent = await this.dataSource
      .getRepository(LeadFlowAgentEntity)
      .findOneBy({
        id: decision.agentId,
        tenantId: action.tenantId,
        workspaceId: action.workspaceId,
        status: LeadFlowAgentStatus.Active,
      });
    if (
      !agent?.publishedVersionId ||
      agent.handoffPolicy?.transferOpportunityOnHandoff !== true
    ) {
      return undefined;
    }
    return {
      pipelineId:
        typeof agent.handoffPolicy.targetPipelineId === 'string'
          ? agent.handoffPolicy.targetPipelineId
          : null,
      stageId:
        typeof agent.handoffPolicy.targetStageId === 'string'
          ? agent.handoffPolicy.targetStageId
          : null,
      idempotencyKey: `handoff:${action.id}:pipeline-transfer`,
      agentId: agent.id,
    };
  }

  private async claim(workerId: string): Promise<string | null> {
    return this.dataSource.transaction(async (manager) => {
      const rows = await manager.query<Array<{ id: string }>>(
        `SELECT id FROM inbox_governed_actions
          WHERE policy_outcome = 'allowed' AND (
            status = 'planned'
            OR (status = 'claimed' AND claimed_at < now() - interval '2 minutes')
          )
          ORDER BY
            CASE action_type
              WHEN 'ensure_contact' THEN 0
              WHEN 'ensure_opportunity' THEN 1
              WHEN 'schedule_appointment' THEN 2
              WHEN 'reply' THEN 3
              WHEN 'set_stage' THEN 4
              WHEN 'handoff' THEN 6
              ELSE 5
            END,
            created_at, id
          FOR UPDATE SKIP LOCKED LIMIT 1`,
      );
      if (!rows[0]) return null;
      await manager
        .getRepository(InboxGovernedActionEntity)
        .update(rows[0].id, {
          status: 'claimed',
          claimedAt: new Date(),
          claimedBy: workerId,
          attempts: () => 'attempts + 1',
        });
      return rows[0].id;
    });
  }

  private async ensureContact(
    action: InboxGovernedActionEntity,
    snapshot: InboxConversationEntity,
  ): Promise<{ contactId: string; contactOutcome: 'created' | 'reused' }> {
    if (snapshot.source === 'instagram') {
      await this.instagramEnrichment?.refreshProfiles([snapshot]);
    } else if (snapshot.source === 'facebook_messenger') {
      await this.messengerEnrichment?.enrichMissingProfiles([snapshot]);
    }
    return this.dataSource.transaction(async (manager) => {
      await this.assertWorkspaceControl(manager, action, 'crm_enabled');
      const conversation = await manager
        .getRepository(InboxConversationEntity)
        .findOne({
          where: {
            id: snapshot.id,
            tenantId: action.tenantId,
            workspaceId: action.workspaceId,
          },
          lock: { mode: 'pessimistic_write' },
        });
      if (!conversation?.channelId || !conversation.externalThreadId)
        throw new Error('canonical_identity_missing');
      if (conversation.contactId) {
        linkPlaybookProgress(conversation, {
          contactId: conversation.contactId,
        });
        await manager.getRepository(InboxConversationEntity).save(conversation);
        await this.ensureLeadFlowMembership(
          manager,
          action,
          conversation.channelId,
          conversation.contactId,
        );
        return { contactId: conversation.contactId, contactOutcome: 'reused' };
      }
      const channel = await manager
        .getRepository(InboxChannelEntity)
        .findOneBy({
          id: conversation.channelId,
          tenantId: action.tenantId,
          workspaceId: action.workspaceId,
        });
      const canonical = resolveCanonicalIdentity(
        channel?.type,
        conversation.externalThreadId,
      );
      const { identity } = canonical;
      const externalIdentityHash = createHash('sha256')
        .update(identity)
        .digest('hex');
      await manager.query(
        `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
        [
          `${action.tenantId}:${action.workspaceId}:${conversation.channelId}:${externalIdentityHash}`,
        ],
      );
      const existing = await manager
        .getRepository(InboxChannelContactIdentityEntity)
        .findOneBy({
          tenantId: action.tenantId,
          workspaceId: action.workspaceId,
          channelId: conversation.channelId,
          externalIdentityHash,
        });
      if (existing) {
        conversation.contactId = existing.contactId;
        linkPlaybookProgress(conversation, { contactId: existing.contactId });
        await manager.getRepository(InboxConversationEntity).save(conversation);
        await this.ensureLeadFlowMembership(
          manager,
          action,
          conversation.channelId,
          existing.contactId,
        );
        return { contactId: existing.contactId, contactOutcome: 'reused' };
      }
      const contactMatches =
        canonical.identityType === 'phone'
          ? await manager.query<Array<{ id: string; status: string }>>(
              `SELECT DISTINCT contact.id, contact.status
           FROM contacts contact
           JOIN contact_methods method
             ON method.contact_id = contact.id
            AND method.tenant_id = contact.tenant_id
            AND method.workspace_id = contact.workspace_id
          WHERE contact.tenant_id = $1 AND contact.workspace_id = $2
            AND method.type IN ('phone', 'whatsapp')
            AND regexp_replace(method.value, '\\D', '', 'g') = $3`,
              [action.tenantId, action.workspaceId, identity.slice(1)],
            )
          : [];
      if (contactMatches.length > 1)
        throw new Error('canonical_identity_ambiguous');
      if (contactMatches[0]?.status === 'archived')
        throw new Error('canonical_contact_archived');
      if (contactMatches[0]) {
        await manager.getRepository(InboxChannelContactIdentityEntity).save({
          tenantId: action.tenantId,
          workspaceId: action.workspaceId,
          channelId: conversation.channelId,
          contactId: contactMatches[0].id,
          externalIdentityHash,
          identityType: canonical.identityType,
          provenance: {
            source: 'existing_contact_method',
            governedActionId: action.id,
          },
        });
        conversation.contactId = contactMatches[0].id;
        linkPlaybookProgress(conversation, { contactId: contactMatches[0].id });
        await manager.getRepository(InboxConversationEntity).save(conversation);
        await this.ensureLeadFlowMembership(
          manager,
          action,
          conversation.channelId,
          contactMatches[0].id,
        );
        return {
          contactId: contactMatches[0].id,
          contactOutcome: 'reused',
        };
      }
      const latestInbound =
        canonical.identityType !== 'phone'
          ? await manager.getRepository(InboxMessageEntity).findOne({
              where: {
                tenantId: action.tenantId,
                workspaceId: action.workspaceId,
                conversationId: conversation.id,
                direction: 'inbound',
              },
              order: { occurredAt: 'DESC', id: 'DESC' },
            })
          : null;
      const profile = canonicalContactProfile(
        conversation,
        latestInbound?.metadata,
      );
      const contactPhone =
        canonical.identityType === 'phone' ? identity : profile.phone;
      if (!profile.realName || (!contactPhone && !profile.email)) {
        throw new Error('contact_basic_data_missing');
      }
      if (canonical.identityType !== 'phone') {
        conversation.metadata = {
          ...conversation.metadata,
          contactName: profile.realName,
          ...(contactPhone ? { contactPhone } : {}),
          ...(profile.email ? { contactEmail: profile.email } : {}),
          ...(profile.username ? { username: profile.username } : {}),
        };
      }
      const contact = await manager.getRepository(ContactEntity).save({
        tenantId: action.tenantId,
        workspaceId: action.workspaceId,
        type: 'person',
        displayName: profile.realName,
        firstName: null,
        lastName: null,
        legalName: null,
        documentType: null,
        documentNumber: null,
        jobTitle: null,
        companyContactId: null,
        source: canonical.source,
        businessMode: contactBusinessMode(conversation.businessMode),
        lifecycleStage: 'lead',
        lifecycleStages: ['lead'],
        status: 'active',
        ownerUserId: null,
        createdByUserId: null,
        notes: null,
      });
      await manager.getRepository(ContactMethodEntity).save({
        tenantId: action.tenantId,
        workspaceId: action.workspaceId,
        contactId: contact.id,
        type: canonical.methodType,
        value:
          canonical.methodType === 'instagram' && profile.username
            ? `@${profile.username}`
            : canonical.identityType === 'phone'
              ? identity
              : identity.split(':').at(-1)!,
        label: `LeadFlow ${channel?.type === 'instagram' ? 'Instagram' : channel?.type === 'facebook_messenger' ? 'Messenger' : canonical.source === 'leadflow_sms' ? 'SMS' : 'WhatsApp'}`,
        isPrimary: true,
        verifiedAt: null,
      });
      if (
        canonical.identityType !== 'phone' &&
        (contactPhone || profile.email)
      ) {
        await manager.getRepository(ContactMethodEntity).save({
          tenantId: action.tenantId,
          workspaceId: action.workspaceId,
          contactId: contact.id,
          type: contactPhone ? 'phone' : 'email',
          value: contactPhone ?? profile.email!,
          label: contactPhone ? 'Telefone' : 'E-mail',
          isPrimary: false,
          verifiedAt: null,
        });
      }
      await manager.getRepository(InboxChannelContactIdentityEntity).save({
        tenantId: action.tenantId,
        workspaceId: action.workspaceId,
        channelId: conversation.channelId,
        contactId: contact.id,
        externalIdentityHash,
        identityType: canonical.identityType,
        provenance: {
          source: 'canonical_inbound_identity',
          governedActionId: action.id,
        },
      });
      conversation.contactId = contact.id;
      linkPlaybookProgress(conversation, { contactId: contact.id });
      await manager.getRepository(InboxConversationEntity).save(conversation);
      await this.ensureLeadFlowMembership(
        manager,
        action,
        conversation.channelId,
        contact.id,
      );
      await this.auditCreatedEntity(manager, action, 'contact', contact.id);
      return { contactId: contact.id, contactOutcome: 'created' };
    });
  }

  private async ensureLeadFlowMembership(
    manager: EntityManager,
    action: InboxGovernedActionEntity,
    channelId: string,
    contactId: string,
  ) {
    await ensureLeadFlowContactMembership(
      manager,
      action,
      channelId,
      contactId,
    );
  }

  private async ensureOpportunity(
    action: InboxGovernedActionEntity,
    snapshot: InboxConversationEntity,
  ): Promise<{
    opportunityId: string;
    opportunityOutcome: 'created' | 'reused' | 'reconverted';
  }> {
    return this.dataSource.transaction(async (manager) => {
      await this.assertWorkspaceControl(manager, action, 'crm_enabled');
      const conversation = await manager
        .getRepository(InboxConversationEntity)
        .findOne({
          where: {
            id: snapshot.id,
            tenantId: action.tenantId,
            workspaceId: action.workspaceId,
          },
          lock: { mode: 'pessimistic_write' },
        });
      if (!conversation || conversation.qualificationStatus !== 'qualified')
        throw new Error('lead_not_eligible');
      await manager.query(
        `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
        [
          `${action.tenantId}:${action.workspaceId}:${conversation.id}:opportunity`,
        ],
      );
      const active = await manager
        .getRepository(CrmOpportunityEntity)
        .createQueryBuilder('opportunity')
        .setLock('pessimistic_write')
        .where('opportunity.tenant_id = :tenantId', action)
        .andWhere('opportunity.workspace_id = :workspaceId', action)
        .andWhere('opportunity.inbox_conversation_id = :conversationId', {
          conversationId: conversation.id,
        })
        .andWhere("opportunity.status = 'open'")
        .andWhere('opportunity.deleted_at IS NULL')
        .orderBy('opportunity.created_at', 'DESC')
        .take(2)
        .getMany();
      if (active.length > 1) throw new Error('multiple_active_opportunities');
      const existing = active[0];
      if (existing && existing.businessMode !== conversation.businessMode)
        throw new Error('active_opportunity_incompatible');
      const contactOutcome = await this.contactOutcomeForDecision(
        manager,
        action,
      );
      if (existing) {
        existing.metadata = {
          ...existing.metadata,
          leadflowContactProfile: canonicalContactProfile(conversation),
        };
        existing.operationalStatus = conversation.ownershipState;
        if (
          conversation.ownershipState === 'human_active' &&
          conversation.assignedUserId
        ) {
          existing.assignedUserId = conversation.assignedUserId;
        }
        existing.businessContext = {
          ...existing.businessContext,
          contactResolution: {
            status: 'linked',
            outcome: contactOutcome,
            contactId: conversation.contactId,
          },
          opportunityResolution: {
            outcome: 'reused',
            governedActionId: action.id,
          },
        };
        if (this.opportunityCommands) {
          await this.opportunityCommands.updateWithinTransaction(
            manager,
            {
              tenantId: action.tenantId,
              workspaceId: action.workspaceId,
            },
            existing,
            {
              actor: { type: 'automation' },
              idempotencyKey: `governed:${action.id}:opportunity-reused`,
              correlationId: action.id,
              causationId: action.decisionId,
              policyVersion: action.policyVersion,
              reason: 'governed_autonomy',
            },
          );
        } else {
          await manager.getRepository(CrmOpportunityEntity).save(existing);
        }
        conversation.opportunityId = existing.id;
        linkPlaybookProgress(conversation, { opportunityId: existing.id });
        await manager.getRepository(InboxConversationEntity).save(conversation);
        return { opportunityId: existing.id, opportunityOutcome: 'reused' };
      }
      const terminalSource = await manager
        .getRepository(CrmOpportunityEntity)
        .createQueryBuilder('opportunity')
        .setLock('pessimistic_write')
        .where('opportunity.tenant_id = :tenantId', action)
        .andWhere('opportunity.workspace_id = :workspaceId', action)
        .andWhere('opportunity.inbox_conversation_id = :conversationId', {
          conversationId: conversation.id,
        })
        .andWhere("opportunity.status <> 'open'")
        .andWhere('opportunity.deleted_at IS NULL')
        .orderBy(
          'CASE WHEN opportunity.id = :primaryOpportunityId THEN 0 ELSE 1 END',
          'ASC',
        )
        .addOrderBy('opportunity.created_at', 'DESC')
        .setParameter(
          'primaryOpportunityId',
          conversation.opportunityId ?? '00000000-0000-0000-0000-000000000000',
        )
        .getOne();
      if (!conversation.contactId) throw new Error('contact_missing');
      const routedCrmTarget = await resolveRoutedCrmTarget(manager, {
        tenantId: action.tenantId,
        workspaceId: action.workspaceId,
        channelId: conversation.channelId,
        businessMode: conversation.businessMode,
      });
      if (!routedCrmTarget.ok) throw new Error(routedCrmTarget.errorCode);
      const { pipeline, initialStage: stage, channel } = routedCrmTarget;
      const contact = await manager.getRepository(ContactEntity).findOneBy({
        id: conversation.contactId,
        tenantId: action.tenantId,
        workspaceId: action.workspaceId,
      });
      const primaryMethod = await manager
        .getRepository(ContactMethodEntity)
        .findOne({
          where: {
            tenantId: action.tenantId,
            workspaceId: action.workspaceId,
            contactId: conversation.contactId,
            isPrimary: true,
          },
          order: { createdAt: 'ASC' },
        });
      const source =
        channel?.type === 'whatsapp' ? 'whatsapp' : conversation.source;
      const routedClientId =
        typeof channel.metadata?.clientId === 'string'
          ? channel.metadata.clientId
          : null;
      const opportunityCandidate = manager
        .getRepository(CrmOpportunityEntity)
        .create({
          tenantId: action.tenantId,
          workspaceId: action.workspaceId,
          agencyClientId: conversation.agencyClientId,
          companyContextId: conversation.companyContextId,
          scopeKind: conversation.scopeKind,
          pipelineId: pipeline.id,
          stageId: stage.id,
          contactId: conversation.contactId,
          contactName:
            contact?.displayName ??
            canonicalContactProfile(conversation).displayName,
          contactEmail: null,
          contactPhone:
            primaryMethod?.type === 'phone' ||
            primaryMethod?.type === 'whatsapp'
              ? primaryMethod.value
              : null,
          inboxConversationId: conversation.id,
          sourceOpportunityId: terminalSource?.id ?? null,
          title:
            `LeadFlow — ${contact?.displayName ?? canonicalContactProfile(conversation).displayName}`.slice(
              0,
              180,
            ),
          description: null,
          valueAmount: null,
          currency: 'BRL',
          status: 'open',
          priority: conversation.priority,
          source,
          businessMode: conversation.businessMode,
          operationalStatus: conversation.ownershipState,
          businessContext: {
            origin: 'leadflow_inbox',
            acquisitionChannel: source,
            channelId: conversation.channelId,
            governedActionId: action.id,
            contactResolution: {
              status: 'linked',
              outcome: contactOutcome,
              contactId: conversation.contactId,
            },
            opportunityResolution: {
              outcome: terminalSource ? 'reconverted' : 'created',
              governedActionId: action.id,
              ...(terminalSource
                ? { sourceOpportunityId: terminalSource.id }
                : {}),
            },
          },
          assignedUserId:
            conversation.ownershipState === 'human_active'
              ? conversation.assignedUserId
              : null,
          expectedCloseDate: null,
          nextFollowUpAt: null,
          lastActivityAt: null,
          wonAt: null,
          lostAt: null,
          lostReason: null,
          cardColor: null,
          sortOrder: 0,
          visibility: 'workspace',
          // The agent qualified this conversation and wrote the follow-up
          // drafts along with its reply, so the card starts automatic: the
          // cadence has both a reason to run and something to say.
          followMode: 'automatic',
          followMessage: null,
          followSendAutomatically: false,
          rowVersion: 1,
          metadata: {
            createdBy: 'governed_autonomy',
            leadflowContactProfile: canonicalContactProfile(conversation),
            conversionKey: readConversionKey(conversation.metadata),
            sourceProvenance: 'canonical_inbound_channel',
            operatingMode: routedClientId ? 'client' : 'agency',
            clientId: routedClientId,
          },
        });
      let opportunity: CrmOpportunityEntity;
      if (terminalSource) {
        if (!this.opportunityCommands)
          throw new Error('crm_command_unavailable');
        opportunity =
          await this.opportunityCommands.reconvertOpportunityWithinTransaction(
            manager,
            {
              tenantId: action.tenantId,
              workspaceId: action.workspaceId,
            },
            terminalSource.id,
            opportunityCandidate,
            {
              actor: { type: 'automation' },
              idempotencyKey: `governed:${action.id}:opportunity-reconverted`,
              correlationId: action.id,
              causationId: action.decisionId,
              policyVersion: action.policyVersion,
              reason: 'new_conversion',
              metadata: { governedActionId: action.id },
            },
          );
      } else {
        opportunity = await manager
          .getRepository(CrmOpportunityEntity)
          .save(opportunityCandidate);
      }
      if (this.opportunityCommands && !terminalSource) {
        await this.opportunityCommands.appendHistory(
          manager,
          {
            tenantId: action.tenantId,
            workspaceId: action.workspaceId,
          },
          {
            opportunity,
            actor: { type: 'automation' },
            eventType: 'opportunity_created',
            title: 'Oportunidade criada por automação governada',
            afterData: {
              opportunityId: opportunity.id,
              pipelineId: opportunity.pipelineId,
              stageId: opportunity.stageId,
              status: opportunity.status,
              rowVersion: opportunity.rowVersion,
            },
            idempotencyKey: `governed:${action.id}:opportunity-created`,
            correlationId: action.id,
            causationId: action.decisionId,
            policyVersion: action.policyVersion,
            reason: 'governed_autonomy',
          },
        );
      }
      conversation.opportunityId = opportunity.id;
      linkPlaybookProgress(conversation, { opportunityId: opportunity.id });
      await manager.getRepository(InboxConversationEntity).save(conversation);
      await this.auditCreatedEntity(
        manager,
        action,
        'opportunity',
        opportunity.id,
      );
      return {
        opportunityId: opportunity.id,
        opportunityOutcome: terminalSource ? 'reconverted' : 'created',
      };
    });
  }

  private async contactOutcomeForDecision(
    manager: EntityManager,
    action: InboxGovernedActionEntity,
  ): Promise<'created' | 'reused'> {
    const contactAction = await manager
      .getRepository(InboxGovernedActionEntity)
      .findOneBy({
        tenantId: action.tenantId,
        workspaceId: action.workspaceId,
        decisionId: action.decisionId,
        actionType: 'ensure_contact',
      });
    return contactAction?.applicationResult?.contactOutcome === 'created'
      ? 'created'
      : 'reused';
  }

  private async auditCreatedEntity(
    manager: EntityManager,
    action: InboxGovernedActionEntity,
    entityType: 'contact' | 'opportunity',
    entityId: string,
  ) {
    await manager.getRepository(InboxConversationEventEntity).save({
      tenantId: action.tenantId,
      workspaceId: action.workspaceId,
      conversationId: action.conversationId,
      eventType: `governed_${entityType}_linked`,
      actorType: 'system',
      actorUserId: null,
      payload: {
        actionId: action.id,
        policyVersion: action.policyVersion,
        entityId,
      },
    });
    await manager.getRepository(InboxDomainOutboxEntity).save({
      tenantId: action.tenantId,
      workspaceId: action.workspaceId,
      aggregateType: `inbox_${entityType}`,
      aggregateId: entityId,
      eventName: `leadflow.inbox.${entityType}.linked`,
      eventVersion: 1,
      idempotencyKey: `governed-action:${action.id}:${entityType}`,
      payload: {
        conversationId: action.conversationId,
        actionId: action.id,
        entityId,
      },
      publishedAt: null,
      status: 'pending',
      attempts: 0,
      availableAt: new Date(),
      lockedAt: null,
      lockedBy: null,
      lastError: null,
      deadLetteredAt: null,
      updatedAt: new Date(),
    });
  }

  private async applyCrm(
    action: InboxGovernedActionEntity,
    decision: InboxAgentDecisionEntity,
    conversation: InboxConversationEntity,
  ): Promise<Record<string, unknown>> {
    return this.dataSource.transaction(async (manager) => {
      await this.assertWorkspaceControl(manager, action, 'crm_enabled');
      const lockedConversation = await manager
        .getRepository(InboxConversationEntity)
        .findOne({
          where: {
            id: conversation.id,
            tenantId: action.tenantId,
            workspaceId: action.workspaceId,
          },
          lock: { mode: 'pessimistic_write' },
        });
      if (
        !lockedConversation ||
        lockedConversation.ownershipVersion !== action.ownershipVersion ||
        lockedConversation.ownershipState !== 'ai_active'
      )
        throw new Error('ownership_changed');
      const latestInbound = await manager
        .getRepository(InboxMessageEntity)
        .findOne({
          where: {
            tenantId: action.tenantId,
            workspaceId: action.workspaceId,
            conversationId: action.conversationId,
            direction: 'inbound',
          },
          order: { occurredAt: 'DESC', createdAt: 'DESC' },
        });
      const expectedInboundId =
        typeof decision.contextSnapshot?.latestInboundId === 'string'
          ? decision.contextSnapshot.latestInboundId
          : null;
      if (expectedInboundId && expectedInboundId !== latestInbound?.id)
        throw new Error('decision_context_stale');
      const opportunity = await manager
        .getRepository(CrmOpportunityEntity)
        .findOne({
          where: lockedConversation.opportunityId
            ? {
                id: lockedConversation.opportunityId,
                tenantId: action.tenantId,
                workspaceId: action.workspaceId,
              }
            : {
                inboxConversationId: lockedConversation.id,
                tenantId: action.tenantId,
                workspaceId: action.workspaceId,
              },
          lock: { mode: 'pessimistic_write' },
        });
      const planned = this.plannedAction(decision, action.actionKey);
      if (!opportunity || !planned || planned.allowed !== true)
        throw new Error('canonical_target_unresolved');
      if (opportunity.inboxConversationId !== lockedConversation.id)
        throw new Error('opportunity_conversation_link_invalid');
      const value = typeof planned.value === 'string' ? planned.value : null;
      let stageMoved = false;
      if (
        lockedConversation.source === 'whatsapp' &&
        opportunity.metadata?.createdBy === 'governed_autonomy' &&
        opportunity.metadata?.sourceProvenance !== 'human'
      ) {
        opportunity.source = 'whatsapp';
        opportunity.businessContext = {
          ...opportunity.businessContext,
          acquisitionChannel: 'whatsapp',
        };
      }
      if (action.actionType === 'set_stage') {
        if (!this.opportunityCommands)
          throw new Error('crm_command_authority_unavailable');
        const opportunityId = safeRecordString(planned.opportunityId);
        const fromStageId = safeRecordString(planned.fromStageId);
        const toStageId = safeRecordString(planned.stageId);
        const policyId = safeRecordString(planned.transitionPolicyId);
        const reasonCode = safeRecordString(planned.reasonCode);
        const policyVersion = Number(planned.transitionPolicyVersion);
        const expectedVersion = Number(planned.opportunityRowVersion);
        const evidenceRefs = Array.isArray(planned.evidenceRefs)
          ? planned.evidenceRefs.filter(
              (ref): ref is string => typeof ref === 'string',
            )
          : [];
        const allowedEvidenceRefs = Array.isArray(
          decision.contextSnapshot?.allowedEvidenceRefs,
        )
          ? decision.contextSnapshot.allowedEvidenceRefs.filter(
              (ref): ref is string => typeof ref === 'string',
            )
          : [];
        if (
          !opportunityId ||
          opportunityId !== opportunity.id ||
          !fromStageId ||
          fromStageId !== opportunity.stageId ||
          !toStageId ||
          !policyId ||
          !reasonCode ||
          !Number.isInteger(policyVersion) ||
          !Number.isInteger(expectedVersion)
        ) {
          throw new Error('stage_transition_proposal_stale');
        }
        if (
          evidenceRefs.length === 0 ||
          evidenceRefs.some((ref) => !allowedEvidenceRefs.includes(ref))
        ) {
          throw new Error('decision_evidence_invalid');
        }
        const publishedPolicy = await manager
          .getRepository(CrmStageTransitionPolicyEntity)
          .findOne({
            where: {
              id: policyId,
              tenantId: action.tenantId,
              workspaceId: action.workspaceId,
              pipelineId: opportunity.pipelineId,
              fromStageId,
              toStageId,
              status: 'published',
              version: policyVersion,
              deletedAt: IsNull(),
            },
            lock: { mode: 'pessimistic_read' },
          });
        if (!publishedPolicy) throw new Error('transition_policy_stale');
        if (!publishedPolicy.allowedActors.includes('ai'))
          throw new Error('transition_actor_not_allowed');
        const moved = await this.opportunityCommands.moveStageWithinTransaction(
          manager,
          {
            tenantId: action.tenantId,
            workspaceId: action.workspaceId,
          },
          opportunity.id,
          toStageId,
          {
            actor: { type: 'ai', agentId: decision.agentId },
            expectedVersion,
            expectedTransitionPolicyId: policyId,
            expectedTransitionPolicyVersion: policyVersion,
            idempotencyKey: `governed:${action.id}:stage`,
            correlationId: action.id,
            causationId: action.decisionId,
            reason: reasonCode,
            metadata: {
              governedActionId: action.id,
              evidenceRefs,
              proposalConfidence: planned.confidence,
            },
          },
        );
        Object.assign(opportunity, moved.opportunity);
        stageMoved = true;
      } else if (action.actionType === 'set_summary' && value) {
        setGovernedBusinessContextField(
          opportunity,
          'agentSummary',
          value,
          decision.id,
          action,
        );
      } else if (action.actionType === 'set_service' && value) {
        setGovernedBusinessContextField(
          opportunity,
          'service',
          value,
          decision.id,
          action,
        );
      } else if (
        action.actionType === 'set_urgency' &&
        value &&
        ['low', 'normal', 'high', 'urgent'].includes(value)
      ) {
        setGovernedBusinessContextField(
          opportunity,
          'urgency',
          value,
          decision.id,
          action,
        );
        opportunity.priority = value;
      } else if (action.actionType === 'add_tag' && value) {
        await this.assignExistingTag(
          manager,
          action,
          opportunity.id,
          slug(value),
        );
      } else if (action.actionType === 'set_fact' && value) {
        const target =
          typeof planned.crmTarget === 'string' ? planned.crmTarget : '';
        if (!/^business_context\.[a-zA-Z0-9_.-]{1,100}$/.test(target))
          throw new Error('fact_target_not_allowed');
        const field = target.slice('business_context.'.length);
        const typedValue = canonicalFactValue(value, planned.valueType);
        if (typedValue === null) throw new Error('fact_value_invalid');
        setGovernedBusinessContextField(
          opportunity,
          field,
          typedValue,
          decision.id,
          action,
        );
      } else {
        throw new Error('automatic_crm_action_not_supported');
      }
      if (this.opportunityCommands && !stageMoved) {
        await this.opportunityCommands.updateWithinTransaction(
          manager,
          {
            tenantId: action.tenantId,
            workspaceId: action.workspaceId,
          },
          opportunity,
          {
            actor: { type: 'automation' },
            idempotencyKey: `governed:${action.id}:crm`,
            correlationId: action.id,
            causationId: action.decisionId,
            policyVersion: action.policyVersion,
            reason: 'governed_autonomy',
          },
        );
      } else if (!stageMoved) {
        await manager.getRepository(CrmOpportunityEntity).save(opportunity);
      }
      await manager.getRepository(InboxConversationEventEntity).save({
        id: action.auditRef,
        tenantId: action.tenantId,
        workspaceId: action.workspaceId,
        conversationId: action.conversationId,
        eventType: 'governed_action_applied',
        actorType: 'system',
        actorUserId: null,
        payload: {
          actionId: action.id,
          actionType: action.actionType,
          policyVersion: action.policyVersion,
          opportunityId: opportunity.id,
        },
      });
      await manager.getRepository(InboxDomainOutboxEntity).save({
        tenantId: action.tenantId,
        workspaceId: action.workspaceId,
        aggregateType: 'inbox_governed_action',
        aggregateId: action.id,
        eventName: 'leadflow.inbox.governed_action.applied',
        eventVersion: 1,
        idempotencyKey: `governed-action:${action.id}:applied`,
        payload: {
          conversationId: action.conversationId,
          actionId: action.id,
          actionType: action.actionType,
          opportunityId: opportunity.id,
        },
        publishedAt: null,
        status: 'pending',
        attempts: 0,
        availableAt: new Date(),
        lockedAt: null,
        lockedBy: null,
        lastError: null,
        deadLetteredAt: null,
        updatedAt: new Date(),
      });
      return { opportunityId: opportunity.id };
    });
  }

  /**
   * The agent's request for an appointment (AG6): one `pending` item in the
   * agenda for the conversation, never a confirmed time. It runs before the
   * handoff (the claim order puts the handoff last), while the AI still owns the
   * conversation, and under the same lock and staleness guards as the CRM writes.
   */
  private async requestAppointment(
    action: InboxGovernedActionEntity,
    decision: InboxAgentDecisionEntity,
    conversation: InboxConversationEntity,
  ): Promise<Record<string, unknown>> {
    const planned = this.plannedAction(decision, action.actionKey);
    const appointment = planned?.appointment as
      | { preference?: unknown; subject?: unknown }
      | undefined;
    if (!planned || planned.allowed !== true || !appointment)
      throw new Error('appointment_request_invalid');
    const preference = safeRecordString(appointment.preference) || null;
    const subject = safeRecordString(appointment.subject) || null;
    if (!preference && !subject) throw new Error('appointment_request_invalid');
    const assignedUserId = await this.resolveRequestAssignee(
      action,
      decision,
      conversation,
    );
    return this.dataSource.transaction(async (manager) => {
      const { locked, contact, opportunityId } = await this.lockForAppointment(
        manager,
        action,
        decision,
      );
      const result = await createAgentAppointmentRequest(manager, {
        conversation: locked,
        preference,
        subject,
        contactName: contact?.displayName ?? null,
        opportunityId,
        assignedUserId,
        agentId: decision.agentId ?? null,
        decisionId: decision.id,
      });
      if (!result) throw new Error('appointments_addon_disabled');
      await manager.getRepository(InboxConversationEventEntity).save({
        id: action.auditRef,
        tenantId: action.tenantId,
        workspaceId: action.workspaceId,
        conversationId: action.conversationId,
        eventType: 'appointment_requested',
        actorType: 'system',
        actorUserId: null,
        payload: {
          actionId: action.id,
          policyVersion: action.policyVersion,
          appointmentId: result.itemId,
          created: result.created,
        },
      });
      return { appointmentId: result.itemId, created: result.created };
    });
  }

  /**
   * The guards every agenda write of the agent shares: the CRM switch, the
   * conversation locked at the ownership version the decision was made at, and
   * a decision that still describes the latest inbound message.
   */
  private async lockForAppointment(
    manager: EntityManager,
    action: InboxGovernedActionEntity,
    decision: InboxAgentDecisionEntity,
  ) {
    await this.assertWorkspaceControl(manager, action, 'crm_enabled');
    const locked = await manager
      .getRepository(InboxConversationEntity)
      .findOne({
        where: {
          id: action.conversationId,
          tenantId: action.tenantId,
          workspaceId: action.workspaceId,
        },
        lock: { mode: 'pessimistic_write' },
      });
    if (
      !locked ||
      locked.ownershipVersion !== action.ownershipVersion ||
      locked.ownershipState !== 'ai_active'
    )
      throw new Error('ownership_changed');
    const latestInbound = await manager
      .getRepository(InboxMessageEntity)
      .findOne({
        where: {
          tenantId: action.tenantId,
          workspaceId: action.workspaceId,
          conversationId: action.conversationId,
          direction: 'inbound',
        },
        order: { occurredAt: 'DESC', createdAt: 'DESC' },
      });
    const expectedInboundId =
      typeof decision.contextSnapshot?.latestInboundId === 'string'
        ? decision.contextSnapshot.latestInboundId
        : null;
    if (expectedInboundId && expectedInboundId !== latestInbound?.id)
      throw new Error('decision_context_stale');
    const contact = locked.contactId
      ? await manager.getRepository(ContactEntity).findOneBy({
          id: locked.contactId,
          tenantId: action.tenantId,
          workspaceId: action.workspaceId,
        })
      : null;
    const opportunityId =
      locked.opportunityId ??
      (
        await manager.getRepository(CrmOpportunityEntity).findOne({
          where: {
            inboxConversationId: locked.id,
            tenantId: action.tenantId,
            workspaceId: action.workspaceId,
          },
          order: { createdAt: 'DESC' },
        })
      )?.id ??
      null;
    return { locked, contact, opportunityId };
  }

  /** The company's LeadFlow settings the deciding agent runs on. */
  private async settingsOf(
    decision: InboxAgentDecisionEntity,
  ): Promise<LeadFlowClientSettingsEntity | null> {
    const agent = decision.agentId
      ? await this.dataSource.getRepository(LeadFlowAgentEntity).findOneBy({
          id: decision.agentId,
          tenantId: decision.tenantId,
          workspaceId: decision.workspaceId,
        })
      : null;
    const settings = await this.dataSource
      .getRepository(LeadFlowClientSettingsEntity)
      .findOne({
        where: agent?.settingsId
          ? {
              id: agent.settingsId,
              tenantId: decision.tenantId,
              workspaceId: decision.workspaceId,
            }
          : {
              tenantId: decision.tenantId,
              workspaceId: decision.workspaceId,
              contextType: LeadFlowSettingsContextType.Agency,
              agencyClientId: IsNull(),
            },
      });
    return settings;
  }

  /**
   * The agent books the slot the contact chose (AG7). The conflict check and
   * the insert are one transaction under the agenda's lock, so two contacts
   * choosing the same time cannot both get it. Whatever happens, the result
   * carries the text the contact will read: "confirmed" only exists in the
   * outcome where the item does.
   *
   * No domain outcome is an error: a taken slot answers with other times, and
   * nothing free at all becomes a request for the team (AG6), so the contact is
   * never left without an answer.
   */
  private async scheduleAppointment(
    action: InboxGovernedActionEntity,
    decision: InboxAgentDecisionEntity,
    conversation: InboxConversationEntity,
  ): Promise<Record<string, unknown>> {
    const planned = this.plannedAction(decision, action.actionKey);
    const schedule = planned?.schedule as
      | { slotId?: unknown; subject?: unknown; language?: unknown }
      | undefined;
    const slotId = safeRecordString(schedule?.slotId).trim();
    if (!planned || planned.allowed !== true || !slotId)
      throw new Error('schedule_appointment_invalid');
    const subject = safeRecordString(schedule?.subject) || null;
    const language = agendaLanguageOf(safeRecordString(schedule?.language));
    const settings = await this.settingsOf(decision);
    const { availability, closedDates } = agendaRulesFromSettings(
      settings?.metadata,
      settings?.companyContextPublished,
    );
    const assignedUserId = await this.resolveRequestAssignee(
      action,
      decision,
      conversation,
    );
    return this.dataSource.transaction(async (manager) => {
      const { locked, contact, opportunityId } = await this.lockForAppointment(
        manager,
        action,
        decision,
      );
      const outcome = availability
        ? await bookAgentAppointment(manager, {
            conversation: locked,
            availability,
            closedDates,
            slotId,
            subject,
            contactName: contact?.displayName ?? null,
            opportunityId,
            preferredAssigneeId: assignedUserId,
            agentId: decision.agentId ?? null,
            decisionId: decision.id,
          })
        : null;
      const timezone = availability?.timezone ?? 'UTC';
      let result: Record<string, unknown>;
      if (outcome?.status === 'booked') {
        result = {
          outcome: 'booked',
          appointmentId: outcome.itemId,
          startAt: outcome.startAt.toISOString(),
          endAt: outcome.endAt.toISOString(),
          assigneeUserId: outcome.assigneeUserId,
          replyText: composeBookingReply(
            {
              kind: 'booked',
              label: slotLabel(outcome.startAt, timezone, language),
            },
            language,
          ),
        };
      } else if (outcome?.status === 'already_scheduled') {
        result = {
          outcome: 'already_scheduled',
          appointmentId: outcome.itemId,
          startAt: outcome.startAt.toISOString(),
          replyText: composeBookingReply(
            {
              kind: 'already_scheduled',
              label: slotLabel(outcome.startAt, timezone, language),
            },
            language,
          ),
        };
      } else if (outcome && outcome.alternatives.length > 0) {
        result = {
          outcome: 'unavailable',
          reason: outcome.reason,
          alternatives: outcome.alternatives.map((slot) => slot.id),
          replyText: composeBookingReply(
            {
              kind: 'alternatives',
              labels: outcome.alternatives.map((slot) =>
                slotLabel(slot.startAt, timezone, language),
              ),
            },
            language,
          ),
        };
      } else {
        // Nothing free to offer (or the agenda was switched off meanwhile):
        // what the contact chose reaches the team as a request.
        const request = await createAgentAppointmentRequest(manager, {
          conversation: locked,
          preference: `Horário escolhido pelo contato: ${slotId.replace('T', ' ')}`,
          subject,
          contactName: contact?.displayName ?? null,
          opportunityId,
          assignedUserId,
          agentId: decision.agentId ?? null,
          decisionId: decision.id,
        });
        // Add-on off: no item exists, so no reply may speak for one.
        if (!request) throw new Error('appointments_addon_disabled');
        result = {
          outcome: 'requested',
          reason: outcome?.reason ?? 'not_configured',
          appointmentId: request.itemId,
          created: request.created,
          replyText: composeBookingReply(
            { kind: 'team_will_confirm' },
            language,
          ),
        };
      }
      await manager.getRepository(InboxConversationEventEntity).save({
        id: action.auditRef,
        tenantId: action.tenantId,
        workspaceId: action.workspaceId,
        conversationId: action.conversationId,
        eventType:
          result.outcome === 'booked'
            ? 'appointment_booked'
            : result.outcome === 'requested'
              ? 'appointment_requested'
              : 'appointment_booking_unavailable',
        actorType: 'system',
        actorUserId: null,
        payload: {
          actionId: action.id,
          policyVersion: action.policyVersion,
          outcome: result.outcome,
          appointmentId: result.appointmentId ?? null,
          slotId,
        },
      });
      return result;
    });
  }

  /**
   * On a booking turn the reply the contact reads is the one the booking
   * produced. `null`: this decision booked nothing, the model's reply goes out
   * as always. `{ unresolved }`: it asked to book and the booking did not run
   * (blocked, stale, failed): nothing goes out, because the model's words would
   * speak for a booking that does not exist. `{ pending }`: the booking is still
   * planned or being applied (another worker); the reply waits for its outcome.
   */
  private async bookingReplyFor(
    action: InboxGovernedActionEntity,
    decision: InboxAgentDecisionEntity,
  ): Promise<
    { text: string } | { unresolved: true } | { pending: true } | null
  > {
    const booking = await this.dataSource
      .getRepository(InboxGovernedActionEntity)
      .findOneBy({
        tenantId: action.tenantId,
        workspaceId: action.workspaceId,
        decisionId: decision.id,
        actionType: 'schedule_appointment',
      });
    if (booking?.actionType !== 'schedule_appointment') return null;
    if (booking.status === 'planned' || booking.status === 'claimed')
      return { pending: true };
    const text = booking.applicationResult?.replyText;
    return booking.status === 'applied' && typeof text === 'string' && text
      ? { text }
      : { unresolved: true };
  }

  /**
   * Who will receive the handoff, as far as it is known before it happens: the
   * person the agent's route names, else the conversation's own responsible,
   * else the channel's default. Always an active member of the workspace; with
   * no one (a pipeline route distributes later) the request stays unassigned
   * and the managers see it.
   */
  private async resolveRequestAssignee(
    action: InboxGovernedActionEntity,
    decision: InboxAgentDecisionEntity,
    conversation: InboxConversationEntity,
  ): Promise<string | null> {
    const routing = await this.resolveHandoffRouting(action, decision);
    const channel = conversation.channelId
      ? await this.dataSource.getRepository(InboxChannelEntity).findOneBy({
          id: conversation.channelId,
          tenantId: action.tenantId,
          workspaceId: action.workspaceId,
        })
      : null;
    const candidate =
      (routing?.targetType === 'user' ? routing.userId : null) ??
      conversation.assignedUserId ??
      channel?.defaultAssignedUserId ??
      null;
    if (!candidate) return null;
    const member = await this.dataSource
      .getRepository(WorkspaceUserEntity)
      .findOneBy({
        tenantId: action.tenantId,
        workspaceId: action.workspaceId,
        userId: candidate,
        status: 'active',
      });
    return member?.userId ?? null;
  }

  private async assignExistingTag(
    manager: EntityManager,
    action: InboxGovernedActionEntity,
    opportunityId: string,
    tagSlug: string,
  ) {
    await manager.query(
      `INSERT INTO crm_opportunity_tags
        (tenant_id, workspace_id, opportunity_id, tag_id, assigned_by_type, assigned_by_user_id, metadata)
       SELECT $1, $2, $3, tag.id, 'system', NULL, jsonb_build_object('governedActionId', $4)
       FROM crm_tags tag
       WHERE tag.tenant_id = $1 AND tag.workspace_id = $2
         AND tag.slug = $5 AND tag.deleted_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM crm_opportunity_tags link
           WHERE link.tenant_id = $1 AND link.workspace_id = $2
             AND link.opportunity_id = $3 AND link.tag_id = tag.id
         )`,
      [action.tenantId, action.workspaceId, opportunityId, action.id, tagSlug],
    );
  }

  private async assertWorkspaceControl(
    manager: EntityManager,
    action: InboxGovernedActionEntity,
    column: 'crm_enabled' | 'handoff_enabled',
  ) {
    const rows = await manager.query<Array<{ enabled: boolean }>>(
      `SELECT control.${column} enabled
         FROM inbox_autonomy_controls control
         JOIN inbox_conversations conversation
           ON conversation.id=$3
          AND conversation.tenant_id=$1
          AND conversation.workspace_id=$2
        WHERE control.tenant_id=$1 AND control.workspace_id=$2
          AND control.scope_kind=conversation.scope_kind
          AND control.agency_client_id IS NOT DISTINCT FROM conversation.agency_client_id
          AND control.company_context_id IS NOT DISTINCT FROM conversation.company_context_id
        FOR SHARE`,
      [action.tenantId, action.workspaceId, action.conversationId],
    );
    if (rows[0] && !rows[0].enabled) throw new Error('effect_kill_switch');
  }

  private plannedAction(
    decision: InboxAgentDecisionEntity,
    actionKey: string,
  ): Record<string, unknown> | null {
    return (
      (Array.isArray(decision.actionPlan)
        ? decision.actionPlan.find((item) => item.key === actionKey)
        : null) ?? null
    );
  }

  /**
   * Governed replies are routed by the channel's own type. Every supported
   * provider is named here, so adding a channel without an outbound service is
   * a rejected action rather than a message delivered through the wrong API.
   */
  private outboundForChannelType(channelType: string | undefined) {
    if (channelType === 'whatsapp') return this.outbound;
    if (channelType === 'instagram') return this.instagramOutbound;
    if (channelType === 'facebook_messenger') {
      return this.facebookMessengerOutbound;
    }
    if (channelType === 'sms') return this.smsOutbound ?? null;
    return null;
  }

  private async finish(
    action: InboxGovernedActionEntity,
    status: InboxGovernedActionEntity['status'],
    errorCode: string | null,
    applicationResult: Record<string, unknown>,
  ) {
    action.status = status;
    action.errorCode = errorCode;
    action.applicationResult = applicationResult;
    action.appliedAt = status === 'applied' ? new Date() : null;
    action.failedAt = status === 'failed' ? new Date() : null;
    await this.dataSource.getRepository(InboxGovernedActionEntity).save(action);
    await this.settleDecision(action);
  }

  private async settleDecision(action: InboxGovernedActionEntity) {
    const rows = await this.dataSource.query<
      Array<{ open_count: number; exception_count: number }>
    >(
      `SELECT
         count(*) FILTER (WHERE status IN ('planned','claimed'))::int open_count,
         count(*) FILTER (WHERE status IN
           ('blocked','requires_human','stale','invalid','failed','unknown_outcome'))::int exception_count
       FROM inbox_governed_actions
       WHERE tenant_id=$1 AND workspace_id=$2 AND decision_id=$3`,
      [action.tenantId, action.workspaceId, action.decisionId],
    );
    if (
      Number(rows[0]?.open_count ?? 0) !== 0 ||
      Number(rows[0]?.exception_count ?? 0) !== 0
    )
      return;
    await this.dataSource.getRepository(InboxAgentDecisionEntity).update(
      {
        id: action.decisionId,
        tenantId: action.tenantId,
        workspaceId: action.workspaceId,
        status: 'proposed',
      },
      {
        status: 'approved',
        reviewOutcome: 'actions_applied',
        appliedAt: new Date(),
        reviewedAt: new Date(),
      },
    );
  }

  private effectsEnabled(): boolean {
    return (
      this.config.autoReplyEnabled ||
      this.config.autoCrmEnabled ||
      this.config.autoHandoffEnabled
    );
  }

  private async effectEnabled(action: InboxGovernedActionEntity) {
    const conversation = await this.dataSource
      .getRepository(InboxConversationEntity)
      .findOneBy({
        id: action.conversationId,
        tenantId: action.tenantId,
        workspaceId: action.workspaceId,
      });
    if (!conversation) return false;
    const control = await this.dataSource
      .getRepository(InboxAutonomyControlEntity)
      .findOneBy({
        tenantId: action.tenantId,
        workspaceId: action.workspaceId,
        agencyClientId: conversation.agencyClientId ?? IsNull(),
        companyContextId: conversation.companyContextId ?? IsNull(),
        scopeKind: conversation.scopeKind,
      });
    if (action.actionType === 'reply')
      return this.config.autoReplyEnabled && (control?.replyEnabled ?? true);
    if (action.actionType === 'handoff')
      return (
        this.config.autoHandoffEnabled && (control?.handoffEnabled ?? true)
      );
    return this.config.autoCrmEnabled && (control?.crmEnabled ?? true);
  }
}

function slug(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function safeErrorCode(error: unknown): string {
  const response =
    error && typeof error === 'object'
      ? (error as { response?: unknown }).response
      : null;
  const responseReason =
    response && typeof response === 'object'
      ? (response as Record<string, unknown>).reasonCode
      : null;
  const value =
    typeof responseReason === 'string'
      ? responseReason
      : error instanceof Error
        ? error.message
        : 'effect_failed';
  return /^[a-z0-9_]{1,80}$/.test(value) ? value : 'effect_failed';
}

function safeRecordString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function normalizeIdentity(value: string): string {
  const digits = value.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15)
    throw new Error('canonical_identity_invalid');
  return `+${digits}`;
}

export function resolveCanonicalIdentity(
  channelType: string | undefined,
  externalThreadId: string,
): {
  identity: string;
  identityType: string;
  methodType: ContactMethodEntity['type'];
  source: string;
} {
  if (channelType === 'whatsapp' || channelType === 'sms') {
    return {
      identity: normalizeIdentity(externalThreadId),
      identityType: 'phone',
      methodType: channelType === 'sms' ? 'phone' : 'whatsapp',
      source: `leadflow_${channelType}`,
    };
  }
  if (channelType !== 'instagram' && channelType !== 'facebook_messenger') {
    throw new Error('canonical_identity_unsupported');
  }
  const parts = externalThreadId.trim().split(':');
  if (
    parts.length > 1 &&
    (parts.length > 3 ||
      (parts[0] !== channelType &&
        !(channelType === 'facebook_messenger' && parts[0] === 'messenger')))
  ) {
    throw new Error('canonical_identity_invalid');
  }
  const id = parts.at(-1) ?? '';
  if (!/^[A-Za-z0-9_-]{1,180}$/.test(id))
    throw new Error('canonical_identity_invalid');
  const type = channelType === 'instagram' ? 'instagram' : 'messenger';
  return {
    identity: `${type}:${id}`,
    identityType: type,
    methodType: type === 'instagram' ? 'instagram' : 'facebook',
    source: `leadflow_${type}`,
  };
}

function canonicalContactProfile(
  conversation: InboxConversationEntity,
  inbound: Record<string, unknown> = {},
) {
  const metadata = conversation.metadata ?? {};
  const text = (value: unknown) =>
    typeof value === 'string' && value.trim() ? value.trim() : null;
  const social = ['instagram', 'facebook_messenger'].includes(
    conversation.source,
  );
  const username = social
    ? ((text(inbound.senderUsername) ?? text(metadata.username))?.replace(
        /^@/,
        '',
      ) ?? null)
    : null;
  const candidate =
    text(inbound.senderName) ??
    text(metadata.contactName) ??
    text(conversation.title);
  const realName = validContactName(candidate);
  return {
    displayName: (
      realName ??
      (social && username
        ? `@${username}`
        : social
          ? `Contato do ${conversation.source === 'instagram' ? 'Instagram' : 'Messenger'}`
          : safeContactName(conversation.title))
    ).slice(0, 160),
    realName,
    phone: text(metadata.contactPhone),
    email: text(metadata.contactEmail),
    username,
    avatarUrl: text(metadata.avatarUrl),
  };
}

function safeEffectError(error: unknown): {
  errorClass: string;
  errorMessage: string;
} {
  const name = error instanceof Error ? error.name : 'UnknownError';
  const errorClass = /^[A-Za-z][A-Za-z0-9]{0,79}$/.test(name) ? name : 'Error';
  const message = error instanceof Error ? error.message : '';
  // Arbitrary exception text can contain request bodies and credentials. Only
  // structural TypeORM errors and domain reason codes are safe to retain.
  const relation =
    /^Relation with property path ([A-Za-z_][A-Za-z0-9_.]{0,100}) in entity was not found\.?$/.exec(
      message,
    );
  const errorMessage = relation
    ? `Relation with property path ${relation[1]} in entity was not found`
    : /^[a-z][a-z0-9_]{0,79}$/.test(message)
      ? message
      : `Falha ao aplicar efeito (${errorClass}); detalhes omitidos para proteger dados da conversa.`;
  return { errorClass, errorMessage: errorMessage.slice(0, 300) };
}

function safeContactName(value: string | null): string {
  const normalized = value?.trim().replace(/\s+/g, ' ') ?? '';
  if (!normalized || /^\+?\d[\d\s()-]+$/.test(normalized))
    return 'Contato do WhatsApp';
  return normalized.slice(0, 160);
}

function contactBusinessMode(value: string) {
  const mapped: Record<string, string> = {
    agency_services: 'agency_service',
    local_services: 'service_quote',
    clinics_esthetics: 'clinic_booking',
    restaurants_food: 'restaurant_order',
    ecommerce_light: 'ecommerce',
    education_courses: 'education',
    real_estate: 'real_estate',
  };
  return (mapped[value] ?? 'general') as ContactEntity['businessMode'];
}

function readConversionKey(metadata: Record<string, unknown>): string | null {
  const progress = metadata.leadflowPlaybookProgress;
  if (!progress || typeof progress !== 'object' || Array.isArray(progress))
    return null;
  const value = (progress as Record<string, unknown>).conversionKey;
  return typeof value === 'string' ? value.slice(0, 220) : null;
}

function linkPlaybookProgress(
  conversation: InboxConversationEntity,
  refs: { contactId?: string; opportunityId?: string },
) {
  const value = conversation.metadata.leadflowPlaybookProgress;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  conversation.metadata = {
    ...conversation.metadata,
    leadflowPlaybookProgress: {
      ...(value as Record<string, unknown>),
      ...(refs.contactId ? { contactId: refs.contactId } : {}),
      ...(refs.opportunityId ? { opportunityId: refs.opportunityId } : {}),
      updatedAt: new Date().toISOString(),
    },
  };
}

function canonicalFactValue(value: string, valueType: unknown) {
  if (valueType === 'boolean') {
    if (value === 'true') return true;
    if (value === 'false') return false;
    return null;
  }
  if (valueType === 'number') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  const normalized = value.trim().slice(0, 500);
  return normalized || null;
}

function setGovernedBusinessContextField(
  opportunity: CrmOpportunityEntity,
  field: string,
  value: string | number | boolean,
  decisionId: string,
  action: InboxGovernedActionEntity,
) {
  const provenance =
    opportunity.businessContext.fieldProvenance &&
    typeof opportunity.businessContext.fieldProvenance === 'object' &&
    !Array.isArray(opportunity.businessContext.fieldProvenance)
      ? (opportunity.businessContext.fieldProvenance as Record<string, unknown>)
      : {};
  if (
    !governedBusinessContextWriteAllowed(
      opportunity.businessContext,
      field,
      value,
    )
  ) {
    throw new Error('human_verified_value_preserved');
  }
  opportunity.businessContext = {
    ...opportunity.businessContext,
    [field]: value,
    fieldProvenance: {
      ...provenance,
      [field]: {
        source: 'governed_agent',
        decisionId,
        actionId: action.id,
        evidenceRefs: action.canonicalRefs.filter((ref) =>
          /^(message|transcription|image):/.test(ref),
        ),
      },
    },
  };
}

export function governedBusinessContextWriteAllowed(
  context: Record<string, unknown>,
  field: string,
  value: string | number | boolean,
) {
  const current = context[field];
  if (current === undefined || current === null) {
    return true;
  }
  if (
    (typeof current === 'string' ||
      typeof current === 'number' ||
      typeof current === 'boolean') &&
    (!String(current).trim() || String(current) === String(value))
  )
    return true;
  const provenance =
    context.fieldProvenance &&
    typeof context.fieldProvenance === 'object' &&
    !Array.isArray(context.fieldProvenance)
      ? (context.fieldProvenance as Record<string, unknown>)
      : {};
  const fieldProvenance = provenance[field];
  return Boolean(
    fieldProvenance &&
    typeof fieldProvenance === 'object' &&
    !Array.isArray(fieldProvenance) &&
    (fieldProvenance as Record<string, unknown>).source === 'governed_agent',
  );
}

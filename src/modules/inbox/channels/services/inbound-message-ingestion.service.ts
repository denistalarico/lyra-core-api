import { Injectable, Optional } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, IsNull, MoreThan } from 'typeorm';
import { ContactEntity } from '../../../contacts/entities/contact.entity';
import { ContactMethodEntity } from '../../../contacts/entities/contact-method.entity';
import {
  releaseConversationOpportunityFollowUp,
  stopConversationOpportunityFollowUp,
} from '../../../crm/services/crm-opportunity-follow-up';
import { InboxAttributionObservationEntity } from '../../entities/inbox-attribution-observation.entity';
import { InboxChannelEntity } from '../../entities/inbox-channel.entity';
import { InboxConversationEntity } from '../../entities/inbox-conversation.entity';
import { InboxConversationEventEntity } from '../../entities/inbox-conversation-event.entity';
import { recordQualificationTransition } from '../../services/qualification-transition.recorder';
import { InboxDomainOutboxEntity } from '../../entities/inbox-domain-outbox.entity';
import {
  InboxMediaAssetEntity,
  InboxMediaKind,
} from '../../entities/inbox-media-asset.entity';
import { InboxMessageEntity } from '../../entities/inbox-message.entity';
import { InboxSettingsEntity } from '../../entities/inbox-settings.entity';
import { InboxNotificationPublisher } from '../../services/inbox-notification.publisher';
import type {
  NormalizedInboundAttachment,
  NormalizedInboundMessage,
} from '../types/normalized-inbound-message';
import { readAttributionObservation } from '../types/inbound-attribution-observation';
import { AgentActivationPolicyService } from '../../services/agent-activation-policy.service';
import { ContactRelationshipResolver } from '../../services/contact-relationship.resolver';
import { InboxRuntimeConfigService } from '../../runtime/inbox-runtime-config.service';
import {
  identifyIgnoredInboxContact,
  IgnoredInboxContactError,
  readIgnoredInboxContacts,
} from '../../services/ignored-inbox-contacts';
import {
  classifySmsKeyword,
  clearLeadFlowOutboundOptOut,
  isExplicitLeadFlowCommercialRefusal,
  hasLeadFlowOutboundOptOut,
  isExplicitLeadFlowOptOut,
  LEADFLOW_COMMERCIAL_REFUSAL_REASON,
  recordLeadFlowOutboundOptOut,
  type SmsKeyword,
} from '../../services/leadflow-contact-opt-out';
import {
  clearLeadFlowOutreachStopped,
  readLeadFlowOutreachStopped,
  recordLeadFlowOutreachStopped,
  type LeadFlowOutreachStoppedState,
} from '../../services/leadflow-outreach-stop';
import { recognizeLeadFlowRefusal } from '../../services/leadflow-refusal.catalog';
import { isLeadFlowAcknowledgement } from '../../services/leadflow-acknowledgement.catalog';
import {
  describeEndedLeadFlowCycle,
  includeInLeadFlowCycle,
  isLeadFlowServiceCycleOver,
  openLeadFlowCycle,
} from '../../services/leadflow-service-cycle';
import {
  cancelPendingInboxBatches,
  extendInboxDebounce,
} from '../../services/inbox-debounce';
import { revealInboxConversation } from '../../services/inbox-contact-block';
import { LEADFLOW_SOLICITATION_CATALOG_VERSION } from '../../services/inbound-solicitation.catalog';
import {
  isInboundFiltered,
  recordInboundFlag,
  closeInboundScreening,
  isInboundScreeningOpen,
  openInboundScreening,
} from '../../services/inbound-solicitation.state';
import { resolveInboundFilterSettings } from '../../../leadflow-agents/catalog/agent-inbound-filter.catalog';
import { LeadFlowAgentVersionEntity } from '../../../leadflow-agents/entities/leadflow-agent-version.entity';
import { LeadFlowAgentEntity } from '../../../leadflow-agents/entities/leadflow-agent.entity';
import { agentPromptProfileFrom } from '../../runtime/agent-prompt-profile';
import { agentServesCompany } from '../../inbox-company-scope';
import {
  hasAdReferral,
  isInboundScreeningCandidate,
  screenInboundSolicitation,
} from './inbound-solicitation.screen';

@Injectable()
export class InboundMessageIngestionService {
  constructor(
    @InjectDataSource('agency') private readonly dataSource: DataSource,
    private readonly notificationPublisher: InboxNotificationPublisher,
    private readonly activationPolicy?: AgentActivationPolicyService,
    @Optional() private readonly runtimeConfig?: InboxRuntimeConfigService,
    @Optional()
    private readonly contactRelationshipResolver?: ContactRelationshipResolver,
  ) {}

  async ingest(input: NormalizedInboundMessage) {
    const result = await this.dataSource.transaction(async (manager) => {
      await manager.query(
        `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
        [
          `${input.tenantId}:${input.workspaceId}:${input.channelId}:${input.externalThreadId}`,
        ],
      );

      if (input.externalMessageId) {
        const duplicate = await manager
          .getRepository(InboxMessageEntity)
          .findOne({
            where: {
              tenantId: input.tenantId,
              workspaceId: input.workspaceId,
              channelId: input.channelId,
              externalMessageId: input.externalMessageId,
            },
          });
        if (duplicate) {
          const conversation = await manager
            .getRepository(InboxConversationEntity)
            .findOneByOrFail({
              id: duplicate.conversationId,
              tenantId: input.tenantId,
              workspaceId: input.workspaceId,
            });
          const channel = await manager
            .getRepository(InboxChannelEntity)
            .findOneByOrFail({
              id: input.channelId,
              tenantId: input.tenantId,
              workspaceId: input.workspaceId,
            });
          if (
            conversation.agencyClientId !== channel.agencyClientId ||
            conversation.companyContextId !== channel.companyContextId ||
            conversation.scopeKind !== channel.scopeKind
          ) {
            throw new Error(
              'inbox_channel_conversation_company_scope_mismatch',
            );
          }
          return { conversation, message: duplicate, deduplicated: true };
        }
      }

      const occurredAt = input.occurredAt ?? new Date();
      const channel = await manager
        .getRepository(InboxChannelEntity)
        .findOneByOrFail({
          id: input.channelId,
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
        });
      // SMS carrier keywords (D-IX-8): STOP & co. record the opt-out, START
      // lifts it and HELP gets the channel's help text. None of them is a
      // conversation for the agent to answer.
      const smsKeyword: SmsKeyword | null =
        input.channelType === 'sms' ? classifySmsKeyword(input.content) : null;
      const sender = identifyIgnoredInboxContact(
        input.channelType,
        input.externalThreadId,
      );
      const ignoredContact = Boolean(
        sender &&
        Object.hasOwn(
          await readIgnoredInboxContacts(manager, channel),
          sender.key,
        ),
      );
      if (ignoredContact && smsKeyword === null) {
        throw new IgnoredInboxContactError();
      }
      const internalContact = await this.findInternalContact(manager, input);
      const explicitOptOut =
        isExplicitLeadFlowOptOut(input.content) || smsKeyword === 'opt_out';
      const channelQualification = internalContact
        ? { status: 'internal' as const, reason: 'workspace_internal_contact' }
        : await this.qualify(manager, input, channel);
      const refusalKind =
        !internalContact && !ignoredContact && input.messageType === 'text'
          ? recognizeLeadFlowRefusal(input.content)
          : null;
      const refusalText =
        refusalKind === 'no_longer_interested' &&
        isExplicitLeadFlowCommercialRefusal(input.content);

      let conversation = await manager
        .getRepository(InboxConversationEntity)
        .findOne({
          where: {
            tenantId: input.tenantId,
            workspaceId: input.workspaceId,
            channelId: input.channelId,
            externalThreadId: input.externalThreadId,
          },
          // Serialize metadata writes with the decision runtime and CRM.
          lock: { mode: 'pessimistic_write' },
        });
      if (
        conversation &&
        (conversation.agencyClientId !== channel.agencyClientId ||
          conversation.companyContextId !== channel.companyContextId ||
          conversation.scopeKind !== channel.scopeKind)
      ) {
        throw new Error('inbox_channel_conversation_company_scope_mismatch');
      }
      // Blocked before the block list existed: the flag on the thread counts.
      if (
        sender &&
        conversation?.metadata?.blocked === true &&
        smsKeyword === null
      ) {
        throw new IgnoredInboxContactError();
      }
      // A refusal only suspends the follow-up here: the agent reads the history
      // and decides whether it ends the relationship. One already confirmed
      // stays closed when the lead repeats it.
      const commercialRefusal = Boolean(
        refusalText &&
        (conversation?.status === 'closed' ||
          conversation?.status === 'archived') &&
        conversation.qualificationReason === LEADFLOW_COMMERCIAL_REFUSAL_REASON,
      );
      // Repeating a refusal already confirmed, in any wording and whatever
      // the role did with it, neither reopens the conversation nor calls the
      // agent again.
      const confirmedStop = readLeadFlowOutreachStopped(conversation);
      const repeatedRefusal =
        commercialRefusal ||
        Boolean(
          refusalKind &&
          confirmedStop?.source === 'refusal_recognized' &&
          !confirmedStop.awaitingAgent &&
          ['closed', 'resolved', 'archived'].includes(
            conversation?.status ?? '',
          ),
        );
      const newerInbound =
        refusalKind && conversation
          ? await manager.getRepository(InboxMessageEntity).findOne({
              select: { id: true },
              where: {
                tenantId: input.tenantId,
                workspaceId: input.workspaceId,
                conversationId: conversation.id,
                direction: 'inbound',
                occurredAt: MoreThan(occurredAt),
              },
            })
          : null;
      // §8B.3: obvious marketing, spam and automatic messages are kept and
      // flagged, never answered. A flagged thread stays so until a person says
      // otherwise.
      let alreadyFiltered = !internalContact && isInboundFiltered(conversation);
      // An ad click is never filtered, even on a thread flagged earlier.
      const releasedByReferral =
        alreadyFiltered &&
        hasAdReferral(input) &&
        channelQualification.status === 'qualified' &&
        !explicitOptOut &&
        !hasLeadFlowOutboundOptOut(conversation);
      if (releasedByReferral) {
        alreadyFiltered = false;
        conversation!.metadata = closeInboundScreening(conversation!.metadata);
      } else if (isInboundScreeningOpen(conversation) && hasAdReferral(input)) {
        conversation!.metadata = closeInboundScreening(conversation!.metadata);
      }
      const screenable =
        channelQualification.status === 'qualified' &&
        smsKeyword === null &&
        !explicitOptOut &&
        !ignoredContact;
      // Only a new thread meets the text rules, so only it needs the settings.
      const messageFilter =
        screenable && !conversation
          ? await this.messageFilter(manager, input, channel)
          : undefined;
      const solicitation =
        !alreadyFiltered &&
        !ignoredContact &&
        !explicitOptOut &&
        smsKeyword === null &&
        channelQualification.status === 'qualified'
          ? await screenInboundSolicitation(manager, {
              input,
              channel,
              conversation,
              occurredAt,
              contactRelationshipResolver: this.contactRelationshipResolver,
              filter: messageFilter,
            })
          : null;
      // Layer 2 (§8B.3): a first contact nothing vouches for is classified by
      // the model in the same call that answers it.
      const opensScreening =
        !conversation &&
        !solicitation &&
        screenable &&
        (await isInboundScreeningCandidate(manager, {
          input,
          channel,
          conversation,
          occurredAt,
        }));
      const qualification = commercialRefusal
        ? {
            status: 'disqualified' as const,
            reason: LEADFLOW_COMMERCIAL_REFUSAL_REASON,
          }
        : solicitation
          ? {
              status: 'non_lead' as const,
              reason: `inbound_${solicitation.kind}`,
            }
          : alreadyFiltered
            ? {
                status: 'non_lead' as const,
                reason: conversation!.qualificationReason ?? 'inbound_spam',
              }
            : channelQualification;
      const terminalConversationStatus =
        conversation &&
        (conversation.status === 'closed' ||
          conversation.status === 'resolved' ||
          conversation.status === 'archived')
          ? conversation.status
          : null;
      // §8A.6: what the business wrote after the end belongs to what comes next.
      const endedAt = terminalConversationStatus
        ? (conversation!.closedAt ?? conversation!.archivedAt ?? null)
        : null;
      const sentAfterEnd = endedAt
        ? await manager.getRepository(InboxMessageEntity).findOne({
            select: { id: true, occurredAt: true },
            where: {
              tenantId: input.tenantId,
              workspaceId: input.workspaceId,
              conversationId: conversation!.id,
              direction: 'outbound',
              occurredAt: MoreThan(endedAt),
            },
            order: { occurredAt: 'ASC' },
          })
        : null;
      // A thank-you shortly after the end is kept and changes nothing. Once the
      // business has written again, "ok" may be an answer to it.
      const ackWindowMs =
        (this.runtimeConfig?.postCloseAckWindowHours ?? 24) * 3_600_000;
      const postCloseAcknowledgement = Boolean(
        endedAt &&
        !sentAfterEnd &&
        !internalContact &&
        !solicitation &&
        !explicitOptOut &&
        smsKeyword === null &&
        !hasAdReferral(input) &&
        input.messageType === 'text' &&
        !input.attachments?.length &&
        ackWindowMs > 0 &&
        occurredAt.getTime() - endedAt.getTime() <= ackWindowMs &&
        isLeadFlowAcknowledgement(input.content) &&
        (
          await this.publishedAgentProfile(
            manager,
            input,
            channel,
            conversation?.assignedAgentId ?? channel.defaultAgentId,
          )
        ).profile.attendance?.closure?.ignoreAcknowledgement !== false,
      );
      const keepsClosed = repeatedRefusal || postCloseAcknowledgement;
      // Decided before anything below rewrites the state that ended.
      const endedCycle =
        conversation &&
        terminalConversationStatus &&
        !keepsClosed &&
        !newerInbound &&
        !internalContact &&
        (await isLeadFlowServiceCycleOver(manager, conversation))
          ? await describeEndedLeadFlowCycle(
              manager,
              conversation,
              terminalConversationStatus,
            )
          : null;
      const contactRelationship = this.contactRelationshipResolver
        ? await this.contactRelationshipResolver.resolve(manager, {
            tenantId: input.tenantId,
            workspaceId: input.workspaceId,
            contactId: conversation?.contactId ?? internalContact?.id ?? null,
            isInternalUser: Boolean(internalContact),
            qualificationStatus: qualification.status,
          })
        : undefined;
      const silencedBy = ignoredContact
        ? 'ignored_contact'
        : postCloseAcknowledgement
          ? 'post_close_acknowledgement'
          : null;
      const activation = silencedBy
        ? {
            wouldActivate: false,
            policyVersion: 0,
            reasonCode: silencedBy,
            exclusions: [silencedBy],
          }
        : this.activationPolicy
          ? await this.activationPolicy.evaluate({
              tenantId: input.tenantId,
              workspaceId: input.workspaceId,
              channelId: input.channelId,
              messageText: input.content,
              // A terminal conversation starts a fresh service cycle. Its prior
              // human/paused/closed ownership must not block the current message;
              // all other safety and channel policy exclusions still apply.
              conversationState:
                terminalConversationStatus || releasedByReferral
                  ? undefined
                  : conversation?.ownershipState,
              internalContact: Boolean(internalContact),
              duplicate: false,
              qualificationStatus: qualification.status,
              referralTrusted: input.metadata?.referralTrusted === true,
              referral:
                input.metadata?.referral &&
                typeof input.metadata.referral === 'object'
                  ? (input.metadata.referral as Record<string, unknown>)
                  : {},
              contactRelationship,
              contactOptOut: explicitOptOut,
            })
          : {
              wouldActivate:
                qualification.status === 'qualified' && channel.aiEnabled,
              policyVersion: 0,
              reasonCode: 'legacy_test_fallback',
              exclusions: [] as string[],
            };

      if (!conversation) {
        const aiActive =
          qualification.status === 'qualified' && activation.wouldActivate;
        conversation = manager.getRepository(InboxConversationEntity).create({
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          agencyClientId: channel.agencyClientId,
          companyContextId: channel.companyContextId,
          scopeKind: channel.scopeKind,
          channelId: input.channelId,
          contactId: internalContact?.id ?? null,
          opportunityId: null,
          externalThreadId: input.externalThreadId,
          title: this.createConversationTitle(input),
          status: 'new',
          priority: 'normal',
          assignedUserId: null,
          assignedAgentId: aiActive ? channel.defaultAgentId : null,
          source: input.channelType,
          businessMode: 'general',
          lastMessagePreview: this.createPreview(input.content),
          lastMessageAt: occurredAt,
          unreadCount: 0,
          aiEnabled: aiActive,
          ownershipState: aiActive ? 'ai_active' : 'paused',
          ownershipVersion: 1,
          ownershipReason: qualification.reason,
          ownershipChangedAt: new Date(),
          qualificationStatus: qualification.status,
          qualificationReason: qualification.reason,
          closedAt: null,
          archivedAt: null,
          metadata: {
            provider: input.provider ?? null,
            channelType: input.channelType,
            ...this.createConversationIdentityMetadata(input),
            ...(opensScreening
              ? openInboundScreening({}, occurredAt, messageFilter?.agentId)
              : {}),
          },
        });
        conversation = await manager
          .getRepository(InboxConversationEntity)
          .save(conversation);
        // A conversation can be born qualified: the inbound rules run before
        // the row exists, so for WhatsApp/Instagram/Messenger the common case
        // is created-and-qualified in one step. Recording it as a transition
        // from the column's own default is what makes the first qualification
        // observable at all — skip it and the history would only ever contain
        // the rarer later promotions, and a July count would be mostly zero.
        await recordQualificationTransition(manager, {
          conversation,
          previousStatus: 'pending',
          newStatus: qualification.status,
          reason: qualification.reason,
          actor: { type: 'system' },
          occurredAt,
        });
      } else if (internalContact) {
        conversation.contactId = internalContact.id;
        await recordQualificationTransition(manager, {
          conversation,
          previousStatus: conversation.qualificationStatus,
          newStatus: 'internal',
          reason: 'workspace_internal_contact',
          actor: { type: 'system' },
          occurredAt,
        });
        conversation.qualificationStatus = 'internal';
        conversation.qualificationReason = 'workspace_internal_contact';
        if (
          !terminalConversationStatus &&
          conversation.ownershipState === 'ai_active'
        ) {
          conversation.ownershipState = 'paused';
          conversation.ownershipVersion += 1;
          conversation.ownershipChangedAt = new Date();
        }
        conversation.aiEnabled = false;
      } else if (solicitation) {
        // Only the loop guard reaches a thread that already exists.
        await recordQualificationTransition(manager, {
          conversation,
          previousStatus: conversation.qualificationStatus,
          newStatus: 'non_lead',
          reason: qualification.reason,
          actor: { type: 'system' },
          occurredAt,
        });
        conversation.qualificationStatus = 'non_lead';
        conversation.qualificationReason = qualification.reason;
        if (
          !terminalConversationStatus &&
          conversation.ownershipState === 'ai_active'
        ) {
          conversation.ownershipState = 'paused';
          conversation.ownershipVersion += 1;
          conversation.ownershipChangedAt = occurredAt;
          conversation.ownershipReason = qualification.reason;
        }
        conversation.aiEnabled = false;
        // A turn queued before the flag must not answer the thread later.
        await cancelPendingInboxBatches(
          manager,
          conversation,
          'inbound_filtered',
        );
      } else if (
        !keepsClosed &&
        conversation.qualificationStatus !== 'qualified' &&
        qualification.status === 'qualified'
      ) {
        await recordQualificationTransition(manager, {
          conversation,
          previousStatus: conversation.qualificationStatus,
          newStatus: 'qualified',
          reason: qualification.reason,
          actor: { type: 'system' },
          occurredAt,
        });
        conversation.qualificationStatus = 'qualified';
        conversation.qualificationReason = qualification.reason;
        if (
          activation.wouldActivate &&
          !terminalConversationStatus &&
          conversation.ownershipState === 'paused'
        ) {
          conversation.ownershipState = 'ai_active';
          conversation.ownershipVersion += 1;
          conversation.ownershipChangedAt = new Date();
          conversation.aiEnabled = true;
          conversation.assignedAgentId = channel.defaultAgentId;
        }
      }

      if (terminalConversationStatus && !keepsClosed && !newerInbound) {
        const aiActive =
          !internalContact &&
          !explicitOptOut &&
          qualification.status === 'qualified' &&
          activation.wouldActivate;
        conversation.ownershipState = aiActive ? 'ai_active' : 'paused';
        conversation.ownershipVersion += 1;
        conversation.ownershipChangedAt = occurredAt;
        conversation.ownershipReason = internalContact
          ? qualification.reason
          : explicitOptOut
            ? 'contact_opt_out'
            : activation.reasonCode;
        conversation.aiEnabled = aiActive;
        conversation.assignedUserId = null;
        conversation.assignedAgentId = aiActive ? channel.defaultAgentId : null;
        // A lead who comes back after the conversation ended starts a fresh
        // cycle: the earlier "stop contacting" no longer applies to it.
        conversation.metadata = clearLeadFlowOutreachStopped(
          conversation.metadata,
        );
        // With nothing left in progress, the agent's memory starts over too.
        if (endedCycle) {
          conversation.metadata = openLeadFlowCycle(conversation.metadata, {
            startedAt:
              sentAfterEnd && sentAfterEnd.occurredAt < occurredAt
                ? sentAfterEnd.occurredAt
                : occurredAt,
            ended: endedCycle,
          });
        }
        // A resolved conversation keeps its card open, so the cadence the
        // refusal had suspended on it comes back with the new cycle.
        if (terminalConversationStatus === 'resolved') {
          await releaseConversationOpportunityFollowUp(manager, conversation);
        }
      }

      const enrichedIdentity = this.createConversationIdentityMetadata(input);
      conversation.metadata = {
        ...includeInLeadFlowCycle(conversation.metadata, occurredAt),
        ...enrichedIdentity,
      };
      // The contact wrote again: a hidden conversation comes back (D22).
      revealInboxConversation(conversation);
      if (this.shouldReplaceConversationTitle(conversation.title, input)) {
        conversation.title = this.createConversationTitle(input);
      }

      const message = await manager.getRepository(InboxMessageEntity).save(
        manager.getRepository(InboxMessageEntity).create({
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          conversationId: conversation.id,
          channelId: input.channelId,
          contactId: conversation.contactId,
          direction: 'inbound',
          senderType: 'contact',
          senderUserId: null,
          senderAgentId: null,
          externalMessageId: input.externalMessageId ?? null,
          messageType: this.toPersistedMessageType(input.messageType),
          content: input.content,
          status: 'received',
          attachments: [],
          metadata: {
            provider: input.provider ?? null,
            channelType: input.channelType,
            senderExternalId: input.sender.externalId,
            senderName: input.sender.name ?? null,
            senderUsername: input.sender.username ?? null,
            senderAvatarUrl: this.readString(input.sender.metadata?.avatarUrl),
          },
          sentAt: occurredAt,
          deliveredAt: null,
          readAt: null,
          occurredAt,
          providerSequence: this.readProviderSequence(input.metadata),
        }),
      );

      if (solicitation) {
        conversation.metadata = recordInboundFlag(conversation.metadata, {
          flaggedAt: occurredAt.toISOString(),
          kind: solicitation.kind,
          signal: solicitation.signal,
          catalogVersion: LEADFLOW_SOLICITATION_CATALOG_VERSION,
          sourceMessageId: message.id,
        });
      }

      // Keep the decision and its evidence once a stop is no longer under review.
      const existingStop = readLeadFlowOutreachStopped(conversation);
      if (
        refusalKind &&
        !newerInbound &&
        (!existingStop || existingStop.awaitingAgent)
      ) {
        const stop: LeadFlowOutreachStoppedState = {
          ...(!repeatedRefusal ? { awaitingAgent: true } : {}),
          at: occurredAt.toISOString(),
          source: 'refusal_recognized',
          decisionId: null,
          sourceMessageId: message.id,
          refusalKind,
          excerpt: message.content.trim().slice(0, 140),
        };
        conversation.metadata = recordLeadFlowOutreachStopped(
          conversation.metadata,
          stop,
        );
        await stopConversationOpportunityFollowUp(manager, conversation, stop);
      }

      if (explicitOptOut) {
        conversation.metadata = recordLeadFlowOutboundOptOut(
          conversation.metadata,
          {
            recordedAt: occurredAt,
            sourceMessageId: message.id,
          },
        );
        conversation.aiEnabled = false;
        if (conversation.ownershipState === 'ai_active') {
          conversation.ownershipState = 'paused';
          conversation.ownershipVersion += 1;
          conversation.ownershipChangedAt = occurredAt;
          conversation.ownershipReason = 'contact_opt_out';
        }
      } else if (smsKeyword === 'opt_in') {
        // Consent again: sends are allowed, but the agent stays where the
        // opt-out left it. Handing the conversation back is a person's call.
        conversation.metadata = clearLeadFlowOutboundOptOut(
          conversation.metadata,
        );
      }

      const media = await this.createMediaAssets(
        manager,
        input,
        conversation,
        message,
      );
      if (media.length) {
        message.attachments = media.map((asset) => ({
          id: asset.id,
          kind: asset.kind,
          mimeType: asset.mimeType,
          status: asset.status,
          name: asset.safeFilename,
        }));
        await manager.getRepository(InboxMessageEntity).save(message);
      }

      await this.recordAttributionObservation(
        manager,
        input,
        channel,
        conversation,
        message,
        occurredAt,
      );

      if (
        !refusalKind ||
        !conversation.lastMessageAt ||
        occurredAt >= conversation.lastMessageAt
      ) {
        conversation.lastMessagePreview = this.createPreview(input.content);
        conversation.lastMessageAt = occurredAt;
      }
      if (!postCloseAcknowledgement) {
        conversation.unreadCount = (conversation.unreadCount ?? 0) + 1;
      }
      if (
        !keepsClosed &&
        !newerInbound &&
        (conversation.status === 'closed' ||
          conversation.status === 'resolved' ||
          conversation.status === 'archived')
      ) {
        conversation.status = 'new';
        conversation.closedAt = null;
        conversation.archivedAt = null;
      }
      await manager.getRepository(InboxConversationEntity).save(conversation);

      await manager.getRepository(InboxConversationEventEntity).save(
        manager.getRepository(InboxConversationEventEntity).create({
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          conversationId: conversation.id,
          eventType: 'message_received',
          actorType: 'system',
          actorUserId: null,
          payload: { messageId: message.id, messageType: input.messageType },
        }),
      );
      await manager.getRepository(InboxConversationEventEntity).save(
        manager.getRepository(InboxConversationEventEntity).create({
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          conversationId: conversation.id,
          eventType: activation.wouldActivate
            ? 'agent_activated'
            : 'agent_activation_ignored',
          actorType: 'system',
          actorUserId: null,
          payload: {
            policyVersion: activation.policyVersion,
            reasonCode: activation.reasonCode,
            exclusions: activation.exclusions,
          },
        }),
      );
      await this.writeOutbox(manager, input, conversation, message);
      await manager.getRepository(InboxDomainOutboxEntity).save(
        manager.getRepository(InboxDomainOutboxEntity).create({
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          aggregateType: 'inbox_conversation',
          aggregateId: conversation.id,
          eventName: 'leadflow.agent.activation.evaluated',
          eventVersion: 1,
          idempotencyKey: `agent.activation.evaluated:${message.id}`,
          payload: {
            conversationId: conversation.id,
            channelId: input.channelId,
            policyVersion: activation.policyVersion,
            wouldActivate: activation.wouldActivate,
            reasonCode: activation.reasonCode,
            exclusions: activation.exclusions,
            automaticEffects: {
              reply: false,
              crm: false,
              followUp: false,
            },
          },
          publishedAt: null,
        }),
      );

      if (
        (this.runtimeConfig?.ingestionWorkerEnabled ?? true) &&
        !keepsClosed &&
        !newerInbound &&
        smsKeyword === null &&
        conversation.ownershipState === 'ai_active' &&
        conversation.qualificationStatus === 'qualified'
      ) {
        await extendInboxDebounce(manager, channel, conversation);
      }

      return {
        conversation,
        message,
        channel,
        deduplicated: false,
        smsKeyword,
        ignoredContact,
        postCloseAcknowledgement,
      };
    });

    // A flagged thread is silent for people too, unless one of them holds it.
    if (
      !result.deduplicated &&
      !result.ignoredContact &&
      !result.postCloseAcknowledgement &&
      !(
        isInboundFiltered(result.conversation) &&
        result.conversation.ownershipState !== 'human_active'
      )
    ) {
      void this.notificationPublisher.publishInboundMessage(result);
    }
    return result;
  }

  /**
   * The message filter of the channel's agent, read from the published version
   * as the runtime does. Without an agent the defaults apply.
   */
  private async messageFilter(
    manager: EntityManager,
    input: NormalizedInboundMessage,
    channel: InboxChannelEntity,
  ) {
    const { agentId, profile } = await this.publishedAgentProfile(
      manager,
      input,
      channel,
      channel.defaultAgentId,
    );
    return {
      ...resolveInboundFilterSettings(profile.attendance?.inboundFilter),
      agentId,
    };
  }

  private async publishedAgentProfile(
    manager: EntityManager,
    input: NormalizedInboundMessage,
    channel: InboxChannelEntity,
    agentId: string | null,
  ) {
    const candidate = agentId
      ? await manager.getRepository(LeadFlowAgentEntity).findOne({
          where: {
            id: agentId,
            tenantId: input.tenantId,
            workspaceId: input.workspaceId,
          },
        })
      : null;
    // A stored default can predate the company check: without this, one
    // company's expressions would silence another's contacts.
    const agent =
      candidate && agentServesCompany(candidate, channel) ? candidate : null;
    const version = agent?.publishedVersionId
      ? await manager.getRepository(LeadFlowAgentVersionEntity).findOne({
          where: { id: agent.publishedVersionId, tenantId: input.tenantId },
        })
      : null;
    return {
      profile: agentPromptProfileFrom({ snapshot: version?.snapshot, agent }),
      agentId: agent?.id ?? null,
    };
  }

  /**
   * A dedicated path for messages the business itself sent through a
   * channel-native surface outside this system (e.g. an operator replying
   * from Meta's own Page Inbox) or for reconciling our own outbound send
   * against a fast echo. Never routes through ingest(): that method fixes
   * direction to 'inbound', which would misattribute either case as a
   * message from the contact. Takes the same per-thread advisory lock as
   * ingest() and the same lock now held by the outbound services while they
   * write externalMessageId, so the two can never race on the same mid.
   * Requires an existing conversation — an echo carries no qualification or
   * ownership signal, so one is never fabricated here.
   */
  async ingestEcho(input: NormalizedInboundMessage) {
    return this.dataSource.transaction(async (manager) => {
      await manager.query(
        `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
        [
          `${input.tenantId}:${input.workspaceId}:${input.channelId}:${input.externalThreadId}`,
        ],
      );

      if (input.externalMessageId) {
        const duplicate = await manager
          .getRepository(InboxMessageEntity)
          .findOne({
            where: {
              tenantId: input.tenantId,
              workspaceId: input.workspaceId,
              channelId: input.channelId,
              externalMessageId: input.externalMessageId,
            },
          });
        if (duplicate) {
          const conversation = await manager
            .getRepository(InboxConversationEntity)
            .findOneByOrFail({
              id: duplicate.conversationId,
              tenantId: input.tenantId,
              workspaceId: input.workspaceId,
            });
          const channel = await manager
            .getRepository(InboxChannelEntity)
            .findOneByOrFail({
              id: input.channelId,
              tenantId: input.tenantId,
              workspaceId: input.workspaceId,
            });
          if (
            conversation.agencyClientId !== channel.agencyClientId ||
            conversation.companyContextId !== channel.companyContextId ||
            conversation.scopeKind !== channel.scopeKind
          ) {
            throw new Error(
              'inbox_channel_conversation_company_scope_mismatch',
            );
          }
          return { conversation, message: duplicate, deduplicated: true };
        }
      }

      const conversation = await manager
        .getRepository(InboxConversationEntity)
        .findOne({
          where: {
            tenantId: input.tenantId,
            workspaceId: input.workspaceId,
            channelId: input.channelId,
            externalThreadId: input.externalThreadId,
          },
        });
      if (!conversation) return null;
      const channel = await manager
        .getRepository(InboxChannelEntity)
        .findOneBy({
          id: input.channelId,
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
        });
      if (
        !channel ||
        conversation.agencyClientId !== channel.agencyClientId ||
        conversation.companyContextId !== channel.companyContextId ||
        conversation.scopeKind !== channel.scopeKind
      ) {
        throw new Error('inbox_channel_conversation_company_scope_mismatch');
      }

      const occurredAt = input.occurredAt ?? new Date();
      const message = await manager.getRepository(InboxMessageEntity).save(
        manager.getRepository(InboxMessageEntity).create({
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          conversationId: conversation.id,
          channelId: input.channelId,
          contactId: conversation.contactId,
          direction: 'outbound',
          senderType: 'external',
          senderUserId: null,
          senderAgentId: null,
          externalMessageId: input.externalMessageId ?? null,
          messageType: this.toPersistedMessageType(input.messageType),
          content: input.content,
          status: 'sent',
          attachments: [],
          metadata: {
            provider: input.provider ?? null,
            channelType: input.channelType,
            senderExternalId: input.sender.externalId,
            externalSend: true,
          },
          sentAt: occurredAt,
          deliveredAt: null,
          readAt: null,
          occurredAt,
          providerSequence: this.readProviderSequence(input.metadata),
        }),
      );

      conversation.lastMessagePreview = this.createPreview(input.content);
      conversation.lastMessageAt = occurredAt;
      await manager.getRepository(InboxConversationEntity).save(conversation);

      await manager.getRepository(InboxConversationEventEntity).save(
        manager.getRepository(InboxConversationEventEntity).create({
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          conversationId: conversation.id,
          eventType: 'message_sent',
          actorType: 'system',
          actorUserId: null,
          payload: {
            messageId: message.id,
            externalMessageId: input.externalMessageId ?? null,
            channelId: input.channelId,
            channelType: input.channelType,
            provider: input.provider ?? null,
            externalSend: true,
          },
        }),
      );
      await manager.getRepository(InboxDomainOutboxEntity).save(
        manager.getRepository(InboxDomainOutboxEntity).create({
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          aggregateType: 'inbox_conversation',
          aggregateId: conversation.id,
          eventName: 'leadflow.inbox.conversation.message.sent',
          eventVersion: 1,
          idempotencyKey: `message.sent:${message.id}`,
          payload: {
            conversationId: conversation.id,
            contactId: conversation.contactId,
            messageId: message.id,
            messageType: input.messageType,
            authorType: 'external',
          },
          publishedAt: null,
        }),
      );

      return { conversation, message, deduplicated: false };
    });
  }

  /**
   * Matches an inbound sender against a contact explicitly marked
   * `lifecycle_stage = 'internal'` — the only signal that suppresses agent
   * activation regardless of qualification (see ContactRelationship.InternalUser).
   *
   * Only channels with a stable, user-enterable identifier are wired: phone
   * for WhatsApp/SMS, username for Instagram. Facebook Messenger has no
   * username at all (only an opaque PSID), so a "Facebook" contact method
   * exists for reference but is never matched here — the rule simply does
   * not apply on that channel. TikTok isn't a live Inbox channel yet, so its
   * contact method is stored but unused until then.
   */
  private async findInternalContact(
    manager: EntityManager,
    input: NormalizedInboundMessage,
  ) {
    if (
      (input.channelType === 'whatsapp' || input.channelType === 'sms') &&
      input.sender.phone
    ) {
      const normalized = input.sender.phone.replace(/\D/g, '');
      if (!normalized) return null;
      return this.internalContactQuery(manager, input)
        .andWhere("method.type IN ('phone', 'whatsapp')")
        .andWhere(
          "regexp_replace(method.value, '\\D', '', 'g') = :normalized",
          { normalized },
        )
        .getOne();
    }
    if (input.channelType === 'instagram' && input.sender.username) {
      const normalized = input.sender.username
        .trim()
        .replace(/^@/, '')
        .toLowerCase();
      if (!normalized) return null;
      return this.internalContactQuery(manager, input)
        .andWhere("method.type = 'instagram'")
        .andWhere(
          "lower(regexp_replace(method.value, '^@', '')) = :normalized",
          { normalized },
        )
        .getOne();
    }
    return null;
  }

  private internalContactQuery(
    manager: EntityManager,
    input: NormalizedInboundMessage,
  ) {
    return manager
      .getRepository(ContactEntity)
      .createQueryBuilder('contact')
      .innerJoin(
        ContactMethodEntity,
        'method',
        [
          'method.contact_id = contact.id',
          'method.tenant_id = contact.tenant_id',
          'method.workspace_id = contact.workspace_id',
        ].join(' AND '),
      )
      .where('contact.tenant_id = :tenantId', { tenantId: input.tenantId })
      .andWhere('contact.workspace_id = :workspaceId', {
        workspaceId: input.workspaceId,
      })
      .andWhere(
        "(contact.lifecycle_stage = 'internal' OR 'internal' = ANY(contact.lifecycle_stages))",
      );
  }

  private async qualify(
    manager: EntityManager,
    input: NormalizedInboundMessage,
    channel: InboxChannelEntity,
  ) {
    const settings = await manager.getRepository(InboxSettingsEntity).findOne({
      where: {
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        agencyClientId: channel.agencyClientId ?? IsNull(),
        companyContextId: channel.companyContextId ?? IsNull(),
        scopeKind: channel.scopeKind,
      },
    });
    const rules = settings?.leadRules ?? [];
    const channelRules = rules.filter((rule) => {
      const channel = typeof rule.channel === 'string' ? rule.channel : '';
      return (
        rule.enabled !== false && channel.toLowerCase() === input.channelType
      );
    });
    if (
      channelRules.length === 0 &&
      ['whatsapp', 'sms', 'instagram', 'facebook_messenger'].includes(
        input.channelType,
      )
    ) {
      return {
        status: 'qualified' as const,
        reason: `${input.channelType}_default`,
      };
    }
    const text = input.content.toLocaleLowerCase('pt-BR');
    for (const rule of channelRules) {
      const mode = typeof rule.mode === 'string' ? rule.mode : '';
      const ruleId = typeof rule.id === 'string' ? rule.id : 'all';
      if (mode === 'all_conversations') {
        return {
          status: 'qualified' as const,
          reason: `rule:${ruleId}`,
        };
      }
      const keywords: unknown[] = Array.isArray(rule.keywords)
        ? (rule.keywords as unknown[])
        : [];
      const keyword = keywords.find(
        (item): item is string =>
          typeof item === 'string' &&
          text.includes(item.toLocaleLowerCase('pt-BR')),
      );
      if (keyword)
        return {
          status: 'qualified' as const,
          reason: `keyword:${keyword}`,
        };
    }
    return { status: 'disqualified' as const, reason: 'no_matching_rule' };
  }

  private async createMediaAssets(
    manager: EntityManager,
    input: NormalizedInboundMessage,
    conversation: InboxConversationEntity,
    message: InboxMessageEntity,
  ) {
    const repository = manager.getRepository(InboxMediaAssetEntity);
    const assets: InboxMediaAssetEntity[] = [];
    for (const attachment of input.attachments ?? []) {
      if (!attachment.externalId) continue;
      const kind = this.toMediaKind(attachment);
      if (!kind) continue;
      assets.push(
        await repository.save(
          repository.create({
            tenantId: input.tenantId,
            workspaceId: input.workspaceId,
            conversationId: conversation.id,
            messageId: message.id,
            channelId: input.channelId,
            kind,
            provider: input.provider ?? 'unknown',
            externalMediaId: attachment.externalId,
            mimeType: attachment.mimeType ?? null,
            byteSize: attachment.size ? String(attachment.size) : null,
            checksum: this.readString(attachment.metadata?.sha256),
            safeFilename: this.safeFilename(attachment.filename),
            objectKey: null,
            status: 'pending',
            attemptCount: 0,
            nextAttemptAt: new Date(),
            availableAt: null,
            errorCode: null,
            metadata: attachment.metadata ?? {},
          }),
        ),
      );
    }
    return assets;
  }

  /**
   * Records how this message arrived, when the provider said so.
   *
   * Only ever called from `ingest()`, which is the inbound path. Echoes go
   * through `ingestEcho()` and outbound sends never touch this service at all:
   * a referral is something a contact's click produced, and attaching one to a
   * message the business sent would invent a click that never happened.
   *
   * Writes nothing when the provider sent nothing. The absence of a row is the
   * representation of "we did not observe an origin" — there is no `unknown`
   * row, because a row asserts an observation and this is the case where none
   * was made. Conversations that predate this table are in exactly that state
   * and stay there; Meta does not expose the referral of a past message, so
   * there is no backfill to run.
   *
   * `ON CONFLICT DO NOTHING` against the per-message unique key rather than a
   * read-then-write: two deliveries of the same webhook can be in flight
   * concurrently, and the first observation is the one that stands.
   */
  private async recordAttributionObservation(
    manager: EntityManager,
    input: NormalizedInboundMessage,
    channel: InboxChannelEntity,
    conversation: InboxConversationEntity,
    message: InboxMessageEntity,
    occurredAt: Date,
  ) {
    const observation = readAttributionObservation(input.metadata);
    if (!observation) return;

    const repository = manager.getRepository(InboxAttributionObservationEntity);

    await repository
      .createQueryBuilder()
      .insert()
      .values({
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        // Resolved from the channel here and then frozen on the row. The
        // Inbox derives the client binding from the channel on every read,
        // which is right for a conversation and wrong for a fact: this row
        // states what was true when the message arrived, and re-pointing the
        // channel later must not re-attribute historical spend.
        agencyClientId: channel.agencyClientId,
        conversationId: conversation.id,
        messageId: message.id,
        channelId: input.channelId,
        provider: input.provider ?? 'unknown',
        channelType: input.channelType,
        adId: observation.adId ?? null,
        clickId: observation.clickId ?? null,
        sourceType: observation.sourceType ?? null,
        observedAt: occurredAt,
      })
      .orIgnore()
      .execute();
  }

  private async writeOutbox(
    manager: EntityManager,
    input: NormalizedInboundMessage,
    conversation: InboxConversationEntity,
    message: InboxMessageEntity,
  ) {
    await manager.getRepository(InboxDomainOutboxEntity).save(
      manager.getRepository(InboxDomainOutboxEntity).create({
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        aggregateType: 'inbox_conversation',
        aggregateId: conversation.id,
        eventName: 'leadflow.inbox.conversation.message.received',
        eventVersion: 1,
        idempotencyKey: `message.received:${message.id}`,
        payload: {
          conversationId: conversation.id,
          contactId: conversation.contactId,
          messageId: message.id,
          messageType: input.messageType,
        },
        publishedAt: null,
      }),
    );
  }

  private toPersistedMessageType(
    type: NormalizedInboundMessage['messageType'],
  ) {
    return type === 'text' ? 'text' : type === 'system' ? 'event' : 'media';
  }
  private toMediaKind(
    attachment: NormalizedInboundAttachment,
  ): InboxMediaKind | null {
    if (attachment.type === 'file') return 'document';
    return ['audio', 'image', 'video'].includes(attachment.type)
      ? (attachment.type as InboxMediaKind)
      : null;
  }
  private readProviderSequence(metadata?: Record<string, unknown>) {
    const value = metadata?.providerSequence;
    return typeof value === 'number' || typeof value === 'string'
      ? String(value)
      : null;
  }
  private readString(value: unknown) {
    return typeof value === 'string' ? value : null;
  }
  private safeFilename(value?: string | null) {
    if (!value) return null;
    return value.replace(/[^a-zA-Z0-9._ -]/g, '_').slice(0, 220);
  }
  private createPreview(content: string) {
    return content.trim().slice(0, 260);
  }
  private createConversationTitle(input: NormalizedInboundMessage) {
    const username = input.sender.username?.trim();
    return (
      input.sender.name?.trim() ||
      input.sender.phone?.trim() ||
      (username
        ? username.startsWith('@')
          ? username
          : `@${username}`
        : '') ||
      input.sender.email?.trim() ||
      (input.channelType === 'instagram'
        ? 'Lead do Instagram'
        : input.channelType === 'whatsapp'
          ? 'Lead do WhatsApp'
          : input.channelType === 'facebook_messenger'
            ? 'Lead do Messenger'
            : input.channelType === 'sms'
              ? 'Lead do SMS'
              : 'Nova conversa')
    ).slice(0, 180);
  }

  private createConversationIdentityMetadata(input: NormalizedInboundMessage) {
    return Object.fromEntries(
      Object.entries({
        contactName: input.sender.name?.trim() || null,
        contactPhone: input.sender.phone?.trim() || null,
        contactEmail: input.sender.email?.trim() || null,
        username: input.sender.username?.trim() || null,
        avatarUrl: this.readString(input.sender.metadata?.avatarUrl),
        externalParticipantId: input.sender.externalId,
      }).filter(([, value]) => Boolean(value)),
    );
  }

  private shouldReplaceConversationTitle(
    title: string | null,
    input: NormalizedInboundMessage,
  ) {
    const normalized = title?.trim() ?? '';
    if (!normalized) return true;
    if (
      normalized === input.sender.externalId ||
      normalized === input.externalThreadId
    ) {
      return true;
    }
    return (
      /^\d{8,}$/.test(normalized) ||
      /^instagram:/i.test(normalized) ||
      [
        'Nova conversa',
        'Conversa sem título',
        'Lead do Instagram',
        'Lead do Messenger',
        'Lead do SMS',
      ].includes(normalized)
    );
  }
}

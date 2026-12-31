import { AiCostsModule } from '../ai-costs/ai-costs.module';
import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InboxChannelEntity } from './entities/inbox-channel.entity';
import { InboxConversationEntity } from './entities/inbox-conversation.entity';
import { InboxConversationEventEntity } from './entities/inbox-conversation-event.entity';
import { InboxAttributionObservationEntity } from './entities/inbox-attribution-observation.entity';
import { InboxConversationParticipantEntity } from './entities/inbox-conversation-participant.entity';
import { InboxMessageEntity } from './entities/inbox-message.entity';
import { InboxSettingsEntity } from './entities/inbox-settings.entity';
import {
  AgencyWorkspaceUserEntity,
  AgencyUserProfileEntity,
} from '../agency/entities/agency-settings.entities';
import { AgencyUserSessionEntity } from '../agency/entities/agency-auth.entities';
import { InboxController } from './inbox.controller';
import { InboxSettingsController } from './inbox-settings.controller';
import { InboxService } from './inbox.service';
import { InboxSettingsService } from './inbox-settings.service';
import { SettingsCryptoService } from '../../common/crypto/settings-crypto.service';
import { InboundMessageIngestionService } from './channels/services/inbound-message-ingestion.service';
import { InboxChannelsController } from './channels/inbox-channels.controller';
import { MetaWebhookController } from './channels/meta/meta-webhook.controller';
import { MetaChannelResolverService } from './channels/meta/services/meta-channel-resolver.service';
import { WhatsAppMetaAdapter } from './channels/meta/adapters/whatsapp-meta.adapter';
import { InstagramMetaAdapter } from './channels/meta/adapters/instagram-meta.adapter';
import { MessengerMetaAdapter } from './channels/meta/adapters/messenger-meta.adapter';
import { InboxWebhookLogEntity } from './entities/inbox-webhook-log.entity';
import { WebhookLogService } from './channels/services/webhook-log.service';
import { MessageStatusSyncService } from './channels/services/message-status-sync.service';
import { WhatsAppOutboundController } from './channels/whatsapp/whatsapp-outbound.controller';
import { WhatsAppOutboundService } from './channels/whatsapp/services/whatsapp-outbound.service';
import { InboxChannelConnectionSessionEntity } from './entities/inbox-channel-connection-session.entity';
import { WhatsAppEmbeddedSignupController } from './channels/whatsapp/embedded-signup/whatsapp-embedded-signup.controller';
import { WhatsAppEmbeddedSignupService } from './channels/whatsapp/embedded-signup/whatsapp-embedded-signup.service';
import { MetaGraphService } from './channels/meta/services/meta-graph.service';
import { MetaAssetDiscoveryService } from './channels/meta/services/meta-asset-discovery.service';
import { WhatsAppChannelHealthController } from './channels/whatsapp/whatsapp-channel-health.controller';
import { WhatsAppChannelHealthService } from './channels/whatsapp/services/whatsapp-channel-health.service';
import { PermissionsModule } from '../permissions';
import { NotificationsModule } from '../notifications';
import { PlatformWhatsAppNotificationModule } from '../notifications/platform-whatsapp/platform-whatsapp-notification.module';
import { FilesModule } from '../../common/files/files.module';
import { InboxNotificationPublisher } from './services/inbox-notification.publisher';
import { InboxMediaAssetEntity } from './entities/inbox-media-asset.entity';
import { InboxMediaDerivativeEntity } from './entities/inbox-media-derivative.entity';
import { InboxProcessingBatchEntity } from './entities/inbox-processing-batch.entity';
import { InboxAgentDecisionEntity } from './entities/inbox-agent-decision.entity';
import { InboxDomainOutboxEntity } from './entities/inbox-domain-outbox.entity';
import { InboxMediaController } from './inbox-media.controller';
import { InboxMediaService } from './services/inbox-media.service';
import { MetaMediaIngestionWorker } from './channels/meta/services/meta-media-ingestion.worker';
import { ConversationOwnershipService } from './services/conversation-ownership.service';
import { InboxHandoffWhatsAppNotifier } from './services/inbox-handoff-whatsapp.notifier';
import { InboxAgentRuntimeService } from './services/inbox-agent-runtime.service';
import { InboxAgentRuntimeWorker } from './services/inbox-agent-runtime.worker';
import { InboxRuntimeConfigService } from './runtime/inbox-runtime-config.service';
import { InboxProviderService } from './runtime/inbox-provider.service';
import { InboxProviderBudgetService } from './runtime/inbox-provider-budget.service';
import {
  AgentDecisionPromptBuilder,
  AgentDecisionV1Service,
  BusinessModeActionPlanner,
} from './runtime/agent-decision-v1.service';
import { AudioTranscriptionWorker } from './runtime/audio-transcription.worker';
import { InboxRealtimeEventBusService } from './realtime/inbox-realtime-event-bus.service';
import { InboxOutboxRelayService } from './services/inbox-outbox-relay.service';
import { InboxGateway } from './realtime/inbox.gateway';
import { InboxChannelLifecycleRequestEntity } from './entities/inbox-channel-lifecycle-request.entity';
import { InboxChannelLifecycleService } from './services/inbox-channel-lifecycle.service';
import { InboxMetaOperationEntity } from './entities/inbox-meta-operation.entity';
import { InboxGovernedActionEntity } from './entities/inbox-governed-action.entity';
import { InboxChannelContactIdentityEntity } from './entities/inbox-channel-contact-identity.entity';
import { InboxAutonomyControlEntity } from './entities/inbox-autonomy-control.entity';
import { InboxPilotOutboundPolicyService } from './channels/whatsapp/services/inbox-pilot-outbound-policy.service';
import { InboxMetaOperationLedgerService } from './channels/whatsapp/services/inbox-meta-operation-ledger.service';
import { LeadFlowAgentChannelBindingEntity } from '../leadflow-agents/entities/leadflow-agent-channel-binding.entity';
import { LeadFlowAgentEntity } from '../leadflow-agents/entities/leadflow-agent.entity';
import { AgentActivationPolicyService } from './services/agent-activation-policy.service';
import { ContactRelationshipResolver } from './services/contact-relationship.resolver';
import { LeadFlowAgentsModule } from '../leadflow-agents/leadflow-agents.module';
import { LeadFlowHistoryModule } from '../leadflow-history/leadflow-history.module';
import { InboxOutboxAdminController } from './inbox-outbox-admin.controller';
import { InboxGovernedAutonomyPolicyService } from './runtime/inbox-governed-autonomy-policy.service';
import { InboxGovernedActionWorker } from './services/inbox-governed-action.worker';
import { InboxWebchatLeadService } from './services/inbox-webchat-lead.service';
import { InboxAutonomyAdminService } from './services/inbox-autonomy-admin.service';
import { InboxAutonomyAdminController } from './inbox-autonomy-admin.controller';
import { InboxAgentSimulationController } from './inbox-agent-simulation.controller';
import { InboxAgentSimulationService } from './services/inbox-agent-simulation.service';
import { InboxFlowTestService } from './services/inbox-flow-test.service';
import { InboxAttendanceAnalysisService } from './services/inbox-attendance-analysis.service';
import { ConversationPlaybookStateService } from './runtime/conversation-playbook-state.service';
import { CrmModule } from '../crm/crm.module';
import { CrmPipelineEntity } from '../crm/entities/crm-pipeline.entity';
import { InstagramOAuthController } from './channels/instagram/oauth/instagram-oauth.controller';
import { InstagramOAuthService } from './channels/instagram/oauth/instagram-oauth.service';
import { FacebookInstagramOAuthController } from './channels/instagram/oauth/facebook/facebook-instagram-oauth.controller';
import { FacebookInstagramOAuthService } from './channels/instagram/oauth/facebook/facebook-instagram-oauth.service';
import { InstagramChannelHealthController } from './channels/instagram/instagram-channel-health.controller';
import { InstagramChannelHealthService } from './channels/instagram/services/instagram-channel-health.service';
import { InstagramOutboundController } from './channels/instagram/instagram-outbound.controller';
import { InstagramOutboundService } from './channels/instagram/services/instagram-outbound.service';
import { InstagramAudioNormalizerService } from './channels/instagram/services/instagram-audio-normalizer.service';
import { InstagramChannelConnectionService } from './channels/instagram/oauth/instagram-channel-connection.service';
import { FacebookLoginCallbackRouterService } from './channels/meta/oauth/facebook-login-callback-router.service';
import { FacebookMessengerOAuthController } from './channels/facebook-messenger/oauth/facebook/facebook-messenger-oauth.controller';
import { FacebookMessengerOAuthService } from './channels/facebook-messenger/oauth/facebook/facebook-messenger-oauth.service';
import { FacebookMessengerChannelConnectionService } from './channels/facebook-messenger/oauth/facebook-messenger-channel-connection.service';
import { FacebookMessengerOutboundController } from './channels/facebook-messenger/facebook-messenger-outbound.controller';
import { FacebookMessengerOutboundService } from './channels/facebook-messenger/services/facebook-messenger-outbound.service';
import { FacebookMessengerChannelHealthController } from './channels/facebook-messenger/facebook-messenger-channel-health.controller';
import { FacebookMessengerChannelHealthService } from './channels/facebook-messenger/services/facebook-messenger-channel-health.service';
import { FacebookMessengerContactEnrichmentService } from './channels/facebook-messenger/services/facebook-messenger-contact-enrichment.service';
import { InstagramContactEnrichmentService } from './channels/instagram/services/instagram-contact-enrichment.service';
import { AgencyClientCompanyContext } from '../clients/entities/agency-client-company-context.entity';
import { InboxFollowupTemplateEntity } from './entities/inbox-followup-template.entity';
import { InboxFollowupController } from './followup/inbox-followup.controller';
import { InboxFollowupService } from './followup/inbox-followup.service';
import { InboxFollowupTemplatesService } from './followup/inbox-followup-templates.service';
import { InboxCommentEntity } from './entities/inbox-comment.entity';
import { InboxCommentContentEntity } from './entities/inbox-comment-content.entity';
import { InboxCommentAgentActionEntity } from './entities/inbox-comment-agent-action.entity';
import { InboxCommentsController } from './comments/inbox-comments.controller';
import { InboxCommentService } from './comments/inbox-comment.service';
import { InboxCommentGraphClient } from './comments/inbox-comment-graph.client';
import { InboxCommentAgentService } from './comments/inbox-comment-agent.service';
import { InboxCommentIngestionService } from './comments/inbox-comment-ingestion.service';
import { InboxCommentReconcileWorker } from './comments/inbox-comment-reconcile.worker';
import { SocialAdStoryLookupRegistry } from './comments/social-ad-story-lookup.port';
import { SmsChannelController } from './channels/sms/sms-channel.controller';
import { SmsChannelService } from './channels/sms/sms-channel.service';
import { SmsMediaIngestionWorker } from './channels/sms/sms-media-ingestion.worker';
import { InboxSensitiveMediaRetentionWorker } from './services/inbox-sensitive-media-retention.worker';
import { SmsOutboundController } from './channels/sms/sms-outbound.controller';
import { SmsOutboundService } from './channels/sms/sms-outbound.service';
import { SmsProviderRegistry } from './channels/sms/sms-provider.registry';
import { SmsWebhookController } from './channels/sms/sms-webhook.controller';
import { SmsWebhookService } from './channels/sms/sms-webhook.service';
import { TelnyxSmsProvider } from './channels/sms/telnyx/telnyx-sms.provider';
import { InboxContactBlockService } from './services/inbox-contact-block.service';

@Module({
  imports: [
    AiCostsModule,
    JwtModule.register({}),
    PermissionsModule,
    NotificationsModule,
    PlatformWhatsAppNotificationModule,
    FilesModule,
    LeadFlowAgentsModule,
    LeadFlowHistoryModule,
    CrmModule,
    TypeOrmModule.forFeature(
      [
        InboxChannelEntity,
        InboxConversationEntity,
        InboxMessageEntity,
        InboxSettingsEntity,
        InboxFollowupTemplateEntity,
        InboxCommentEntity,
        InboxCommentContentEntity,
        InboxCommentAgentActionEntity,
        InboxConversationParticipantEntity,
        InboxConversationEventEntity,
        InboxAttributionObservationEntity,
        AgencyWorkspaceUserEntity,
        AgencyUserProfileEntity,
        AgencyUserSessionEntity,
        InboxWebhookLogEntity,
        InboxChannelConnectionSessionEntity,
        InboxMediaAssetEntity,
        InboxMediaDerivativeEntity,
        InboxProcessingBatchEntity,
        InboxAgentDecisionEntity,
        InboxDomainOutboxEntity,
        InboxChannelLifecycleRequestEntity,
        InboxMetaOperationEntity,
        InboxGovernedActionEntity,
        InboxChannelContactIdentityEntity,
        InboxAutonomyControlEntity,
        LeadFlowAgentChannelBindingEntity,
        LeadFlowAgentEntity,
        CrmPipelineEntity,
        AgencyClientCompanyContext,
      ],
      'agency',
    ),
  ],
  controllers: [
    InboxController,
    InboxSettingsController,
    InboxChannelsController,
    MetaWebhookController,
    WhatsAppOutboundController,
    WhatsAppEmbeddedSignupController,
    WhatsAppChannelHealthController,
    InboxMediaController,
    InboxOutboxAdminController,
    InboxAutonomyAdminController,
    InboxAgentSimulationController,
    InstagramOAuthController,
    FacebookInstagramOAuthController,
    FacebookMessengerOAuthController,
    InstagramChannelHealthController,
    InstagramOutboundController,
    FacebookMessengerOutboundController,
    FacebookMessengerChannelHealthController,
    InboxFollowupController,
    InboxCommentsController,
    SmsChannelController,
    SmsOutboundController,
    SmsWebhookController,
  ],
  providers: [
    InboxService,
    InboxSettingsService,
    InboxContactBlockService,
    SettingsCryptoService,
    InboundMessageIngestionService,
    InboxNotificationPublisher,
    MetaChannelResolverService,
    WhatsAppMetaAdapter,
    InstagramMetaAdapter,
    MessengerMetaAdapter,
    WebhookLogService,
    MessageStatusSyncService,
    WhatsAppOutboundService,
    WhatsAppEmbeddedSignupService,
    MetaGraphService,
    MetaAssetDiscoveryService,
    WhatsAppChannelHealthService,
    InboxMediaService,
    MetaMediaIngestionWorker,
    ConversationOwnershipService,
    InboxHandoffWhatsAppNotifier,
    InboxAgentRuntimeService,
    InboxAgentRuntimeWorker,
    InboxRuntimeConfigService,
    InboxProviderService,
    InboxProviderBudgetService,
    AgentDecisionPromptBuilder,
    AgentDecisionV1Service,
    BusinessModeActionPlanner,
    AudioTranscriptionWorker,
    InboxRealtimeEventBusService,
    InboxOutboxRelayService,
    InboxGateway,
    InboxChannelLifecycleService,
    AgentActivationPolicyService,
    ContactRelationshipResolver,
    InboxPilotOutboundPolicyService,
    InboxMetaOperationLedgerService,
    InboxGovernedAutonomyPolicyService,
    InboxGovernedActionWorker,
    InboxWebchatLeadService,
    InboxAutonomyAdminService,
    InboxAgentSimulationService,
    InboxFlowTestService,
    InboxAttendanceAnalysisService,
    ConversationPlaybookStateService,
    InstagramOAuthService,
    InstagramChannelConnectionService,
    FacebookInstagramOAuthService,
    FacebookLoginCallbackRouterService,
    FacebookMessengerOAuthService,
    FacebookMessengerChannelConnectionService,
    InstagramChannelHealthService,
    InstagramAudioNormalizerService,
    InstagramOutboundService,
    FacebookMessengerOutboundService,
    FacebookMessengerChannelHealthService,
    FacebookMessengerContactEnrichmentService,
    InstagramContactEnrichmentService,
    InboxFollowupTemplatesService,
    InboxFollowupService,
    InboxCommentGraphClient,
    InboxCommentService,
    InboxCommentAgentService,
    InboxCommentIngestionService,
    InboxCommentReconcileWorker,
    SocialAdStoryLookupRegistry,
    TelnyxSmsProvider,
    SmsProviderRegistry,
    SmsOutboundService,
    SmsChannelService,
    SmsWebhookService,
    SmsMediaIngestionWorker,
    InboxSensitiveMediaRetentionWorker,
  ],
  exports: [
    InboxChannelLifecycleService,
    FacebookInstagramOAuthService,
    FacebookMessengerOAuthService,
    InboxRealtimeEventBusService,
    InboxService,
    InboxSettingsService,
    InboundMessageIngestionService,
    WebhookLogService,
    MessageStatusSyncService,
    WhatsAppOutboundService,
    InstagramOutboundService,
    FacebookMessengerOutboundService,
    SmsOutboundService,
    WhatsAppEmbeddedSignupService,
    MetaGraphService,
    MetaAssetDiscoveryService,
    WhatsAppChannelHealthService,
    ConversationOwnershipService,
    InboxWebchatLeadService,
    // IX3: filled by InboxSocialAdLookupModule (Social side of the port).
    SocialAdStoryLookupRegistry,
  ],
})
export class InboxModule {}

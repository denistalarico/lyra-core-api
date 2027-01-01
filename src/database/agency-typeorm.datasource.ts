import { AddSocialCalendarContainers1802500000000 } from './migrations/1802500000000-add-social-calendar-containers';
import { CreateInboxFollowupTemplates1800300000000 } from './migrations/1800300000000-create-inbox-followup-templates';
import { CreateInboxComments1800400000000 } from './migrations/1800400000000-create-inbox-comments';
import { AddInboxSmsChannelNumberIndex1800500000000 } from './migrations/1800500000000-add-inbox-sms-channel-number-index';
import { FanoutAppointmentsToLeadScore1800600000000 } from './migrations/1800600000000-fanout-appointments-to-lead-score';
import { CreateOrionTurnsAndHelpSearch1800700000000 } from './migrations/1800700000000-create-orion-turns-and-help-search';
import { AddAgentPauseUntilAndActionTargets1800800000000 } from './migrations/1800800000000-add-agent-pause-until-and-action-targets';
import { CreateLeadFlowAnalyticsReports1800900000000 } from './migrations/1800900000000-create-leadflow-analytics-reports';
import { RemoveLeadflowRecommendationsTab1801000000000 } from './migrations/1801000000000-remove-leadflow-recommendations-tab';
import { ApplySocialChannelDefaultLayouts1801100000000 } from './migrations/1801100000000-apply-social-channel-default-layouts';
import { CreateAnalyticsOverviewHeaders1801200000000 } from './migrations/1801200000000-create-analytics-overview-headers';
import { AddClientAreaAnalyticsAccess1801300000000 } from './migrations/1801300000000-add-client-area-analytics-access';
import { AddClientAreaLoginImage1801400000000 } from './migrations/1801400000000-add-client-area-login-image';
import { AddClientAreaDomainTlsStatus1801500000000 } from './migrations/1801500000000-add-client-area-domain-tls-status';
import { AddClientAreaProfilePreferences1801600000000 } from './migrations/1801600000000-add-client-area-profile-preferences';
import { ReconcileUserProfileSchema1801700000000 } from './migrations/1801700000000-reconcile-user-profile-schema';
import { ApplyLeadflowChannelDefaultLayouts1801800000000 } from './migrations/1801800000000-apply-leadflow-channel-default-layouts';
import { AddClientConversationDetailsAndExplicitMembers1801900000000 } from './migrations/1801900000000-add-client-conversation-details-and-explicit-members';
import { SeatClientConversationDefaultMembers1802000000000 } from './migrations/1802000000000-seat-client-conversation-default-members';
import { AddTaskChecklistItemAuthor1802100000000 } from './migrations/1802100000000-add-task-checklist-item-author';
import { FoldClientAreaViewerIntoMember1802200000000 } from './migrations/1802200000000-fold-client-area-viewer-into-member';
import { CreateSocialScheduledBoosts1802300000000 } from './migrations/1802300000000-create-social-scheduled-boosts';
import { ExtendSocialContentPlanningStatus1802400000000 } from './migrations/1802400000000-extend-social-content-planning-status';
import { AddSurfaceToTrustedDevices1800200000000 } from './migrations/1800200000000-add-surface-to-trusted-devices';
import { CreateClientAreaAnalyticsDashboards1800100000000 } from './migrations/1800100000000-create-client-area-analytics-dashboards';
import { CreateFinanceReceivableWriteOffs1799900000000 } from './migrations/1799900000000-create-finance-receivable-write-offs';
import { ClientAreaPublicBrandingAndPreferences1799800000000 } from './migrations/1799800000000-client-area-public-branding-and-preferences';
import { ClientAreaAccessModelV21799700000000 } from './migrations/1799700000000-client-area-access-model-v2';
import { CreateAgencyClientCompanyProducts1799600000000 } from './migrations/1799600000000-create-agency-client-company-products';
import { DisableClientAreaOnInactiveClients1799500000000 } from './migrations/1799500000000-disable-client-area-on-inactive-clients';
import { CreateContractAiAssistRuns1799200000000 } from './migrations/1799200000000-create-contract-ai-assist-runs';
import { AddContractDocumentWebhookSecret1799300000000 } from './migrations/1799300000000-add-contract-document-webhook-secret';
import { AddContractKindsDefaultsAttachments1799400000000 } from './migrations/1799400000000-add-contract-kinds-defaults-attachments';
import 'reflect-metadata';
import { CreateMeetingAiProcessing1798900000000 } from './migrations/1798900000000-create-meeting-ai-processing';
import { DataSource } from 'typeorm';
import { agencyEntities } from '../config/typeorm.config';
import { CreateLeadflowAnalyticsDashboards1800000000000 } from './migrations/1800000000000-create-leadflow-analytics-dashboards';
import { IsolateLeadflowContactsByCompany1800050000000 } from './migrations/1800050000000-isolate-leadflow-contacts-by-company';
import { AddCrmOpportunityAuthor1800060000000 } from './migrations/1800060000000-add-crm-opportunity-author';
import { ConsolidateInboxQuickReplies1800070000000 } from './migrations/1800070000000-consolidate-inbox-quick-replies';
import { CreateAgencySettingsCore1760001000000 } from './migrations/1760001000000-create-agency-settings-core';
import { CreateAgencyEmailSettings1760001001000 } from './migrations/1760001001000-create-agency-email-settings';
import { CreateAgencySalesCore1760001002000 } from './migrations/1760001002000-create-agency-sales-core';
import { CreateAgencySalesOpportunityItems1760001003000 } from './migrations/1760001003000-create-agency-sales-opportunity-items';
import { CreateAgencySalesActivities1760001004000 } from './migrations/1760001004000-create-agency-sales-activities';
import { CreateContactsCore1760000015000 } from './migrations/1760000015000-create-contacts-core';
import { CreateContactsSettings1760000016000 } from './migrations/1760000016000-create-contacts-settings';
import { AddContactListParent1760000017000 } from './migrations/1760000017000-add-contact-list-parent';
import { AddAgencyContactListSystemFlags1760001005000 } from './migrations/1760001005000-add-agency-contact-list-system-flags';
import { CreateAgencyContactDetails1760001006000 } from './migrations/1760001006000-create-agency-contact-details';
import { CreateDocumentLayouts1760001008000 } from './migrations/1760001008000-create-document-layouts';
import { EnhanceDocumentLayoutTemplates1760001009000 } from './migrations/1760001009000-enhance-document-layout-templates';
import { RefineDocumentLayoutTemplatesV31760001010000 } from './migrations/1760001010000-refine-document-layout-templates-v3';
import { UpdateDocumentLayoutTemplatesMultiDoc1760002038000 } from './migrations/1760002038000-update-document-layout-templates-multi-doc';
import { CreateQuotesCore1760001007000 } from './migrations/1760001007000-create-quotes-core';
import { CreateAgencyCalendarCore1760001011000 } from './migrations/1760001011000-create-agency-calendar-core';
import { CreateAgencyCalendarSettings1760001012000 } from './migrations/1760001012000-create-agency-calendar-settings';
import { CreateAgencyProjectsTasksCore1760001013000 } from './migrations/1760001013000-create-agency-projects-tasks-core';
import { AddAgencyProjectSettings1760001014000 } from './migrations/1760001014000-add-agency-project-settings';
import { CreateAgencyProjectEvents1760001015000 } from './migrations/1760001015000-create-agency-project-events';
import { AddProjectCardColors1760002033000 } from './migrations/1760002033000-add-project-card-colors';
import { AddTaskCoverAndMarkers1760002034000 } from './migrations/1760002034000-add-task-cover-and-markers';
import { AddTaskReviewApprovedStatuses1760002035000 } from './migrations/1760002035000-add-task-review-approved-statuses';
import { AddProjectIdToTaskStages1760002036000 } from './migrations/1760002036000-add-project-id-to-task-stages';
import { AddProjectFollowersAndAttachments1760002037000 } from './migrations/1760002037000-add-project-followers-and-attachments';
import { AddTaskTypeFields1760002040000 } from './migrations/1760002040000-add-task-type-fields';
import { CreateAgencyClientsCore1760002041000 } from './migrations/1760002041000-create-agency-clients-core';
import { CreateAgencyActivitiesCore1760001016000 } from './migrations/1760001016000-create-agency-activities-core';
import { CreateAgencyFinanceCore1760002016000 } from './migrations/1760002016000-create-agency-finance-core';
import { CreateAgencyFinanceBillingCore1760002017000 } from './migrations/1760002017000-create-agency-finance-billing-core';
import { CreateAgencyFinanceDocumentSequences1760002018000 } from './migrations/1760002018000-create-agency-finance-document-sequences';
import { CreateAgencyFinanceFiscalProfile1760002019000 } from './migrations/1760002019000-create-agency-finance-fiscal-profile';
import { CreateAgencyFinancePaymentProviders1760002020000 } from './migrations/1760002020000-create-agency-finance-payment-providers';
import { CreateAgencyFinanceJournalEntries1760002021000 } from './migrations/1760002021000-create-agency-finance-journal-entries';
import { CreateAgencyContractsLayer1760002022000 } from './migrations/1760002022000-create-agency-contracts-layer';
import { AddContractTemplateI18nFields1760002023000 } from './migrations/1760002023000-add-contract-template-i18n-fields';
import { CreateContractSignatureProviderSettings1760002024000 } from './migrations/1760002024000-create-contract-signature-provider-settings';
import { CreateAgencyTeamCore1760002025000 } from './migrations/1760002025000-create-agency-team-core';
import { CreateAgencyTeamAttendance1760002026000 } from './migrations/1760002026000-create-agency-team-attendance';
import { CreateAgencyTeamConfigOptions1760002031000 } from './migrations/1760002031000-create-agency-team-config-options';
import { ReconcileAgencyTeamConfigOptionsSchema1760002031500 } from './migrations/1760002031500-reconcile-agency-team-config-options-schema';
import { FixTeamConfigOptionsSeniorityUniqueIndex1760002032000 } from './migrations/1760002032000-fix-team-config-options-seniority-unique-index';
import { CreateAgencyTeamPayments1760002030000 } from './migrations/1760002030000-create-agency-team-payments';
import { AddBankAccountChartAccount1760002039000 } from './migrations/1760002039000-add-bank-account-chart-account';
import { CreateAgencyKnowledgeCore1760002042000 } from './migrations/1760002042000-create-agency-knowledge-core';
import { CreateAgencyKnowledgeQuickNotes1760002042500 } from './migrations/1760002042500-create-agency-knowledge-quick-notes';

import { AddKnowledgeVaultNotesEncryptionFields1760002043000 } from './migrations/1760002043000-add-knowledge-vault-notes-encryption-fields';
import { CreateAgencyTeamChatCore1760002044000 } from './migrations/1760002044000-create-agency-team-chat-core';
import { CreateAgencyChatUserSettings1760002045000 } from './migrations/1760002045000-create-agency-chat-user-settings';
import { AddTeamChatMessageActionsSupport1760002046000 } from './migrations/1760002046000-add-team-chat-message-actions-support';
import { CreateTenantProductEntitlements1760002047000 } from './migrations/1760002047000-create-tenant-product-entitlements';
import { CreatePlatformAccounts1760002048000 } from './migrations/1760002048000-create-platform-accounts';
import { CreateAgencyCrmCore1760002049000 } from './migrations/1760002049000-create-agency-crm-core';
import { CreatePlatformNotificationsLayer1760002050000 } from './migrations/1760002050000-create-platform-notifications-layer';
import { CreatePlatformPermissionsCore1760002051000 } from './migrations/1760002051000-create-platform-permissions-core';
import { EnableAdminFinanceReadPermissions1760002052000 } from './migrations/1760002052000-enable-admin-finance-read-permissions';
import { AddSprint3PermissionMatrixUpdates1760002053000 } from './migrations/1760002053000-add-sprint3-permission-matrix-updates';
import { AddSprint7ContactsPermissions1760002054000 } from './migrations/1760002054000-add-sprint7-contacts-permissions';
import { AddSprint8LeadflowAppointmentsPermissions1760002055000 } from './migrations/1760002055000-add-sprint8-leadflow-appointments-permissions';
import { AddContractTemplateLetterheadPresets1760002056000 } from './migrations/1760002056000-add-contract-template-letterhead-presets';
import { CreateTeamMemberLifecycle1760002057000 } from './migrations/1760002057000-create-team-member-lifecycle';
import { CreateClientLifecycle1760002058000 } from './migrations/1760002058000-create-client-lifecycle';
import { AddClientLifecyclePermissions1760002059000 } from './migrations/1760002059000-add-client-lifecycle-permissions';
import { CreateUserLoginEvents1760002060000 } from './migrations/1760002060000-create-user-login-events';
import { CreateNotificationPushSubscriptions1761000000000 } from './migrations/1761000000000-create-notification-push-subscriptions';
import { AddContactLifecycleStagesArray1782171244936 } from './migrations/1782171244936-add-contact-lifecycle-stages-array';
import { AddContactCompanyLinks1782171304936 } from './migrations/1782171304936-add-contact-company-links';
import { AddAgencyContactSources1782171364936 } from './migrations/1782171364936-add-agency-contact-sources';
import { AllowDraftQuotesWithoutNumber1782171424936 } from './migrations/1782171424936-allow-draft-quotes-without-number';
import { GrantManagerProjectsStagesPermission1782260931927 } from './migrations/1782260931927-grant-manager-projects-stages-permission';
import { BackfillDocumentLayoutSystemTemplates1782300000000 } from './migrations/1782300000000-backfill-document-layout-system-templates';
import { AddQuoteItemTaxType1782400000000 } from './migrations/1782400000000-add-quote-item-tax-type';
import { EvolveFinanceBankAccounts1782500000000 } from './migrations/1782500000000-evolve-finance-bank-accounts';
import { AddFinanceJournalEntryPostingFields1782600000000 } from './migrations/1782600000000-add-finance-journal-entry-posting-fields';
import { AddProjectStageTemplates1782700000000 } from './migrations/1782700000000-add-project-stage-templates';
import { AddChecklistItemAssignee1782700100000 } from './migrations/1782700100000-add-checklist-item-assignee';
import { AddSubtaskDetailAndTime1782700300000 } from './migrations/1782700300000-add-subtask-detail-and-time';
import { AddChecklistPersonalStage1782700400000 } from './migrations/1782700400000-add-checklist-personal-stage';
import { AddTaskProjectStageId1782700200000 } from './migrations/1782700200000-add-task-project-stage-id';
import { AddKnowledgePersonalScope1782700500000 } from './migrations/1782700500000-add-knowledge-personal-scope';
import { CreateAgencyFinanceBillRecurrences1782800000000 } from './migrations/1782800000000-create-agency-finance-bill-recurrences';
import { CreateAgencyHelpCenter1783000000000 } from './migrations/1783000000000-create-agency-help-center';
import { AddCrmOpportunitySortOrder1783100000000 } from './migrations/1783100000000-add-crm-opportunity-sort-order';
import { CreateLeadflowSettingsCore1783200000000 } from './migrations/1783200000000-create-leadflow-settings-core';
import { AddLeadflowAgencySettingsContext1783300000000 } from './migrations/1783300000000-add-leadflow-agency-settings-context';
import { CreateLeadflowAgentsCore1783400000000 } from './migrations/1783400000000-create-leadflow-agents-core';
import { AddLeadflowAgentsPermissions1783500000000 } from './migrations/1783500000000-add-leadflow-agents-permissions';
import { CreateLeadflowOperationsRoom1783900000000 } from './migrations/1783900000000-create-leadflow-operations-room';
import { AddOperationsRoomOutboxDelivery1784000000000 } from './migrations/1784000000000-add-operations-room-outbox-delivery';
import { CreateLeadflowAutomationsCore1783600000000 } from './migrations/1783600000000-create-leadflow-automations-core';
import { AddLeadflowAutomationsPermissions1783700000000 } from './migrations/1783700000000-add-leadflow-automations-permissions';
import { AddLeadflowEventsPermissions1783800000000 } from './migrations/1783800000000-add-leadflow-events-permissions';
import { CreateInboxCore1760000020000 } from './migrations/1760000020000-create-inbox-core';
import { CreateInboxSettings1760000021000 } from './migrations/1760000021000-create-inbox-settings';
import { ExpandInboxChannelsFoundation1760000024000 } from './migrations/1760000024000-expand-inbox-channels-foundation';
import { CreateInboxWebhookLogs1760000025000 } from './migrations/1760000025000-create-inbox-webhook-logs';
import { CreateInboxChannelConnectionSessions1760000026000 } from './migrations/1760000026000-create-inbox-channel-connection-sessions';
import { CreateLeadflowInboxRuntime1784100000000 } from './migrations/1784100000000-create-leadflow-inbox-runtime';
import { HardenInboxSupervisedRuntime1784200000000 } from './migrations/1784200000000-harden-inbox-supervised-runtime';
import { CreateInboxProviderUsageLedger1784300000000 } from './migrations/1784300000000-create-inbox-provider-usage-ledger';
import { PrepareLeadflowAgencyPilot1784400000000 } from './migrations/1784400000000-prepare-leadflow-agency-pilot';
import { AddInboxDecisionReviewOutcomes1784500000000 } from './migrations/1784500000000-add-inbox-decision-review-outcomes';
import { EnforceDefaultAgentBindingInvariant1784510000000 } from './migrations/1784510000000-enforce-default-agent-binding-invariant';
import { AddInboxOutboxLifecycle1784520000000 } from './migrations/1784520000000-add-inbox-outbox-lifecycle';
import { HardenInboxAssistedMode1784530000000 } from './migrations/1784530000000-harden-inbox-assisted-mode';
import { CreateInboxGovernedActions1784540000000 } from './migrations/1784540000000-create-inbox-governed-actions';
import { ScopeCrmOpportunityUniquenessToOpen1784550000000 } from './migrations/1784550000000-scope-crm-opportunity-uniqueness-to-open';
import { HardenCrmOpportunityLifecycle1784560000000 } from './migrations/1784560000000-harden-crm-opportunity-lifecycle';
import { AddDeterministicCrmRouting1784570000000 } from './migrations/1784570000000-add-deterministic-crm-routing';
import { CreateGovernedStageTransitions1784580000000 } from './migrations/1784580000000-create-governed-stage-transitions';
import { AddCrmOpportunityLineage1784590000000 } from './migrations/1784590000000-add-crm-opportunity-lineage';
import { AddLeadflowAutomationTemplateVersion1785000000000 } from './migrations/1785000000000-add-leadflow-automation-template-version';
import { CreateLeadflowAutomationRuns1785500000000 } from './migrations/1785500000000-create-leadflow-automation-runs';
import { AddLeadflowAutomationExecutionPermission1785600000000 } from './migrations/1785600000000-add-leadflow-automation-execution-permission';
import { CreateLeadflowEventDeliveries1785700000000 } from './migrations/1785700000000-create-leadflow-event-deliveries';
import { ExpandTaskChecklistItemTitle1786100000000 } from './migrations/1786100000000-expand-task-checklist-item-title';
// Agency-app migrations that were created but left unregistered here (they run
// against the agency database — finance/CRM/LeadFlow); registering them so
// `agency:migration:run` actually applies them. All are idempotent (IF NOT EXISTS).
import { AddFinanceBillTeamPaymentOccurrenceIndex1782900000000 } from './migrations/1782900000000-add-finance-bill-team-payment-occurrence-index';
import { CreateCrmLeadScore1786000000000 } from './migrations/1786000000000-create-crm-lead-score';
import { FanoutLeadScoreConsumer1786500000000 } from './migrations/1786500000000-fanout-lead-score-consumer';
import { AddCrmOpportunityAutonomyMode1786600000000 } from './migrations/1786600000000-add-crm-opportunity-autonomy-mode';
import { AddCrmStageRole1786700000000 } from './migrations/1786700000000-add-crm-stage-role';
import { CreatePlatformWhatsAppNotificationDeliveries1786800000000 } from './migrations/1786800000000-create-platform-whatsapp-notification-deliveries';
import { AddProjectCardDisplayDefaults1786900000000 } from './migrations/1786900000000-add-project-card-display-defaults';
import { CreateLeadflowScheduledTimers1787000000000 } from './migrations/1787000000000-create-leadflow-scheduled-timers';
import { CreatePlatformAdminIdentityAccess1787100000000 } from './migrations/1787100000000-create-platform-admin-identity-access';
import { CreatePlatformAdminSessions1787200000000 } from './migrations/1787200000000-create-platform-admin-sessions';
import { AddPlatformAdminPreferenceFormats1787300000000 } from './migrations/1787300000000-add-platform-admin-preference-formats';
import { CreatePlatformAdminInvitations1787400000000 } from './migrations/1787400000000-create-platform-admin-invitations';
import { CreatePlatformAdminIdentities1787500000000 } from './migrations/1787500000000-create-platform-admin-identities';
import { AddPlatformAdminProfileFields1787700000000 } from './migrations/1787700000000-add-platform-admin-profile-fields';
import { FanoutLeadflowAnalyticsConsumer1787800000000 } from './migrations/1787800000000-fanout-leadflow-analytics-consumer';
import { CreateLeadflowCsatResponses1787900000000 } from './migrations/1787900000000-create-leadflow-csat-responses';
import { CreateLeadflowAppointmentsCore1788000000000 } from './migrations/1788000000000-create-leadflow-appointments-core';
import { CreateLeadflowIntelligenceLayer1788100000000 } from './migrations/1788100000000-create-leadflow-intelligence-layer';
import { CreateLeadflowPrivacyTelemetry1788200000000 } from './migrations/1788200000000-create-leadflow-privacy-telemetry';
import { RefineFinanceBillsAndBankAvatars1788300000000 } from './migrations/1788300000000-refine-finance-bills-and-bank-avatars';
import { CreateFinanceBankTransfers1788400000000 } from './migrations/1788400000000-create-finance-bank-transfers';
import { CreateLeadflowBriefingProvenance1788500000000 } from './migrations/1788500000000-create-leadflow-briefing-provenance';
import { AddLeadflowBriefingPermissions1788600000000 } from './migrations/1788600000000-add-leadflow-briefing-permissions';
import { CreateLeadflowAutomationGlobalConfigVersions1788700000000 } from './migrations/1788700000000-create-leadflow-automation-global-config-versions';
import { AddLeadflowAgentsLifecycle1788800000000 } from './migrations/1788800000000-add-leadflow-agents-lifecycle';
import { CreateLeadflowAnalyticsViews1788900000000 } from './migrations/1788900000000-create-leadflow-analytics-views';
import { AddLeadflowAnalyticsWidgetLayout1789000000000 } from './migrations/1789000000000-add-leadflow-analytics-widget-layout';
import { ReconcileLeadflowBriefingFullSchema1789050000000 } from './migrations/1789050000000-reconcile-leadflow-briefing-full-schema';
import { ReconcileLeadflowBriefingReviewSchema1789100000000 } from './migrations/1789100000000-reconcile-leadflow-briefing-review-schema';
import { AddLeadflowAnalyticsViewPreferences1789200000000 } from './migrations/1789200000000-add-leadflow-analytics-view-preferences';
import { CreateLeadflowOperationsActions1789300000000 } from './migrations/1789300000000-create-leadflow-operations-actions';
import { AddUserProfileWhatsapp1789400000000 } from './migrations/1789400000000-add-user-profile-whatsapp';
import { BackfillLeadDistributionNotificationChannels1789500000000 } from './migrations/1789500000000-backfill-lead-distribution-notification-channels';
import { BackfillOpportunityFollowMode1789600000000 } from './migrations/1789600000000-backfill-opportunity-follow-mode';
import { RemoveRetiredAutomationRecipes1789700000000 } from './migrations/1789700000000-remove-retired-automation-recipes';
import { TagRulesForAutomaticTagging1789800000000 } from './migrations/1789800000000-tag-rules-for-automatic-tagging';
import { OutsideHoursAnswersDuringHandoff1789900000000 } from './migrations/1789900000000-outside-hours-answers-during-handoff';
import { CreateLeadflowWebhookDeliveries1790000000000 } from './migrations/1790000000000-create-leadflow-webhook-deliveries';
import { FanoutLeadflowWebhooksConsumer1790100000000 } from './migrations/1790100000000-fanout-leadflow-webhooks-consumer';
import { CreateSocialAdAccountConnections1790200000000 } from './migrations/1790200000000-create-social-ad-account-connections';
import { AddSocialAdAuthorizationMethod1790300000000 } from './migrations/1790300000000-add-social-ad-authorization-method';
import { CreateSocialAdReadModel1790400000000 } from './migrations/1790400000000-create-social-ad-read-model';
import { CreateInboxAttributionObservations1790500000000 } from './migrations/1790500000000-create-inbox-attribution-observations';
import { AddSocialAdDestination1790600000000 } from './migrations/1790600000000-add-social-ad-destination';
import { CreateSocialAdDestinationObservations1790700000000 } from './migrations/1790700000000-create-social-ad-destination-observations';
import { CreateBrandKit1790800000000 } from './migrations/1790800000000-create-brand-kit';
import { CreateSocialPlannerCore1790900000000 } from './migrations/1790900000000-create-social-planner-core';
import { CreateSocialContentRevisions1791000000000 } from './migrations/1791000000000-create-social-content-revisions';
import { CreateSocialPlannerSettings1791100000000 } from './migrations/1791100000000-create-social-planner-settings';
import { CreateSocialPublishingCadences1791200000000 } from './migrations/1791200000000-create-social-publishing-cadences';
import { AddProvisionalLegalReviewStatus1791300000000 } from './migrations/1791300000000-add-provisional-legal-review-status';
import { AddIntelligenceRecommendationPolicyIdentity1791400000000 } from './migrations/1791400000000-add-intelligence-recommendation-policy-identity';
import { CreateSocialOrganicConnections1791500000000 } from './migrations/1791500000000-create-social-organic-connections';
import { CreateSocialPublications1791600000000 } from './migrations/1791600000000-create-social-publications';
import { CreateMediaAssets1791700000000 } from './migrations/1791700000000-create-media-assets';
import { AddSocialPublicationMediaAsset1791800000000 } from './migrations/1791800000000-add-social-publication-media-asset';
import { CreateSocialOrganicReadModel1791900000000 } from './migrations/1791900000000-create-social-organic-read-model';
import { AddSocialOrganicAssetTimezone1792000000000 } from './migrations/1792000000000-add-social-organic-asset-timezone';
import { MakeSocialOrganicMetricsNullable1792100000000 } from './migrations/1792100000000-make-social-organic-metrics-nullable';
import { CreateSocialOrganicWebhookEvents1792200000000 } from './migrations/1792200000000-create-social-organic-webhook-events';
import { CreateSocialOrganicInteractions1792300000000 } from './migrations/1792300000000-create-social-organic-interactions';
import { AddSocialOrganicPostLifetimeSnapshots1792400000000 } from './migrations/1792400000000-add-social-organic-post-lifetime-snapshots';
import { CreateSocialCampaignsPillarsIdeas1792500000000 } from './migrations/1792500000000-create-social-campaigns-pillars-ideas';
import { CreateSocialDestinationCreatives1792600000000 } from './migrations/1792600000000-create-social-destination-creatives';
import { AddSocialContentItemLifecycle1792700000000 } from './migrations/1792700000000-add-social-content-item-lifecycle';
import { CreateSocialCopyGeneration1792800000000 } from './migrations/1792800000000-create-social-copy-generation';
import { CreateSocialPublicationMedia1792900000000 } from './migrations/1792900000000-create-social-publication-media';
import { AddSocialPlanGeneration1793000000000 } from './migrations/1793000000000-add-social-plan-generation';
import { AddSocialPlanSoftDelete1793100000000 } from './migrations/1793100000000-add-social-plan-soft-delete';
import { CreateSocialBoostTemplates1793200000000 } from './migrations/1793200000000-create-social-boost-templates';
import { CreateSocialCampaignMonitor1793300000000 } from './migrations/1793300000000-create-social-campaign-monitor';
import { CreateSocialCampaignRecommendations1793400000000 } from './migrations/1793400000000-create-social-campaign-recommendations';
import { CreateSocialAdGovernedActions1793500000000 } from './migrations/1793500000000-create-social-ad-governed-actions';
import { ExpandSocialBoostTemplates1793600000000 } from './migrations/1793600000000-expand-social-boost-templates';
import { CreateSocialBoostRequests1793700000000 } from './migrations/1793700000000-create-social-boost-requests';
import { AddSocialBoostMessageDestinations1793800000000 } from './migrations/1793800000000-add-social-boost-message-destinations';
import { AddSocialCalendarOnlyContent1793900000000 } from './migrations/1793900000000-add-social-calendar-only-content';
import { ActivateConfirmedSocialBoosts1794000000000 } from './migrations/1794000000000-activate-confirmed-social-boosts';
import { CreateSocialCreativeStudio1794100000000 } from './migrations/1794100000000-create-social-creative-studio';
import { ExpandBrandKitAssetContext1794200000000 } from './migrations/1794200000000-expand-brand-kit-asset-context';
import { CreateSocialAdReachPeriods1794210000000 } from './migrations/1794210000000-create-social-ad-reach-periods';
import { CreateSocialBreakdownFacts1794300000000 } from './migrations/1794300000000-create-social-breakdown-facts';
import { CreateAgencyClientCompanyContexts1794400000000 } from './migrations/1794400000000-create-agency-client-company-contexts';
import { CreateCompanyContextReconciliationAudit1795000000000 } from './migrations/1795000000000-create-company-context-reconciliation-audit';
import { CreateSocialApprovals1795100000000 } from './migrations/1795100000000-create-social-approvals';
import { PromoteAgencyOwnedLegacyScope1795200000000 } from './migrations/1795200000000-promote-agency-owned-legacy-scope';
import { ResolveLegacyInboxSettingsConflict1795300000000 } from './migrations/1795300000000-resolve-legacy-inbox-settings-conflict';
import { AddSocialOrganicPostIdentity1795400000000 } from './migrations/1795400000000-add-social-organic-post-identity';
import { AddSocialDashboardChannelKey1795500000000 } from './migrations/1795500000000-add-social-dashboard-channel-key';
import { AddOrganicAccountEngagementColumns1795600000000 } from './migrations/1795600000000-add-organic-account-engagement-columns';
import { AddAdVideoCompletionColumns1795700000000 } from './migrations/1795700000000-add-ad-video-completion-columns';
import { AddSocialApprovalViewedAudit1795800000000 } from './migrations/1795800000000-add-social-approval-viewed-audit';
import { CreateOrganicReachPeriods1795900000000 } from './migrations/1795900000000-create-organic-reach-periods';
import { AddOrganicAccountTotalReachViews1796000000000 } from './migrations/1796000000000-add-organic-account-total-reach-views';
import { CreateOrganicOnlineFollowers1796100000000 } from './migrations/1796100000000-create-organic-online-followers';
import { AddOrganicPeriodMeasurementColumns1796200000000 } from './migrations/1796200000000-add-organic-period-measurement-columns';
import { AddReelAndStoryMeasures1796300000000 } from './migrations/1796300000000-add-reel-and-story-measures';
import { AddFacebookPageMeasures1796400000000 } from './migrations/1796400000000-add-facebook-page-measures';
import { AddFacebookPageSeries1796500000000 } from './migrations/1796500000000-add-facebook-page-series';
import { AddAdMessagingConversations1796600000000 } from './migrations/1796600000000-add-ad-messaging-conversations';
import { AddHourlyBreakdownKind1796700000000 } from './migrations/1796700000000-add-hourly-breakdown-kind';
import { AddAdCreativeId1796800000000 } from './migrations/1796800000000-add-ad-creative-id';
import { AddSocialDashboardDescription1796900000000 } from './migrations/1796900000000-add-social-dashboard-description';
import { CreateClientAreaMemberships1797000000000 } from './migrations/1797000000000-create-client-area-memberships';
import { CreateClientAreaInvitations1797100000000 } from './migrations/1797100000000-create-client-area-invitations';
import { CreateClientAreaManagement1797150000000 } from './migrations/1797150000000-create-client-area-management';
import { CreateClientConversations1797500000000 } from './migrations/1797500000000-create-client-conversations';
import { AddNotificationRecipientSurface1797600000000 } from './migrations/1797600000000-add-notification-recipient-surface';
import { CreateClientAreaAgencySelfAccess1797700000000 } from './migrations/1797700000000-create-client-area-agency-self-access';
import { ScopeMediaAssetsByCompany1797800000000 } from './migrations/1797800000000-scope-media-assets-by-company';
import { CreateSocialCreativeGenerations1797900000000 } from './migrations/1797900000000-create-social-creative-generations';
import { AddSocialCreativeGenerationIdempotency1798000000000 } from './migrations/1798000000000-add-social-creative-generation-idempotency';
import { AddSocialCreativeGenerationContext1798100000000 } from './migrations/1798100000000-add-social-creative-generation-context';
import { CreateSocialContentReferences1798200000000 } from './migrations/1798200000000-create-social-content-references';
import { CreateSocialCreativeGenerationReferences1798300000000 } from './migrations/1798300000000-create-social-creative-generation-references';
import { AddCreativeGenerationCleanupIndexes1798400000000 } from './migrations/1798400000000-add-creative-generation-cleanup-indexes';
import { AddSocialCreativeGenerationDerivation1798500000000 } from './migrations/1798500000000-add-social-creative-generation-derivation';
import { CreateSocialCreativeVideoGenerations1798600000000 } from './migrations/1798600000000-create-social-creative-video-generations';
import { CreateSocialCreativeProductions1798700000000 } from './migrations/1798700000000-create-social-creative-productions';
import { AllowOwnScopeSocialApprovals1798800000000 } from './migrations/1798800000000-allow-own-scope-social-approvals';
import { CreateAiOperationalCosts1799000000000 } from './migrations/1799000000000-create-ai-operational-costs';
import { AddKnowledgeAuthorDisplay1799100000000 } from './migrations/1799100000000-add-knowledge-author-display';
import { AddCompanyBrandIdentityFoundation1797160000000 } from './migrations/1797160000000-add-company-brand-identity-foundation';
import { StoreSocialAnalyticsReportFiles1797200000000 } from './migrations/1797200000000-store-social-analytics-report-files';
import { CreateClientAreaCrmIdentityRelationships1797300000000 } from './migrations/1797300000000-create-client-area-crm-identity-relationships';
import { AddSocialApprovalCommentVisibility1797400000000 } from './migrations/1797400000000-add-social-approval-comment-visibility';
import { ScopeSocialEditorialByCompany1794500000000 } from './migrations/1794500000000-scope-social-editorial-by-company';
import { ScopeBrandKitByCompany1794510000000 } from './migrations/1794510000000-scope-brand-kit-by-company';
import { ScopeCreativeStudioByCompany1794520000000 } from './migrations/1794520000000-scope-creative-studio-by-company';
import { AddSocialCreativeAssetDeletedAt1802500000000 } from './migrations/1802500000000-add-social-creative-asset-deleted-at';
import { AddSocialCreativeAssetTrash1802600000000 } from './migrations/1802600000000-add-social-creative-asset-trash';
import { AddSocialCreativeFolderPlannerLinks1802700000000 } from './migrations/1802700000000-add-social-creative-folder-planner-links';
import { AddSocialCreativeRestoreAndRetention1802800000000 } from './migrations/1802800000000-add-social-creative-restore-and-retention';
import { CreateSocialApprovalPieces1802900000000 } from './migrations/1802900000000-create-social-approval-pieces';
import { BackfillSocialApprovalPieces1802900100000 } from './migrations/1802900100000-backfill-social-approval-pieces';
import { CreateSocialWorkLinks1803100000000 } from './migrations/1803100000000-create-social-work-links';
import { CreateSocialApprovalBoardPreferences1803200000000 } from './migrations/1803200000000-create-social-approval-board-preferences';
import { AddSocialApprovalPieceDescription1803400000000 } from './migrations/1803400000000-add-social-approval-piece-description';
import { AddSocialApprovalCommentRichContent1803500000000 } from './migrations/1803500000000-add-social-approval-comment-rich-content';
import { CreateSocialGoogleOAuth1803700000000 } from './migrations/1803700000000-create-social-google-oauth';
import { CreateSocialGa4ReadModel1803900000000 } from './migrations/1803900000000-create-social-ga4-read-model';
import { SocialGoogleIdentityPerAuthorization1804000000000 } from './migrations/1804000000000-social-google-identity-per-authorization';
import { SocialGoogleYoutubeProduct1804200000000 } from './migrations/1804200000000-social-google-youtube-product';
import { SocialOrganicAccountWatchTime1804300000000 } from './migrations/1804300000000-social-organic-account-watch-time';
import { SocialContentDestinationOptions1804400000000 } from './migrations/1804400000000-social-content-destination-options';
import { CreateForms1804500000000 } from './migrations/1804500000000-create-forms';
import { AddFormsCapture1804600000000 } from './migrations/1804600000000-add-forms-capture';
import { AddFormsInboundEmail1804700000000 } from './migrations/1804700000000-add-forms-inbound-email';
import { CreateFiscalIntake1804800000000 } from './migrations/1804800000000-create-fiscal-intake';
import { AddFormsGoogleAdsLeads1804900000000 } from './migrations/1804900000000-add-forms-google-ads-leads';
import { AddGoogleAdsCampaignDetails1805000000000 } from './migrations/1805000000000-add-google-ads-campaign-details';
import { AddGoogleAdsManualActions1805100000000 } from './migrations/1805100000000-add-google-ads-manual-actions';
import { AddGoogleAdsConversionUploads1805200000000 } from './migrations/1805200000000-add-google-ads-conversion-uploads';
import { AddFormsMetaLeads1805300000000 } from './migrations/1805300000000-add-forms-meta-leads';
import { AddSocialContentItemThumbnail1805500000000 } from './migrations/1805500000000-add-social-content-item-thumbnail';
import { AddAgencySalesOpportunityEvents1805600000000 } from './migrations/1805600000000-add-agency-sales-opportunity-events';
import { CreateSocialChannelPreferences1805700000000 } from './migrations/1805700000000-create-social-channel-preferences';
import { AddSocialApprovalPieceLifecycle1805800000000 } from './migrations/1805800000000-add-social-approval-piece-lifecycle';
import { AddUserProfileEmailSignature1805900000000 } from './migrations/1805900000000-add-user-profile-email-signature';
import { AllowCreativeLibraryDocuments1805900000001 } from './migrations/1805900000001-allow-creative-library-documents';
import { AddClientConversationClearedBefore1805900000002 } from './migrations/1805900000002-add-client-conversation-cleared-before';
import { PrivacyFoundations1806000000000 } from './migrations/1806000000000-priv-01-privacy-foundations';
import { PrivacyContributionGrain1806100000000 } from './migrations/1806100000000-priv-02-contribution-grain';
import { AddInboxIgnoredContacts1806100000001 } from './migrations/1806100000001-add-inbox-ignored-contacts';
import { ClientAreaProvisionedAccess1806200000000 } from './migrations/1806200000000-client-area-provisioned-access';
import { CreateAnalyticsReportShares1806300000000 } from './migrations/1806300000000-create-analytics-report-shares';
import { RemoveAnalyticsDefaultAndChannelDashboards1806400000000 } from './migrations/1806400000000-remove-analytics-default-and-channel-dashboards';
import { ScopeCrmTagSlugByCompany1806500000000 } from './migrations/1806500000000-scope-crm-tag-slug-by-company';
import { AddGoogleOAuthSessionClientAreaBinding1806600000000 } from './migrations/1806600000000-add-google-oauth-session-client-area-binding';
import { AllowExpiredInboxMedia1806700000000 } from './migrations/1806700000000-allow-expired-inbox-media';
import { BackfillTaskClientFromProject1806800000000 } from './migrations/1806800000000-backfill-task-client-from-project';
import { CreateAgencyTaskFollowers1806900000000 } from './migrations/1806900000000-create-agency-task-followers';
import { FiscalHardeningF05a1807000000000 } from './migrations/1807000000000-fiscal-hardening-f05a';
import { AddClientAttendanceLock1807100000000 } from './migrations/1807100000000-add-client-attendance-lock';
import { RelaxContactListNameUniqueness1807200000000 } from './migrations/1807200000000-relax-contact-list-name-uniqueness';
import { ScopeContactSourcesByClient1807300000000 } from './migrations/1807300000000-scope-contact-sources-by-client';
import { BackfillLeadFlowAppointmentsAddon1807400000000 } from './migrations/1807400000000-backfill-leadflow-appointments-addon';
import { AddClientAreaResponsibilities1807500000000 } from './migrations/1807500000000-add-client-area-responsibilities';
import { AddClientApprovalSending1807600000000 } from './migrations/1807600000000-add-client-approval-sending';
import { AddClientAreaAnonymizeTeam1807700000000 } from './migrations/1807700000000-add-client-area-anonymize-team';
import { AddOrionAssistantConversations1807800000000 } from './migrations/1807800000000-add-orion-assistant-conversations';
import { AddOrionAnalyses1807900000000 } from './migrations/1807900000000-add-orion-analyses';
import { AddOrionWorkActions1808000000000 } from './migrations/1808000000000-add-orion-work-actions';
import { AllowAgentBindingPerChannel1808100000000 } from './migrations/1808100000000-allow-agent-binding-per-channel';
import { CreateAiSpendReservations1808200000000 } from './migrations/1808200000000-create-ai-spend-reservations';
import { CreateAiCreditWallet1808300000000 } from './migrations/1808300000000-create-ai-credit-wallet';
import { CreateSocialTrendSnapshots1803600000000 } from './migrations/1803600000000-create-social-trend-snapshots';
import { AddSocialApprovalCardCustomization1803300000000 } from './migrations/1803300000000-add-social-approval-card-customization';
import { CreateSocialAnalyticsDashboards1794600000000 } from './migrations/1794600000000-create-social-analytics-dashboards';
import { ScopeSocialOrganicAssetsByCompany1794700000000 } from './migrations/1794700000000-scope-social-organic-assets-by-company';
import { ScopeSocialAdConnectionsByCompany1794710000000 } from './migrations/1794710000000-scope-social-ad-connections-by-company';
import { ScopeSocialBoostTemplatesByCompany1794720000000 } from './migrations/1794720000000-scope-social-boost-templates-by-company';
import { ScopeLeadflowInboxSettingsByCompany1794800000000 } from './migrations/1794800000000-scope-leadflow-inbox-settings-by-company';
import { ScopeInboxChannelsByCompany1794810000000 } from './migrations/1794810000000-scope-inbox-channels-by-company';
import { ScopeInboxConversationsByCompany1794820000000 } from './migrations/1794820000000-scope-inbox-conversations-by-company';
import { ScopeLeadflowCrmOperationsByCompany1794900000000 } from './migrations/1794900000000-scope-leadflow-crm-operations-by-company';

export const AgencyDataSource = new DataSource({
  type: 'postgres',
  host: process.env.AGENCY_DB_HOST ?? process.env.DB_HOST ?? 'localhost',
  port: Number(process.env.AGENCY_DB_PORT ?? process.env.DB_PORT ?? 5433),
  username: process.env.AGENCY_DB_USERNAME ?? process.env.DB_USERNAME ?? 'lyra',
  password:
    process.env.AGENCY_DB_PASSWORD ??
    process.env.DB_PASSWORD ??
    'lyra_dev_password',
  database: process.env.AGENCY_DB_NAME ?? 'lyra_agency',
  synchronize: false,
  logging: false,
  entities: agencyEntities,
  migrations: [
    AddSocialCalendarContainers1802500000000,
    CreateMeetingAiProcessing1798900000000,
    CreateInboxCore1760000020000,
    CreateInboxSettings1760000021000,
    ExpandInboxChannelsFoundation1760000024000,
    CreateInboxWebhookLogs1760000025000,
    CreateInboxChannelConnectionSessions1760000026000,
    CreateAgencyTeamPayments1760002030000,
    CreateAgencySettingsCore1760001000000,
    CreateAgencyEmailSettings1760001001000,
    CreateAgencySalesCore1760001002000,
    CreateAgencySalesOpportunityItems1760001003000,
    CreateAgencySalesActivities1760001004000,
    CreateContactsCore1760000015000,
    CreateContactsSettings1760000016000,
    AddContactListParent1760000017000,
    AddAgencyContactListSystemFlags1760001005000,
    CreateAgencyContactDetails1760001006000,
    CreateDocumentLayouts1760001008000,
    EnhanceDocumentLayoutTemplates1760001009000,
    RefineDocumentLayoutTemplatesV31760001010000,
    UpdateDocumentLayoutTemplatesMultiDoc1760002038000,
    CreateQuotesCore1760001007000,
    CreateAgencyCalendarCore1760001011000,
    CreateAgencyCalendarSettings1760001012000,
    CreateAgencyProjectsTasksCore1760001013000,
    AddAgencyProjectSettings1760001014000,
    CreateAgencyProjectEvents1760001015000,
    AddProjectCardColors1760002033000,
    AddTaskCoverAndMarkers1760002034000,
    AddTaskReviewApprovedStatuses1760002035000,
    CreateAgencyActivitiesCore1760001016000,
    CreateAgencyFinanceCore1760002016000,
    CreateAgencyFinanceBillingCore1760002017000,
    CreateAgencyFinanceDocumentSequences1760002018000,
    CreateAgencyFinanceFiscalProfile1760002019000,
    CreateAgencyFinancePaymentProviders1760002020000,
    CreateAgencyFinanceJournalEntries1760002021000,
    CreateAgencyContractsLayer1760002022000,
    AddContractTemplateI18nFields1760002023000,
    CreateContractSignatureProviderSettings1760002024000,
    CreateAgencyTeamCore1760002025000,
    CreateAgencyTeamConfigOptions1760002031000,
    ReconcileAgencyTeamConfigOptionsSchema1760002031500,
    CreateAgencyTeamAttendance1760002026000,
    FixTeamConfigOptionsSeniorityUniqueIndex1760002032000,
    AddProjectIdToTaskStages1760002036000,
    AddProjectFollowersAndAttachments1760002037000,
    AddTaskTypeFields1760002040000,
    CreateAgencyClientsCore1760002041000,
    CreateAgencyKnowledgeCore1760002042000,
    CreateAgencyKnowledgeQuickNotes1760002042500,
    AddKnowledgeVaultNotesEncryptionFields1760002043000,
    CreateAgencyTeamChatCore1760002044000,
    CreateAgencyChatUserSettings1760002045000,
    AddTeamChatMessageActionsSupport1760002046000,
    CreateTenantProductEntitlements1760002047000,
    CreatePlatformAccounts1760002048000,
    CreateAgencyCrmCore1760002049000,
    CreatePlatformNotificationsLayer1760002050000,
    AddBankAccountChartAccount1760002039000,
    CreatePlatformPermissionsCore1760002051000,
    EnableAdminFinanceReadPermissions1760002052000,
    AddSprint3PermissionMatrixUpdates1760002053000,
    AddSprint7ContactsPermissions1760002054000,
    AddSprint8LeadflowAppointmentsPermissions1760002055000,
    AddContractTemplateLetterheadPresets1760002056000,
    CreateTeamMemberLifecycle1760002057000,
    CreateClientLifecycle1760002058000,
    AddClientLifecyclePermissions1760002059000,
    CreateUserLoginEvents1760002060000,
    CreateNotificationPushSubscriptions1761000000000,
    AddContactLifecycleStagesArray1782171244936,
    AddContactCompanyLinks1782171304936,
    AddAgencyContactSources1782171364936,
    AllowDraftQuotesWithoutNumber1782171424936,
    GrantManagerProjectsStagesPermission1782260931927,
    BackfillDocumentLayoutSystemTemplates1782300000000,
    AddQuoteItemTaxType1782400000000,
    EvolveFinanceBankAccounts1782500000000,
    AddFinanceJournalEntryPostingFields1782600000000,
    AddProjectStageTemplates1782700000000,
    AddChecklistItemAssignee1782700100000,
    AddTaskProjectStageId1782700200000,
    AddSubtaskDetailAndTime1782700300000,
    AddChecklistPersonalStage1782700400000,
    AddKnowledgePersonalScope1782700500000,
    CreateAgencyFinanceBillRecurrences1782800000000,
    CreateAgencyHelpCenter1783000000000,
    AddCrmOpportunitySortOrder1783100000000,
    CreateLeadflowSettingsCore1783200000000,
    AddLeadflowAgencySettingsContext1783300000000,
    CreateLeadflowAgentsCore1783400000000,
    AddLeadflowAgentsPermissions1783500000000,
    CreateLeadflowAutomationsCore1783600000000,
    AddLeadflowAutomationsPermissions1783700000000,
    AddLeadflowEventsPermissions1783800000000,
    CreateLeadflowOperationsRoom1783900000000,
    AddOperationsRoomOutboxDelivery1784000000000,
    CreateLeadflowInboxRuntime1784100000000,
    HardenInboxSupervisedRuntime1784200000000,
    CreateInboxProviderUsageLedger1784300000000,
    PrepareLeadflowAgencyPilot1784400000000,
    AddInboxDecisionReviewOutcomes1784500000000,
    EnforceDefaultAgentBindingInvariant1784510000000,
    AddInboxOutboxLifecycle1784520000000,
    HardenInboxAssistedMode1784530000000,
    CreateInboxGovernedActions1784540000000,
    ScopeCrmOpportunityUniquenessToOpen1784550000000,
    HardenCrmOpportunityLifecycle1784560000000,
    AddDeterministicCrmRouting1784570000000,
    CreateGovernedStageTransitions1784580000000,
    AddCrmOpportunityLineage1784590000000,
    AddLeadflowAutomationTemplateVersion1785000000000,
    CreateLeadflowAutomationRuns1785500000000,
    AddLeadflowAutomationExecutionPermission1785600000000,
    CreateLeadflowEventDeliveries1785700000000,
    ExpandTaskChecklistItemTitle1786100000000,
    AddFinanceBillTeamPaymentOccurrenceIndex1782900000000,
    CreateCrmLeadScore1786000000000,
    FanoutLeadScoreConsumer1786500000000,
    AddCrmOpportunityAutonomyMode1786600000000,
    AddCrmStageRole1786700000000,
    CreatePlatformWhatsAppNotificationDeliveries1786800000000,
    AddProjectCardDisplayDefaults1786900000000,
    CreateLeadflowScheduledTimers1787000000000,
    CreatePlatformAdminIdentityAccess1787100000000,
    CreatePlatformAdminSessions1787200000000,
    AddPlatformAdminPreferenceFormats1787300000000,
    CreatePlatformAdminInvitations1787400000000,
    CreatePlatformAdminIdentities1787500000000,
    AddPlatformAdminProfileFields1787700000000,
    FanoutLeadflowAnalyticsConsumer1787800000000,
    CreateLeadflowCsatResponses1787900000000,
    CreateLeadflowAppointmentsCore1788000000000,
    CreateLeadflowIntelligenceLayer1788100000000,
    CreateLeadflowPrivacyTelemetry1788200000000,
    RefineFinanceBillsAndBankAvatars1788300000000,
    CreateFinanceBankTransfers1788400000000,
    CreateLeadflowBriefingProvenance1788500000000,
    AddLeadflowBriefingPermissions1788600000000,
    CreateLeadflowAutomationGlobalConfigVersions1788700000000,
    AddLeadflowAgentsLifecycle1788800000000,
    CreateLeadflowAnalyticsViews1788900000000,
    AddLeadflowAnalyticsWidgetLayout1789000000000,
    ReconcileLeadflowBriefingFullSchema1789050000000,
    ReconcileLeadflowBriefingReviewSchema1789100000000,
    AddLeadflowAnalyticsViewPreferences1789200000000,
    CreateLeadflowOperationsActions1789300000000,
    AddUserProfileWhatsapp1789400000000,
    BackfillLeadDistributionNotificationChannels1789500000000,
    BackfillOpportunityFollowMode1789600000000,
    RemoveRetiredAutomationRecipes1789700000000,
    TagRulesForAutomaticTagging1789800000000,
    OutsideHoursAnswersDuringHandoff1789900000000,
    CreateLeadflowWebhookDeliveries1790000000000,
    FanoutLeadflowWebhooksConsumer1790100000000,
    CreateSocialAdAccountConnections1790200000000,
    AddSocialAdAuthorizationMethod1790300000000,
    CreateSocialAdReadModel1790400000000,
    CreateInboxAttributionObservations1790500000000,
    AddSocialAdDestination1790600000000,
    CreateSocialAdDestinationObservations1790700000000,
    CreateBrandKit1790800000000,
    CreateSocialPlannerCore1790900000000,
    CreateSocialContentRevisions1791000000000,
    CreateSocialPlannerSettings1791100000000,
    CreateSocialPublishingCadences1791200000000,
    AddProvisionalLegalReviewStatus1791300000000,
    AddIntelligenceRecommendationPolicyIdentity1791400000000,
    CreateSocialOrganicConnections1791500000000,
    CreateSocialPublications1791600000000,
    CreateMediaAssets1791700000000,
    AddSocialPublicationMediaAsset1791800000000,
    CreateSocialOrganicReadModel1791900000000,
    AddSocialOrganicAssetTimezone1792000000000,
    MakeSocialOrganicMetricsNullable1792100000000,
    CreateSocialOrganicWebhookEvents1792200000000,
    CreateSocialOrganicInteractions1792300000000,
    AddSocialOrganicPostLifetimeSnapshots1792400000000,
    CreateSocialCampaignsPillarsIdeas1792500000000,
    CreateSocialDestinationCreatives1792600000000,
    AddSocialContentItemLifecycle1792700000000,
    CreateSocialCopyGeneration1792800000000,
    CreateSocialPublicationMedia1792900000000,
    AddSocialPlanGeneration1793000000000,
    AddSocialPlanSoftDelete1793100000000,
    CreateSocialBoostTemplates1793200000000,
    CreateSocialCampaignMonitor1793300000000,
    CreateSocialCampaignRecommendations1793400000000,
    CreateSocialAdGovernedActions1793500000000,
    ExpandSocialBoostTemplates1793600000000,
    CreateSocialBoostRequests1793700000000,
    AddSocialBoostMessageDestinations1793800000000,
    AddSocialCalendarOnlyContent1793900000000,
    ActivateConfirmedSocialBoosts1794000000000,
    CreateSocialCreativeStudio1794100000000,
    ExpandBrandKitAssetContext1794200000000,
    CreateSocialAdReachPeriods1794210000000,
    CreateSocialBreakdownFacts1794300000000,
    CreateAgencyClientCompanyContexts1794400000000,
    ScopeSocialEditorialByCompany1794500000000,
    ScopeBrandKitByCompany1794510000000,
    ScopeCreativeStudioByCompany1794520000000,
    CreateSocialAnalyticsDashboards1794600000000,
    ScopeSocialOrganicAssetsByCompany1794700000000,
    ScopeSocialAdConnectionsByCompany1794710000000,
    ScopeSocialBoostTemplatesByCompany1794720000000,
    ScopeLeadflowInboxSettingsByCompany1794800000000,
    ScopeInboxChannelsByCompany1794810000000,
    ScopeInboxConversationsByCompany1794820000000,
    ScopeLeadflowCrmOperationsByCompany1794900000000,
    CreateCompanyContextReconciliationAudit1795000000000,
    CreateSocialApprovals1795100000000,
    PromoteAgencyOwnedLegacyScope1795200000000,
    ResolveLegacyInboxSettingsConflict1795300000000,
    AddSocialOrganicPostIdentity1795400000000,
    AddSocialDashboardChannelKey1795500000000,
    AddOrganicAccountEngagementColumns1795600000000,
    AddAdVideoCompletionColumns1795700000000,
    AddSocialApprovalViewedAudit1795800000000,
    CreateOrganicReachPeriods1795900000000,
    AddOrganicAccountTotalReachViews1796000000000,
    CreateOrganicOnlineFollowers1796100000000,
    AddOrganicPeriodMeasurementColumns1796200000000,
    AddReelAndStoryMeasures1796300000000,
    AddFacebookPageMeasures1796400000000,
    AddFacebookPageSeries1796500000000,
    AddAdMessagingConversations1796600000000,
    AddHourlyBreakdownKind1796700000000,
    AddAdCreativeId1796800000000,
    AddSocialDashboardDescription1796900000000,
    CreateClientAreaMemberships1797000000000,
    CreateClientAreaInvitations1797100000000,
    CreateClientAreaManagement1797150000000,
    AddCompanyBrandIdentityFoundation1797160000000,
    StoreSocialAnalyticsReportFiles1797200000000,
    CreateClientAreaCrmIdentityRelationships1797300000000,
    AddSocialApprovalCommentVisibility1797400000000,
    CreateClientConversations1797500000000,
    AddNotificationRecipientSurface1797600000000,
    CreateClientAreaAgencySelfAccess1797700000000,
    ScopeMediaAssetsByCompany1797800000000,
    CreateSocialCreativeGenerations1797900000000,
    AddSocialCreativeGenerationIdempotency1798000000000,
    AddSocialCreativeGenerationContext1798100000000,
    CreateSocialContentReferences1798200000000,
    CreateSocialCreativeGenerationReferences1798300000000,
    AddCreativeGenerationCleanupIndexes1798400000000,
    AddSocialCreativeGenerationDerivation1798500000000,
    CreateSocialCreativeVideoGenerations1798600000000,
    CreateSocialCreativeProductions1798700000000,
    AllowOwnScopeSocialApprovals1798800000000,
    CreateAiOperationalCosts1799000000000,
    AddKnowledgeAuthorDisplay1799100000000,
    CreateContractAiAssistRuns1799200000000,
    AddContractDocumentWebhookSecret1799300000000,
    AddContractKindsDefaultsAttachments1799400000000,
    DisableClientAreaOnInactiveClients1799500000000,
    CreateAgencyClientCompanyProducts1799600000000,
    ClientAreaAccessModelV21799700000000,
    ClientAreaPublicBrandingAndPreferences1799800000000,
    CreateFinanceReceivableWriteOffs1799900000000,
    CreateLeadflowAnalyticsDashboards1800000000000,
    IsolateLeadflowContactsByCompany1800050000000,
    AddCrmOpportunityAuthor1800060000000,
    ConsolidateInboxQuickReplies1800070000000,
    CreateClientAreaAnalyticsDashboards1800100000000,
    AddSurfaceToTrustedDevices1800200000000,
    CreateInboxFollowupTemplates1800300000000,
    CreateInboxComments1800400000000,
    AddInboxSmsChannelNumberIndex1800500000000,
    FanoutAppointmentsToLeadScore1800600000000,
    CreateOrionTurnsAndHelpSearch1800700000000,
    AddAgentPauseUntilAndActionTargets1800800000000,
    CreateLeadFlowAnalyticsReports1800900000000,
    RemoveLeadflowRecommendationsTab1801000000000,
    ApplySocialChannelDefaultLayouts1801100000000,
    CreateAnalyticsOverviewHeaders1801200000000,
    AddClientAreaAnalyticsAccess1801300000000,
    AddClientAreaLoginImage1801400000000,
    AddClientAreaDomainTlsStatus1801500000000,
    AddClientAreaProfilePreferences1801600000000,
    ReconcileUserProfileSchema1801700000000,
    ApplyLeadflowChannelDefaultLayouts1801800000000,
    AddClientConversationDetailsAndExplicitMembers1801900000000,
    SeatClientConversationDefaultMembers1802000000000,
    AddTaskChecklistItemAuthor1802100000000,
    FoldClientAreaViewerIntoMember1802200000000,
    CreateSocialScheduledBoosts1802300000000,
    ExtendSocialContentPlanningStatus1802400000000,
    AddSocialCreativeAssetDeletedAt1802500000000,
    AddSocialCreativeAssetTrash1802600000000,
    AddSocialCreativeFolderPlannerLinks1802700000000,
    AddSocialCreativeRestoreAndRetention1802800000000,
    CreateSocialApprovalPieces1802900000000,
    BackfillSocialApprovalPieces1802900100000,
    CreateSocialWorkLinks1803100000000,
    CreateSocialApprovalBoardPreferences1803200000000,
    AddSocialApprovalCardCustomization1803300000000,
    AddSocialApprovalPieceDescription1803400000000,
    AddSocialApprovalCommentRichContent1803500000000,
    CreateSocialTrendSnapshots1803600000000,
    CreateSocialGoogleOAuth1803700000000,
    CreateSocialGa4ReadModel1803900000000,
    SocialGoogleIdentityPerAuthorization1804000000000,
    SocialGoogleYoutubeProduct1804200000000,
    SocialOrganicAccountWatchTime1804300000000,
    SocialContentDestinationOptions1804400000000,
    CreateForms1804500000000,
    AddFormsCapture1804600000000,
    AddFormsInboundEmail1804700000000,
    CreateFiscalIntake1804800000000,
    AddFormsGoogleAdsLeads1804900000000,
    AddGoogleAdsCampaignDetails1805000000000,
    AddGoogleAdsManualActions1805100000000,
    AddGoogleAdsConversionUploads1805200000000,
    AddFormsMetaLeads1805300000000,
    AddSocialContentItemThumbnail1805500000000,
    AddAgencySalesOpportunityEvents1805600000000,
    CreateSocialChannelPreferences1805700000000,
    AddSocialApprovalPieceLifecycle1805800000000,
    AddUserProfileEmailSignature1805900000000,
    AllowCreativeLibraryDocuments1805900000001,
    AddClientConversationClearedBefore1805900000002,
    PrivacyFoundations1806000000000,
    PrivacyContributionGrain1806100000000,
    AddInboxIgnoredContacts1806100000001,
    ClientAreaProvisionedAccess1806200000000,
    CreateAnalyticsReportShares1806300000000,
    RemoveAnalyticsDefaultAndChannelDashboards1806400000000,
    ScopeCrmTagSlugByCompany1806500000000,
    AddGoogleOAuthSessionClientAreaBinding1806600000000,
    AllowExpiredInboxMedia1806700000000,
    BackfillTaskClientFromProject1806800000000,
    CreateAgencyTaskFollowers1806900000000,
    FiscalHardeningF05a1807000000000,
    AddClientAttendanceLock1807100000000,
    RelaxContactListNameUniqueness1807200000000,
    ScopeContactSourcesByClient1807300000000,
    BackfillLeadFlowAppointmentsAddon1807400000000,
    AddClientAreaResponsibilities1807500000000,
    AddClientApprovalSending1807600000000,
    AddClientAreaAnonymizeTeam1807700000000,
    AddOrionAssistantConversations1807800000000,
    AddOrionAnalyses1807900000000,
    AddOrionWorkActions1808000000000,
    AllowAgentBindingPerChannel1808100000000,
    CreateAiSpendReservations1808200000000,
    CreateAiCreditWallet1808300000000,
  ],
});

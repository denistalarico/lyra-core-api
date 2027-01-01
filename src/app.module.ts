import { ClientAreaProductSettingsModule } from './modules/client-area-product-settings/client-area-product-settings.module';
import { ClientAreaAnalyticsModule } from './modules/client-area-analytics/client-area-analytics.module';
import { ClientAgencyBillingModule } from './modules/client-agency-billing/client-agency-billing.module';
// src/app.module.ts
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule } from '@nestjs/typeorm';
import env from './config/env';
import {
  getAgencyTypeOrmConfig,
  getTypeOrmConfig,
} from './config/typeorm.config';
import { SettingsModule } from './modules/settings/settings.module';
import { AuthModule } from './modules/auth/auth.module';
import { EmailModule } from './modules/email/email.module';
import { FilesModule } from './common/files/files.module';
import { ContactsModule } from './modules/contacts/contacts.module';
import { WebchatModule } from './modules/webchat/webchat.module';
import { AppointmentsModule } from './modules/appointments/appointments.module';
import { InboxModule } from './modules/inbox/inbox.module';
import { CrmModule } from './modules/crm/crm.module';
import { FormsModule } from './modules/forms/forms.module';
import { FiscalIntakeModule } from './modules/fiscal-intake/fiscal-intake.module';
import { AgencyAuthModule } from './modules/agency/agency-auth.module';
import { AgencySettingsModule } from './modules/agency/agency-settings.module';
import { AgencySalesModule } from './modules/agency/agency-sales.module';
import { AgencyContactsModule } from './modules/agency/agency-contacts.module';
import { QuotesModule } from './modules/quotes/quotes.module';
import { DocumentLayoutsModule } from './modules/document-layouts/document-layouts.module';
import { CalendarModule } from './modules/calendar/calendar.module';
import { ProjectsModule } from './modules/projects';
import { ActivitiesModule } from './modules/activities';
import { FinanceModule } from './modules/finance';
import { ContractsModule } from './modules/contracts';
import { TeamModule } from './modules/team';
import { ClientsModule } from './modules/clients';
import { KnowledgeModule } from './modules/knowledge';
import { TeamChatModule } from './modules/team-chat/team-chat.module';
import { PlatformModule } from './modules/platform';
import { DashboardsModule } from './modules/dashboards';
import { NotificationsModule } from './modules/notifications';
import { PlatformWhatsAppNotificationModule } from './modules/notifications/platform-whatsapp/platform-whatsapp-notification.module';
import { PermissionsModule } from './modules/permissions';
import { LeadFlowSettingsModule } from './modules/leadflow-settings';
import { PlatformSettingsModule } from './modules/platform-settings/platform-settings.module';
import { LeadFlowAgentsModule } from './modules/leadflow-agents/leadflow-agents.module';
import { LeadFlowAutomationsModule } from './modules/leadflow-automations/leadflow-automations.module';
import { LeadFlowFulfillmentModule } from './modules/leadflow-fulfillment/leadflow-fulfillment.module';
import { LeadFlowHistoryModule } from './modules/leadflow-history/leadflow-history.module';
import { LeadFlowEventsModule } from './modules/leadflow-events/leadflow-events.module';
import { LeadFlowBriefingModule } from './modules/leadflow-briefing/leadflow-briefing.module';
import { HealthModule } from './modules/health/health.module';
import { ContextModule } from './common/context/context.module';
import { LeadFlowAnalyticsModule } from './modules/leadflow-analytics/leadflow-analytics.module';
import { LeadFlowPrivacyModule } from './modules/leadflow-privacy';
import { PlatformPrivacyModule } from './modules/platform-privacy/platform-privacy.module';
import { BrandKitModule } from './modules/brand-kit/brand-kit.module';
import { LeadFlowAgendaModule } from './modules/leadflow-agenda/leadflow-agenda.module';
import { AdminModule } from './modules/admin';
import { AgencyAiCreditsModule } from './modules/ai-credits';
import { IntelligenceAnalyticsModule } from './modules/intelligence-analytics/intelligence-analytics.module';
import { SocialIntegrationsModule } from './modules/social-integrations';
import { SocialChannelPreferencesModule } from './modules/social-channel-preferences/social-channel-preferences.module';
import { InboxSocialAdLookupModule } from './modules/social-integrations/inbox-social-ad-lookup.module';
import { SocialGoogleModule } from './modules/social-google';
import { SocialGa4Module } from './modules/social-ga4/social-ga4.module';
import { SocialOrganicModule } from './modules/social-organic';
import { SocialPlannerModule } from './modules/social-planner';
import { SocialCampaignsModule } from './modules/social-campaigns';
import { SocialCreativeStudioModule } from './modules/social-creative-studio/social-creative-studio.module';
import { SocialPlannerApprovalsModule } from './modules/social-planner-approvals/social-planner-approvals.module';
import { SocialProjectWorkModule } from './modules/social-project-work/social-project-work.module';
import { SocialAnalyticsDashboardsModule } from './modules/social-analytics-dashboards/social-analytics-dashboards.module';
import { AnalyticsOverviewModule } from './modules/analytics-overview/analytics-overview.module';
import { SocialApprovalsModule } from './modules/social-approvals/social-approvals.module';
import { SocialClientAreaModule } from './modules/social-client-area/social-client-area.module';
import { LeadFlowClientAreaModule } from './modules/leadflow-client-area/leadflow-client-area.module';
import { OrionModule } from './modules/orion/orion.module';
import { ClientAreaModule } from './modules/client-area/client-area.module';
import { ClientConversationApprovalsModule } from './modules/client-conversations/client-conversation-approvals.module';
import { SocialApprovalsTeamChatModule } from './modules/social-approvals/team-chat/social-approvals-team-chat.module';
import { ClientConversationOrionModule } from './modules/client-conversations/client-conversation-orion.module';
import { OrionAssistantModule } from './modules/orion-assistant/orion-assistant.module';
import { ClientConversationMeetingsModule } from './modules/client-conversations/client-conversation-meetings.module';
import { ClientConversationsModule } from './modules/client-conversations/client-conversations.module';
import { ClientNotificationsModule } from './modules/client-notifications/client-notifications.module';
import { ClientAreaApprovalsModule } from './modules/social-approvals/client/client-approvals.module';
import { ClientAreaSelfOverviewModule } from './modules/dashboards/client/client-area-self-overview.module';
import { ClientAreaAgencyModule } from './modules/client-area/agency/client-area-agency.module';

@Module({
  imports: [
    ClientAreaProductSettingsModule,
    HealthModule,
    TeamChatModule,
    QuotesModule,
    DocumentLayoutsModule,
    ConfigModule.forRoot({
      isGlobal: true,
      load: [env],
    }),
    ScheduleModule.forRoot({
      cronJobs: process.env.SCHEDULES_ENABLED !== 'false',
      intervals: process.env.SCHEDULES_ENABLED !== 'false',
      timeouts: process.env.SCHEDULES_ENABLED !== 'false',
    }),
    TypeOrmModule.forRoot(getTypeOrmConfig()),
    TypeOrmModule.forRoot(getAgencyTypeOrmConfig()),
    ContextModule,
    SettingsModule,
    AuthModule,
    EmailModule,
    FilesModule,
    ContactsModule,
    WebchatModule,
    AppointmentsModule,
    InboxModule,
    CrmModule,
    FormsModule,
    FiscalIntakeModule,
    AgencyAuthModule,
    AgencySettingsModule,
    AgencySalesModule,
    AgencyContactsModule,
    CalendarModule,
    ProjectsModule,
    ActivitiesModule,
    FinanceModule,
    ContractsModule,
    TeamModule,
    ClientsModule,
    KnowledgeModule,
    PlatformModule,
    DashboardsModule,
    NotificationsModule,
    PlatformWhatsAppNotificationModule,
    PermissionsModule,
    LeadFlowSettingsModule,
    PlatformSettingsModule,
    LeadFlowAgentsModule,
    LeadFlowAutomationsModule,
    LeadFlowFulfillmentModule,
    LeadFlowHistoryModule,
    LeadFlowEventsModule,
    LeadFlowBriefingModule,
    LeadFlowAnalyticsModule,
    LeadFlowPrivacyModule,
    PlatformPrivacyModule,
    BrandKitModule,
    LeadFlowAgendaModule,
    SocialIntegrationsModule,
    SocialChannelPreferencesModule,
    InboxSocialAdLookupModule,
    IntelligenceAnalyticsModule,
    AdminModule,
    AgencyAiCreditsModule,
    SocialPlannerModule,
    SocialCampaignsModule,
    SocialCreativeStudioModule,
    SocialPlannerApprovalsModule,
    SocialProjectWorkModule,
    SocialAnalyticsDashboardsModule,
    AnalyticsOverviewModule,
    SocialApprovalsModule,
    SocialClientAreaModule,
    LeadFlowClientAreaModule,
    // OR4 — the Orion assistant (Operations Room, Agency and Client Area).
    OrionModule,
    ClientAreaModule,
    ClientConversationsModule,
    // AP3 — the Client Area approvals surface. Wired here rather than inside
    // either module so the dependency arrow stays Client Area → domain.
    ClientAreaApprovalsModule,
    // CCOM2 — the join that lets approvals post cards into conversations and
    // lets the conversation timeline resolve them. Both domains work without
    // it; it is what connects them (see the module's own note).
    ClientConversationApprovalsModule,
    SocialApprovalsTeamChatModule,
    // OR7 — `@Orion` in the agency↔client chat (same join pattern).
    ClientConversationOrionModule,
    OrionAssistantModule,
    ClientConversationMeetingsModule,
    // PD4 — the self-context executive overview, projecting the canonical
    // Agency dashboard. Wired here for the same reason as AP3 above.
    ClientAreaSelfOverviewModule,
    // NTF-C1 — the join that gives the Notifications Core its Client Area
    // recipient resolver and gives the Client Area its notification feed.
    // Without it the core logs an error for any event whose audience is the
    // Client Area, instead of dropping it silently as AP3's token did.
    ClientNotificationsModule,
    ClientAgencyBillingModule,
    ClientAreaAnalyticsModule,
    ClientAreaAgencyModule,
    SocialOrganicModule,
    SocialGoogleModule,
    SocialGa4Module,
  ],
})
export class AppModule {}

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { getPermissionDefinition } from '../permissions/catalog/permission-keys.catalog';
import { CLIENT_AREA_MODULE_KEYS } from './client-area.types';
import { projectAgencyPermissions } from './client-area-agency-permission-projection';

const digest = (value: string) =>
  createHash('sha256').update(value.trim()).digest('hex');
/** Exposed `@DangerousAction` routes; only the company's Owner passes the guard. */
const OWNER_DANGEROUS_ROUTES = [
  'inbox/comments/inbox-comments.controller.ts:remove',
  // F2 (2026-11-24): Planner deletes, Owner only.
  'social-planner/social-planner.controller.ts:discardContent',
  'social-planner/social-planner.controller.ts:removeContent',
  'social-planner/social-planner.controller.ts:removeContentBatch',
  'social-planner/social-planner.controller.ts:removePlan',
];
/** Projected only with `accountRole === 'client_owner'` (F2, 2026-11-24, for the Social ones). */
const OWNER_DANGEROUS_KEYS = [
  'leadflow.inbox.comment.delete.admin',
  'social.planner.calendar.delete.owner_or_admin_explicit',
  'social.creative.content.delete.owner_or_admin_explicit',
];

describe('CA7 production route boundaries and Agency preservation', () => {
  it('keeps the Agency PermissionsGuard body byte-for-byte after the isolated dispatch', () => {
    const source = readFileSync(
      resolve(__dirname, '../permissions/guards/permissions.guard.ts'),
      'utf8',
    );
    const method = source
      .slice(
        source.indexOf('  async canActivate('),
        source.indexOf('  private async authorizeClientArea'),
      )
      .replace(
        /\n\n {4}if \(user\?\.surface === 'client_area'\)\n {6}return this\.authorizeClientArea\(executionContext, request\);/,
        '',
      );
    expect(digest(method)).toBe(
      // Re-baselined 2026-11 (Settings > Users: module levels / Manager scope).
      // Re-baselined 2026-11-19 (d922b0c): 403 when the user's level in the requested product is null.
      '011cad37bca1c67f7ac7c9565d8ec99fddeccc7946cc14a3f2673b777e5b39d3',
    );
  });
  it('keeps every existing Agency scope evaluator method byte-for-byte', () => {
    const source = readFileSync(
      resolve(
        __dirname,
        '../permissions/services/permission-scope-evaluator.service.ts',
      ),
      'utf8',
    );
    expect(digest(source.slice(source.indexOf('  async assertScope(')))).toBe(
      // 5e5371c allows assigned readers to use the actor-scoped appointment overview.
      '4da00977fa098261d0a50156dc7d5516cf6b2e3c336740a6dc7ae4285ea312f9',
    );
  });
  it('projects only real, non-dangerous keys and no workspace configuration or automations', () => {
    // F2 (2026-11-24): the Social dangerous keys reach only the Owner.
    for (const key of OWNER_DANGEROUS_KEYS.filter((k) =>
      k.startsWith('social.'),
    ))
      for (const module of CLIENT_AREA_MODULE_KEYS)
        for (const level of ['viewer', 'operator', 'manager'] as const)
          expect([
            module,
            level,
            projectAgencyPermissions(module, level, 'client_member').some(
              (entry) => entry.key === key,
            ),
          ]).toEqual([module, level, false]);
    for (const module of CLIENT_AREA_MODULE_KEYS)
      for (const level of ['viewer', 'operator', 'manager'] as const)
        for (const entry of projectAgencyPermissions(module, level)) {
          expect(getPermissionDefinition(entry.key)).toBeDefined();
          // Dangerous keys only for the Owner-gated routes pinned below.
          if (!OWNER_DANGEROUS_KEYS.includes(entry.key))
            expect(getPermissionDefinition(entry.key)?.isDangerous).toBe(false);
          expect(entry.key).not.toMatch(
            /owner_only|danger_zone|settings.users|automations|stages.manage/,
          );
        }
  });
  it('snapshots production opt-ins and rejects unguarded, dangerous or automation routes', () => {
    // CA10: `src/common` hosts product controllers too (publishing media).
    const roots = [
      resolve(__dirname, '..'),
      resolve(__dirname, '../../common'),
    ];
    const exposed: string[] = [];
    const decorators = (node: ts.Node) =>
      ts.canHaveDecorators(node) ? (ts.getDecorators(node) ?? []) : [];
    const names = (node: ts.Node) =>
      decorators(node).map((d) =>
        ts.isCallExpression(d.expression)
          ? d.expression.expression.getText()
          : d.expression.getText(),
      );
    for (const [relative, root] of roots.flatMap((root) =>
      readdirSync(root, { recursive: true, encoding: 'utf8' })
        .filter((file) => file.endsWith('.controller.ts'))
        .map((file) => [file, root] as const),
    )) {
      const source = ts.createSourceFile(
        relative,
        readFileSync(resolve(root, relative), 'utf8'),
        ts.ScriptTarget.Latest,
        true,
      );
      for (const item of source.statements)
        if (ts.isClassDeclaration(item)) {
          expect(names(item)).not.toContain('ClientAreaExposed');
          for (const method of item.members)
            if (names(method).includes('ClientAreaExposed')) {
              const effective = [...names(item), ...names(method)];
              expect(
                effective.some((n) =>
                  ['RequirePermission', 'RequireAnyPermission'].includes(n),
                ),
              ).toBe(true);
              const route = `${relative}:${method.name?.getText()}`;
              // Danger Zone routes stay out of the Client Area, except the
              // ones listed here: the guard admits those only for the
              // company's Owner (`client_owner`), audited (IX3, 2026-10-23).
              if (!OWNER_DANGEROUS_ROUTES.includes(route))
                expect(effective).not.toContain('DangerousAction');
              expect(relative).not.toMatch(/automations/);
              exposed.push(route);
            }
        }
    }
    // R2 supersedes the pre-settings snapshot with the explicitly permissioned
    // LeadFlow settings bridge; its scope matrix is pinned by the bridge spec.
    expect(exposed.sort()).toMatchInlineSnapshot(`
     [
       "agency/agency-contacts.controller.ts:createLeadFlowCompanyContact",
       "agency/agency-contacts.controller.ts:getLeadFlowCompanyContact",
       "agency/agency-contacts.controller.ts:getLeadFlowCompanyContactList",
       "agency/agency-contacts.controller.ts:listLeadFlowCompanyContacts",
       "agency/agency-contacts.controller.ts:patchLeadFlowCompanyContact",
       "analytics-overview/analytics-overview-header.controller.ts:get",
       "brand-kit/brand-kit.controller.ts:getAssetContent",
       "brand-kit/brand-kit.controller.ts:getBrandKit",
       "brand-kit/brand-kit.controller.ts:listAssets",
       "brand-kit/brand-kit.controller.ts:updateBrandKit",
       "brand-kit/brand-kit.controller.ts:uploadAsset",
       "crm/crm.controller.ts:assignOpportunityTag",
       "crm/crm.controller.ts:changeOpportunityFulfillment",
       "crm/crm.controller.ts:copyOpportunity",
       "crm/crm.controller.ts:createOpportunity",
       "crm/crm.controller.ts:createPipeline",
       "crm/crm.controller.ts:createStage",
       "crm/crm.controller.ts:createTag",
       "crm/crm.controller.ts:getLeadScore",
       "crm/crm.controller.ts:getOpportunity",
       "crm/crm.controller.ts:getPipeline",
       "crm/crm.controller.ts:getStage",
       "crm/crm.controller.ts:getTag",
       "crm/crm.controller.ts:listFulfillmentStatuses",
       "crm/crm.controller.ts:listLossReasons",
       "crm/crm.controller.ts:listOpportunities",
       "crm/crm.controller.ts:listOpportunityEvents",
       "crm/crm.controller.ts:listOpportunityFields",
       "crm/crm.controller.ts:listOpportunityTags",
       "crm/crm.controller.ts:listPipelines",
       "crm/crm.controller.ts:listStages",
       "crm/crm.controller.ts:listTags",
       "crm/crm.controller.ts:patchOpportunity",
       "crm/crm.controller.ts:patchOpportunityCardColor",
       "crm/crm.controller.ts:patchOpportunityStage",
       "crm/crm.controller.ts:patchOpportunityStatus",
       "crm/crm.controller.ts:patchOpportunityVisibility",
       "crm/crm.controller.ts:patchPipeline",
       "crm/crm.controller.ts:patchStage",
       "crm/crm.controller.ts:patchStageFold",
       "crm/crm.controller.ts:patchTag",
       "crm/crm.controller.ts:reconvertOpportunity",
       "crm/crm.controller.ts:reorderOpportunities",
       "crm/crm.controller.ts:reorderStages",
       "crm/crm.controller.ts:transferOpportunity",
       "forms/social-analytics-crm.controller.ts:crmLeads",
       "inbox/channels/facebook-messenger/facebook-messenger-outbound.controller.ts:sendMedia",
       "inbox/channels/facebook-messenger/facebook-messenger-outbound.controller.ts:sendText",
       "inbox/channels/inbox-channels.controller.ts:reconcileDefaultBinding",
       "inbox/channels/instagram/instagram-outbound.controller.ts:sendMedia",
       "inbox/channels/instagram/instagram-outbound.controller.ts:sendText",
       "inbox/channels/sms/sms-outbound.controller.ts:sendMedia",
       "inbox/channels/sms/sms-outbound.controller.ts:sendText",
       "inbox/channels/whatsapp/whatsapp-outbound.controller.ts:sendMedia",
       "inbox/channels/whatsapp/whatsapp-outbound.controller.ts:sendText",
       "inbox/comments/inbox-comments.controller.ts:get",
       "inbox/comments/inbox-comments.controller.ts:hide",
       "inbox/comments/inbox-comments.controller.ts:list",
       "inbox/comments/inbox-comments.controller.ts:remove",
       "inbox/comments/inbox-comments.controller.ts:reply",
       "inbox/comments/inbox-comments.controller.ts:setStatus",
       "inbox/comments/inbox-comments.controller.ts:unhide",
       "inbox/followup/inbox-followup.controller.ts:createTemplate",
       "inbox/followup/inbox-followup.controller.ts:listTemplates",
       "inbox/followup/inbox-followup.controller.ts:messagingWindow",
       "inbox/followup/inbox-followup.controller.ts:removeTemplate",
       "inbox/followup/inbox-followup.controller.ts:sendFollowUp",
       "inbox/followup/inbox-followup.controller.ts:updateTemplate",
       "inbox/inbox-media.controller.ts:content",
       "inbox/inbox-settings.controller.ts:getSettings",
       "inbox/inbox-settings.controller.ts:patchSettings",
       "inbox/inbox.controller.ts:archiveConversation",
       "inbox/inbox.controller.ts:assumeConversation",
       "inbox/inbox.controller.ts:blockConversationContact",
       "inbox/inbox.controller.ts:close",
       "inbox/inbox.controller.ts:confirmConversationNotSpam",
       "inbox/inbox.controller.ts:createConversation",
       "inbox/inbox.controller.ts:createMessage",
       "inbox/inbox.controller.ts:getConversation",
       "inbox/inbox.controller.ts:hideConversation",
       "inbox/inbox.controller.ts:listChannels",
       "inbox/inbox.controller.ts:listConversations",
       "inbox/inbox.controller.ts:listMessages",
       "inbox/inbox.controller.ts:markConversationRead",
       "inbox/inbox.controller.ts:markConversationUnread",
       "inbox/inbox.controller.ts:patchConversation",
       "inbox/inbox.controller.ts:pauseAi",
       "inbox/inbox.controller.ts:reactToMessage",
       "inbox/inbox.controller.ts:reopen",
       "inbox/inbox.controller.ts:requestHandoff",
       "inbox/inbox.controller.ts:returnAi",
       "inbox/inbox.controller.ts:toggleConversationFavorite",
       "inbox/inbox.controller.ts:toggleConversationMute",
       "inbox/inbox.controller.ts:toggleConversationPin",
       "inbox/inbox.controller.ts:toggleMessageFavorite",
       "inbox/inbox.controller.ts:toggleMessagePin",
       "inbox/inbox.controller.ts:unarchiveConversation",
       "inbox/inbox.controller.ts:unblockConversationContact",
       "inbox/inbox.controller.ts:unhideConversation",
       "leadflow-agenda/leadflow-agenda.controller.ts:addAppointmentParticipant",
       "leadflow-agenda/leadflow-agenda.controller.ts:addAppointmentReminder",
       "leadflow-agenda/leadflow-agenda.controller.ts:cancelAppointmentReminder",
       "leadflow-agenda/leadflow-agenda.controller.ts:createAppointment",
       "leadflow-agenda/leadflow-agenda.controller.ts:getAppointment",
       "leadflow-agenda/leadflow-agenda.controller.ts:listAppointmentParticipants",
       "leadflow-agenda/leadflow-agenda.controller.ts:listAppointmentReminders",
       "leadflow-agenda/leadflow-agenda.controller.ts:listAppointments",
       "leadflow-agenda/leadflow-agenda.controller.ts:listItems",
       "leadflow-agenda/leadflow-agenda.controller.ts:listSpecialDates",
       "leadflow-agenda/leadflow-agenda.controller.ts:patchAppointment",
       "leadflow-agenda/leadflow-agenda.controller.ts:patchAppointmentLifecycle",
       "leadflow-agenda/leadflow-agenda.controller.ts:patchAppointmentParticipantResponse",
       "leadflow-agents/leadflow-agents.controller.ts:activate",
       "leadflow-agents/leadflow-agents.controller.ts:archive",
       "leadflow-agents/leadflow-agents.controller.ts:cancelRoomAction",
       "leadflow-agents/leadflow-agents.controller.ts:confirmRoomAction",
       "leadflow-agents/leadflow-agents.controller.ts:getAttendanceStepCatalog",
       "leadflow-agents/leadflow-agents.controller.ts:getById",
       "leadflow-agents/leadflow-agents.controller.ts:list",
       "leadflow-agents/leadflow-agents.controller.ts:listPresets",
       "leadflow-agents/leadflow-agents.controller.ts:listRoomActions",
       "leadflow-agents/leadflow-agents.controller.ts:patch",
       "leadflow-agents/leadflow-agents.controller.ts:pause",
       "leadflow-agents/leadflow-agents.controller.ts:proposeRoomAction",
       "leadflow-agents/leadflow-agents.controller.ts:provision",
       "leadflow-agents/leadflow-agents.controller.ts:publish",
       "leadflow-agents/leadflow-agents.controller.ts:roomEvents",
       "leadflow-agents/leadflow-agents.controller.ts:roomState",
       "leadflow-agents/leadflow-agents.controller.ts:unarchive",
       "leadflow-analytics/dashboards/leadflow-analytics-dashboards.controller.ts:create",
       "leadflow-analytics/dashboards/leadflow-analytics-dashboards.controller.ts:list",
       "leadflow-analytics/dashboards/leadflow-analytics-dashboards.controller.ts:remove",
       "leadflow-analytics/dashboards/leadflow-analytics-dashboards.controller.ts:update",
       "leadflow-analytics/leadflow-analytics-reports.controller.ts:createShare",
       "leadflow-analytics/leadflow-analytics-reports.controller.ts:emitAndShare",
       "leadflow-analytics/leadflow-analytics-reports.controller.ts:file",
       "leadflow-analytics/leadflow-analytics-reports.controller.ts:list",
       "leadflow-analytics/leadflow-analytics-reports.controller.ts:listShares",
       "leadflow-analytics/leadflow-analytics-reports.controller.ts:preview",
       "leadflow-analytics/leadflow-analytics-reports.controller.ts:renderPdf",
       "leadflow-analytics/leadflow-analytics-reports.controller.ts:revokeShare",
       "leadflow-analytics/leadflow-analytics.controller.ts:getCommercialJourney",
       "leadflow-analytics/leadflow-analytics.controller.ts:getOperationalOverview",
       "leadflow-analytics/leadflow-analytics.controller.ts:getOverview",
       "leadflow-analytics/leadflow-analytics.controller.ts:getRecommendations",
       "leadflow-analytics/leadflow-analytics.controller.ts:getTimeseries",
       "leadflow-fulfillment/leadflow-fulfillment-notification.controller.ts:preview",
       "leadflow-fulfillment/leadflow-fulfillment-notification.controller.ts:send",
       "leadflow-history/leadflow-history.controller.ts:getContactHistory",
       "leadflow-settings/leadflow-agency-settings.controller.ts:createSettings",
       "leadflow-settings/leadflow-agency-settings.controller.ts:getSettings",
       "leadflow-settings/leadflow-agency-settings.controller.ts:previewCompanyContext",
       "leadflow-settings/leadflow-agency-settings.controller.ts:publishCompanyContext",
       "leadflow-settings/leadflow-agency-settings.controller.ts:setDeveloperMode",
       "leadflow-settings/leadflow-agency-settings.controller.ts:updateSettings",
       "leadflow-settings/leadflow-agency-settings.controller.ts:validateSettings",
       "leadflow-settings/leadflow-agenda-settings.controller.ts:getAgendaSettings",
       "leadflow-settings/leadflow-agenda-settings.controller.ts:patchAgendaSettings",
       "leadflow-settings/leadflow-business-modes.controller.ts:getBusinessMode",
       "leadflow-settings/leadflow-business-modes.controller.ts:listBusinessModes",
       "leadflow-settings/leadflow-client-settings.controller.ts:createSettings",
       "leadflow-settings/leadflow-client-settings.controller.ts:getCapacity",
       "leadflow-settings/leadflow-client-settings.controller.ts:getSettings",
       "leadflow-settings/leadflow-client-settings.controller.ts:listClients",
       "leadflow-settings/leadflow-client-settings.controller.ts:previewCompanyContext",
       "leadflow-settings/leadflow-client-settings.controller.ts:publishCompanyContext",
       "leadflow-settings/leadflow-client-settings.controller.ts:setDeveloperMode",
       "leadflow-settings/leadflow-client-settings.controller.ts:updateSettings",
       "leadflow-settings/leadflow-client-settings.controller.ts:validateSettings",
       "media-assets/media-asset.controller.ts:getContent",
       "media-assets/media-asset.controller.ts:list",
       "media-assets/media-asset.controller.ts:upload",
       "orion/orion.controller.ts:status",
       "orion/orion.controller.ts:turn",
       "projects/controllers/project-activities.controller.ts:complete",
       "projects/controllers/project-activities.controller.ts:create",
       "projects/controllers/project-activities.controller.ts:list",
       "projects/controllers/project-boards.controller.ts:getMyTasksBoard",
       "projects/controllers/project-boards.controller.ts:getProjectTasksBoard",
       "projects/controllers/project-boards.controller.ts:getProjectsBoard",
       "projects/controllers/project-boards.controller.ts:getWorkspaceTasksBoard",
       "projects/controllers/project-events.controller.ts:create",
       "projects/controllers/project-events.controller.ts:list",
       "projects/controllers/project-followers-attachments.controller.ts:addFollower",
       "projects/controllers/project-followers-attachments.controller.ts:leaveFollowers",
       "projects/controllers/project-followers-attachments.controller.ts:listAttachments",
       "projects/controllers/project-followers-attachments.controller.ts:listFollowerCandidates",
       "projects/controllers/project-followers-attachments.controller.ts:listFollowers",
       "projects/controllers/project-followers-attachments.controller.ts:removeFollower",
       "projects/controllers/project-followers-attachments.controller.ts:uploadAttachment",
       "projects/controllers/projects-crud.controller.ts:archive",
       "projects/controllers/projects-crud.controller.ts:create",
       "projects/controllers/projects-crud.controller.ts:findOne",
       "projects/controllers/projects-crud.controller.ts:list",
       "projects/controllers/projects-crud.controller.ts:update",
       "projects/controllers/task-followers.controller.ts:add",
       "projects/controllers/task-followers.controller.ts:candidates",
       "projects/controllers/task-followers.controller.ts:leave",
       "projects/controllers/task-followers.controller.ts:list",
       "projects/controllers/task-followers.controller.ts:remove",
       "projects/controllers/task-workspace.controller.ts:createChecklistItem",
       "projects/controllers/task-workspace.controller.ts:createComment",
       "projects/controllers/task-workspace.controller.ts:getChecklistItem",
       "projects/controllers/task-workspace.controller.ts:listChecklist",
       "projects/controllers/task-workspace.controller.ts:listComments",
       "projects/controllers/task-workspace.controller.ts:updateChecklistItem",
       "projects/controllers/tasks-crud.controller.ts:archive",
       "projects/controllers/tasks-crud.controller.ts:createMyTask",
       "projects/controllers/tasks-crud.controller.ts:createWorkspaceTask",
       "projects/controllers/tasks-crud.controller.ts:findOne",
       "projects/controllers/tasks-crud.controller.ts:listAttachments",
       "projects/controllers/tasks-crud.controller.ts:listMyAssignedSubtasks",
       "projects/controllers/tasks-crud.controller.ts:listMyTasks",
       "projects/controllers/tasks-crud.controller.ts:listWorkspaceTasks",
       "projects/controllers/tasks-crud.controller.ts:remove",
       "projects/controllers/tasks-crud.controller.ts:update",
       "projects/controllers/tasks-crud.controller.ts:uploadAttachment",
       "projects/controllers/tasks-crud.controller.ts:uploadCover",
       "social-analytics-dashboards/social-analytics-dashboards.controller.ts:create",
       "social-analytics-dashboards/social-analytics-dashboards.controller.ts:list",
       "social-analytics-dashboards/social-analytics-dashboards.controller.ts:remove",
       "social-analytics-dashboards/social-analytics-dashboards.controller.ts:update",
       "social-analytics-dashboards/social-analytics-reports.controller.ts:createShare",
       "social-analytics-dashboards/social-analytics-reports.controller.ts:emitAndShare",
       "social-analytics-dashboards/social-analytics-reports.controller.ts:file",
       "social-analytics-dashboards/social-analytics-reports.controller.ts:list",
       "social-analytics-dashboards/social-analytics-reports.controller.ts:listShares",
       "social-analytics-dashboards/social-analytics-reports.controller.ts:preview",
       "social-analytics-dashboards/social-analytics-reports.controller.ts:renderPdf",
       "social-analytics-dashboards/social-analytics-reports.controller.ts:revokeShare",
       "social-campaigns/social-campaigns.controller.ts:acknowledgeAlert",
       "social-campaigns/social-campaigns.controller.ts:actionAvailability",
       "social-campaigns/social-campaigns.controller.ts:actionHistory",
       "social-campaigns/social-campaigns.controller.ts:actionPolicy",
       "social-campaigns/social-campaigns.controller.ts:confirmBudget",
       "social-campaigns/social-campaigns.controller.ts:confirmSchedule",
       "social-campaigns/social-campaigns.controller.ts:confirmStatus",
       "social-campaigns/social-campaigns.controller.ts:evaluateMonitor",
       "social-campaigns/social-campaigns.controller.ts:generateRecommendations",
       "social-campaigns/social-campaigns.controller.ts:googleCampaignDetails",
       "social-campaigns/social-campaigns.controller.ts:googleHierarchy",
       "social-campaigns/social-campaigns.controller.ts:linkedinHierarchy",
       "social-campaigns/social-campaigns.controller.ts:list",
       "social-campaigns/social-campaigns.controller.ts:listRecommendations",
       "social-campaigns/social-campaigns.controller.ts:metaHierarchy",
       "social-campaigns/social-campaigns.controller.ts:monitorOverview",
       "social-campaigns/social-campaigns.controller.ts:preflightBudget",
       "social-campaigns/social-campaigns.controller.ts:preflightSchedule",
       "social-campaigns/social-campaigns.controller.ts:preflightStatus",
       "social-campaigns/social-campaigns.controller.ts:recommendationAvailability",
       "social-campaigns/social-campaigns.controller.ts:tiktokHierarchy",
       "social-campaigns/social-campaigns.controller.ts:updateActionPolicy",
       "social-campaigns/social-campaigns.controller.ts:updateMonitorPolicy",
       "social-creative-studio/creative-image-generation.controller.ts:generateImages",
       "social-creative-studio/creative-image-generation.controller.ts:getGeneration",
       "social-creative-studio/creative-image-generation.controller.ts:outputContent",
       "social-creative-studio/creative-image-generation.controller.ts:promote",
       "social-creative-studio/creative-image-generation.controller.ts:promoteAsVersion",
       "social-creative-studio/creative-image-generation.controller.ts:regenerate",
       "social-creative-studio/creative-image-generation.controller.ts:varyOutput",
       "social-creative-studio/creative-image-generation.controller.ts:varyVersion",
       "social-creative-studio/creative-production.controller.ts:view",
       "social-creative-studio/creative-studio.controller.ts:archive",
       "social-creative-studio/creative-studio.controller.ts:brandContextForStudio",
       "social-creative-studio/creative-studio.controller.ts:content",
       "social-creative-studio/creative-studio.controller.ts:copy",
       "social-creative-studio/creative-studio.controller.ts:createFolder",
       "social-creative-studio/creative-studio.controller.ts:detail",
       "social-creative-studio/creative-studio.controller.ts:foldersList",
       "social-creative-studio/creative-studio.controller.ts:list",
       "social-creative-studio/creative-studio.controller.ts:removeAsset",
       "social-creative-studio/creative-studio.controller.ts:restore",
       "social-creative-studio/creative-studio.controller.ts:retention",
       "social-creative-studio/creative-studio.controller.ts:storage",
       "social-creative-studio/creative-studio.controller.ts:thumbnail",
       "social-creative-studio/creative-studio.controller.ts:update",
       "social-creative-studio/creative-studio.controller.ts:updateFolder",
       "social-creative-studio/creative-studio.controller.ts:updateRetention",
       "social-creative-studio/creative-studio.controller.ts:upload",
       "social-creative-studio/creative-studio.controller.ts:version",
       "social-creative-studio/creative-studio.controller.ts:versions",
       "social-creative-studio/creative-video-generation.controller.ts:content",
       "social-creative-studio/creative-video-generation.controller.ts:generate",
       "social-creative-studio/creative-video-generation.controller.ts:get",
       "social-creative-studio/creative-video-generation.controller.ts:list",
       "social-creative-studio/creative-video-generation.controller.ts:poster",
       "social-creative-studio/creative-video-generation.controller.ts:preview",
       "social-creative-studio/creative-video-generation.controller.ts:promote",
       "social-creative-studio/creative-video-generation.controller.ts:promoteAsVersion",
       "social-ga4/ga4-analytics.controller.ts:breakdown",
       "social-ga4/ga4-analytics.controller.ts:freshness",
       "social-ga4/ga4-analytics.controller.ts:overview",
       "social-ga4/ga4-analytics.controller.ts:properties",
       "social-ga4/ga4-analytics.controller.ts:timeseries",
       "social-integrations/social-analytics.controller.ts:adSets",
       "social-integrations/social-analytics.controller.ts:adThumbnail",
       "social-integrations/social-analytics.controller.ts:ads",
       "social-integrations/social-analytics.controller.ts:breakdown",
       "social-integrations/social-analytics.controller.ts:campaigns",
       "social-integrations/social-analytics.controller.ts:connections",
       "social-integrations/social-analytics.controller.ts:freshness",
       "social-integrations/social-analytics.controller.ts:overview",
       "social-integrations/social-analytics.controller.ts:timeseries",
       "social-organic/analytics/social-organic-analytics.controller.ts:activity",
       "social-organic/analytics/social-organic-analytics.controller.ts:audience",
       "social-organic/analytics/social-organic-analytics.controller.ts:consolidated",
       "social-organic/analytics/social-organic-analytics.controller.ts:facebookReels",
       "social-organic/analytics/social-organic-analytics.controller.ts:freshness",
       "social-organic/analytics/social-organic-analytics.controller.ts:listAssets",
       "social-organic/analytics/social-organic-analytics.controller.ts:overview",
       "social-organic/analytics/social-organic-analytics.controller.ts:postThumbnail",
       "social-organic/analytics/social-organic-analytics.controller.ts:publicationMetrics",
       "social-organic/analytics/social-organic-analytics.controller.ts:timeseries",
       "social-organic/analytics/social-organic-analytics.controller.ts:topPosts",
       "social-organic/analytics/social-organic-analytics.controller.ts:topStories",
       "social-organic/analytics/social-organic-analytics.controller.ts:weekday",
       "social-organic/publication/destination-creative.controller.ts:list",
       "social-organic/publication/destination-creative.controller.ts:remove",
       "social-organic/publication/destination-creative.controller.ts:replace",
       "social-organic/publication/destination-creative.controller.ts:replaceCollection",
       "social-organic/publication/social-publication.controller.ts:cancel",
       "social-organic/publication/social-publication.controller.ts:capabilities",
       "social-organic/publication/social-publication.controller.ts:create",
       "social-organic/publication/social-publication.controller.ts:get",
       "social-organic/publication/social-publication.controller.ts:list",
       "social-organic/publication/social-publication.controller.ts:publishNow",
       "social-organic/publication/social-publication.controller.ts:reschedule",
       "social-organic/publication/social-publication.controller.ts:retry",
       "social-organic/publication/social-publication.controller.ts:targets",
       "social-planner/social-content-reference.controller.ts:link",
       "social-planner/social-content-reference.controller.ts:list",
       "social-planner/social-content-reference.controller.ts:remove",
       "social-planner/social-content-reference.controller.ts:reorder",
       "social-planner/social-content-reference.controller.ts:update",
       "social-planner/social-planner.controller.ts:acceptCopyProposals",
       "social-planner/social-planner.controller.ts:archiveContent",
       "social-planner/social-planner.controller.ts:archiveContentBatch",
       "social-planner/social-planner.controller.ts:archivePlan",
       "social-planner/social-planner.controller.ts:cancelCopyGenerationRun",
       "social-planner/social-planner.controller.ts:convertIdea",
       "social-planner/social-planner.controller.ts:copyGenerationAvailability",
       "social-planner/social-planner.controller.ts:createCalendarContent",
       "social-planner/social-planner.controller.ts:createCampaign",
       "social-planner/social-planner.controller.ts:createCampaignTemplate",
       "social-planner/social-planner.controller.ts:createContent",
       "social-planner/social-planner.controller.ts:createIdea",
       "social-planner/social-planner.controller.ts:createPillar",
       "social-planner/social-planner.controller.ts:createPlan",
       "social-planner/social-planner.controller.ts:createRevision",
       "social-planner/social-planner.controller.ts:discardContent",
       "social-planner/social-planner.controller.ts:discardIdea",
       "social-planner/social-planner.controller.ts:duplicateContent",
       "social-planner/social-planner.controller.ts:exportPlanContent",
       "social-planner/social-planner.controller.ts:generatePlan",
       "social-planner/social-planner.controller.ts:getCadence",
       "social-planner/social-planner.controller.ts:getContent",
       "social-planner/social-planner.controller.ts:getCopyGenerationRun",
       "social-planner/social-planner.controller.ts:getPillarCoverage",
       "social-planner/social-planner.controller.ts:getPlan",
       "social-planner/social-planner.controller.ts:getSettings",
       "social-planner/social-planner.controller.ts:listCalendarContent",
       "social-planner/social-planner.controller.ts:listCampaignTemplates",
       "social-planner/social-planner.controller.ts:listCampaigns",
       "social-planner/social-planner.controller.ts:listCommemorativeDates",
       "social-planner/social-planner.controller.ts:listContent",
       "social-planner/social-planner.controller.ts:listCopyGeneration",
       "social-planner/social-planner.controller.ts:listIdeas",
       "social-planner/social-planner.controller.ts:listPillars",
       "social-planner/social-planner.controller.ts:listPlans",
       "social-planner/social-planner.controller.ts:listRevisions",
       "social-planner/social-planner.controller.ts:rejectCopyProposals",
       "social-planner/social-planner.controller.ts:removeContent",
       "social-planner/social-planner.controller.ts:removeContentBatch",
       "social-planner/social-planner.controller.ts:removePlan",
       "social-planner/social-planner.controller.ts:replaceDestinations",
       "social-planner/social-planner.controller.ts:requestCopyGeneration",
       "social-planner/social-planner.controller.ts:requestCopyGenerationForPlan",
       "social-planner/social-planner.controller.ts:requestCopyGenerationForSelection",
       "social-planner/social-planner.controller.ts:restoreContent",
       "social-planner/social-planner.controller.ts:restoreContentBatch",
       "social-planner/social-planner.controller.ts:restoreRevision",
       "social-planner/social-planner.controller.ts:updateCadence",
       "social-planner/social-planner.controller.ts:updateCampaign",
       "social-planner/social-planner.controller.ts:updateCampaignTemplate",
       "social-planner/social-planner.controller.ts:updateContent",
       "social-planner/social-planner.controller.ts:updateIdea",
       "social-planner/social-planner.controller.ts:updatePillar",
       "social-planner/social-planner.controller.ts:updatePlan",
       "social-planner/social-planner.controller.ts:updateSettings",
     ]
    `);
  });
});

import type { ClientAreaModuleKey } from '../client-area/client-area.types';

export type LeadFlowClientKind =
  | 'channel'
  | 'conversation'
  | 'message'
  | 'media'
  | 'outbound'
  | 'settings'
  | 'followup-template'
  | 'comment'
  | 'contact'
  | 'contact-list'
  | 'contact-source'
  | 'pipeline'
  | 'stage'
  | 'tag'
  | 'opportunity'
  | 'appointment'
  | 'agenda'
  | 'agenda-settings'
  | 'special-dates'
  | 'participant'
  | 'reminder'
  | 'agent'
  | 'preset'
  | 'catalog'
  | 'room'
  | 'room-action'
  | 'analytics'
  | 'analytics-dashboard'
  | 'analytics-report'
  | 'analytics-report-share'
  | 'orion';
export type LeadFlowClientRoute = {
  method: string;
  path: string;
  module: ClientAreaModuleKey;
  kind: LeadFlowClientKind;
};
const routes: LeadFlowClientRoute[] = [];
const add = (
  module: ClientAreaModuleKey,
  kind: LeadFlowClientKind,
  method: string,
  path: string,
) => routes.push({ module, kind, method, path });
const inbox = (kind: LeadFlowClientKind, method: string, path: string) =>
  add('leadflow_inbox', kind, method, `/inbox${path}`);
const crm = (kind: LeadFlowClientKind, method: string, path: string) =>
  add('leadflow_crm', kind, method, `/crm${path}`);
inbox('channel', 'GET', '/channels');
inbox('conversation', 'GET', '/conversations');
inbox('conversation', 'POST', '/conversations');
inbox('conversation', 'GET', '/conversations/:id');
inbox('conversation', 'PATCH', '/conversations/:id');
for (const action of [
  'mark-read',
  'mark-unread',
  'archive',
  'unarchive',
  'pin',
  'favorite',
  'mute',
  'block',
  'unblock',
  'hide',
  'unhide',
  'assume',
  'handoff',
  'pause-ai',
  'return-ai',
  'not-spam',
  'close',
  'reopen',
])
  inbox('conversation', 'POST', `/conversations/:id/${action}`);
inbox('message', 'GET', '/conversations/:id/messages');
// This resource writes notes only. External replies use the canonical channel outbox.
inbox('message', 'POST', '/conversations/:id/messages');
for (const action of ['reaction', 'pin', 'favorite'])
  inbox('message', 'POST', `/conversations/:id/messages/:messageId/${action}`);
inbox('media', 'GET', '/media/:mediaId/content');
inbox('settings', 'GET', '/settings');
inbox('settings', 'PATCH', '/settings');
// IX2: the company's Lyra follow-up templates, the conversation's messaging
// window and the one-click send of a pending manual step (as a person).
inbox('followup-template', 'GET', '/followup-templates');
inbox('followup-template', 'POST', '/followup-templates');
inbox('followup-template', 'PATCH', '/followup-templates/:id');
inbox('followup-template', 'DELETE', '/followup-templates/:id');
inbox('conversation', 'GET', '/conversations/:id/messaging-window');
inbox('conversation', 'POST', '/conversations/:id/followup/send');
// IX3: post/ad comments — every Inbox level reads, answers and hides (no
// assignment exists). Deleting is a Danger Zone action (irreversible on Meta):
// the guard admits it only for the company's Owner (`client_owner`).
inbox('comment', 'GET', '/comments');
inbox('comment', 'GET', '/comments/:commentId');
for (const action of ['reply', 'hide', 'unhide', 'status'])
  inbox('comment', 'POST', `/comments/:commentId/${action}`);
inbox('comment', 'DELETE', '/comments/:commentId');
for (const channel of ['whatsapp', 'instagram', 'facebook-messenger', 'sms']) {
  inbox('outbound', 'POST', `/channels/${channel}/send-text`);
  inbox('outbound', 'POST', `/channels/${channel}/send-media`);
}
for (const [kind, path] of [
  ['pipeline', 'pipelines'],
  ['stage', 'stages'],
  ['tag', 'tags'],
] as const) {
  crm(kind, 'GET', `/${path}`);
  crm(kind, 'GET', `/${path}/:id`);
  crm(kind, 'POST', `/${path}`);
  crm(kind, 'PATCH', `/${path}/:id`);
}
crm('stage', 'PATCH', '/stages/reorder');
crm('stage', 'PATCH', '/stages/:id/fold');
for (const path of [
  'opportunity-fields',
  'loss-reasons',
  'fulfillment-statuses',
])
  crm('catalog', 'GET', `/${path}`);
// F5A: the contact's relationship with the company (`:contactId` is proved as one of its contacts).
crm('contact', 'GET', '/contacts/:contactId/history');
crm('opportunity', 'GET', '/opportunities');
crm('opportunity', 'POST', '/opportunities');
crm('opportunity', 'GET', '/opportunities/:id');
crm('opportunity', 'PATCH', '/opportunities/:id');
crm('opportunity', 'PATCH', '/opportunities/reorder');
crm('opportunity', 'GET', '/opportunities/:id/fulfillment/notification');
crm('opportunity', 'POST', '/opportunities/:id/fulfillment/notification');
crm('opportunity', 'GET', '/opportunities/:id/first-contact');
crm('opportunity', 'POST', '/opportunities/:id/first-contact');
for (const [path, method] of [
  ['stage', 'PATCH'],
  ['status', 'PATCH'],
  ['card-color', 'PATCH'],
  ['visibility', 'PATCH'],
  ['fulfillment', 'PATCH'],
  ['transfer', 'POST'],
  ['copy', 'POST'],
  ['reconvert', 'POST'],
  ['tags', 'POST'],
] as const)
  crm('opportunity', method, `/opportunities/:id/${path}`);
for (const path of ['tags', 'events', 'lead-score'])
  crm('opportunity', 'GET', `/opportunities/:id/${path}`);
const contacts = '/agency/contacts/leadflow';
add('leadflow_crm', 'contact', 'GET', `${contacts}/company-contacts`);
add('leadflow_crm', 'contact', 'POST', `${contacts}/company-contacts`);
add(
  'leadflow_crm',
  'contact',
  'GET',
  `${contacts}/company-contacts/:contactId`,
);
add(
  'leadflow_crm',
  'contact',
  'PATCH',
  `${contacts}/company-contacts/:contactId`,
);
add('leadflow_crm', 'contact-list', 'GET', `${contacts}/company-list`);
// 2026-12-18: the company's folder tree (root, Forms and free folders). The Bridge
// proves `:listId` and `parentListId` belong to the company; writes are Manager-only.
add('leadflow_crm', 'contact-list', 'GET', `${contacts}/company-lists`);
add('leadflow_crm', 'contact-list', 'POST', `${contacts}/company-lists`);
add(
  'leadflow_crm',
  'contact-list',
  'PATCH',
  `${contacts}/company-lists/:listId`,
);
add(
  'leadflow_crm',
  'contact-list',
  'DELETE',
  `${contacts}/company-lists/:listId`,
);
add(
  'leadflow_crm',
  'contact-list',
  'POST',
  `${contacts}/company-lists/:listId/members`,
);
add(
  'leadflow_crm',
  'contact-list',
  'DELETE',
  `${contacts}/company-lists/:listId/members/:contactId`,
);
// 2026-12-23: custom lead origins of the client. Writes are Manager-only; the Bridge
// proves `:sourceId` is a custom origin of the authenticated client (system ones never).
add('leadflow_crm', 'contact-source', 'GET', `${contacts}/company-sources`);
add('leadflow_crm', 'contact-source', 'POST', `${contacts}/company-sources`);
add(
  'leadflow_crm',
  'contact-source',
  'PATCH',
  `${contacts}/company-sources/:sourceId`,
);
add(
  'leadflow_crm',
  'contact-source',
  'DELETE',
  `${contacts}/company-sources/:sourceId`,
);
const agenda = (kind: LeadFlowClientKind, method: string, path: string) =>
  add('leadflow_appointments', kind, method, `/leadflow/agenda/v1${path}`);
agenda('agenda', 'GET', '/items');
// 2026-12-15: holidays and Business Mode dates painted over the calendar.
agenda('special-dates', 'GET', '/special-dates');
agenda('appointment', 'GET', '/appointments');
agenda('appointment', 'POST', '/appointments');
agenda('appointment', 'GET', '/appointments/:id');
agenda('appointment', 'PATCH', '/appointments/:id');
agenda('appointment', 'PATCH', '/appointments/:id/lifecycle-status');
// AG6: the company confirms or declines an agent's appointment request.
agenda('appointment', 'POST', '/appointments/:id/request/confirm');
agenda('appointment', 'POST', '/appointments/:id/request/decline');
agenda('participant', 'GET', '/appointments/:id/participants');
agenda('participant', 'POST', '/appointments/:id/participants');
agenda(
  'participant',
  'PATCH',
  '/appointments/:id/participants/:participantId/response',
);
agenda('reminder', 'GET', '/appointments/:id/reminders');
agenda('reminder', 'POST', '/appointments/:id/reminders');
agenda('reminder', 'POST', '/appointments/:id/reminders/:reminderId/cancel');
// 2026-12-03: the company's calendar defaults and business hours (read by
// every level, saved by the Manager).
agenda('agenda-settings', 'GET', '/settings');
agenda('agenda-settings', 'PATCH', '/settings');
const agent = (kind: LeadFlowClientKind, method: string, path: string) =>
  add('leadflow_agents', kind, method, `/leadflow/agents${path}`);
agent('agent', 'GET', '');
agent('agent', 'GET', '/:id');
agent('preset', 'GET', '/presets');
agent('catalog', 'GET', '/attendance/step-catalog');
agent('agent', 'POST', '/provision');
agent('agent', 'PATCH', '/:id');
agent('agent', 'GET', '/:id/flow-test');
agent('agent', 'POST', '/:id/flow-test/message');
agent('agent', 'POST', '/:id/flow-test/paths');
agent('agent', 'GET', '/:id/flow-test/paths/:runId');
for (const action of ['activate', 'pause', 'publish', 'archive', 'unarchive'])
  agent('agent', 'POST', `/:id/${action}`);
// CA11.1: the agent page binds a company channel to an explicit agent (or clears it).
add('leadflow_agents', 'channel', 'POST', '/inbox/channels/bindings/reconcile');
// OR3: the Operations Room. Reads follow the Agents level; proposals need the
// `manager` grant (Owner resolves to `manager`, D-OR-5).
agent('room', 'GET', '/room/state');
agent('room', 'GET', '/room/events');
agent('room-action', 'GET', '/room/actions');
agent('room-action', 'POST', '/room/actions');
for (const action of ['confirm', 'cancel'])
  agent('room-action', 'POST', `/room/actions/:actionId/${action}`);
// OR3: the room chat KPIs, company-scoped by the analytics services.
for (const path of ['commercial-journey', 'operational-overview'])
  add('leadflow_agents', 'analytics', 'GET', `/leadflow/analytics/${path}`);
// OR4: the Orion in the room. Status follows the Agents level; a turn and the
// F7 ready answers are AI-cost actions (operator/manager, company AI switch on).
add('leadflow_agents', 'orion', 'GET', '/orion/status');
add('leadflow_agents', 'orion', 'POST', '/orion/turns');
add('leadflow_agents', 'orion', 'POST', '/orion/ask');
// CA-AN1: the Analytics module (D-AN-13). PDF preview/export is a read;
// dashboard writes and public report links go to every level but Viewer
// (AR-1/AR-2, D-AR-11), and the services keep each Client Area user to their
// own rows and links. Not exposed: report deletion (agency only),
// recommendation actions, `views*`.
const analytics = (kind: LeadFlowClientKind, method: string, path: string) =>
  add('analytics', kind, method, `/leadflow/analytics${path}`);
for (const path of [
  'overview',
  'operational-overview',
  'commercial-journey',
  'recommendations',
  'timeseries',
])
  analytics('analytics', 'GET', `/${path}`);
analytics('analytics-dashboard', 'GET', '/dashboards');
analytics('analytics-dashboard', 'POST', '/dashboards');
analytics('analytics-dashboard', 'PATCH', '/dashboards/:id');
analytics('analytics-dashboard', 'DELETE', '/dashboards/:id');
analytics('analytics-report', 'GET', '/reports');
analytics('analytics-report', 'GET', '/reports/:id/file');
analytics('analytics-report', 'POST', '/reports/preview');
analytics('analytics-report', 'POST', '/reports/pdf');
// AR-2: public links. `:id` is the emission (an Operator shares only their
// own); a link answers only to the Client Area user who created it.
analytics('analytics-report', 'POST', '/reports/share');
analytics('analytics-report', 'POST', '/reports/:id/shares');
analytics('analytics-report', 'GET', '/reports/:id/shares');
analytics('analytics-report-share', 'DELETE', '/reports/shares/:shareId');

/**
 * Closed method+template contract (D-02 item 8). Controller opt-ins and the frontend transport
 * must match this table. CA11.1 (D-02 revisada): no per-route field list — the Agency DTO
 * (ValidationPipe whitelist + forbidNonWhitelisted) is the only write contract and the domain
 * serializer the only read contract; the scope adapter proves company, level and authorship.
 */
export const LEADFLOW_CLIENT_AREA_ROUTES: readonly LeadFlowClientRoute[] =
  Object.freeze(routes);
/**
 * `module` picks the entry of a route listed under several modules (CA-AN1:
 * the OR3 KPIs serve `leadflow_agents` and `analytics`); without it, the
 * first entry.
 */
export function leadFlowClientAreaRoute(
  method: string,
  path: string,
  module?: ClientAreaModuleKey,
) {
  return LEADFLOW_CLIENT_AREA_ROUTES.find(
    (route) =>
      route.method === method &&
      route.path === path.replace(/^\/api(?=\/)/, '') &&
      (!module || route.module === module),
  );
}

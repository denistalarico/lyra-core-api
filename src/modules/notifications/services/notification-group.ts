import { createHash } from 'node:crypto';
import { SelectQueryBuilder } from 'typeorm';
import type { NotificationRecipientEntity } from '../entities';
import { NotificationCategory, NotificationPriority } from '../enums';

const groupKinds = new Map([
  ['social.approval.awaiting_client', 'approvalPending'],
  ['social.approval.reminder', 'approvalReminder'],
  ['social.approval.awaiting_internal_review', 'approvalReview'],
  ['social.approval.approved', 'approvalApproved'],
  ['social.approval.changes_requested', 'approvalChanges'],
  ['social.approval.superseded', 'approvalSuperseded'],
  ['social.approval.client_edited', 'approvalEdited'],
  ['social.approval.cancelled', 'approvalCancelled'],
  ['calendar.event_reminder', 'calendarReminders'],
  ['finance.invoice_due_soon', 'invoiceDueSoon'],
  ['finance.invoice_overdue', 'invoiceOverdue'],
  ['contract.manual_signature_pending', 'signaturePending'],
  ['contract.signature_reminder_due', 'signaturePending'],
  ['project.deliverable_ready', 'deliverableReady'],
  ['activity.due_today', 'activityDeadlines'],
  ['activity.due_soon', 'activityDeadlines'],
  ['activity.overdue', 'activityDeadlines'],
  ['activity.reminder', 'activityDeadlines'],
  ['sales.activity_due_soon', 'activityDeadlines'],
  ['sales.activity_overdue', 'activityDeadlines'],
]);

const ungroupedCategories = new Set([
  NotificationCategory.MESSAGE,
  NotificationCategory.MENTION,
  NotificationCategory.SECURITY,
  NotificationCategory.COMMENT,
]);

const localDay = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/Sao_Paulo',
  dateStyle: 'short',
});

function scopeValue(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function groupIdentity(row: NotificationRecipientEntity) {
  const item = row.notification;
  const kind = groupKinds.get(item.eventType) ?? 'sameType';
  if (
    ungroupedCategories.has(item.category) ||
    item.priority === NotificationPriority.CRITICAL ||
    (item.expiresAt && item.expiresAt.getTime() <= Date.now())
  )
    return null;

  const company =
    scopeValue(item.metadata?.companyContextId) ??
    scopeValue(item.templateVariables?.companyContextId);
  const client =
    scopeValue(item.metadata?.clientId) ??
    scopeValue(item.templateVariables?.clientId) ??
    (kind === 'activityDeadlines'
      ? item.actionUrl?.match(/^\/clients\/([^/?#]+)$/)?.[1]
      : null);
  const scope = company
    ? `company:${company}`
    : client
      ? `client:${client}`
      : kind === 'calendarReminders'
        ? 'internal-calendar'
        : null;
  if (!scope) return null;

  return {
    kind,
    event: item.eventType,
    scope,
    day: localDay.format(item.occurredAt),
    archived: Boolean(row.archivedAt),
  };
}

export function notificationPresentationGroup(
  row: NotificationRecipientEntity,
) {
  const identity = groupIdentity(row);
  if (!identity) return {};
  return {
    groupKey: createHash('sha256')
      .update(
        JSON.stringify([
          row.notification.tenantId,
          row.notification.workspaceId,
          identity,
        ]),
      )
      .digest('base64url'),
    groupKind:
      identity.kind === 'approvalPending' &&
      row.notification.actionUrl === '/social/approvals'
        ? 'approvalBatch'
        : identity.kind,
  };
}

// Expand just the groups represented on this page, using the same scoped query
// as the feed. The cursor still belongs to the original page of recipients.
export async function includeNotificationGroupMembers(
  scopedQuery: () => SelectQueryBuilder<NotificationRecipientEntity>,
  page: NotificationRecipientEntity[],
) {
  const identities = new Map<
    string,
    NonNullable<ReturnType<typeof groupIdentity>>
  >();
  for (const row of page) {
    const identity = groupIdentity(row);
    if (identity) identities.set(JSON.stringify(identity), identity);
  }
  if (identities.size === 0) return page;

  const query = scopedQuery();
  const company = `COALESCE(
    NULLIF(BTRIM(notification.metadata->>'companyContextId'), ''),
    NULLIF(BTRIM(notification.template_variables->>'companyContextId'), '')
  )`;
  const client = `COALESCE(
    NULLIF(BTRIM(notification.metadata->>'clientId'), ''),
    NULLIF(BTRIM(notification.template_variables->>'clientId'), ''),
    CASE WHEN notification.event_type IN ('activity.due_today', 'activity.due_soon',
      'activity.overdue', 'activity.reminder', 'sales.activity_due_soon', 'sales.activity_overdue')
      THEN SUBSTRING(notification.action_url FROM '^/clients/([^/?#]+)$') END
  )`;
  const scope = `COALESCE('company:' || ${company}, 'client:' || ${client},
    CASE WHEN notification.event_type = 'calendar.event_reminder' THEN 'internal-calendar' END)`;
  const tuples = [...identities.values()].map((identity, index) => {
    query.setParameters({
      [`groupEvent${index}`]: identity.event,
      [`groupScope${index}`]: identity.scope,
      [`groupDay${index}`]: identity.day,
      [`groupArchived${index}`]: identity.archived,
    });
    return `(:groupEvent${index}, :groupScope${index}, :groupDay${index}, :groupArchived${index})`;
  });

  const rows = await query
    .andWhere(
      `(notification.event_type, ${scope},
      TO_CHAR(notification.occurred_at AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD'),
      recipient.archived_at IS NOT NULL) IN (${tuples.join(', ')})`,
    )
    .andWhere('notification.category NOT IN (:...ungroupedCategories)', {
      ungroupedCategories: [...ungroupedCategories],
    })
    .andWhere('notification.priority <> :groupCritical', {
      groupCritical: NotificationPriority.CRITICAL,
    })
    .andWhere(
      '(notification.expires_at IS NULL OR notification.expires_at > NOW())',
    )
    .getMany();

  const byKey = new Map<string, NotificationRecipientEntity[]>();
  for (const row of rows) {
    const { groupKey } = notificationPresentationGroup(row);
    if (!groupKey) continue;
    const members = byKey.get(groupKey) ?? [];
    members.push(row);
    byKey.set(groupKey, members);
  }
  const included = new Set(page.map((row) => row.id));
  const result = [...page];
  for (const row of page) {
    const { groupKey } = notificationPresentationGroup(row);
    const members = groupKey ? byKey.get(groupKey) : undefined;
    if (!groupKey || !members || members.length < 3) continue;
    for (const member of members) {
      if (included.has(member.id)) continue;
      included.add(member.id);
      result.push(member);
    }
    byKey.delete(groupKey);
  }
  return result;
}

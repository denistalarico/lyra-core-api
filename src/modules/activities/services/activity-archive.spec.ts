import { DataSource, In, QueryResult } from 'typeorm';
import {
  NotificationDeliveryEntity,
  NotificationEntity,
  NotificationRecipientEntity,
} from '../../notifications/entities';
import { AgencyActivity, AgencyActivityLink } from '../entities';
import { ActivityEntityType, ActivityStatus } from '../enums';
import { archiveLinkedActivities } from './activity-archive';

class OfflineDataSource extends DataSource {
  loadMetadata() {
    return this.buildMetadatas();
  }
}

it('archives linked activities and their recipients within the parent workspace', async () => {
  const source = new OfflineDataSource({
    type: 'postgres',
    entities: [
      AgencyActivity,
      AgencyActivityLink,
      NotificationEntity,
      NotificationRecipientEntity,
      NotificationDeliveryEntity,
    ],
  });
  await source.loadMetadata();
  const runner = source.createQueryRunner();
  const link = { activityId: 'activity-id' };
  const find = jest
    .spyOn(runner.manager, 'find')
    .mockResolvedValue([link, link]);
  const query = jest
    .spyOn(runner, 'query')
    .mockResolvedValue(new QueryResult());
  const parent = {
    id: 'parent-id',
    tenantId: 'tenant-a',
    workspaceId: 'workspace-a',
  };
  const types = [
    ActivityEntityType.CrmOpportunity,
    ActivityEntityType.SalesOpportunity,
  ];

  await archiveLinkedActivities(runner.manager, parent, ...types);

  expect(find).toHaveBeenCalledWith(AgencyActivityLink, {
    select: { activityId: true },
    where: {
      tenantId: parent.tenantId,
      workspaceId: parent.workspaceId,
      entityId: parent.id,
      entityType: In(types),
    },
  });
  const [[activitySql, activityParams], [recipientSql, recipientParams]] =
    query.mock.calls;
  expect(query).toHaveBeenCalledTimes(2);
  expect(activitySql).toMatch(/^UPDATE "agency_activities"/);
  expect(activitySql).toMatch(
    /"tenant_id" = \$\d+ AND "workspace_id" = \$\d+ AND "id" = ANY\(\$\d+\) AND "archived_at" IS NULL/,
  );
  expect(activityParams).toEqual(
    expect.arrayContaining([
      ActivityStatus.Archived,
      parent.tenantId,
      parent.workspaceId,
      [link.activityId],
    ]),
  );
  expect(recipientSql).toMatch(/^UPDATE "notification_recipients"/);
  expect(recipientSql).toContain('FROM "notifications"');
  for (const column of [
    'tenant_id',
    'workspace_id',
    'product_key',
    'module_key',
    'resource_type',
    'resource_id',
  ]) {
    expect(recipientSql).toContain(`"notification"."${column}"`);
  }
  expect(recipientParams).toEqual(
    expect.arrayContaining([
      parent.tenantId,
      parent.workspaceId,
      'agency',
      'activities',
      'activity',
      [link.activityId],
    ]),
  );
});

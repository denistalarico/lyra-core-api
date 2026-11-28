import { Any, EntityManager, In, IsNull, Repository } from 'typeorm';
import {
  NotificationEntity,
  NotificationRecipientEntity,
} from '../../notifications/entities';
import { NotificationProductKey } from '../../notifications/enums';
import { AgencyActivity, AgencyActivityLink } from '../entities';
import { ActivityEntityType, ActivityStatus } from '../enums';

type ActivityScope = { tenantId: string; workspaceId: string };
type ActivityParent = ActivityScope & { id: string };

export async function archiveLinkedActivities(
  manager: EntityManager,
  parent: ActivityParent,
  ...entityTypes: ActivityEntityType[]
): Promise<void> {
  const { tenantId, workspaceId, id } = parent;
  const scope = { tenantId, workspaceId };
  const links = await manager.find(AgencyActivityLink, {
    select: { activityId: true },
    where: { ...scope, entityId: id, entityType: In(entityTypes) },
  });
  if (links.length === 0) return;

  const activityIds = [...new Set(links.map((link) => link.activityId))];
  const archivedAt = new Date();
  await manager.update(
    AgencyActivity,
    { ...scope, id: Any(activityIds), archivedAt: IsNull() },
    { archivedAt, status: ActivityStatus.Archived },
  );
  await archiveActivityNotifications(manager, scope, activityIds, archivedAt);
}

export async function saveWithArchivedActivities<T extends ActivityParent>(
  repository: Repository<T>,
  parent: T,
  ...entityTypes: ActivityEntityType[]
): Promise<T> {
  return repository.manager.transaction(async (manager) => {
    const saved = await manager.getRepository(repository.target).save(parent);
    await archiveLinkedActivities(manager, saved, ...entityTypes);
    return saved;
  });
}

export async function archiveActivityNotifications(
  manager: EntityManager,
  scope: ActivityScope,
  activityIds: string[],
  archivedAt: Date,
): Promise<void> {
  const notifications = manager
    .createQueryBuilder(NotificationEntity, 'notification')
    .select('notification.id')
    .where({
      ...scope,
      productKey: NotificationProductKey.AGENCY,
      moduleKey: 'activities',
      resourceType: 'activity',
      resourceId: Any(activityIds),
    });

  await manager
    .createQueryBuilder()
    .update(NotificationRecipientEntity)
    .set({ archivedAt })
    .where({ archivedAt: IsNull() })
    .andWhere(
      `notification_id IN (${notifications.getQuery()})`,
      notifications.getParameters(),
    )
    .execute();
}

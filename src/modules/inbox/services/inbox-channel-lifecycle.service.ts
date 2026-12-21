import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { FilesService } from '../../../common/files/files.service';
import type { RequestContext } from '../../../common/context/request-context.interface';
import { InboxChannelEntity } from '../entities/inbox-channel.entity';
import { InboxChannelLifecycleRequestEntity } from '../entities/inbox-channel-lifecycle-request.entity';
import { InboxDomainOutboxEntity } from '../entities/inbox-domain-outbox.entity';
import { mapInboxChannel } from '../mappers/inbox-channel.mapper';
import { LeadFlowAgentBindingReconcilerService } from '../../leadflow-agents/services/leadflow-agent-binding-reconciler.service';
import { inboxEntityMatchesScope } from '../inbox-company-scope';
import { purgeInboxChannel } from './inbox-channel-purge';

type Operation = 'pause' | 'resume' | 'disconnect';

@Injectable()
export class InboxChannelLifecycleService {
  private readonly logger = new Logger(InboxChannelLifecycleService.name);

  constructor(
    @InjectDataSource('agency') private readonly dataSource: DataSource,
    @Optional()
    private readonly bindingReconciler?: LeadFlowAgentBindingReconcilerService,
    @Optional()
    private readonly filesService?: FilesService,
  ) {}

  async execute(
    ctx: RequestContext,
    channelId: string,
    operation: Operation,
    idempotencyKey: string | undefined,
    reason?: string,
  ) {
    const key = this.requireIdempotencyKey(idempotencyKey);
    const workspaceId = this.requireWorkspace(ctx);
    const sanitizedReason = reason?.trim().slice(0, 500) || null;
    let storedObjects: string[] = [];

    const result = await this.dataSource.transaction(async (manager) => {
      // Lock before reading the idempotency record. Concurrent requests with
      // the same key then serialize on the channel and the second one observes
      // the record written by the first instead of failing its unique index.
      const channel = await this.findLocked(
        manager,
        ctx,
        workspaceId,
        channelId,
      );
      const prior = await manager
        .getRepository(InboxChannelLifecycleRequestEntity)
        .findOneBy({
          tenantId: ctx.tenantId,
          workspaceId,
          channelId,
          idempotencyKey: key,
        });
      if (prior) {
        return {
          ok: true,
          idempotent: true,
          operation: prior.operation,
          channel: mapInboxChannel(channel),
        };
      }

      const now = new Date();
      // Disconnecting is not pausing: the channel and everything received
      // through it are erased. Also clears rows left disconnected before this
      // rule. A retry finds no channel and answers 404.
      if (operation === 'disconnect') {
        const view = mapInboxChannel(channel);
        storedObjects = await purgeInboxChannel(manager, {
          tenantId: ctx.tenantId,
          workspaceId,
          channelId,
        });
        await this.publish(manager, {
          ctx,
          workspaceId,
          channel,
          operation,
          key,
          now,
          eventName: 'inbox.channel.disconnected',
        });
        return {
          ok: true,
          idempotent: false,
          operation,
          channel: {
            ...view,
            status: 'inactive',
            connectionStatus: 'disconnected',
          },
        };
      }
      if (operation === 'pause') {
        if (
          channel.connectionStatus === 'disconnected' ||
          channel.connectionStatus === 'disconnecting'
        ) {
          throw new BadRequestException(
            'Disconnected channel must be reconnected through its connection flow.',
          );
        }
        channel.connectionStatus = 'suspended';
        channel.status = 'inactive';
        channel.aiEnabled = false;
        channel.suspendedAt = now;
      } else {
        if (
          channel.connectionStatus === 'disconnected' ||
          channel.connectionStatus === 'disconnecting'
        ) {
          throw new BadRequestException(
            'Disconnected channel must be reconnected through Embedded Signup.',
          );
        }
        if (!channel.accessTokenEncrypted && channel.provider === 'meta') {
          throw new BadRequestException(
            'Disconnected channel must be reconnected through Embedded Signup.',
          );
        }
        channel.connectionStatus = 'connected';
        channel.status = 'active';
        channel.aiEnabled = false;
        channel.suspendedAt = null;
      }

      channel.lifecycleVersion = (channel.lifecycleVersion || 0) + 1;
      await manager.getRepository(InboxChannelEntity).save(channel);
      await this.recordRequest(manager, {
        ctx,
        workspaceId,
        channel,
        operation,
        key,
        reason: sanitizedReason,
      });
      await this.publish(manager, {
        ctx,
        workspaceId,
        channel,
        operation,
        key,
        now,
        eventName: `inbox.channel.${operation === 'resume' ? 'resumed' : 'paused'}`,
      });

      return {
        ok: true,
        idempotent: false,
        operation,
        channel: mapInboxChannel(channel),
      };
    });
    if (operation === 'resume') {
      await this.bindingReconciler?.reconcile(ctx, {
        channelId,
        trigger: 'channel_resumed',
      });
    }
    await this.removeStoredObjects(channelId, storedObjects);
    return result;
  }

  private async publish(
    manager: EntityManager,
    input: {
      ctx: RequestContext;
      workspaceId: string;
      channel: InboxChannelEntity;
      operation: Operation;
      key: string;
      now: Date;
      eventName: string;
    },
  ) {
    const { ctx, channel, operation, key, eventName } = input;
    const outbox = manager.getRepository(InboxDomainOutboxEntity);
    await outbox.save(
      outbox.create({
        tenantId: ctx.tenantId,
        workspaceId: input.workspaceId,
        aggregateType: 'inbox_channel',
        aggregateId: channel.id,
        eventName,
        eventVersion: 1,
        idempotencyKey: `channel:${channel.id}:${operation}:${key}:${eventName}`,
        payload: {
          channelId: channel.id,
          lifecycleVersion: channel.lifecycleVersion,
          credentialRemoved: operation === 'disconnect',
          pendingWorkCancelled: operation === 'disconnect',
        },
        status: 'pending',
        attempts: 0,
        availableAt: input.now,
      }),
    );
  }

  /** Storage is outside the transaction: a failure only leaves an orphan. */
  private async removeStoredObjects(channelId: string, paths: string[]) {
    let failures = 0;
    for (const path of paths) {
      try {
        await this.filesService?.deleteObject({ bucket: 'private', path });
      } catch {
        failures += 1;
      }
    }
    if (failures) {
      this.logger.warn(
        `Channel ${channelId}: ${failures} media object(s) could not be removed from storage.`,
      );
    }
  }

  private async recordRequest(
    manager: EntityManager,
    input: {
      ctx: RequestContext;
      workspaceId: string;
      channel: InboxChannelEntity;
      operation: Operation;
      key: string;
      reason: string | null;
    },
  ) {
    const repository = manager.getRepository(
      InboxChannelLifecycleRequestEntity,
    );
    await repository.save(
      repository.create({
        tenantId: input.ctx.tenantId,
        workspaceId: input.workspaceId,
        channelId: input.channel.id,
        operation: input.operation,
        idempotencyKey: input.key,
        actorUserId: input.ctx.userId ?? null,
        reason: input.reason,
        resultStatus: 'completed',
        lifecycleVersion: input.channel.lifecycleVersion,
      }),
    );
  }

  private async findLocked(
    manager: EntityManager,
    ctx: RequestContext,
    workspaceId: string,
    id: string,
  ) {
    const channel = await manager.getRepository(InboxChannelEntity).findOne({
      where: { id, tenantId: ctx.tenantId, workspaceId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!channel || !inboxEntityMatchesScope(ctx, channel)) {
      throw new NotFoundException('Inbox channel not found.');
    }
    return channel;
  }

  private requireWorkspace(ctx: RequestContext) {
    if (!ctx.workspaceId)
      throw new BadRequestException('Workspace context is required.');
    return ctx.workspaceId;
  }

  private requireIdempotencyKey(value?: string) {
    const key = value?.trim();
    if (!key || key.length > 180 || !/^[A-Za-z0-9._:-]+$/.test(key)) {
      throw new BadRequestException(
        'A valid Idempotency-Key header is required.',
      );
    }
    return key;
  }
}

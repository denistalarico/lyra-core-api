import { FindOperator } from 'typeorm';
import { ConflictException } from '@nestjs/common';
import { ActivityEntityType } from '../../activities/enums';
import * as activityArchive from '../../activities/services/activity-archive';
import { CrmOpportunityEventEntity } from '../entities/crm-opportunity-event.entity';
import { CrmOpportunityEntity } from '../entities/crm-opportunity.entity';
import { CrmPipelineEntity } from '../entities/crm-pipeline.entity';
import { CrmStageEntity } from '../entities/crm-stage.entity';
import { InboxDomainOutboxEntity } from '../../inbox/entities/inbox-domain-outbox.entity';
import { InboxConversationEntity } from '../../inbox/entities/inbox-conversation.entity';
import { InboxAutonomyControlEntity } from '../../inbox/entities/inbox-autonomy-control.entity';
import { InboxMessageEntity } from '../../inbox/entities/inbox-message.entity';
import { CrmOpportunityCommandService } from './crm-opportunity-command.service';

const ctx = {
  tenantId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  userId: '00000000-0000-4000-8000-000000000003',
};

function opportunity(overrides: Record<string, unknown> = {}) {
  return {
    id: '00000000-0000-4000-8000-000000000010',
    tenantId: ctx.tenantId,
    workspaceId: ctx.workspaceId,
    pipelineId: '00000000-0000-4000-8000-000000000020',
    stageId: '00000000-0000-4000-8000-000000000030',
    status: 'open',
    sortOrder: 0,
    rowVersion: 3,
    wonAt: null,
    lostAt: null,
    lostReason: null,
    assignedUserId: null,
    deletedAt: null,
    metadata: {},
    ...overrides,
  } as CrmOpportunityEntity;
}

function stage(overrides: Record<string, unknown> = {}) {
  return {
    id: '00000000-0000-4000-8000-000000000031',
    tenantId: ctx.tenantId,
    workspaceId: ctx.workspaceId,
    pipelineId: '00000000-0000-4000-8000-000000000020',
    type: 'won',
    isWonStage: true,
    isLostStage: false,
    sortOrder: 10,
    deletedAt: null,
    metadata: {},
    createdAt: new Date(),
    ...overrides,
  } as CrmStageEntity;
}

function pipeline(overrides: Record<string, unknown> = {}) {
  return {
    id: '00000000-0000-4000-8000-000000000021',
    tenantId: ctx.tenantId,
    workspaceId: ctx.workspaceId,
    businessMode: 'general',
    status: 'active',
    deletedAt: null,
    metadata: {},
    ...overrides,
  } as CrmPipelineEntity;
}

function matchesScope(
  item: CrmOpportunityEntity,
  where: Record<string, unknown>,
): boolean {
  return (
    [
      'tenantId',
      'workspaceId',
      'agencyClientId',
      'companyContextId',
      'scopeKind',
    ] as const
  ).every((key) => {
    const match = where[key];
    if (match === undefined) return true;
    return match instanceof FindOperator && match.type === 'isNull'
      ? item[key] == null
      : item[key] === match;
  });
}

function harness(
  options: {
    failOutbox?: boolean;
    initial?: CrmOpportunityEntity[];
    stages?: CrmStageEntity[];
    pipelines?: CrmPipelineEntity[];
    conversations?: InboxConversationEntity[];
    crmEnabled?: boolean;
    /** A handoff or a future agenda item exists for the lead. */
    commitment?: boolean;
  } = {},
) {
  const transitionPolicies = {
    assertTransitionAllowedWithinTransaction: jest.fn().mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000090',
      version: 1,
    }),
  };
  const committed = {
    opportunities: [...(options.initial ?? [])],
    stages: [...(options.stages ?? [stage()])],
    pipelines: [...(options.pipelines ?? [])],
    conversations: [...(options.conversations ?? [])],
    events: [] as CrmOpportunityEventEntity[],
    outbox: [] as InboxDomainOutboxEntity[],
  };

  const dataSource = {
    transaction: jest.fn(
      async (callback: (manager: unknown) => Promise<unknown>) => {
        const draft = {
          opportunities: committed.opportunities.map((item) => ({ ...item })),
          stages: committed.stages.map((item) => ({ ...item })),
          pipelines: committed.pipelines.map((item) => ({ ...item })),
          conversations: committed.conversations.map((item) => ({ ...item })),
          events: committed.events.map((item) => ({ ...item })),
          outbox: committed.outbox.map((item) => ({ ...item })),
        };
        const repository = (entity: unknown) => {
          if (entity === CrmOpportunityEntity) {
            return {
              create: (value: CrmOpportunityEntity) => value,
              // No order or reservation under way (F4A).
              exists: () => Promise.resolve(false),
              find: async ({
                where,
              }: {
                where: Partial<CrmOpportunityEntity>;
              }) =>
                draft.opportunities.filter(
                  (item) =>
                    item.inboxConversationId === where.inboxConversationId &&
                    item.status === where.status &&
                    matchesScope(item, where),
                ),
              findOne: jest.fn(
                ({ where }: { where: Record<string, unknown> }) =>
                  Promise.resolve(
                    draft.opportunities.find(
                      (item) =>
                        matchesScope(item, where) &&
                        (!where.id || item.id === where.id) &&
                        (!where.pipelineId ||
                          item.pipelineId === where.pipelineId) &&
                        (!where.stageId || item.stageId === where.stageId) &&
                        (!where.inboxConversationId ||
                          item.inboxConversationId ===
                            where.inboxConversationId) &&
                        (!where.status || item.status === where.status),
                    ) ?? null,
                  ),
              ),
              save: jest.fn((value: CrmOpportunityEntity) => {
                const index = draft.opportunities.findIndex(
                  (item) => item.id === value.id,
                );
                const saved = {
                  ...value,
                  id:
                    value.id ??
                    `00000000-0000-4000-8000-${String(draft.opportunities.length + 200).padStart(12, '0')}`,
                } as CrmOpportunityEntity;
                if (index >= 0) draft.opportunities[index] = saved;
                else draft.opportunities.push(saved);
                return Promise.resolve(saved);
              }),
            };
          }
          if (entity === InboxAutonomyControlEntity) {
            return {
              findOneBy: async () => ({ crmEnabled: options.crmEnabled }),
            };
          }
          if (entity === CrmStageEntity) {
            return {
              findOne: jest.fn(({ where }: { where: { id?: string } }) =>
                Promise.resolve(
                  draft.stages.find((item) => item.id === where.id) ?? null,
                ),
              ),
              find: jest.fn(
                ({
                  where,
                }: {
                  where: Record<string, unknown> | Record<string, unknown>[];
                }) =>
                  Promise.resolve(
                    draft.stages.filter((candidate) =>
                      (Array.isArray(where) ? where : [where]).some((filter) =>
                        Object.entries(filter).every(([key, value]) =>
                          value instanceof FindOperator
                            ? value.type === 'raw' ||
                              candidate[key as keyof CrmStageEntity] == null
                            : candidate[key as keyof CrmStageEntity] === value,
                        ),
                      ),
                    ),
                  ),
              ),
            };
          }
          if (entity === CrmPipelineEntity) {
            return {
              findOne: jest.fn(({ where }: { where: { id?: string } }) =>
                Promise.resolve(
                  draft.pipelines.find((item) => item.id === where.id) ?? null,
                ),
              ),
            };
          }
          if (entity === InboxConversationEntity) {
            return {
              findOne: jest.fn(({ where }: { where: { id?: string } }) =>
                Promise.resolve(
                  draft.conversations.find((item) => item.id === where.id) ??
                    null,
                ),
              ),
              update: jest.fn(
                (
                  where: { id: string },
                  value: Partial<InboxConversationEntity>,
                ) => {
                  const current = draft.conversations.find(
                    (item) => item.id === where.id,
                  );
                  if (current) Object.assign(current, value);
                  return Promise.resolve({ affected: current ? 1 : 0 });
                },
              ),
            };
          }
          if (entity === CrmOpportunityEventEntity) {
            return {
              create: (value: CrmOpportunityEventEntity) => value,
              findOne: jest.fn(
                ({ where }: { where: Partial<CrmOpportunityEventEntity> }) =>
                  Promise.resolve(
                    [...draft.events]
                      .reverse()
                      .find((item) =>
                        Object.entries(where).every(
                          ([key, value]) =>
                            item[key as keyof CrmOpportunityEventEntity] ===
                            value,
                        ),
                      ) ?? null,
                  ),
              ),
              save: jest.fn((value: CrmOpportunityEventEntity) => {
                const saved = {
                  ...value,
                  id: `00000000-0000-4000-8000-${String(draft.events.length + 100).padStart(12, '0')}`,
                  createdAt: new Date(),
                } as CrmOpportunityEventEntity;
                draft.events.push(saved);
                return Promise.resolve(saved);
              }),
            };
          }
          return {
            exists: () => Promise.resolve(Boolean(options.commitment)),
            create: (value: InboxDomainOutboxEntity) => value,
            save: jest.fn((value: InboxDomainOutboxEntity) => {
              if (options.failOutbox)
                return Promise.reject(new Error('outbox unavailable'));
              draft.outbox.push(value);
              return Promise.resolve(value);
            }),
          };
        };
        const query = jest.fn(
          (_sql: string, parameters: Array<string | number | null>) => {
            const [, , pipelineId, stageId, movingId, minimumSortOrder] =
              parameters;
            for (const item of draft.opportunities) {
              if (
                item.pipelineId === pipelineId &&
                item.stageId === stageId &&
                item.id !== movingId &&
                item.sortOrder >= Number(minimumSortOrder)
              ) {
                item.sortOrder += 1;
                item.rowVersion += 1;
              }
            }
            return Promise.resolve([]);
          },
        );
        const result = await callback({ getRepository: repository, query });
        committed.opportunities = draft.opportunities;
        committed.stages = draft.stages;
        committed.pipelines = draft.pipelines;
        committed.conversations = draft.conversations;
        committed.events = draft.events;
        committed.outbox = draft.outbox;
        return result;
      },
    ),
  };

  return {
    transaction: dataSource.transaction,
    service: new CrmOpportunityCommandService(
      dataSource as never,
      transitionPolicies as never,
      // Scoring runs after the command commits and must never be able to fail
      // the command; these tests assert the command, not the score.
      { recalculateQuietly: jest.fn().mockResolvedValue(undefined) } as never,
    ),
    committed,
    transitionPolicies,
  };
}

describe('CrmOpportunityCommandService', () => {
  it.each([
    { autonomyMode: 'automatic', crmEnabled: true, status: 'lost' },
    { autonomyMode: 'manual', crmEnabled: true, status: 'open' },
    { autonomyMode: 'automatic', crmEnabled: false, status: 'open' },
  ])(
    'records a refusal with $autonomyMode autonomy and CRM enabled=$crmEnabled',
    async ({ autonomyMode, crmEnabled, status }) => {
      const conversation = Object.assign(new InboxConversationEntity(), {
        ...ctx,
        id: 'conversation',
        channelId: 'channel',
        companyContextId: 'company',
        scopeKind: 'company',
      });
      const message = Object.assign(new InboxMessageEntity(), {
        ...ctx,
        id: 'refusal',
        channelId: conversation.channelId,
        conversationId: conversation.id,
        direction: 'inbound',
        senderType: 'contact',
        messageType: 'text',
        content: 'Não tenho interesse.',
      });
      const current = opportunity({
        inboxConversationId: conversation.id,
        companyContextId: conversation.companyContextId,
        scopeKind: conversation.scopeKind,
        autonomyMode,
        nextFollowUpAt: new Date(),
      });
      const lostStage = stage({
        type: 'lost',
        isLostStage: true,
        isWonStage: false,
      });
      const { service, transaction, committed } = harness({
        crmEnabled,
        initial: [
          current,
          opportunity({
            id: 'other-company',
            inboxConversationId: conversation.id,
            companyContextId: 'other',
          }),
        ],
        stages: [lostStage],
      });

      const recordRefusal = (manager: unknown) =>
        service.recordCommercialRefusalWithinTransaction(
          manager as never,
          conversation,
          message,
        );
      await transaction(recordRefusal);
      await transaction(recordRefusal);

      expect(committed.opportunities.map((item) => item.status)).toEqual([
        status,
        'open',
      ]);
      if (status === 'lost') {
        expect(committed.opportunities[0]).toMatchObject({
          stageId: lostStage.id,
          lostReason: 'Sem interesse',
          nextFollowUpAt: null,
        });
        expect(
          committed.events.filter(
            (event) => event.eventType === 'opportunity_lost',
          ),
        ).toEqual([
          expect.objectContaining({
            actorType: 'system',
            causationId: message.id,
          }),
        ]);
      } else {
        expect(committed.events).toHaveLength(0);
      }
    },
  );

  it('never marks lost a lead with a commitment or a handoff (§11.3)', async () => {
    const conversation = Object.assign(new InboxConversationEntity(), {
      ...ctx,
      id: '00000000-0000-4000-8000-0000000000c0',
      channelId: 'channel',
      agencyClientId: null,
      companyContextId: null,
      scopeKind: 'agency',
    });
    const message = Object.assign(new InboxMessageEntity(), {
      ...ctx,
      id: 'refusal',
      channelId: conversation.channelId,
      conversationId: conversation.id,
      direction: 'inbound',
      senderType: 'contact',
      messageType: 'text',
      content: 'Não tenho interesse.',
    });
    const { service, transaction, committed } = harness({
      commitment: true,
      initial: [
        opportunity({
          inboxConversationId: conversation.id,
          companyContextId: null,
          scopeKind: conversation.scopeKind,
          autonomyMode: 'automatic',
        }),
      ],
      stages: [stage({ type: 'lost', isLostStage: true, isWonStage: false })],
    });

    await transaction((manager: unknown) =>
      service.recordCommercialRefusalWithinTransaction(
        manager as never,
        conversation,
        message,
      ),
    );

    expect(committed.opportunities[0].status).toBe('open');
    expect(committed.events).toHaveLength(0);
  });

  describe('recordNoResponseLossWithinTransaction (§8A.5)', () => {
    const conversation = () =>
      Object.assign(new InboxConversationEntity(), {
        ...ctx,
        id: 'conversation',
        channelId: 'channel',
        companyContextId: 'company',
        scopeKind: 'company',
      });
    const card = (overrides: Record<string, unknown> = {}) =>
      opportunity({
        id: 'card',
        inboxConversationId: 'conversation',
        companyContextId: 'company',
        scopeKind: 'company',
        autonomyMode: 'automatic',
        rowVersion: 3,
        nextFollowUpAt: new Date(),
        ...overrides,
      });
    const run = async (
      options: { apply?: boolean; expectedVersion?: number } & Partial<
        Parameters<typeof harness>[0]
      > = {},
    ) => {
      const { apply = true, expectedVersion = 3, ...setup } = options;
      const built = harness({
        initial: [card()],
        stages: [stage({ type: 'lost', isLostStage: true, isWonStage: false })],
        ...setup,
      });
      let outcome: unknown;
      await built.transaction(async (manager: unknown) => {
        outcome = await built.service.recordNoResponseLossWithinTransaction(
          manager as never,
          conversation(),
          {
            opportunityId: 'card',
            expectedVersion,
            automationId: 'automation',
            note: 'Sem resposta após 2 tentativas de follow-up.',
            idempotencyKey: 'followup:exhausted:timer',
            apply,
          },
        );
      });
      return { outcome, committed: built.committed };
    };

    it('marks the card lost as "no_response", naming the automation', async () => {
      const { outcome, committed } = await run();

      expect(outcome).toBe('marked');
      expect(committed.opportunities[0]).toMatchObject({
        status: 'lost',
        lostReason: 'no_response',
        nextFollowUpAt: null,
        metadata: {
          lossNote: 'Sem resposta após 2 tentativas de follow-up.',
        },
      });
      expect(
        committed.events.find(
          (event) => event.eventType === 'opportunity_lost',
        ),
      ).toMatchObject({
        actorType: 'system',
        metadata: expect.objectContaining({
          closedBy: 'automation',
        }) as unknown,
      });
    });

    it('writes nothing in shadow', async () => {
      const { outcome, committed } = await run({ apply: false });

      expect(outcome).toBe('eligible');
      expect(committed.opportunities[0].status).toBe('open');
      expect(committed.events).toHaveLength(0);
    });

    it.each([
      ['a commitment', { commitment: true }],
      ['the CRM automation off', { crmEnabled: false }],
      ['a card changed since it was read', { expectedVersion: 2 }],
      ['a manual card', { initial: [card({ autonomyMode: 'manual' })] }],
    ])('leaves the card alone with %s', async (_label, setup) => {
      const { outcome, committed } = await run(setup);

      expect(outcome).toBe('protected');
      expect(committed.opportunities[0].status).toBe('open');
    });
  });

  describe('recordAgentDispositionLossWithinTransaction (§8A.3)', () => {
    const conversation = () =>
      Object.assign(new InboxConversationEntity(), {
        ...ctx,
        id: 'conversation',
        channelId: 'channel',
        agencyClientId: 'client',
        companyContextId: 'company',
        scopeKind: 'company',
      });
    const input = {
      messageId: 'evidence-message',
      reason: 'no_longer_interested',
      note: 'Encerrado pelo agente (recusa do contato): "não quero" (mensagem evidence-message)',
      decisionId: 'decision-1',
      disposition: 'declined',
    };
    const card = (overrides: Record<string, unknown> = {}) =>
      opportunity({
        inboxConversationId: 'conversation',
        agencyClientId: 'client',
        companyContextId: 'company',
        scopeKind: 'company',
        autonomyMode: 'automatic',
        nextFollowUpAt: new Date(),
        ...overrides,
      });
    const lostStage = () =>
      stage({ type: 'lost', isLostStage: true, isWonStage: false });
    const record =
      (service: CrmOpportunityCommandService) => (manager: unknown) =>
        service.recordAgentDispositionLossWithinTransaction(
          manager as never,
          conversation(),
          input,
        );

    it('marks the card lost with the catalog reason, the note and the evidence', async () => {
      const { service, transaction, committed } = harness({
        initial: [card()],
        stages: [lostStage()],
      });

      const marked = await transaction(record(service));

      expect(marked).toBe('marked');
      expect(committed.opportunities[0]).toMatchObject({
        status: 'lost',
        lostReason: 'no_longer_interested',
        nextFollowUpAt: null,
        metadata: expect.objectContaining({ lossNote: input.note }),
      });
      expect(
        committed.events.filter(
          (event) => event.eventType === 'opportunity_lost',
        ),
      ).toEqual([
        expect.objectContaining({
          actorType: 'system',
          causationId: input.messageId,
        }),
      ]);
    });

    it('reopens a verified automatic loss once, keeping its history and disabling follow-up', async () => {
      const openStage = stage({
        id: card().stageId,
        agencyClientId: 'client',
        companyContextId: 'company',
        scopeKind: 'company',
        type: 'open',
        isWonStage: false,
        isLostStage: false,
      });
      const { service, transaction, committed } = harness({
        initial: [card()],
        stages: [openStage, lostStage()],
        conversations: [conversation()],
      });
      expect(await transaction(record(service))).toBe('marked');
      const companyCtx = {
        ...ctx,
        managedContext: {
          productKey: 'leadflow' as const,
          operatingMode: 'client' as const,
          clientId: 'client',
          companyContextId: 'company',
          managedTenantId: null,
        },
      };
      const options = {
        reason: 'reopen_automatic_loss',
        expectedVersion: 4,
        idempotencyKey: 'reopen-test',
      };
      const reopen = (context = companyCtx) =>
        service.changeStatus(context, card().id, 'open', undefined, options);

      await expect(
        reopen({
          ...companyCtx,
          managedContext: {
            ...companyCtx.managedContext,
            companyContextId: 'other-company',
          },
        }),
      ).rejects.toThrow('CRM opportunity not found');
      await expect(reopen()).resolves.toMatchObject({
        status: 'open',
        stageId: openStage.id,
        lostAt: null,
        lostReason: null,
        followMode: 'disabled',
        nextFollowUpAt: null,
        rowVersion: 5,
      });
      await expect(reopen()).resolves.toMatchObject({ rowVersion: 5 });
      expect(committed.opportunities[0].metadata).not.toHaveProperty(
        'lossNote',
      );
      expect(
        committed.events.filter((event) => event.reason === options.reason),
      ).toEqual([
        expect.objectContaining({ eventType: 'stage_changed' }),
        expect.objectContaining({
          eventType: 'status_changed',
          metadata: expect.objectContaining({ automaticLossSource: 'agent' }),
        }),
      ]);
      expect(
        committed.events.find((event) => event.eventType === 'opportunity_lost')
          ?.afterData,
      ).toMatchObject({ lostNote: input.note });
    });

    it('does nothing the second time for the same card', async () => {
      const { service, transaction, committed } = harness({
        initial: [card()],
        stages: [lostStage()],
      });
      expect(await transaction(record(service))).toBe('marked');
      // The card is no longer open: there is nothing left to close.
      expect(await transaction(record(service))).toBe('unmarked');
      expect(
        committed.events.filter(
          (event) => event.eventType === 'opportunity_lost',
        ),
      ).toHaveLength(1);
    });

    it.each([
      ['a card in manual mode', { initial: { autonomyMode: 'manual' } }],
      ['a company with CRM automation off', { options: { crmEnabled: false } }],
      [
        'a lead with a commitment or a handoff',
        { options: { commitment: true } },
      ],
    ])('leaves %s to a person', async (_name, setup) => {
      const { service, transaction, committed } = harness({
        ...((setup as { options?: object }).options ?? {}),
        initial: [
          card((setup as { initial?: Record<string, unknown> }).initial),
        ],
        stages: [lostStage()],
      });
      expect(await transaction(record(service))).toBe('unmarked');
      expect(committed.opportunities[0].status).toBe('open');
      expect(committed.events).toHaveLength(0);
    });

    it('never undoes a sale: a card already won is reported as protected', async () => {
      const { service, transaction, committed } = harness({
        initial: [card({ status: 'won' })],
        stages: [lostStage()],
      });
      expect(await transaction(record(service))).toBe('protected');
      expect(committed.opportunities[0].status).toBe('won');
      expect(committed.events).toHaveLength(0);
    });
  });

  it('archives both opportunity link types before committing and rolls back on cascade failure', async () => {
    const current = opportunity();
    const { service, committed } = harness({ initial: [current] });
    const archived = { ...current, deletedAt: new Date() };
    const cascade = jest.spyOn(activityArchive, 'archiveLinkedActivities');

    try {
      cascade.mockRejectedValueOnce(new Error('cascade failed'));
      await expect(service.updateOpportunity(ctx, archived)).rejects.toThrow(
        'cascade failed',
      );
      expect(committed.opportunities[0].deletedAt).toBeNull();

      cascade.mockResolvedValueOnce(undefined);
      await service.updateOpportunity(ctx, archived);
      expect(cascade).toHaveBeenLastCalledWith(
        expect.objectContaining({ getRepository: expect.any(Function) }),
        expect.objectContaining({
          id: current.id,
          deletedAt: archived.deletedAt,
        }),
        ActivityEntityType.CrmOpportunity,
        ActivityEntityType.SalesOpportunity,
      );
      expect(committed.opportunities[0].deletedAt).toEqual(archived.deletedAt);
    } finally {
      cascade.mockRestore();
    }
  });

  describe('distributeOpportunityOwner (Fase 4)', () => {
    const pipelineId = opportunity().pipelineId;

    it('assigns an unclaimed lead by channel and emits owner_assigned', async () => {
      const lead = opportunity({ source: 'whatsapp' });
      const { service, committed } = harness({
        initial: [lead],
        pipelines: [
          pipeline({ id: pipelineId, allowedUserIds: ['user-a', 'user-b'] }),
        ],
      });

      const result = await service.distributeOpportunityOwner(
        ctx,
        lead.id,
        { strategy: 'by_channel', channelMap: { whatsapp: 'user-b' } },
        {
          actor: { type: 'automation' },
          expectedVersion: 3,
          idempotencyKey: 'dist-1',
        },
      );

      expect(result).toMatchObject({
        assignedUserId: 'user-b',
        reasonCode: 'by_channel',
      });
      expect(result.opportunity).toMatchObject({
        assignedUserId: 'user-b',
        rowVersion: 4,
      });
      expect(committed.events.map((event) => event.eventType)).toEqual([
        'owner_assigned',
      ]);
      expect(committed.events[0]).toMatchObject({
        actorType: 'automation',
        afterData: { assignedUserId: 'user-b', strategy: 'by_channel' },
      });
      expect(committed.outbox).toHaveLength(1);
      expect(committed.outbox[0].eventName).toBe(
        'leadflow.crm.opportunity.owner_assigned',
      );
    });

    it('refuses when the lead already has an owner', async () => {
      const lead = opportunity({ assignedUserId: 'human-1' });
      const { service, committed } = harness({
        initial: [lead],
        pipelines: [pipeline({ id: pipelineId, allowedUserIds: ['user-a'] })],
      });

      await expect(
        service.distributeOpportunityOwner(
          ctx,
          lead.id,
          { strategy: 'by_channel' },
          { expectedVersion: 3 },
        ),
      ).rejects.toMatchObject({
        response: {
          code: 'CRM_LEAD_DISTRIBUTION_BLOCKED',
          reasonCode: 'already_assigned',
        },
      });
      expect(committed.events).toHaveLength(0);
    });

    it('refuses when the pipeline has no eligible assignee', async () => {
      const lead = opportunity();
      const { service } = harness({
        initial: [lead],
        pipelines: [
          pipeline({ id: pipelineId, allowedUserIds: [], ownerUserId: null }),
        ],
      });

      await expect(
        service.distributeOpportunityOwner(
          ctx,
          lead.id,
          { strategy: 'by_channel' },
          { expectedVersion: 3 },
        ),
      ).rejects.toMatchObject({
        response: { reasonCode: 'no_eligible_assignee' },
      });
    });

    it('refuses to distribute a closed opportunity', async () => {
      const lead = opportunity({ status: 'won' });
      const { service } = harness({
        initial: [lead],
        pipelines: [pipeline({ id: pipelineId, allowedUserIds: ['user-a'] })],
      });

      await expect(
        service.distributeOpportunityOwner(
          ctx,
          lead.id,
          { strategy: 'by_channel' },
          { expectedVersion: 3 },
        ),
      ).rejects.toMatchObject({
        response: { reasonCode: 'opportunity_not_open' },
      });
    });
  });

  it('moves stage, synchronizes status and appends history/outbox atomically', async () => {
    const initial = opportunity({ valueAmount: '250.00', currency: 'BRL' });
    const { service, committed } = harness({ initial: [initial] });

    const result = await service.moveStage(ctx, initial.id, stage().id, {
      expectedVersion: 3,
      sortOrder: 40,
      idempotencyKey: 'move-1',
      reason: 'manual_stage_move',
    });

    expect(result.opportunity).toMatchObject({
      stageId: stage().id,
      status: 'won',
      sortOrder: 40,
      rowVersion: 4,
    });
    expect(committed.events.map((event) => event.eventType)).toEqual([
      'stage_changed',
      'status_changed',
      'opportunity_won',
    ]);
    expect(committed.outbox).toHaveLength(3);
    expect(committed.events[0]).toMatchObject({
      reason: 'manual_stage_move',
      policyVersion: '00000000-0000-4000-8000-000000000090:v1',
      metadata: {
        transitionPolicyId: '00000000-0000-4000-8000-000000000090',
        transitionPolicyVersion: 1,
      },
    });
    expect(committed.events[1].afterData).toMatchObject({
      status: 'won',
      pipelineId: initial.pipelineId,
      stageId: stage().id,
      valueAmount: '250.00',
      currency: 'BRL',
    });
  });

  it('rejects stale versions before persisting any mutation', async () => {
    const initial = opportunity();
    const { service, committed } = harness({ initial: [initial] });

    await expect(
      service.moveStage(ctx, initial.id, stage().id, { expectedVersion: 2 }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(committed.opportunities[0]).toMatchObject({
      stageId: initial.stageId,
      rowVersion: 3,
    });
    expect(committed.events).toHaveLength(0);
  });

  it('rejects a stale pinned transition policy before persisting', async () => {
    const initial = opportunity();
    const { service, committed } = harness({ initial: [initial] });

    await expect(
      service.moveStage(ctx, initial.id, stage().id, {
        expectedVersion: 3,
        expectedTransitionPolicyId: '00000000-0000-4000-8000-000000000099',
        expectedTransitionPolicyVersion: 2,
        reason: 'manual_stage_move',
      }),
    ).rejects.toMatchObject({
      response: { reasonCode: 'transition_policy_stale' },
    });
    expect(committed.opportunities[0]).toMatchObject({
      stageId: initial.stageId,
      rowVersion: 3,
    });
    expect(committed.events).toHaveLength(0);
    expect(committed.outbox).toHaveLength(0);
  });

  it('persists a single-card reorder without sort collisions', async () => {
    const moving = opportunity();
    const reference = opportunity({
      id: '00000000-0000-4000-8000-000000000011',
      stageId: stage().id,
      status: 'won',
      sortOrder: 10,
      rowVersion: 7,
    });
    const { service, committed } = harness({ initial: [moving, reference] });

    await service.moveStage(ctx, moving.id, stage().id, {
      expectedVersion: moving.rowVersion,
      beforeOpportunityId: reference.id,
      idempotencyKey: 'move-before-1',
    });

    expect(
      committed.opportunities.find((item) => item.id === moving.id),
    ).toMatchObject({ sortOrder: 10, rowVersion: 4 });
    expect(
      committed.opportunities.find((item) => item.id === reference.id),
    ).toMatchObject({ sortOrder: 11, rowVersion: 8 });
  });

  it('rolls back the opportunity and history when outbox persistence fails', async () => {
    const { service, committed } = harness({ failOutbox: true });

    await expect(
      service.createOpportunity(ctx, opportunity({ rowVersion: 1 }), {
        idempotencyKey: 'create-1',
      }),
    ).rejects.toThrow('outbox unavailable');
    expect(committed.opportunities).toHaveLength(0);
    expect(committed.events).toHaveLength(0);
  });

  it('returns the original aggregate on an idempotent retry', async () => {
    const initial = opportunity();
    const { service, committed } = harness({ initial: [initial] });
    committed.events.push({
      id: '00000000-0000-4000-8000-000000000090',
      tenantId: ctx.tenantId,
      workspaceId: ctx.workspaceId,
      opportunityId: initial.id,
      idempotencyKey: 'move-retry',
      createdAt: new Date(),
    } as CrmOpportunityEventEntity);

    const result = await service.moveStage(ctx, initial.id, stage().id, {
      idempotencyKey: 'move-retry',
    });

    expect(result.opportunity).toMatchObject({
      stageId: initial.stageId,
      rowVersion: initial.rowVersion,
    });
    expect(committed.events).toHaveLength(1);
    expect(committed.outbox).toHaveLength(0);
  });

  it('creates and points the first conversation opportunity atomically', async () => {
    const conversationId = '00000000-0000-4000-8000-000000000050';
    const contactId = '00000000-0000-4000-8000-000000000040';
    const conversation = {
      id: conversationId,
      tenantId: ctx.tenantId,
      workspaceId: ctx.workspaceId,
      contactId,
      opportunityId: null,
    } as InboxConversationEntity;
    const candidate = opportunity({
      id: '00000000-0000-4000-8000-000000000012',
      contactId,
      inboxConversationId: conversationId,
      sourceOpportunityId: null,
      rowVersion: 1,
    });
    const { service, committed } = harness({ conversations: [conversation] });

    const created = await service.createOpportunity(ctx, candidate, {
      idempotencyKey: 'manual-conversation-create-1',
    });

    expect(committed.conversations[0].opportunityId).toBe(created.id);
    expect(committed.events.map((event) => event.eventType)).toEqual([
      'opportunity_created',
    ]);
    await expect(
      service.createOpportunity(
        ctx,
        opportunity({
          id: '00000000-0000-4000-8000-000000000013',
          contactId,
          inboxConversationId: conversationId,
          sourceOpportunityId: null,
          rowVersion: 1,
        }),
        { idempotencyKey: 'manual-conversation-create-2' },
      ),
    ).rejects.toMatchObject({
      response: { reasonCode: 'active_opportunity_exists' },
    });
    expect(committed.opportunities).toHaveLength(1);
  });

  it('transfers the same opportunity atomically and records commercial entry/exit facts', async () => {
    const initial = opportunity({
      contactId: '00000000-0000-4000-8000-000000000040',
      inboxConversationId: '00000000-0000-4000-8000-000000000050',
      businessMode: 'general',
    });
    const targetPipeline = pipeline();
    const targetStage = stage({
      id: '00000000-0000-4000-8000-000000000032',
      pipelineId: targetPipeline.id,
      type: 'open',
      isWonStage: false,
      operationMode: 'human_managed',
    });
    const { service, committed } = harness({
      initial: [initial],
      pipelines: [targetPipeline],
      stages: [targetStage],
    });

    const result = await service.transferPipeline(
      ctx,
      initial.id,
      targetPipeline.id,
      targetStage.id,
      {
        actor: { type: 'user', userId: ctx.userId },
        expectedVersion: 3,
        idempotencyKey: 'transfer-1',
        reason: 'manual_pipeline_transfer',
        transferMode: 'manual',
      },
    );

    expect(result.opportunity).toMatchObject({
      id: initial.id,
      contactId: initial.contactId,
      inboxConversationId: initial.inboxConversationId,
      pipelineId: targetPipeline.id,
      stageId: targetStage.id,
      status: 'open',
      rowVersion: 4,
    });
    expect(committed.events.map((event) => event.eventType)).toEqual([
      'pipeline_exited',
      'stage_exited',
      'pipeline_transferred',
      'pipeline_entered',
      'stage_entered',
    ]);
    expect(committed.events[2]).toMatchObject({
      reason: 'manual_pipeline_transfer',
      policyVersion: 'crm-pipeline-transfer-policy-v1',
    });
    expect(committed.outbox).toHaveLength(5);
  });

  it('rolls back a pipeline transfer when canonical event persistence fails', async () => {
    const initial = opportunity({ businessMode: 'general' });
    const targetPipeline = pipeline();
    const targetStage = stage({
      id: '00000000-0000-4000-8000-000000000032',
      pipelineId: targetPipeline.id,
      type: 'open',
      isWonStage: false,
    });
    const { service, committed } = harness({
      failOutbox: true,
      initial: [initial],
      pipelines: [targetPipeline],
      stages: [targetStage],
    });

    await expect(
      service.transferPipeline(
        ctx,
        initial.id,
        targetPipeline.id,
        targetStage.id,
        {
          expectedVersion: 3,
          idempotencyKey: 'transfer-rollback',
          reason: 'manual_pipeline_transfer',
          transferMode: 'manual',
        },
      ),
    ).rejects.toThrow('outbox unavailable');
    expect(committed.opportunities[0]).toMatchObject({
      pipelineId: initial.pipelineId,
      stageId: initial.stageId,
      rowVersion: 3,
    });
    expect(committed.events).toHaveLength(0);
  });

  it('replays a pipeline transfer without duplicating history or changing identity', async () => {
    const initial = opportunity({ businessMode: 'general' });
    const targetPipeline = pipeline();
    const targetStage = stage({
      id: '00000000-0000-4000-8000-000000000032',
      pipelineId: targetPipeline.id,
      type: 'open',
      isWonStage: false,
    });
    const { service, committed } = harness({
      initial: [initial],
      pipelines: [targetPipeline],
      stages: [targetStage],
    });
    const options = {
      expectedVersion: 3,
      idempotencyKey: 'transfer-retry',
      reason: 'manual_pipeline_transfer',
      transferMode: 'manual' as const,
    };

    const first = await service.transferPipeline(
      ctx,
      initial.id,
      targetPipeline.id,
      targetStage.id,
      options,
    );
    const retry = await service.transferPipeline(
      ctx,
      initial.id,
      targetPipeline.id,
      targetStage.id,
      options,
    );

    expect(retry.opportunity.id).toBe(first.opportunity.id);
    expect(retry.opportunity.rowVersion).toBe(4);
    expect(committed.events).toHaveLength(5);
    expect(committed.outbox).toHaveLength(5);
  });

  it('rejects a handoff transfer into an AI-only stage', async () => {
    const initial = opportunity({ businessMode: 'general' });
    const targetPipeline = pipeline();
    const targetStage = stage({
      id: '00000000-0000-4000-8000-000000000032',
      pipelineId: targetPipeline.id,
      type: 'open',
      isWonStage: false,
      operationMode: 'ai_managed',
    });
    const { service, committed } = harness({
      initial: [initial],
      pipelines: [targetPipeline],
      stages: [targetStage],
    });

    await expect(
      service.transferPipeline(
        ctx,
        initial.id,
        targetPipeline.id,
        targetStage.id,
        {
          expectedVersion: 3,
          reason: 'handoff_pipeline_transfer',
          transferMode: 'handoff',
        },
      ),
    ).rejects.toMatchObject({
      response: { reasonCode: 'handoff_target_not_human' },
    });
    expect(committed.opportunities[0]).toMatchObject({
      pipelineId: initial.pipelineId,
      stageId: initial.stageId,
    });
    expect(committed.events).toHaveLength(0);
  });

  it('rejects a stale transfer without mutating the opportunity', async () => {
    const initial = opportunity({ businessMode: 'general', rowVersion: 8 });
    const targetPipeline = pipeline();
    const targetStage = stage({
      id: '00000000-0000-4000-8000-000000000032',
      pipelineId: targetPipeline.id,
      type: 'open',
      isWonStage: false,
    });
    const { service, committed } = harness({
      initial: [initial],
      pipelines: [targetPipeline],
      stages: [targetStage],
    });

    await expect(
      service.transferPipeline(
        ctx,
        initial.id,
        targetPipeline.id,
        targetStage.id,
        {
          expectedVersion: 7,
          reason: 'manual_pipeline_transfer',
          transferMode: 'manual',
        },
      ),
    ).rejects.toMatchObject({
      response: { code: 'CRM_OPPORTUNITY_VERSION_CONFLICT' },
    });
    expect(committed.opportunities[0]).toMatchObject({
      pipelineId: initial.pipelineId,
      stageId: initial.stageId,
      rowVersion: 8,
    });
    expect(committed.events).toHaveLength(0);
  });

  it('rejects a stage that does not belong to the target pipeline', async () => {
    const initial = opportunity({ businessMode: 'general' });
    const targetPipeline = pipeline();
    const foreignStage = stage({
      id: '00000000-0000-4000-8000-000000000032',
      pipelineId: '00000000-0000-4000-8000-000000000099',
      type: 'open',
      isWonStage: false,
    });
    const { service, committed } = harness({
      initial: [initial],
      pipelines: [targetPipeline],
      stages: [foreignStage],
    });

    await expect(
      service.transferPipeline(
        ctx,
        initial.id,
        targetPipeline.id,
        foreignStage.id,
        {
          expectedVersion: 3,
          reason: 'manual_pipeline_transfer',
          transferMode: 'manual',
        },
      ),
    ).rejects.toMatchObject({
      response: { reasonCode: 'target_stage_pipeline_mismatch' },
    });
    expect(committed.opportunities[0]).toMatchObject({
      pipelineId: initial.pipelineId,
      stageId: initial.stageId,
    });
    expect(committed.events).toHaveLength(0);
  });

  it('copies only the governed commercial snapshot into an independent related negotiation', async () => {
    const source = opportunity({
      contactId: '00000000-0000-4000-8000-000000000040',
      contactName: 'Contato canônico',
      contactEmail: 'contato@example.com',
      contactPhone: '+5511999999999',
      inboxConversationId: '00000000-0000-4000-8000-000000000050',
      sourceOpportunityId: null,
      title: 'Negociação original',
      description: 'Escopo comercial permitido',
      valueAmount: '1500.00',
      currency: 'BRL',
      priority: 'high',
      source: 'whatsapp',
      businessMode: 'general',
      operationalStatus: 'human_active',
      businessContext: { agentSummary: 'não copiar' },
      assignedUserId: ctx.userId,
      expectedCloseDate: '2026-08-01',
      nextFollowUpAt: new Date(),
      lastActivityAt: new Date(),
      followMode: 'automatic',
      followMessage: 'não copiar',
      followSendAutomatically: true,
      visibility: 'workspace',
      metadata: { clientId: 'client-1', operatingMode: 'client' },
    });
    const targetPipeline = pipeline();
    const targetStage = stage({
      id: '00000000-0000-4000-8000-000000000032',
      pipelineId: targetPipeline.id,
      type: 'open',
      isWonStage: false,
      isInitialStage: true,
    });
    const { service, committed } = harness({
      initial: [source],
      pipelines: [targetPipeline],
      stages: [targetStage],
    });
    const options = {
      expectedVersion: source.rowVersion,
      idempotencyKey: 'copy-related-1',
      reason: 'distinct_negotiation',
    };

    const copied = await service.copyOpportunity(
      ctx,
      source.id,
      {
        pipelineId: targetPipeline.id,
        stageId: targetStage.id,
        title: 'Nova negociação',
      },
      options,
    );
    const replay = await service.copyOpportunity(
      ctx,
      source.id,
      {
        pipelineId: targetPipeline.id,
        stageId: targetStage.id,
        title: 'Nova negociação',
      },
      options,
    );

    expect(copied).toMatchObject({
      contactId: source.contactId,
      sourceOpportunityId: source.id,
      inboxConversationId: null,
      assignedUserId: null,
      operationalStatus: null,
      expectedCloseDate: null,
      nextFollowUpAt: null,
      lastActivityAt: null,
      // A copy is a second negotiation about the same lead: it is followed up
      // the way the original is, rather than starting from a global default.
      followMode: 'automatic',
      followMessage: null,
      followSendAutomatically: false,
      status: 'open',
      title: 'Nova negociação',
      metadata: {
        creationKind: 'copy',
        clientId: 'client-1',
      },
    });
    expect(copied.id).not.toBe(source.id);
    expect(copied.businessContext).not.toHaveProperty('agentSummary');
    expect(replay.id).toBe(copied.id);
    expect(committed.opportunities).toHaveLength(2);
    expect(committed.opportunities[0]).toMatchObject({
      id: source.id,
      inboxConversationId: source.inboxConversationId,
      rowVersion: source.rowVersion,
    });
    expect(committed.events.map((event) => event.eventType)).toEqual([
      'opportunity_created',
      'opportunity_copied',
    ]);
    expect(committed.events[1]).toMatchObject({
      reason: 'distinct_negotiation',
      policyVersion: 'crm-opportunity-copy-policy-v1',
    });
  });

  it.each([false, true])(
    'reconverts a terminal primary opportunity and replays safely (outreach stopped: %s)',
    async (isStopped) => {
      const conversationId = '00000000-0000-4000-8000-000000000050';
      const contactId = '00000000-0000-4000-8000-000000000040';
      const source = opportunity({
        contactId,
        contactName: 'Contato canônico',
        inboxConversationId: conversationId,
        sourceOpportunityId: null,
        title: 'Ciclo encerrado',
        status: 'lost',
        lostAt: new Date('2026-07-01T00:00:00.000Z'),
        businessMode: 'general',
        currency: 'BRL',
        priority: 'normal',
        source: 'whatsapp',
        followMode: isStopped ? 'disabled' : 'automatic',
        metadata: {
          operatingMode: 'agency',
          ...(isStopped
            ? {
                followUp: {
                  stopped: {
                    at: '2026-07-01T00:00:00.000Z',
                    reason: 'refusal_recognized',
                    previousMode: 'automatic',
                  },
                },
              }
            : {}),
        },
      });
      const targetPipeline = pipeline();
      const initialStage = stage({
        id: '00000000-0000-4000-8000-000000000032',
        pipelineId: targetPipeline.id,
        type: 'open',
        isWonStage: false,
        isLostStage: false,
        isInitialStage: true,
      });
      const conversation = {
        id: conversationId,
        tenantId: ctx.tenantId,
        workspaceId: ctx.workspaceId,
        contactId,
        opportunityId: source.id,
      } as InboxConversationEntity;
      const { service, committed } = harness({
        initial: [source],
        pipelines: [targetPipeline],
        stages: [initialStage],
        conversations: [conversation],
      });
      const options = {
        expectedVersion: source.rowVersion,
        idempotencyKey: 'reconversion-1',
        reason: 'renewed_interest',
      };

      const reconverted = await service.reconvertOpportunity(
        ctx,
        source.id,
        { pipelineId: targetPipeline.id, title: 'Novo ciclo' },
        options,
      );
      const replay = await service.reconvertOpportunity(
        ctx,
        source.id,
        { pipelineId: targetPipeline.id, title: 'Novo ciclo' },
        options,
      );

      expect(reconverted).toMatchObject({
        contactId,
        inboxConversationId: conversationId,
        sourceOpportunityId: source.id,
        pipelineId: targetPipeline.id,
        stageId: initialStage.id,
        status: 'open',
        title: 'Novo ciclo',
        followMode: 'automatic',
        followMessage: null,
      });
      expect(reconverted.id).not.toBe(source.id);
      expect(replay.id).toBe(reconverted.id);
      expect(committed.opportunities).toHaveLength(2);
      expect(committed.opportunities[0]).toMatchObject({
        id: source.id,
        status: 'lost',
        lostAt: source.lostAt,
        rowVersion: source.rowVersion,
      });
      expect(committed.conversations[0].opportunityId).toBe(reconverted.id);
      expect(committed.events.map((event) => event.eventType)).toEqual([
        'opportunity_created',
        'opportunity_reconverted',
      ]);
      expect(committed.events[1]).toMatchObject({
        reason: 'renewed_interest',
        policyVersion: 'crm-opportunity-reconversion-policy-v1',
      });
    },
  );

  it('rejects reconversion while the source opportunity is still open', async () => {
    const source = opportunity({
      contactId: '00000000-0000-4000-8000-000000000040',
      inboxConversationId: null,
      businessMode: 'general',
      currency: 'BRL',
      priority: 'normal',
      source: 'manual',
      title: 'Ciclo ativo',
      metadata: {},
    });
    const targetPipeline = pipeline();
    const initialStage = stage({
      id: '00000000-0000-4000-8000-000000000032',
      pipelineId: targetPipeline.id,
      type: 'open',
      isWonStage: false,
      isInitialStage: true,
    });
    const { service, committed } = harness({
      initial: [source],
      pipelines: [targetPipeline],
      stages: [initialStage],
    });

    await expect(
      service.reconvertOpportunity(
        ctx,
        source.id,
        { pipelineId: targetPipeline.id },
        { reason: 'new_conversion' },
      ),
    ).rejects.toMatchObject({
      response: { reasonCode: 'source_not_terminal' },
    });
    expect(committed.opportunities).toHaveLength(1);
    expect(committed.events).toHaveLength(0);
  });
});

describe('CrmOpportunityCommandService — autonomy mode (D3)', () => {
  // A non-terminal destination so a stage move produces no status events —
  // isolating the autonomy behaviour from won/lost side effects.
  const openStage = () =>
    stage({
      id: '00000000-0000-4000-8000-000000000032',
      type: 'open',
      isWonStage: false,
      isLostStage: false,
    });

  it('refuses an automation stage move on a manual card', async () => {
    const initial = opportunity({
      autonomyMode: 'manual',
      inboxConversationId: '00000000-0000-4000-8000-0000000000c0',
    });
    const { service, committed } = harness({
      initial: [initial],
      stages: [openStage()],
    });

    await expect(
      service.moveStage(ctx, initial.id, openStage().id, {
        actor: { type: 'automation' },
        expectedVersion: 3,
        reason: 'governed_stage_advance',
      }),
    ).rejects.toMatchObject({
      response: { reasonCode: 'opportunity_is_manual' },
    });

    expect(committed.opportunities[0]).toMatchObject({
      stageId: initial.stageId,
      autonomyMode: 'manual',
      rowVersion: 3,
    });
    expect(committed.events).toHaveLength(0);
  });

  it('flips a LeadFlow card to manual on a human move and records the event', async () => {
    const initial = opportunity({
      autonomyMode: 'automatic',
      inboxConversationId: '00000000-0000-4000-8000-0000000000c1',
    });
    const { service, committed } = harness({
      initial: [initial],
      stages: [openStage()],
    });

    const result = await service.moveStage(ctx, initial.id, openStage().id, {
      expectedVersion: 3,
      reason: 'manual_stage_move',
    });

    expect(result.opportunity.autonomyMode).toBe('manual');
    expect(committed.events.map((event) => event.eventType)).toEqual([
      'stage_changed',
      'autonomy_mode_changed',
    ]);
    const autonomyEvent = committed.events.find(
      (event) => event.eventType === 'autonomy_mode_changed',
    );
    expect(autonomyEvent?.afterData).toMatchObject({ autonomyMode: 'manual' });
  });

  it('lets a LeadFlow CRM human override a missing transition policy', async () => {
    const initial = opportunity({ autonomyMode: 'automatic' });
    const { service, committed, transitionPolicies } = harness({
      initial: [initial],
      stages: [openStage()],
    });
    transitionPolicies.assertTransitionAllowedWithinTransaction.mockRejectedValue(
      new ConflictException({
        code: 'CRM_STAGE_TRANSITION_BLOCKED',
        reasonCode: 'transition_policy_missing',
      }),
    );

    const result = await service.moveStage(ctx, initial.id, openStage().id, {
      actor: { type: 'user', userId: ctx.userId },
      expectedVersion: 3,
      reason: 'manual_stage_move',
      manualStageOverride: true,
    });

    expect(
      transitionPolicies.assertTransitionAllowedWithinTransaction,
    ).not.toHaveBeenCalled();
    expect(result.opportunity).toMatchObject({
      stageId: openStage().id,
      autonomyMode: 'manual',
      rowVersion: 4,
    });
    expect(committed.events.map((event) => event.eventType)).toEqual([
      'stage_changed',
      'autonomy_mode_changed',
    ]);
    expect(committed.events[0]).toMatchObject({
      reason: 'manual_stage_move',
      policyVersion: null,
      metadata: {
        transitionPolicyBypassed: true,
        transitionPolicyBypassReason: 'leadflow_human_override',
      },
    });
  });

  it('never lets an automation use the manual transition override', async () => {
    const initial = opportunity({ autonomyMode: 'automatic' });
    const { service, transitionPolicies } = harness({
      initial: [initial],
      stages: [openStage()],
    });
    transitionPolicies.assertTransitionAllowedWithinTransaction.mockRejectedValue(
      new ConflictException({
        code: 'CRM_STAGE_TRANSITION_BLOCKED',
        reasonCode: 'transition_policy_missing',
      }),
    );

    await expect(
      service.moveStage(ctx, initial.id, openStage().id, {
        actor: { type: 'automation' },
        expectedVersion: 3,
        reason: 'governed_stage_advance',
        manualStageOverride: true,
      }),
    ).rejects.toMatchObject({
      response: { reasonCode: 'transition_policy_missing' },
    });
    expect(
      transitionPolicies.assertTransitionAllowedWithinTransaction,
    ).toHaveBeenCalledTimes(1);
  });

  it('does not flip or emit for a non-LeadFlow (Agency Sales) human move', async () => {
    const initial = opportunity({ autonomyMode: 'automatic' }); // no LeadFlow signals
    const { service, committed } = harness({
      initial: [initial],
      stages: [openStage()],
    });

    const result = await service.moveStage(ctx, initial.id, openStage().id, {
      expectedVersion: 3,
      reason: 'manual_stage_move',
    });

    expect(result.opportunity.autonomyMode).toBe('automatic');
    expect(committed.events.map((event) => event.eventType)).toEqual([
      'stage_changed',
    ]);
  });

  it('setAutonomyMode changes the mode, emits once, and is idempotent', async () => {
    const initial = opportunity({ autonomyMode: 'automatic' });
    const { service, committed } = harness({ initial: [initial] });

    const first = await service.setAutonomyMode(ctx, initial.id, 'manual');
    expect(first.autonomyMode).toBe('manual');
    expect(committed.events.map((event) => event.eventType)).toEqual([
      'autonomy_mode_changed',
    ]);

    const second = await service.setAutonomyMode(ctx, initial.id, 'manual');
    expect(second.autonomyMode).toBe('manual');
    // No second event: setting the same mode is a no-op.
    expect(committed.events).toHaveLength(1);
  });
});

describe('CrmOpportunityCommandService — follow-up stopped by the server (§8A.4)', () => {
  const conversationId = '00000000-0000-4000-8000-0000000000d0';
  const contactId = '00000000-0000-4000-8000-0000000000d1';
  const marker = {
    at: '2026-12-14T18:40:00.000Z',
    source: 'refusal_recognized',
    decisionId: 'decision-1',
    excerpt: 'não, obrigado',
  };
  const stopped = {
    reason: 'refusal_recognized',
    at: marker.at,
    decisionId: 'decision-1',
    excerpt: 'não, obrigado',
  };
  const stoppedCard = () =>
    opportunity({
      inboxConversationId: conversationId,
      followMode: 'disabled',
      metadata: { followUp: { stopped, attempts: [] } },
    });
  const conversation = () =>
    ({
      id: conversationId,
      tenantId: ctx.tenantId,
      workspaceId: ctx.workspaceId,
      contactId,
      opportunityId: null,
      metadata: { leadflowOutreachStopped: marker },
    }) as unknown as InboxConversationEntity;

  it('creates a card from a marked conversation with the follow-up off and the reason', async () => {
    const { service } = harness({ conversations: [conversation()] });

    const created = await service.createOpportunity(
      ctx,
      opportunity({
        contactId,
        inboxConversationId: conversationId,
        followMode: 'automatic',
        followMessage: 'Quer retomar?',
        metadata: { followUp: { texts: { d1: 'Posso ajudar?' } } },
        rowVersion: 1,
      }),
      { actor: { type: 'ai' } },
    );

    expect(created.followMode).toBe('disabled');
    expect(created.followMessage).toBeNull();
    expect(created.metadata.followUp).toMatchObject({
      texts: { d0: null, d1: null },
      stopped,
    });
  });

  it('lifts the conversation marker and forgets the reason when a person turns it on', async () => {
    const initial = stoppedCard();
    const { service, committed } = harness({
      initial: [initial],
      conversations: [conversation()],
    });

    await service.updateOpportunity(
      ctx,
      { ...initial, followMode: 'automatic' } as CrmOpportunityEntity,
      { reactivateFollowUp: true },
    );

    const patched = committed.conversations[0].metadata as unknown;
    expect((patched as () => string)()).toBe(
      "metadata - 'leadflowOutreachStopped'",
    );
    expect(committed.opportunities[0].followMode).toBe('automatic');
    expect(committed.opportunities[0].metadata.followUp).not.toHaveProperty(
      'stopped',
    );
  });

  it('preserves the suspension when an older CRM edit arrives without a version', async () => {
    const initial = stoppedCard();
    const { service } = harness({ initial: [initial] });
    const saved = await service.updateOpportunity(
      ctx,
      opportunity({
        id: initial.id,
        inboxConversationId: initial.inboxConversationId,
        title: 'Título editado',
        followMode: 'automatic',
        followMessage: 'Texto antigo',
        nextFollowUpAt: new Date('2026-12-15T18:40:00.000Z'),
        metadata: { followUp: { texts: { d1: 'Texto antigo' } }, keep: 1 },
      }),
    );

    expect(saved).toMatchObject({
      title: 'Título editado',
      followMode: 'disabled',
      followMessage: null,
      nextFollowUpAt: null,
      metadata: { keep: 1, followUp: { stopped } },
    });
  });

  it.each([
    [
      'an automation',
      { reactivateFollowUp: true, actor: { type: 'automation' as const } },
    ],
    ['an ordinary edit', {}],
  ])('keeps the marker on %s', async (_name, options) => {
    const initial = stoppedCard();
    const { service, committed } = harness({
      initial: [initial],
      conversations: [conversation()],
    });

    await service.updateOpportunity(ctx, { ...initial }, options);

    expect(committed.conversations[0].metadata).toEqual({
      leadflowOutreachStopped: marker,
    });
    expect(committed.opportunities[0].metadata.followUp).toHaveProperty(
      'stopped',
    );
  });
});

describe('CrmOpportunityCommandService fulfillment tracking (F4A)', () => {
  const FIRST = '00000000-0000-4000-8000-000000000030';
  const SECOND = '00000000-0000-4000-8000-000000000031';
  const tracked = (mode: 'field' | 'stage' | 'off') =>
    pipeline({
      id: '00000000-0000-4000-8000-000000000020',
      settings: {
        fulfillmentTracking: {
          mode,
          kind: 'order',
          statuses: [{ key: 'ready_for_pickup', enabled: false }],
          stageMap: { [SECOND]: 'preparing' },
        },
      },
    });
  const setup = (mode: 'field' | 'stage' | 'off', context = {}) =>
    harness({
      initial: [opportunity({ businessContext: context })],
      pipelines: [tracked(mode)],
      stages: [stage({ type: 'open', isWonStage: false })],
    });
  const id = '00000000-0000-4000-8000-000000000010';
  const events = (committed: ReturnType<typeof harness>['committed']) =>
    committed.outbox.filter(
      (row) => row.eventName === 'leadflow.crm.opportunity.fulfillment.changed',
    );

  it('sets the status from the card and emits the change once', async () => {
    const { service, committed } = setup('field');

    await service.changeFulfillment(ctx, id, {
      status: 'out_for_delivery',
      etaMinutes: 75,
    });
    await service.changeFulfillment(ctx, id, { status: 'out_for_delivery' });

    const [card] = committed.opportunities;
    expect(card.rowVersion).toBe(4);
    expect(card.operationalStatus).toBeUndefined();
    expect(card.businessContext.fulfillment).toMatchObject({
      kind: 'order',
      status: 'out_for_delivery',
      etaMinutes: 75,
    });
    expect(events(committed)).toHaveLength(1);
    expect(events(committed)[0].payload).toMatchObject({
      from: null,
      to: 'out_for_delivery',
      etaMinutes: 75,
      origin: 'field',
      actorType: 'user',
    });
  });

  it.each([
    ['field', 'ready_for_pickup', 'CRM_FULFILLMENT_STATUS_UNAVAILABLE'],
    ['field', 'confirmed', 'CRM_FULFILLMENT_STATUS_UNAVAILABLE'],
    ['field', 'out_for_delivery', 'CRM_FULFILLMENT_ETA_REQUIRED'],
    ['stage', 'preparing', 'CRM_FULFILLMENT_BLOCKED'],
    ['off', 'preparing', 'CRM_FULFILLMENT_BLOCKED'],
  ] as const)('refuses in %s mode: %s', async (mode, status, code) => {
    const { service, committed } = setup(mode);

    await expect(
      service.changeFulfillment(ctx, id, { status }),
    ).rejects.toMatchObject({ response: { code } });
    expect(committed.outbox).toHaveLength(0);
  });

  it('follows the stage, keeping the summary and clearing the old ETA', async () => {
    const summary = { items: [{ name: 'Pizza', qty: 2 }] };
    const { service, committed } = setup('stage', {
      fulfillment: {
        kind: 'order',
        status: 'received',
        statusUpdatedAt: '2026-12-16T10:00:00.000Z',
        etaMinutes: 40,
        summary,
      },
    });

    await service.moveStage(ctx, id, SECOND, { actor: { type: 'automation' } });

    expect(
      committed.opportunities[0].businessContext.fulfillment,
    ).toMatchObject({ status: 'preparing', etaMinutes: null, summary });
    expect(events(committed)[0].payload).toMatchObject({
      from: 'received',
      to: 'preparing',
      origin: 'stage',
      actorType: 'automation',
    });
  });

  it('leaves the status alone when the move is in field mode', async () => {
    const { service, committed } = setup('field');

    await service.moveStage(ctx, id, SECOND);

    expect(committed.opportunities[0].stageId).not.toBe(FIRST);
    expect(events(committed)).toHaveLength(0);
  });

  it.each([
    ['ask', 'user', false],
    ['ask', 'automation', true],
    ['auto', 'user', true],
  ] as const)('notify in %s by %s is %s', async (sendMode, actor, notify) => {
    const base = tracked('field');
    (base.settings.fulfillmentTracking as Record<string, unknown>).statuses = [
      { key: 'preparing', sendMode },
    ];
    const { service, committed } = harness({
      initial: [opportunity({ businessContext: {} })],
      pipelines: [base],
      stages: [stage({ type: 'open', isWonStage: false })],
    });

    await service.changeFulfillment(
      ctx,
      id,
      { status: 'preparing' },
      { actor: { type: actor } },
    );

    expect(events(committed)[0].payload).toMatchObject({ notify });
    expect(events(committed)[0].payload).not.toHaveProperty('config');
  });

  it('emits again when the missing required ETA is filled in', async () => {
    const { service, committed } = setup('field', {
      fulfillment: {
        kind: 'order',
        status: 'out_for_delivery',
        etaMinutes: null,
      },
    });

    await service.changeFulfillment(ctx, id, {
      status: 'out_for_delivery',
      etaMinutes: 30,
    });
    await service.changeFulfillment(ctx, id, {
      status: 'out_for_delivery',
      etaMinutes: 45,
    });

    expect(events(committed)).toHaveLength(1);
    expect(events(committed)[0].payload).toMatchObject({
      to: 'out_for_delivery',
      etaMinutes: 30,
    });
  });

  it('starts a new cycle after a finished order', async () => {
    const { service, committed } = setup('field', {
      fulfillment: {
        kind: 'order',
        status: 'delivered',
        summary: { items: [] },
        notifications: [{ status: 'preparing', result: 'sent' }],
      },
    });

    await service.changeFulfillment(ctx, id, { status: 'preparing' });

    const value = committed.opportunities[0].businessContext.fulfillment as {
      summary?: unknown;
      notifications?: unknown;
    };
    expect(value.summary).toBeUndefined();
    expect(value.notifications).toBeUndefined();
  });

  it('lets one attempt per status reach the customer', async () => {
    const { service, committed } = setup('field', {
      fulfillment: {
        kind: 'order',
        status: 'preparing',
        statusUpdatedAt: '2026-12-15T12:00:00.000Z',
      },
    });
    const scope = {
      tenantId: ctx.tenantId!,
      workspaceId: ctx.workspaceId!,
      opportunityId: id,
    };
    const claim = (
      origin: 'manual' | 'auto',
      status = 'preparing',
      confirmRetry = false,
      statusUpdatedAt = '2026-12-15T12:00:00.000Z',
    ) =>
      service.claimFulfillmentNotification(scope, {
        status,
        statusUpdatedAt,
        origin,
        confirmRetry,
      });
    const settle = async (result: 'sent' | 'skipped' | 'failed') => {
      const claimed = (await claim('manual', 'preparing', true)) as {
        claimId: string;
      };
      await service.settleFulfillmentNotification(
        scope,
        claimed.claimId,
        { result },
        null,
      );
    };
    const version = committed.opportunities[0].rowVersion;

    await expect(claim('auto', 'delivered')).resolves.toEqual({
      refused: 'status_superseded',
    });
    // The same status, but from an earlier visit to it.
    await expect(
      claim('auto', 'preparing', false, '2026-12-14T12:00:00.000Z'),
    ).resolves.toEqual({ refused: 'status_superseded' });
    await settle('skipped');
    await settle('failed');
    await expect(claim('auto', 'preparing', true)).resolves.toEqual({
      refused: 'previous_attempt_failed',
    });
    await expect(claim('manual')).resolves.toEqual({
      refused: 'previous_attempt_failed',
    });
    await settle('sent');
    await expect(claim('manual')).resolves.toEqual({
      refused: 'already_notified',
    });

    expect(committed.opportunities[0].rowVersion).toBe(version);
    expect(committed.outbox).toHaveLength(0);
    expect(committed.events.map((event) => event.title)).toEqual([
      'Aviso ao cliente não enviado',
      'Aviso ao cliente não enviado',
      'Cliente avisado',
    ]);
  });

  it('never drops the record of a sent notice from a capped history', async () => {
    const skipped = { status: 'preparing', result: 'skipped' };
    const { service, committed } = setup('field', {
      fulfillment: {
        kind: 'order',
        status: 'preparing',
        statusUpdatedAt: '2026-12-15T12:00:00.000Z',
        notifications: [
          { status: 'received', result: 'sent' },
          ...Array.from({ length: 40 }, () => skipped),
        ],
      },
    });

    await service.claimFulfillmentNotification(
      {
        tenantId: ctx.tenantId!,
        workspaceId: ctx.workspaceId!,
        opportunityId: id,
      },
      {
        status: 'preparing',
        statusUpdatedAt: '2026-12-15T12:00:00.000Z',
        origin: 'manual',
      },
    );

    const { notifications } = committed.opportunities[0].businessContext
      .fulfillment as { notifications: Array<{ status: string }> };
    expect(notifications).toHaveLength(31);
    expect(notifications[0]).toEqual({ status: 'received', result: 'sent' });
  });

  it('remembers the old card fields when a finished order reopens', async () => {
    const { service, committed } = setup('field', {
      orderItems: '1x Pizza',
      fulfillment: { kind: 'order', status: 'delivered' },
    });

    await service.changeFulfillment(ctx, id, { status: 'preparing' });

    expect(
      committed.opportunities[0].businessContext.fulfillment,
    ).toMatchObject({ staleCard: { orderItems: '1x Pizza' } });
  });

  it('keeps who changed the status when the ETA is filled later', async () => {
    const { service, committed } = setup('field', {
      fulfillment: {
        kind: 'order',
        status: 'out_for_delivery',
        statusUpdatedAt: '2026-12-15T12:00:00.000Z',
        statusActorType: 'ai',
        etaMinutes: null,
      },
    });

    await service.changeFulfillment(ctx, id, {
      status: 'out_for_delivery',
      etaMinutes: 30,
    });

    expect(events(committed)[0].payload).toMatchObject({
      actorType: 'ai',
      notify: true,
      statusUpdatedAt: '2026-12-15T12:00:00.000Z',
    });
  });

  it('keeps the stored status through a generic card update', async () => {
    const fulfillment = { kind: 'order', status: 'preparing' };
    const { service, committed } = setup('field', { fulfillment });

    await service.updateOpportunity(
      ctx,
      opportunity({
        businessContext: {
          partySize: 2,
          fulfillment: { kind: 'order', status: 'delivered' },
        },
      }),
    );

    expect(committed.opportunities[0].businessContext).toEqual({
      partySize: 2,
      fulfillment,
    });
  });
});

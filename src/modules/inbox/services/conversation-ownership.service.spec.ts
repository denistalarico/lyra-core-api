import { CrmOpportunityEntity } from '../../crm/entities/crm-opportunity.entity';
import { CrmPipelineEntity } from '../../crm/entities/crm-pipeline.entity';
import { CrmStageEntity } from '../../crm/entities/crm-stage.entity';
import { InboxConversationEntity } from '../entities/inbox-conversation.entity';
import { InboxConversationEventEntity } from '../entities/inbox-conversation-event.entity';
import { InboxDomainOutboxEntity } from '../entities/inbox-domain-outbox.entity';
import { InboxChannelEntity } from '../entities/inbox-channel.entity';
import { InboxMessageEntity } from '../entities/inbox-message.entity';
import { InboxProcessingBatchEntity } from '../entities/inbox-processing-batch.entity';
import {
  AgencyUserProfileEntity,
  AgencyWorkspaceUserEntity,
} from '../../agency/entities/agency-settings.entities';
import { LeadFlowAgentEntity } from '../../leadflow-agents/entities/leadflow-agent.entity';
import { ConversationOwnershipService } from './conversation-ownership.service';

function handoffConversation() {
  return {
    id: 'conversation',
    tenantId: 'tenant',
    workspaceId: 'workspace',
    agencyClientId: null,
    companyContextId: null,
    scopeKind: 'agency',
    opportunityId: 'opportunity',
    ownershipState: 'handoff_requested',
    ownershipVersion: 2,
    aiEnabled: false,
    metadata: {},
  } as InboxConversationEntity;
}

function harness(transferResult: Promise<unknown>) {
  const conversation = handoffConversation();
  const saveConversation = jest.fn((value: InboxConversationEntity) =>
    Promise.resolve(value),
  );
  const saveEvent = jest.fn((value: unknown) => Promise.resolve(value));
  const saveOutbox = jest.fn((value: unknown) => Promise.resolve(value));
  const manager = {
    getRepository: jest.fn((entity) => {
      if (entity === InboxConversationEntity)
        return {
          findOne: jest.fn().mockResolvedValue(conversation),
          save: saveConversation,
        };
      if (entity === InboxConversationEventEntity) return { save: saveEvent };
      if (entity === InboxDomainOutboxEntity) return { save: saveOutbox };
      throw new Error('Unexpected repository');
    }),
  };
  const transferPipeline = jest.fn(() => transferResult);
  const dataSource = {
    getRepository: jest.fn((entity) => {
      if (entity === CrmOpportunityEntity)
        return {
          findOneBy: jest.fn().mockResolvedValue({
            id: 'opportunity',
            rowVersion: 5,
          }),
        };
      throw new Error('Unexpected repository');
    }),
    transaction: jest.fn(
      (callback: (value: typeof manager) => Promise<unknown>) =>
        callback(manager),
    ),
  };
  const service = new ConversationOwnershipService(
    dataSource as never,
    undefined,
    { transferPipeline } as never,
  );
  jest.spyOn(service, 'transition').mockResolvedValue(conversation);
  return {
    service,
    transferPipeline,
    saveConversation,
    saveEvent,
    saveOutbox,
  };
}

describe('ConversationOwnershipService coordinated handoff transfer', () => {
  const ctx = { tenantId: 'tenant', workspaceId: 'workspace' };
  const transfer = {
    pipelineId: 'pipeline-human',
    stageId: 'stage-human',
    idempotencyKey: 'handoff:action:transfer',
    agentId: 'agent',
  };

  it('keeps handoff safe and records a failed commercial transfer', async () => {
    const failure = Object.assign(new Error('blocked'), {
      response: { reasonCode: 'handoff_target_not_human' },
    });
    const h = harness(Promise.reject(failure));

    const result = await h.service.requestHandoff(
      ctx,
      'conversation',
      'qualified',
      transfer,
    );

    expect(result).toMatchObject({
      ownershipState: 'handoff_requested',
      aiEnabled: false,
      metadata: {
        handoffTransfer: {
          status: 'failed',
          errorCode: 'handoff_target_not_human',
        },
      },
    });
    expect(h.saveEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'handoff_transfer_failed' }),
    );
    expect(h.saveOutbox).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: 'leadflow.inbox.conversation.handoff.transfer.failed',
      }),
    );
  });

  it('transfers the same opportunity after handoff and records completion', async () => {
    const h = harness(
      Promise.resolve({ opportunity: { id: 'opportunity' }, event: {} }),
    );

    const result = await h.service.requestHandoff(
      ctx,
      'conversation',
      'qualified',
      transfer,
    );

    expect(h.transferPipeline).toHaveBeenCalledWith(
      ctx,
      'opportunity',
      'pipeline-human',
      'stage-human',
      expect.objectContaining({
        expectedVersion: 5,
        reason: 'handoff_pipeline_transfer',
        transferMode: 'handoff',
        actor: { type: 'ai', agentId: 'agent' },
      }),
    );
    expect(result).toMatchObject({
      ownershipState: 'handoff_requested',
      aiEnabled: false,
      metadata: {
        handoffTransfer: { status: 'completed' },
      },
    });
  });
});

describe('ConversationOwnershipService manual AI activation', () => {
  function activationHarness(
    conversationOverrides: Partial<InboxConversationEntity> = {},
  ) {
    const conversation = {
      id: 'conversation-ai',
      tenantId: 'tenant',
      workspaceId: 'workspace',
      agencyClientId: null,
      companyContextId: null,
      scopeKind: 'agency',
      channelId: 'instagram-channel',
      opportunityId: null,
      status: 'open',
      ownershipState: 'paused',
      ownershipVersion: 1,
      ownershipReason: null,
      ownershipChangedAt: new Date(),
      assignedUserId: 'user',
      assignedAgentId: null,
      aiEnabled: false,
      qualificationStatus: 'disqualified',
      qualificationReason: 'no_matching_rule',
      metadata: {},
      ...conversationOverrides,
    } as unknown as InboxConversationEntity;
    const repositories = new Map<
      unknown,
      { findOne?: jest.Mock; create?: jest.Mock; save: jest.Mock }
    >([
      [
        InboxConversationEntity,
        {
          findOne: jest.fn().mockResolvedValue(conversation),
          save: jest.fn((value) => Promise.resolve(value)),
        },
      ],
      [
        InboxConversationEventEntity,
        // `create` as well as `save`: the qualification transition recorder
        // builds the entity before saving it, the way the rest of this domain
        // writes conversation events.
        { create: jest.fn((value: unknown) => value), save: jest.fn() },
      ],
      [InboxDomainOutboxEntity, { save: jest.fn() }],
    ]);
    const queryBuilder = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue(undefined),
    };
    const manager = {
      getRepository: jest.fn((entity) => repositories.get(entity)),
      createQueryBuilder: jest.fn(() => queryBuilder),
    };
    const dataSource = {
      transaction: jest.fn((callback: (value: typeof manager) => unknown) =>
        callback(manager),
      ),
    };
    const events = repositories.get(InboxConversationEventEntity) as {
      create: jest.Mock;
      save: jest.Mock;
    };
    return {
      conversation,
      events,
      saveConversation: repositories.get(InboxConversationEntity)?.save,
      service: new ConversationOwnershipService(dataSource as never),
    };
  }

  it.each([
    ['existing-owner', 'human_active'],
    [null, 'paused'],
  ])(
    'reopens a closed conversation for assignee %s as %s',
    async (assignedUserId, ownershipState) => {
      const harness = activationHarness({
        status: 'closed',
        ownershipState: 'closed',
        assignedUserId,
        assignedAgentId: 'previous-agent',
        closedAt: new Date(),
      });
      const ctx = {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        userId: 'operator',
      };
      await expect(
        harness.service.transition(ctx, 'conversation-ai', 'reopen'),
      ).resolves.toMatchObject({
        status: 'open',
        ownershipState,
        assignedUserId,
        assignedAgentId: null,
        closedAt: null,
        aiEnabled: false,
      });
      await harness.service.transition(ctx, 'conversation-ai', 'reopen');
      expect(harness.saveConversation).toHaveBeenCalledTimes(1);
      expect(harness.events.save).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: 'ownership_reopen',
        }),
      );
    },
  );

  it('does not overwrite a concurrent human takeover with a failure handoff', async () => {
    const harness = activationHarness({
      ownershipState: 'human_active',
      aiEnabled: false,
      assignedUserId: 'human-owner',
    });

    await expect(
      harness.service.requestHandoffIfAiOwner(
        { tenantId: 'tenant', workspaceId: 'workspace' },
        'conversation-ai',
        'agent_decision_failed:decision_evidence_invalid',
      ),
    ).resolves.toMatchObject({
      ownershipState: 'human_active',
      aiEnabled: false,
      assignedUserId: 'human-owner',
    });
    expect(harness.saveConversation).not.toHaveBeenCalled();
    expect(harness.events.save).not.toHaveBeenCalled();
  });

  it('does not hand off a conversation that moved on since the turn began (F8A)', async () => {
    const harness = activationHarness({
      ownershipState: 'ai_active',
      aiEnabled: true,
      ownershipVersion: 4,
    });

    await harness.service.requestHandoffIfAiOwner(
      { tenantId: 'tenant', workspaceId: 'workspace' },
      'conversation-ai',
      'agent_decision_failed:decision_provider_failed',
      2,
    );

    expect(harness.saveConversation).not.toHaveBeenCalled();
  });

  it('ends the first-contact screening when a person takes part (F8A)', async () => {
    const harness = activationHarness({
      metadata: {
        inboundFilter: {
          screeningAt: '2026-12-15T10:00:00.000Z',
          unclearAt: '2026-12-15T10:01:00.000Z',
        },
      },
    });

    const result = await harness.service.transition(
      { tenantId: 'tenant', workspaceId: 'workspace', userId: 'user' },
      'conversation-ai',
      'return_ai',
    );

    expect(result.metadata).not.toHaveProperty('inboundFilter');
  });

  it('treats an explicit human activation as qualification for a legacy conversation', async () => {
    const harness = activationHarness();

    await expect(
      harness.service.transition(
        { tenantId: 'tenant', workspaceId: 'workspace', userId: 'user' },
        'conversation-ai',
        'return_ai',
      ),
    ).resolves.toMatchObject({
      ownershipState: 'ai_active',
      aiEnabled: true,
      qualificationStatus: 'qualified',
      qualificationReason: 'manual_ai_activation',
    });
  });

  it('records the operator behind a manual activation in the history', async () => {
    const harness = activationHarness();

    await harness.service.transition(
      { tenantId: 'tenant', workspaceId: 'workspace', userId: 'user' },
      'conversation-ai',
      'return_ai',
    );

    // The operator is knowable here, so the history says who it was rather
    // than falling back to `system`.
    const [event] = harness.events.create.mock.calls[0] as [
      {
        eventType: string;
        actorType: string;
        actorUserId: string | null;
        payload: Record<string, unknown>;
      },
    ];
    expect(event).toMatchObject({
      eventType: 'qualification_status_changed',
      actorType: 'user',
      actorUserId: 'user',
    });
    expect(event.payload).toMatchObject({
      previousStatus: 'disqualified',
      newStatus: 'qualified',
      reason: 'manual_ai_activation',
    });
  });

  it('keeps an explicit communication opt-out ineligible for AI', async () => {
    const harness = activationHarness({
      metadata: {
        leadflowOutboundOptOut: {
          status: 'opted_out',
          recordedAt: '2026-08-16T12:00:00.000Z',
          source: 'inbound_keyword',
          sourceMessageId: 'message-opt-out',
        },
      },
    });

    await expect(
      harness.service.transition(
        { tenantId: 'tenant', workspaceId: 'workspace', userId: 'user' },
        'conversation-ai',
        'return_ai',
      ),
    ).rejects.toThrow('not eligible for automatic replies');
  });
});

describe('ConversationOwnershipService "not spam" (§8B.3)', () => {
  const ctx = { tenantId: 'tenant', workspaceId: 'workspace', userId: 'user' };

  function filtered(inboundAgeHours: number, wouldActivate = true) {
    const conversation = {
      ...handoffConversation(),
      channelId: 'channel',
      source: 'whatsapp',
      status: 'new',
      ownershipState: 'paused',
      qualificationStatus: 'non_lead',
      qualificationReason: 'inbound_marketing',
      metadata: { inboundFilter: { flaggedAt: 'x', kind: 'marketing' } },
    } as unknown as InboxConversationEntity;
    const batches = jest.fn((value: unknown) => Promise.resolve(value));
    const manager = {
      getRepository: jest.fn((entity) => {
        if (entity === InboxConversationEntity)
          return {
            findOne: jest.fn().mockResolvedValue(conversation),
            save: jest.fn((value: unknown) => Promise.resolve(value)),
          };
        if (entity === InboxChannelEntity)
          return {
            findOneBy: jest.fn().mockResolvedValue({
              id: 'channel',
              defaultAgentId: 'agent',
              settings: {},
            }),
          };
        if (entity === InboxMessageEntity)
          return {
            findOne: jest.fn().mockResolvedValue({
              content: 'quero saber',
              occurredAt: new Date(Date.now() - inboundAgeHours * 3_600_000),
            }),
          };
        if (entity === InboxProcessingBatchEntity)
          return {
            findOne: jest.fn().mockResolvedValue(null),
            create: (value: unknown) => value,
            save: batches,
          };
        return {
          create: (value: unknown) => value,
          save: jest.fn((value: unknown) => Promise.resolve(value)),
        };
      }),
    };
    const evaluate = jest
      .fn()
      .mockResolvedValue({ wouldActivate, resolved: { agentId: null } });
    const service = new ConversationOwnershipService(
      {
        transaction: jest.fn(
          (callback: (value: typeof manager) => Promise<unknown>) =>
            callback(manager),
        ),
      } as never,
      undefined,
      undefined,
      undefined,
      { evaluate } as never,
    );
    return { service, conversation, batches, evaluate };
  }

  it('trusts the sender and hands the conversation back to the agent', async () => {
    const { service, batches } = filtered(1);
    const result = await service.confirmNotSpam(ctx, 'conversation');
    expect(result).toMatchObject({
      qualificationStatus: 'qualified',
      qualificationReason: 'not_spam_confirmed',
      ownershipState: 'ai_active',
      aiEnabled: true,
      assignedAgentId: 'agent',
      metadata: { inboundFilter: { trustedByUserId: 'user' } },
    });
    expect(result.metadata.inboundFilter).not.toHaveProperty('flaggedAt');
    expect(batches).toHaveBeenCalledTimes(1);
  });

  it('waits for the next message once the reply window closed', async () => {
    const { service, batches } = filtered(25);
    const result = await service.confirmNotSpam(ctx, 'conversation');
    expect(result.ownershipState).toBe('ai_active');
    expect(batches).not.toHaveBeenCalled();
  });

  it('stays with people when the channel rules would not activate it', async () => {
    const { service, batches } = filtered(1, false);
    const result = await service.confirmNotSpam(ctx, 'conversation');
    expect(result).toMatchObject({
      qualificationStatus: 'qualified',
      ownershipState: 'paused',
    });
    expect(batches).not.toHaveBeenCalled();
  });

  it('does nothing to a conversation that was not flagged', async () => {
    const { service, conversation, evaluate } = filtered(1);
    conversation.qualificationStatus = 'qualified';
    await service.confirmNotSpam(ctx, 'conversation');
    expect(evaluate).not.toHaveBeenCalled();
    expect(conversation.ownershipState).toBe('paused');
  });
});

describe('ConversationOwnershipService routed handoff (reception routes)', () => {
  const ROUTED = '3f0f0d3e-6f4e-4c3a-8f0a-1b2c3d4e5f60';
  const CONFIGURED = '5a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
  const routing = {
    routeId: 'complaints',
    source: 'model' as const,
    targetType: 'user' as const,
    userId: ROUTED,
  };

  function routedHarness(activeUserIds: string[]) {
    const conversation = {
      id: 'conversation-routed',
      tenantId: 'tenant',
      workspaceId: 'workspace',
      agencyClientId: null,
      companyContextId: null,
      scopeKind: 'agency',
      channelId: null,
      opportunityId: null,
      status: 'open',
      ownershipState: 'ai_active',
      ownershipVersion: 3,
      ownershipReason: null,
      ownershipChangedAt: new Date(),
      assignedUserId: null,
      assignedAgentId: 'agent',
      aiEnabled: true,
      qualificationStatus: 'qualified',
      metadata: {},
    } as unknown as InboxConversationEntity;
    const events = { save: jest.fn() };
    const workspaceUsers = {
      findOne: jest.fn(({ where }: { where: { userId: string } }) =>
        activeUserIds.includes(where.userId)
          ? Promise.resolve({ userId: where.userId, name: 'Marina' })
          : Promise.resolve(null),
      ),
      find: jest.fn(
        ({ where }: { where: Array<{ userId: string }> | unknown }) =>
          Promise.resolve(
            (Array.isArray(where) ? where : [])
              .filter((item) => activeUserIds.includes(item.userId))
              .map((item) => ({ userId: item.userId })),
          ),
      ),
    };
    const repositories = new Map<unknown, unknown>([
      [
        InboxConversationEntity,
        {
          findOne: jest.fn().mockResolvedValue(conversation),
          save: jest.fn((value) => Promise.resolve(value)),
        },
      ],
      [
        InboxConversationEventEntity,
        { create: jest.fn((v) => v), save: events.save },
      ],
      [InboxDomainOutboxEntity, { save: jest.fn() }],
      [AgencyWorkspaceUserEntity, workspaceUsers],
      [
        AgencyUserProfileEntity,
        { findOne: jest.fn().mockResolvedValue({ avatarUrl: null }) },
      ],
      [
        LeadFlowAgentEntity,
        {
          findOneBy: jest.fn().mockResolvedValue({
            handoffPolicy: { targetUserIds: [CONFIGURED] },
          }),
        },
      ],
    ]);
    const queryBuilder = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue(undefined),
    };
    const manager = {
      getRepository: jest.fn((entity) => repositories.get(entity)),
      createQueryBuilder: jest.fn(() => queryBuilder),
    };
    const dataSource = {
      transaction: jest.fn((callback: (value: typeof manager) => unknown) =>
        callback(manager),
      ),
    };
    const publisher = { publishHandoffRequested: jest.fn() };
    const whatsApp = { notifyHandoff: jest.fn() };
    return {
      conversation,
      events,
      publisher,
      service: new ConversationOwnershipService(
        dataSource as never,
        publisher as never,
        undefined,
        whatsApp as never,
      ),
    };
  }

  const ctx = { tenantId: 'tenant', workspaceId: 'workspace' };

  it('assigns the conversation to the routed person and notifies only them', async () => {
    const h = routedHarness([ROUTED, CONFIGURED]);

    const result = await h.service.requestHandoff(
      ctx,
      'conversation-routed',
      'complaint',
      undefined,
      routing,
    );

    expect(result).toMatchObject({
      ownershipState: 'handoff_requested',
      aiEnabled: false,
      assignedUserId: ROUTED,
      metadata: { assignedUserSnapshot: { userId: ROUTED, name: 'Marina' } },
    });
    expect(h.publisher.publishHandoffRequested).toHaveBeenCalledWith(
      expect.objectContaining({ recipientUserIds: [ROUTED] }),
    );
    expect(h.events.save).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'handoff_routed',
        payload: expect.objectContaining({
          routeId: 'complaints',
          source: 'model',
          userId: ROUTED,
        }),
      }),
    );
  });

  it('falls back to the usual handoff when the routed person left the team', async () => {
    const h = routedHarness([CONFIGURED]);

    const result = await h.service.requestHandoff(
      ctx,
      'conversation-routed',
      'complaint',
      undefined,
      routing,
    );

    expect(result).toMatchObject({
      ownershipState: 'handoff_requested',
      assignedUserId: null,
    });
    expect(h.publisher.publishHandoffRequested).toHaveBeenCalledWith(
      expect.objectContaining({ recipientUserIds: [CONFIGURED] }),
    );
    expect(h.events.save).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'handoff_route_fallback',
        payload: expect.objectContaining({
          reason: 'target_user_unavailable',
          userId: null,
        }),
      }),
    );
  });

  it('keeps the usual handoff when there is no routing', async () => {
    const h = routedHarness([ROUTED, CONFIGURED]);

    const result = await h.service.requestHandoff(
      ctx,
      'conversation-routed',
      'complaint',
    );

    expect(result.assignedUserId).toBeNull();
    expect(h.publisher.publishHandoffRequested).toHaveBeenCalledWith(
      expect.objectContaining({ recipientUserIds: [CONFIGURED] }),
    );
    expect(h.events.save).not.toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'handoff_routed' }),
    );
  });
});

describe('ConversationOwnershipService routed handoff to a pipeline', () => {
  const ctx = { tenantId: 'tenant', workspaceId: 'workspace' };
  const OWNER = 'user-owner';
  const PAULO = 'user-paulo';
  const routing = {
    routeId: 'sales',
    source: 'model' as const,
    targetType: 'pipeline' as const,
    userId: null,
    pipelineId: 'pipe-b',
    stageId: null,
    idempotencyKey: 'handoff:action:route-pipeline',
    agentId: 'agent',
  };

  type Setup = {
    opportunity?: Record<string, unknown> | null;
    pipeline?: Record<string, unknown> | null;
    stages?: Array<Record<string, unknown>>;
    activeUserIds?: string[];
    transferError?: Error;
    distributeError?: Error;
  };

  function harness(setup: Setup = {}) {
    const conversation = {
      id: 'conversation',
      tenantId: 'tenant',
      workspaceId: 'workspace',
      opportunityId: 'opp',
    } as InboxConversationEntity;
    const opportunity =
      setup.opportunity === null
        ? null
        : {
            id: 'opp',
            tenantId: 'tenant',
            workspaceId: 'workspace',
            status: 'open',
            pipelineId: 'pipe-a',
            businessMode: 'general',
            companyContextId: null,
            agencyClientId: null,
            rowVersion: 5,
            assignedUserId: null,
            ...(setup.opportunity ?? {}),
          };
    const pipeline =
      setup.pipeline === null
        ? null
        : {
            id: 'pipe-b',
            tenantId: 'tenant',
            workspaceId: 'workspace',
            status: 'active',
            businessMode: 'general',
            companyContextId: null,
            agencyClientId: null,
            allowedUserIds: [OWNER, PAULO],
            ownerUserId: null,
            ...(setup.pipeline ?? {}),
          };
    const stages = setup.stages ?? [
      {
        id: 'stage-ai',
        type: 'open',
        operationMode: 'ai_managed',
        sortOrder: 1,
      },
      {
        id: 'stage-human',
        type: 'open',
        operationMode: 'human_managed',
        sortOrder: 2,
      },
      {
        id: 'stage-won',
        type: 'won',
        isWonStage: true,
        operationMode: 'human_managed',
        sortOrder: 3,
      },
    ];
    const active = setup.activeUserIds ?? [OWNER, PAULO];
    const findPipeline = jest.fn(
      (where: { id: string; tenantId: string; workspaceId: string }) =>
        Promise.resolve(
          pipeline &&
            where.id === pipeline.id &&
            where.tenantId === pipeline.tenantId &&
            where.workspaceId === pipeline.workspaceId
            ? pipeline
            : null,
        ),
    );
    const dataSource = {
      transaction: jest.fn(),
      getRepository: jest.fn((entity) => {
        if (entity === InboxConversationEntity)
          return { findOneBy: jest.fn().mockResolvedValue(conversation) };
        if (entity === CrmOpportunityEntity)
          return {
            findOneBy: jest.fn().mockResolvedValue(opportunity),
            findOne: jest.fn().mockResolvedValue(opportunity),
          };
        if (entity === CrmPipelineEntity) return { findOneBy: findPipeline };
        if (entity === CrmStageEntity)
          return { find: jest.fn().mockResolvedValue(stages) };
        if (entity === AgencyWorkspaceUserEntity)
          return {
            find: jest.fn(
              ({ where }: { where: { userId: { value: string[] } } }) =>
                Promise.resolve(
                  where.userId.value
                    .filter((id) => active.includes(id))
                    .map((userId) => ({ userId })),
                ),
            ),
          };
        throw new Error('Unexpected repository');
      }),
    };
    const transferPipeline = jest.fn(() =>
      setup.transferError
        ? Promise.reject(setup.transferError)
        : Promise.resolve({
            opportunity: {
              ...(opportunity ?? {}),
              pipelineId: 'pipe-b',
              rowVersion: 6,
            },
            event: {},
          }),
    );
    const distributeOpportunityOwner = jest.fn(() =>
      setup.distributeError
        ? Promise.reject(setup.distributeError)
        : Promise.resolve({
            opportunity: {},
            assignedUserId: PAULO,
            reasonCode: 'least_volume',
          }),
    );
    const service = new ConversationOwnershipService(
      dataSource as never,
      undefined,
      { transferPipeline, distributeOpportunityOwner } as never,
    );
    const transition = jest
      .spyOn(service, 'transition')
      .mockResolvedValue(conversation);
    return {
      service,
      dataSource,
      transferPipeline,
      distributeOpportunityOwner,
      transition,
      findPipeline,
    };
  }

  const routedWith = (h: ReturnType<typeof harness>) =>
    h.transition.mock.calls[0][6] as unknown as Record<string, unknown>;

  it('moves the deal to the pipeline, distributes it and hands the contact to the new owner', async () => {
    const h = harness();

    await h.service.requestHandoff(
      ctx,
      'conversation',
      'sales',
      {
        pipelineId: 'legacy-pipe',
        stageId: 'legacy-stage',
        idempotencyKey: 'handoff:action:pipeline-transfer',
      },
      routing,
    );

    expect(h.transferPipeline).toHaveBeenCalledTimes(1);
    expect(h.transferPipeline).toHaveBeenCalledWith(
      ctx,
      'opp',
      'pipe-b',
      // The first stage a person works in: the AI-only stage is skipped.
      'stage-human',
      expect.objectContaining({
        transferMode: 'handoff',
        expectedVersion: 5,
        actor: { type: 'ai', agentId: 'agent' },
        idempotencyKey: 'handoff:action:route-pipeline:pipeline-transfer',
      }),
    );
    expect(h.distributeOpportunityOwner).toHaveBeenCalledWith(
      ctx,
      'opp',
      { strategy: 'least_volume' },
      expect.objectContaining({
        expectedVersion: 6,
        idempotencyKey: 'handoff:action:route-pipeline:owner',
      }),
    );
    expect(routedWith(h)).toMatchObject({
      targetType: 'pipeline',
      userId: PAULO,
      stageId: 'stage-human',
      fallbackReason: null,
      detail: { opportunityId: 'opp', owner: 'distributed' },
    });
    // The inherited transfer would move the same deal twice: it is replaced.
    expect(h.dataSource.transaction).not.toHaveBeenCalled();
  });

  it('keeps an owner who already takes part in the pipeline', async () => {
    const h = harness({ opportunity: { assignedUserId: OWNER } });

    await h.service.requestHandoff(
      ctx,
      'conversation',
      'sales',
      undefined,
      routing,
    );

    expect(h.transferPipeline).toHaveBeenCalledTimes(1);
    expect(h.distributeOpportunityOwner).not.toHaveBeenCalled();
    expect(routedWith(h)).toMatchObject({
      userId: OWNER,
      detail: { owner: 'kept' },
    });
  });

  it('does not move a deal whose owner is outside the pipeline', async () => {
    const h = harness({ opportunity: { assignedUserId: 'someone-else' } });

    await h.service.requestHandoff(
      ctx,
      'conversation',
      'sales',
      undefined,
      routing,
    );

    expect(h.transferPipeline).not.toHaveBeenCalled();
    expect(routedWith(h)).toMatchObject({
      userId: null,
      fallbackReason: 'owner_outside_pipeline',
    });
  });

  it('uses the configured entry stage only when a person can work in it', async () => {
    const ok = harness();
    await ok.service.requestHandoff(ctx, 'conversation', 'sales', undefined, {
      ...routing,
      stageId: 'stage-human',
    });
    expect(ok.transferPipeline).toHaveBeenCalledWith(
      ctx,
      'opp',
      'pipe-b',
      'stage-human',
      expect.anything(),
    );

    for (const stageId of ['stage-ai', 'stage-won', 'stage-from-elsewhere']) {
      const bad = harness();
      await bad.service.requestHandoff(
        ctx,
        'conversation',
        'sales',
        undefined,
        {
          ...routing,
          stageId,
        },
      );
      expect(bad.transferPipeline).not.toHaveBeenCalled();
      expect(routedWith(bad)).toMatchObject({
        fallbackReason: 'target_stage_unavailable',
      });
    }
  });

  it.each([
    [
      'the pipeline has nobody active to receive',
      { activeUserIds: [] },
      'pipeline_no_eligible_users',
    ],
    [
      'the pipeline is inactive',
      { pipeline: { status: 'archived' } },
      'target_pipeline_unavailable',
    ],
    [
      'the pipeline has another business mode',
      { pipeline: { businessMode: 'restaurant' } },
      'business_mode_mismatch',
    ],
    [
      'the pipeline belongs to another company',
      { pipeline: { companyContextId: 'company-x' } },
      'pipeline_scope_mismatch',
    ],
    ['the pipeline is gone', { pipeline: null }, 'target_pipeline_unavailable'],
    [
      'the conversation has no deal',
      { opportunity: null },
      'handoff_opportunity_missing',
    ],
    [
      'the deal is closed',
      { opportunity: { status: 'won' } },
      'opportunity_not_open',
    ],
  ] as Array<[string, Setup, string]>)(
    'falls back to the usual handoff, without moving the deal, when %s',
    async (_label, setup, reason) => {
      const h = harness(setup);

      await h.service.requestHandoff(
        ctx,
        'conversation',
        'sales',
        undefined,
        routing,
      );

      expect(h.transferPipeline).not.toHaveBeenCalled();
      expect(h.distributeOpportunityOwner).not.toHaveBeenCalled();
      expect(h.transition).toHaveBeenCalledTimes(1);
      expect(routedWith(h)).toMatchObject({
        userId: null,
        fallbackReason: reason,
      });
    },
  );

  it('never reads a pipeline of another tenant', async () => {
    const h = harness({ pipeline: { tenantId: 'other-tenant' } });

    await h.service.requestHandoff(
      ctx,
      'conversation',
      'sales',
      undefined,
      routing,
    );

    expect(h.findPipeline).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'tenant', workspaceId: 'workspace' }),
    );
    expect(h.transferPipeline).not.toHaveBeenCalled();
    expect(routedWith(h).fallbackReason).toBe('target_pipeline_unavailable');
  });

  it('still hands off when the CRM refuses the transfer', async () => {
    const h = harness({
      transferError: Object.assign(new Error('blocked'), {
        response: { reasonCode: 'business_mode_mismatch' },
      }),
    });

    await h.service.requestHandoff(
      ctx,
      'conversation',
      'sales',
      undefined,
      routing,
    );

    expect(h.transition).toHaveBeenCalledTimes(1);
    expect(h.distributeOpportunityOwner).not.toHaveBeenCalled();
    expect(routedWith(h)).toMatchObject({ userId: null });
    expect(routedWith(h).fallbackReason).toBeTruthy();
  });

  it('keeps the deal in the pipeline when nobody could be distributed', async () => {
    const h = harness({ distributeError: new Error('no_eligible_assignee') });

    await h.service.requestHandoff(
      ctx,
      'conversation',
      'sales',
      undefined,
      routing,
    );

    expect(h.transferPipeline).toHaveBeenCalledTimes(1);
    expect(routedWith(h)).toMatchObject({
      userId: null,
      fallbackReason: 'owner_not_distributed',
      detail: { owner: 'none' },
    });
  });
});

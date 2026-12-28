import { LeadFlowClientSettingsEntity } from '../../leadflow-settings/entities/leadflow-client-settings.entity';
import {
  governedBusinessContextWriteAllowed,
  InboxGovernedActionWorker,
} from './inbox-governed-action.worker';
import { AgencyWorkspaceUserEntity } from '../../agency/entities/agency-settings.entities';
import { ScheduledItemEntity } from '../../appointments/entities/scheduled-item.entity';
import { CrmOpportunityEntity } from '../../crm/entities/crm-opportunity.entity';
import { CrmStageTransitionPolicyEntity } from '../../crm/entities/crm-stage-transition-policy.entity';
import { InboxAgentDecisionEntity } from '../entities/inbox-agent-decision.entity';
import { InboxConversationEntity } from '../entities/inbox-conversation.entity';
import { InboxConversationEventEntity } from '../entities/inbox-conversation-event.entity';
import { InboxDomainOutboxEntity } from '../entities/inbox-domain-outbox.entity';
import { InboxMessageEntity } from '../entities/inbox-message.entity';
import { LeadFlowAgentEntity } from '../../leadflow-agents/entities/leadflow-agent.entity';
import { Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { ContactEntity } from '../../contacts/entities/contact.entity';
import { ContactMethodEntity } from '../../contacts/entities/contact-method.entity';
import { ContactListEntity } from '../../contacts/entities/contact-list.entity';
import { ContactListMemberEntity } from '../../contacts/entities/contact-list-member.entity';
import { InboxChannelEntity } from '../entities/inbox-channel.entity';
import { InboxChannelContactIdentityEntity } from '../entities/inbox-channel-contact-identity.entity';
import { InboxGovernedActionEntity } from '../entities/inbox-governed-action.entity';
import { InboxAutonomyControlEntity } from '../entities/inbox-autonomy-control.entity';

describe('InboxGovernedActionWorker kill switches', () => {
  it('blocks a claimed action when the effect switch is disabled before execution', async () => {
    const action = {
      id: 'action',
      tenantId: 'tenant',
      workspaceId: 'workspace',
      conversationId: 'conversation',
      decisionId: 'decision',
      ownershipVersion: 1,
      policyVersion: 'inbox-autonomy-policy-v1',
      actionType: 'reply',
      actionKey: 'reply',
      policyOutcome: 'allowed',
      status: 'planned',
      applicationResult: {},
      appliedAt: null,
      failedAt: null,
      errorCode: null,
    };
    const save = jest.fn((value: unknown) => Promise.resolve(value));
    const update = jest.fn();
    const repository = {
      findOneBy: jest.fn().mockResolvedValue(action),
      save,
      update,
    };
    const manager = {
      query: jest.fn().mockResolvedValue([{ id: action.id }]),
      getRepository: jest.fn().mockReturnValue(repository),
    };
    const dataSource = {
      transaction: jest.fn(
        (callback: (value: typeof manager) => Promise<unknown>) =>
          callback(manager),
      ),
      getRepository: jest.fn().mockReturnValue(repository),
      query: jest
        .fn()
        .mockResolvedValue([{ open_count: 0, exception_count: 1 }]),
    };
    const outbound = { sendAgentText: jest.fn() };
    const worker = new InboxGovernedActionWorker(
      dataSource as never,
      {
        autoReplyEnabled: false,
        autoCrmEnabled: false,
        autoHandoffEnabled: false,
      } as never,
      outbound as never,
      { sendAgentText: jest.fn() } as never,
      { sendAgentText: jest.fn() } as never,
      { transition: jest.fn() } as never,
    );

    await worker.processOnce('test-worker');

    expect(outbound.sendAgentText).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'blocked',
        errorCode: 'effect_kill_switch',
      }),
    );
  });

  it('claims reply and CRM effects before the ownership-changing handoff', async () => {
    const query = jest.fn().mockResolvedValue([]);
    const worker = new InboxGovernedActionWorker(
      {
        transaction: (
          callback: (manager: { query: typeof query }) => unknown,
        ) => Promise.resolve(callback({ query })),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await expect(worker.processOnce('worker-test')).resolves.toBeNull();
    expect(query).toHaveBeenCalledWith(
      expect.stringMatching(
        /WHEN 'ensure_contact' THEN 0[\s\S]*WHEN 'ensure_opportunity' THEN 1[\s\S]*WHEN 'schedule_appointment' THEN 2[\s\S]*WHEN 'reply' THEN 3[\s\S]*WHEN 'set_stage' THEN 4[\s\S]*WHEN 'handoff' THEN 6[\s\S]*ELSE 5/,
      ),
    );
  });

  it('revalidates and applies a pinned AI stage proposal through CRM command authority', async () => {
    const action = {
      id: 'action-stage',
      tenantId: 'tenant',
      workspaceId: 'workspace',
      conversationId: 'conversation',
      decisionId: 'decision',
      ownershipVersion: 4,
      policyVersion: 'inbox-autonomy-policy-v1',
      actionType: 'set_stage',
      actionKey: 'stage',
      auditRef: 'audit',
    };
    const conversation = {
      id: 'conversation',
      tenantId: 'tenant',
      workspaceId: 'workspace',
      opportunityId: 'opportunity',
      ownershipVersion: 4,
      ownershipState: 'ai_active',
      source: 'whatsapp',
    };
    const opportunity = {
      id: 'opportunity',
      tenantId: 'tenant',
      workspaceId: 'workspace',
      pipelineId: 'pipeline',
      stageId: 'stage-current',
      rowVersion: 7,
      inboxConversationId: 'conversation',
      metadata: {},
      businessContext: {},
    };
    const decision = {
      id: 'decision',
      agentId: 'agent',
      contextSnapshot: {
        latestInboundId: 'message-1',
        allowedEvidenceRefs: ['message:message-1'],
      },
      actionPlan: [
        {
          key: 'stage',
          type: 'set_stage',
          allowed: true,
          opportunityId: 'opportunity',
          fromStageId: 'stage-current',
          stageId: 'stage-qualified',
          transitionPolicyId: 'policy',
          transitionPolicyVersion: 3,
          reasonCode: 'ai_qualified',
          opportunityRowVersion: 7,
          evidenceRefs: ['message:message-1'],
          confidence: 0.91,
        },
      ],
    };
    const save = jest.fn((value: unknown) => Promise.resolve(value));
    const manager = {
      query: jest.fn().mockResolvedValue([]),
      getRepository: jest.fn((entity) => {
        if (entity === InboxConversationEntity)
          return { findOne: jest.fn().mockResolvedValue(conversation) };
        if (entity === InboxMessageEntity)
          return { findOne: jest.fn().mockResolvedValue({ id: 'message-1' }) };
        if (entity === CrmOpportunityEntity)
          return { findOne: jest.fn().mockResolvedValue(opportunity) };
        if (entity === CrmStageTransitionPolicyEntity)
          return {
            findOne: jest.fn().mockResolvedValue({
              id: 'policy',
              allowedActors: ['ai'],
              version: 3,
            }),
          };
        if (
          entity === InboxConversationEventEntity ||
          entity === InboxDomainOutboxEntity
        )
          return { save };
        throw new Error('Unexpected repository');
      }),
    };
    const moveStageWithinTransaction = jest.fn().mockResolvedValue({
      opportunity: {
        ...opportunity,
        stageId: 'stage-qualified',
        rowVersion: 8,
      },
    });
    const worker = new InboxGovernedActionWorker(
      {
        transaction: (callback: (value: typeof manager) => Promise<unknown>) =>
          callback(manager),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { moveStageWithinTransaction } as never,
    );
    // This focused test intentionally reaches the private transaction boundary.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const applyCrm = (
      worker as unknown as {
        applyCrm: (
          actionValue: typeof action,
          decisionValue: InboxAgentDecisionEntity,
          conversationValue: InboxConversationEntity,
        ) => Promise<Record<string, unknown>>;
      }
    ).applyCrm.bind(worker);

    await expect(
      // eslint-disable-next-line @typescript-eslint/no-unsafe-call
      applyCrm(
        action,
        decision as unknown as InboxAgentDecisionEntity,
        conversation as unknown as InboxConversationEntity,
      ),
    ).resolves.toEqual({ opportunityId: 'opportunity' });
    expect(moveStageWithinTransaction).toHaveBeenCalledWith(
      manager,
      { tenantId: 'tenant', workspaceId: 'workspace' },
      'opportunity',
      'stage-qualified',
      expect.objectContaining({
        actor: { type: 'ai', agentId: 'agent' },
        expectedVersion: 7,
        expectedTransitionPolicyId: 'policy',
        expectedTransitionPolicyVersion: 3,
        reason: 'ai_qualified',
        idempotencyKey: 'governed:action-stage:stage',
      }),
    );
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('preserves human CRM values while allowing idempotent or governed enrichment', () => {
    expect(
      governedBusinessContextWriteAllowed(
        { niche: 'human value' },
        'niche',
        'agent value',
      ),
    ).toBe(false);
    expect(
      governedBusinessContextWriteAllowed(
        { niche: 'human value' },
        'niche',
        'human value',
      ),
    ).toBe(true);
    expect(
      governedBusinessContextWriteAllowed(
        {
          niche: 'old agent value',
          fieldProvenance: { niche: { source: 'governed_agent' } },
        },
        'niche',
        'new agent value',
      ),
    ).toBe(true);
  });

  it('resolves an optional published human CRM target for handoff coordination', async () => {
    const agentRepository = {
      findOneBy: jest.fn().mockResolvedValue({
        id: 'agent',
        publishedVersionId: 'version',
        handoffPolicy: {
          transferOpportunityOnHandoff: true,
          targetPipelineId: 'pipeline-human',
          targetStageId: 'stage-human',
        },
      }),
    };
    const worker = new InboxGovernedActionWorker(
      {
        getRepository: jest.fn((entity) => {
          expect(entity).toBe(LeadFlowAgentEntity);
          return agentRepository;
        }),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    // This focused test intentionally reaches the private policy resolver.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const resolveTransfer = (
      worker as unknown as {
        resolveHandoffTransfer: (
          action: { id: string; tenantId: string; workspaceId: string },
          decision: { agentId: string | null },
        ) => Promise<unknown>;
      }
    ).resolveHandoffTransfer.bind(worker);

    await expect(
      // eslint-disable-next-line @typescript-eslint/no-unsafe-call
      resolveTransfer(
        { id: 'action', tenantId: 'tenant', workspaceId: 'workspace' },
        { agentId: 'agent' },
      ),
    ).resolves.toEqual({
      pipelineId: 'pipeline-human',
      stageId: 'stage-human',
      idempotencyKey: 'handoff:action:pipeline-transfer',
      agentId: 'agent',
    });
  });
});

describe('InboxGovernedActionWorker handoff routing (reception routes)', () => {
  const MARINA = '3f0f0d3e-6f4e-4c3a-8f0a-1b2c3d4e5f60';
  const PAULO = '5a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
  const route = (id: string, targetId: string) => ({
    id,
    description: 'falar sobre um assunto',
    targetType: 'user',
    targetId,
  });

  function routing(
    agent: Record<string, unknown> | null,
    handoffRouteId: unknown,
  ) {
    const findOneBy = jest.fn().mockResolvedValue(agent);
    const worker = new InboxGovernedActionWorker(
      {
        getRepository: jest.fn((entity) => {
          expect(entity).toBe(LeadFlowAgentEntity);
          return { findOneBy };
        }),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const resolve = (
      worker as unknown as {
        resolveHandoffRouting: (
          action: unknown,
          decision: unknown,
        ) => Promise<unknown>;
      }
    ).resolveHandoffRouting.bind(worker);
    return {
      findOneBy,
      run: () =>
        resolve(
          { id: 'action-1', tenantId: 'tenant', workspaceId: 'workspace' },
          {
            agentId: 'agent',
            tenantId: 'tenant',
            workspaceId: 'workspace',
            proposal: { handoff_route_id: handoffRouteId },
          },
        ),
    };
  }

  const reception = (policy: Record<string, unknown>) => ({
    id: 'agent',
    type: 'reception',
    handoffPolicy: policy,
  });

  it('routes to the person of the route the model chose', async () => {
    const h = routing(
      reception({
        routes: [route('a', MARINA), route('b', PAULO)],
        defaultRouteId: 'a',
      }),
      'b',
    );
    await expect(h.run()).resolves.toEqual({
      routeId: 'b',
      source: 'model',
      targetType: 'user',
      userId: PAULO,
    });
    // Only this tenant's and workspace's active agent is read.
    expect(h.findOneBy).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'tenant', workspaceId: 'workspace' }),
    );
  });

  it.each([[null], ['inventada'], [undefined]])(
    'uses the default route when the model chose %p',
    async (chosen) => {
      const h = routing(
        reception({
          routes: [route('a', MARINA), route('b', PAULO)],
          defaultRouteId: 'b',
        }),
        chosen,
      );
      await expect(h.run()).resolves.toMatchObject({
        routeId: 'b',
        source: 'default',
        userId: PAULO,
      });
    },
  );

  it('routes to a pipeline by id, with the entry stage when it has one', async () => {
    const PIPELINE = '7c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
    const STAGE = '9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a';
    const h = routing(
      reception({
        routes: [
          route('a', MARINA),
          {
            ...route('p', PIPELINE),
            targetType: 'pipeline',
            stageId: STAGE,
          },
        ],
      }),
      'p',
    );
    await expect(h.run()).resolves.toEqual({
      routeId: 'p',
      source: 'model',
      targetType: 'pipeline',
      userId: null,
      pipelineId: PIPELINE,
      stageId: STAGE,
      idempotencyKey: 'handoff:action-1:route-pipeline',
      agentId: 'agent',
    });
  });

  it('keeps the usual handoff without a default route and no match', async () => {
    const h = routing(reception({ routes: [route('a', MARINA)] }), null);
    await expect(h.run()).resolves.toBeUndefined();
  });

  it('keeps the usual handoff for an agent without routes', async () => {
    await expect(
      routing(reception({ targetUserIds: [MARINA] }), 'a').run(),
    ).resolves.toBeUndefined();
  });

  it('does not route for an agent that is not the reception one', async () => {
    const h = routing(
      {
        ...reception({ routes: [route('a', MARINA)], defaultRouteId: 'a' }),
        type: 'sales',
      },
      'a',
    );
    await expect(h.run()).resolves.toBeUndefined();
  });

  it('does not route when the agent is gone or not active', async () => {
    await expect(routing(null, 'a').run()).resolves.toBeUndefined();
  });
});

describe('InboxGovernedActionWorker social canonical contacts', () => {
  function setup(options: {
    channelType: string;
    externalThreadId: string;
    metadata?: Record<string, unknown>;
    inboundMetadata?: Record<string, unknown>;
    contactId?: string;
    existingIdentityContactId?: string;
  }) {
    const action = {
      id: 'action-contact',
      tenantId: 'tenant',
      workspaceId: 'workspace',
      conversationId: 'conversation',
      policyVersion: 'inbox-autonomy-policy-v1',
    } as InboxGovernedActionEntity;
    const conversation = {
      id: 'conversation',
      tenantId: 'tenant',
      workspaceId: 'workspace',
      channelId: 'channel',
      source: options.channelType,
      externalThreadId: options.externalThreadId,
      title: options.externalThreadId,
      businessMode: 'general',
      metadata: options.metadata ?? {},
      contactId: options.contactId ?? null,
    } as InboxConversationEntity;
    const contacts = {
      save: jest.fn((value: Record<string, unknown>) =>
        Promise.resolve({ ...value, id: 'new-contact' }),
      ),
    };
    const methods = { save: jest.fn().mockResolvedValue({}) };
    const identities = {
      findOneBy: jest
        .fn()
        .mockResolvedValue(
          options.existingIdentityContactId
            ? { contactId: options.existingIdentityContactId }
            : null,
        ),
      save: jest.fn().mockResolvedValue({}),
    };
    const channels = {
      findOneBy: jest.fn().mockResolvedValue({
        id: 'channel',
        tenantId: 'tenant',
        workspaceId: 'workspace',
        type: options.channelType,
        metadata: {},
      }),
    };
    const messages = {
      findOne: jest.fn().mockResolvedValue({
        id: 'latest-inbound',
        metadata: options.inboundMetadata ?? {},
      }),
    };
    const memberInsert = {
      insert: jest.fn().mockReturnThis(),
      values: jest.fn().mockReturnThis(),
      orIgnore: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({}),
    };
    const repositories = new Map<unknown, unknown>([
      [ContactEntity, contacts],
      [ContactMethodEntity, methods],
      [InboxChannelContactIdentityEntity, identities],
      [InboxChannelEntity, channels],
      [InboxMessageEntity, messages],
      [
        InboxConversationEntity,
        {
          findOne: jest.fn().mockResolvedValue(conversation),
          save: jest.fn().mockResolvedValue(conversation),
        },
      ],
      [
        ContactListEntity,
        { findOneBy: jest.fn().mockResolvedValue({ id: 'list' }) },
      ],
      [ContactListMemberEntity, { createQueryBuilder: () => memberInsert }],
      [InboxConversationEventEntity, { save: jest.fn().mockResolvedValue({}) }],
      [InboxDomainOutboxEntity, { save: jest.fn().mockResolvedValue({}) }],
    ]);
    const manager = {
      query: jest.fn().mockResolvedValue([]),
      getRepository: (entity: unknown) => {
        if (!repositories.has(entity)) throw new Error('Unexpected repository');
        return repositories.get(entity);
      },
    };
    const worker = new InboxGovernedActionWorker(
      {
        transaction: (callback: (value: typeof manager) => Promise<unknown>) =>
          callback(manager),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const ensureContact = () =>
      (
        worker as unknown as {
          ensureContact: (
            action: InboxGovernedActionEntity,
            snapshot: InboxConversationEntity,
          ) => Promise<unknown>;
        }
      ).ensureContact(action, conversation);
    return {
      ensureContact,
      conversation,
      contacts,
      methods,
      identities,
      channels,
      messages,
      manager,
    };
  }

  it('creates an Instagram contact using the latest inbound name and username without phone matching', async () => {
    const test = setup({
      channelType: 'instagram',
      externalThreadId: 'instagram:account:17841400000000123',
      inboundMetadata: { senderName: 'Ana Silva', senderUsername: 'ana.silva' },
      metadata: {
        contactName: 'Nome antigo',
        contactEmail: 'ana@example.com',
        avatarUrl: 'https://cdn.example/avatar.jpg',
      },
    });

    await expect(test.ensureContact()).resolves.toEqual({
      contactId: 'new-contact',
      contactOutcome: 'created',
    });
    expect(test.contacts.save).toHaveBeenCalledWith(
      expect.objectContaining({
        displayName: 'Ana Silva',
        source: 'leadflow_instagram',
      }),
    );
    expect(test.methods.save).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'instagram',
        value: '@ana.silva',
        contactId: 'new-contact',
      }),
    );
    expect(test.identities.save).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: 'channel',
        identityType: 'instagram',
        externalIdentityHash: createHash('sha256')
          .update('instagram:17841400000000123')
          .digest('hex'),
      }),
    );
    expect(test.conversation.contactId).toBe('new-contact');
    expect(test.conversation.metadata.avatarUrl).toBe(
      'https://cdn.example/avatar.jpg',
    );
    expect(
      test.manager.query.mock.calls.some(([sql]) =>
        String(sql).includes('JOIN contact_methods'),
      ),
    ).toBe(false);
    expect(test.channels.findOneBy).toHaveBeenCalledWith({
      id: 'channel',
      tenantId: 'tenant',
      workspaceId: 'workspace',
    });
    expect(test.messages.findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          conversationId: 'conversation',
          direction: 'inbound',
        },
        order: { occurredAt: 'DESC', id: 'DESC' },
      }),
    );
  });

  it('creates a Messenger contact when name and email are available', async () => {
    const test = setup({
      channelType: 'facebook_messenger',
      externalThreadId: 'messenger:page:98765432101234567',
      metadata: {
        contactName: 'Maria Souza',
        contactEmail: 'maria@example.com',
      },
    });

    await expect(test.ensureContact()).resolves.toEqual({
      contactId: 'new-contact',
      contactOutcome: 'created',
    });
    expect(test.contacts.save).toHaveBeenCalledWith(
      expect.objectContaining({
        displayName: 'Maria Souza',
        source: 'leadflow_messenger',
      }),
    );
    expect(test.methods.save).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'facebook', value: '98765432101234567' }),
    );
    expect(test.identities.save).toHaveBeenCalledWith(
      expect.objectContaining({
        identityType: 'messenger',
        externalIdentityHash: createHash('sha256')
          .update('messenger:98765432101234567')
          .digest('hex'),
      }),
    );
    expect(
      test.manager.query.mock.calls.some(([sql]) =>
        String(sql).includes('JOIN contact_methods'),
      ),
    ).toBe(false);
  });

  it('does not create a WhatsApp contact without a real name', async () => {
    const test = setup({
      channelType: 'whatsapp',
      externalThreadId: '+5511999999999',
    });

    await expect(test.ensureContact()).rejects.toThrow(
      'contact_basic_data_missing',
    );
    expect(test.contacts.save).not.toHaveBeenCalled();
    expect(test.methods.save).not.toHaveBeenCalled();
  });

  it('does not create a social contact without phone or email', async () => {
    const test = setup({
      channelType: 'instagram',
      externalThreadId: 'instagram:17841400000000123',
      inboundMetadata: {
        senderName: 'Ana Silva',
        senderUsername: 'ana.silva',
      },
    });

    await expect(test.ensureContact()).rejects.toThrow(
      'contact_basic_data_missing',
    );
    expect(test.contacts.save).not.toHaveBeenCalled();
    expect(test.methods.save).not.toHaveBeenCalled();
  });

  it('does not accept an Instagram username as the contact name', async () => {
    const test = setup({
      channelType: 'instagram',
      externalThreadId: 'instagram:17841400000000123',
      inboundMetadata: { senderUsername: '@ana.silva' },
      metadata: { contactEmail: 'ana@example.com' },
    });
    await expect(test.ensureContact()).rejects.toThrow(
      'contact_basic_data_missing',
    );
    expect(test.contacts.save).not.toHaveBeenCalled();
    expect(test.methods.save).not.toHaveBeenCalled();
  });

  it('uses conversation profile metadata and the scoped Instagram ID when no inbound username exists', async () => {
    const test = setup({
      channelType: 'instagram',
      externalThreadId: 'instagram:17841400000000123',
      metadata: {
        contactName: 'Ana do perfil',
        contactPhone: '+5511999999999',
      },
    });
    await test.ensureContact();
    expect(test.contacts.save).toHaveBeenCalledWith(
      expect.objectContaining({ displayName: 'Ana do perfil' }),
    );
    expect(test.methods.save).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'instagram',
        value: '17841400000000123',
      }),
    );
  });

  it('reuses a channel-scoped social identity without creating another contact or method', async () => {
    const test = setup({
      channelType: 'instagram',
      externalThreadId: 'instagram:17841400000000123',
      existingIdentityContactId: 'existing-contact',
    });
    await expect(test.ensureContact()).resolves.toEqual({
      contactId: 'existing-contact',
      contactOutcome: 'reused',
    });
    expect(test.conversation.contactId).toBe('existing-contact');
    expect(test.contacts.save).not.toHaveBeenCalled();
    expect(test.methods.save).not.toHaveBeenCalled();
    expect(test.identities.findOneBy).toHaveBeenCalledWith({
      tenantId: 'tenant',
      workspaceId: 'workspace',
      channelId: 'channel',
      externalIdentityHash: createHash('sha256')
        .update('instagram:17841400000000123')
        .digest('hex'),
    });
  });

  it('reuses the contact already linked to the conversation without identity lookup or creation', async () => {
    const test = setup({
      channelType: 'instagram',
      externalThreadId: 'instagram:17841400000000123',
      contactId: 'linked-contact',
    });
    await expect(test.ensureContact()).resolves.toEqual({
      contactId: 'linked-contact',
      contactOutcome: 'reused',
    });
    expect(test.contacts.save).not.toHaveBeenCalled();
    expect(test.methods.save).not.toHaveBeenCalled();
    expect(test.identities.findOneBy).not.toHaveBeenCalled();
  });

  it('fails closed for an unsupported channel before creating a contact', async () => {
    const test = setup({
      channelType: 'webchat',
      externalThreadId: 'visitor-123',
    });
    await expect(test.ensureContact()).rejects.toThrow(
      'canonical_identity_unsupported',
    );
    expect(test.contacts.save).not.toHaveBeenCalled();
    expect(test.methods.save).not.toHaveBeenCalled();
  });
});

describe('InboxGovernedActionWorker readable effect failures', () => {
  afterEach(() => jest.restoreAllMocks());

  it('sends the agent reply under the conversation company scope', async () => {
    const sendAgentText = jest.fn().mockRejectedValue(new Error('stop'));
    await failReply(new Error('stop'), {
      sendAgentText,
      conversation: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        scopeKind: 'company',
        agencyClientId: 'client-1',
        companyContextId: 'company-a',
      },
    });

    const [[payload]] = sendAgentText.mock.calls as Array<
      [{ ctx: Record<string, unknown> }]
    >;
    expect(payload.ctx).toMatchObject({
      tenantId: 'tenant',
      workspaceId: 'workspace',
      managedContext: {
        operatingMode: 'client',
        clientId: 'client-1',
        companyContextId: 'company-a',
      },
    });
  });

  describe('the goodbye of a conversation the agent closed', () => {
    const closed = {
      aiEnabled: false,
      ownershipState: 'closed',
      ownershipVersion: 2,
    };

    it('leaves a closed thread only for the goodbye, at the version the close produced', async () => {
      const sendAgentText = jest.fn().mockRejectedValue(new Error('stop'));
      await failReply(new Error('stop'), {
        sendAgentText,
        conversation: closed,
        policyResult: { farewell: true },
        ownershipVersion: 2,
      });
      expect(sendAgentText).toHaveBeenCalledTimes(1);
      expect(sendAgentText.mock.calls[0][0]).toMatchObject({
        farewell: true,
        ownershipVersion: 2,
        text: 'private reply body',
      });
    });

    it.each([
      ['an ordinary reply', { policyResult: {}, ownershipVersion: 2 }],
      [
        'a goodbye after a person took the thread over',
        { policyResult: { farewell: true }, ownershipVersion: 1 },
      ],
    ])('does not send %s into a closed thread', async (_name, options) => {
      const sendAgentText = jest.fn();
      await failReply(new Error('stop'), {
        sendAgentText,
        conversation: closed,
        ...options,
      });
      expect(sendAgentText).not.toHaveBeenCalled();
    });

    it('never marks an ordinary reply as a goodbye', async () => {
      const sendAgentText = jest.fn().mockRejectedValue(new Error('stop'));
      await failReply(new Error('stop'), { sendAgentText });
      expect(sendAgentText.mock.calls[0][0]).not.toHaveProperty('farewell');
    });
  });

  async function failReply(
    error: Error,
    options: {
      sendAgentText?: jest.Mock;
      conversation?: Record<string, unknown>;
      policyResult?: Record<string, unknown>;
      ownershipVersion?: number;
    } = {},
  ) {
    const action = {
      id: 'action-reply',
      tenantId: 'tenant',
      workspaceId: 'workspace',
      conversationId: 'conversation',
      decisionId: 'decision',
      actionType: 'reply',
      ownershipVersion: options.ownershipVersion ?? 1,
      policyOutcome: 'allowed',
      applicationResult: {},
    };
    const actionRepository = {
      findOneBy: jest.fn().mockResolvedValue(action),
      update: jest
        .fn<Promise<unknown>, [string, Partial<InboxGovernedActionEntity>]>()
        .mockResolvedValue({}),
    };
    const repositories = new Map<unknown, unknown>([
      [InboxGovernedActionEntity, actionRepository],
      [
        InboxAgentDecisionEntity,
        {
          findOneBy: jest.fn().mockResolvedValue({
            id: 'decision',
            agentId: 'agent',
            proposal: { reply: 'private reply body' },
            policyResult: options.policyResult ?? {},
          }),
        },
      ],
      [
        InboxConversationEntity,
        {
          findOneBy: jest.fn().mockResolvedValue({
            id: 'conversation',
            channelId: 'channel',
            externalThreadId: '+5511999999999',
            aiEnabled: true,
            ownershipState: 'ai_active',
            ownershipVersion: 1,
            ...options.conversation,
          }),
        },
      ],
      [
        InboxChannelEntity,
        { findOneBy: jest.fn().mockResolvedValue({ type: 'whatsapp' }) },
      ],
      [
        InboxAutonomyControlEntity,
        { findOneBy: jest.fn().mockResolvedValue(null) },
      ],
    ]);
    const manager = {
      query: jest.fn().mockResolvedValue([{ id: action.id }]),
      getRepository: (entity: unknown) => repositories.get(entity),
    };
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const worker = new InboxGovernedActionWorker(
      {
        transaction: (callback: (value: typeof manager) => Promise<unknown>) =>
          callback(manager),
        getRepository: manager.getRepository,
        query: jest.fn().mockResolvedValue([]),
      } as never,
      { autoReplyEnabled: true } as never,
      {
        sendAgentText:
          options.sendAgentText ?? jest.fn().mockRejectedValue(error),
      } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    await expect(worker.processOnce('worker-test')).resolves.toBeNull();
    const failed = actionRepository.update.mock.calls.find(
      ([, value]) => value.status === 'failed',
    );
    expect(failed).toBeDefined();
    return {
      failure: failed?.[1] as {
        errorCode: string;
        applicationResult: { errorClass: string; errorMessage: string };
      },
      warn,
    };
  }

  it('persists a readable TypeORM relation failure and logs its action type without changing errorCode', async () => {
    const error = new Error(
      'Relation with property path conversation in entity was not found',
    );
    error.name = 'TypeORMError';
    const { failure, warn } = await failReply(error);
    expect(failure.errorCode).toBe('effect_failed');
    expect(failure.applicationResult).toEqual({
      errorClass: 'TypeORMError',
      errorMessage: error.message,
    });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        actionType: 'reply',
        errorClass: 'TypeORMError',
        errorCode: 'effect_failed',
      }),
    );
  });

  it('keeps slug reason codes stable and never includes tokens, phone numbers or message body in diagnostics', async () => {
    const secret = 'EAAprivate-access-token';
    const phone = '+5511999999999';
    const body = 'private reply body';
    const error = Object.assign(
      new Error(
        `Provider rejected access_token=${secret} phone=${phone} body=${body} ${'x'.repeat(400)}`,
      ),
      { response: { reasonCode: 'provider_unavailable' } },
    );
    const { failure, warn } = await failReply(error);
    expect(failure.errorCode).toBe('provider_unavailable');
    expect(failure.applicationResult.errorClass).toBe('Error');
    expect(failure.applicationResult.errorMessage.length).toBeLessThanOrEqual(
      300,
    );
    const diagnostics = JSON.stringify({
      result: failure.applicationResult,
      logs: warn.mock.calls,
    });
    expect(diagnostics).not.toContain(secret);
    expect(diagnostics).not.toContain(phone);
    expect(diagnostics).not.toContain(body);
  });
});

describe('InboxGovernedActionWorker per-channel reply dispatch', () => {
  it('routes each channel to its own outbound service, SMS included (IX4)', () => {
    const whatsapp = { name: 'whatsapp' };
    const instagram = { name: 'instagram' };
    const messenger = { name: 'messenger' };
    const sms = { name: 'sms' };
    const worker = new InboxGovernedActionWorker(
      {} as never,
      {} as never,
      whatsapp as never,
      instagram as never,
      messenger as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      sms as never,
    );
    const dispatch = (type: string | undefined) =>
      (
        worker as unknown as {
          outboundForChannelType: (type: string | undefined) => unknown;
        }
      ).outboundForChannelType(type);

    expect(dispatch('whatsapp')).toBe(whatsapp);
    expect(dispatch('instagram')).toBe(instagram);
    expect(dispatch('facebook_messenger')).toBe(messenger);
    expect(dispatch('sms')).toBe(sms);
    // Unknown types fail the action instead of leaving through WhatsApp.
    expect(dispatch('email')).toBeNull();
    expect(dispatch(undefined)).toBeNull();
  });
});

describe('InboxGovernedActionWorker appointment request (AG6)', () => {
  const TENANT = '10000000-0000-4000-8000-000000000001';
  const WORKSPACE = '20000000-0000-4000-8000-000000000002';
  const CONVERSATION = '70000000-0000-4000-8000-000000000007';
  const CONTACT = '80000000-0000-4000-8000-000000000008';
  const DEFAULT_USER = '30000000-0000-4000-8000-000000000003';

  function harness(options: {
    appointment?: unknown;
    allowed?: boolean;
    ownershipVersion?: number;
    existing?: ScheduledItemEntity[];
    latestInboundId?: string;
    expectedInboundId?: string;
  }) {
    const conversation = {
      id: CONVERSATION,
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      agencyClientId: null,
      companyContextId: null,
      scopeKind: 'agency',
      channelId: 'channel-1',
      contactId: CONTACT,
      opportunityId: 'opportunity-1',
      assignedUserId: null,
      source: 'whatsapp',
      ownershipState: 'ai_active',
      ownershipVersion: options.ownershipVersion ?? 3,
    };
    const created: ScheduledItemEntity[] = [];
    const events: unknown[] = [];
    const rows = [...(options.existing ?? [])];
    const manager = {
      query: jest.fn().mockResolvedValue([]),
      getRepository: jest.fn((entity: unknown) => {
        if (entity === LeadFlowClientSettingsEntity)
          return { findOne: jest.fn().mockResolvedValue(null) };
        if (entity === InboxConversationEntity)
          return { findOne: jest.fn().mockResolvedValue(conversation) };
        if (entity === InboxMessageEntity)
          return {
            findOne: jest
              .fn()
              .mockResolvedValue({ id: options.latestInboundId ?? 'm-1' }),
          };
        if (entity === ContactEntity)
          return {
            findOneBy: jest.fn().mockResolvedValue({ displayName: 'Maria' }),
          };
        if (entity === CrmOpportunityEntity)
          return { findOne: jest.fn().mockResolvedValue(null) };
        if (entity === InboxConversationEventEntity)
          return {
            save: jest.fn((value: unknown) => {
              events.push(value);
              return Promise.resolve(value);
            }),
          };
        if (entity === ScheduledItemEntity)
          return {
            create: (value: ScheduledItemEntity) => value,
            find: jest.fn().mockResolvedValue(rows),
            save: jest.fn((value: ScheduledItemEntity) => {
              created.push(value);
              return Promise.resolve(value);
            }),
          };
        throw new Error('Unexpected repository');
      }),
    };
    const dataSource = {
      transaction: (callback: (value: typeof manager) => unknown) =>
        Promise.resolve(callback(manager)),
      getRepository: jest.fn((entity: unknown) => {
        if (entity === LeadFlowAgentEntity)
          return { findOneBy: jest.fn().mockResolvedValue(null) };
        if (entity === InboxChannelEntity)
          return {
            findOneBy: jest
              .fn()
              .mockResolvedValue({ defaultAssignedUserId: DEFAULT_USER }),
          };
        if (entity === AgencyWorkspaceUserEntity)
          return {
            findOneBy: jest
              .fn()
              .mockImplementation(({ userId }: { userId: string }) =>
                Promise.resolve({ userId }),
              ),
          };
        throw new Error('Unexpected repository');
      }),
    };
    const worker = new InboxGovernedActionWorker(
      dataSource as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const run = () =>
      (
        worker as unknown as {
          requestAppointment: (
            action: unknown,
            decision: unknown,
            conversation: unknown,
          ) => Promise<Record<string, unknown>>;
        }
      ).requestAppointment(
        {
          id: 'action-1',
          tenantId: TENANT,
          workspaceId: WORKSPACE,
          conversationId: CONVERSATION,
          ownershipVersion: 3,
          actionKey: 'appointment_request',
          policyVersion: 'inbox-autonomy-policy-v1',
          auditRef: 'a0000000-0000-4000-8000-00000000000a',
        },
        {
          id: 'decision-1',
          agentId: 'agent-1',
          tenantId: TENANT,
          workspaceId: WORKSPACE,
          proposal: {},
          contextSnapshot: {
            latestInboundId: options.expectedInboundId ?? 'm-1',
          },
          actionPlan: [
            {
              key: 'appointment_request',
              type: 'request_appointment',
              allowed: options.allowed ?? true,
              appointment: options.appointment ?? {
                preference: 'terça à tarde',
                subject: 'Orçamento',
              },
            },
          ],
        },
        conversation,
      );
    return { run, created, events };
  }

  it('creates one pending request for the channel responsible and audits it', async () => {
    const h = harness({});
    await expect(h.run()).resolves.toMatchObject({ created: true });
    expect(h.created).toHaveLength(1);
    expect(h.created[0]).toMatchObject({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      sourceConversationId: CONVERSATION,
      contactId: CONTACT,
      assignedUserId: DEFAULT_USER,
      status: 'scheduled',
      startAt: null,
    });
    expect(h.created[0].metadata).toMatchObject({
      appointmentStatus: 'pending',
      request: { state: 'requested', decisionId: 'decision-1' },
    });
    expect(h.events).toEqual([
      expect.objectContaining({ eventType: 'appointment_requested' }),
    ]);
  });

  it('returns the existing request instead of creating a second one', async () => {
    const existing = Object.assign(new ScheduledItemEntity(), {
      id: 'existing-request',
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      sourceConversationId: CONVERSATION,
      status: 'scheduled',
      startAt: null,
    });
    const h = harness({ existing: [existing] });
    await expect(h.run()).resolves.toEqual({
      appointmentId: 'existing-request',
      created: false,
    });
    expect(h.created).toHaveLength(0);
  });

  it.each([
    ['a plan item the planner refused', { allowed: false }],
    ['an empty request', { appointment: { preference: null, subject: null } }],
    ['a request without content', { appointment: undefined, allowed: false }],
  ])('fails closed for %s', async (_label, options) => {
    const h = harness(options);
    await expect(h.run()).rejects.toThrow('appointment_request_invalid');
    expect(h.created).toHaveLength(0);
  });

  it('does not write once a person owns the conversation or a newer message arrived', async () => {
    await expect(harness({ ownershipVersion: 4 }).run()).rejects.toThrow(
      'ownership_changed',
    );
    const stale = harness({ latestInboundId: 'm-2', expectedInboundId: 'm-1' });
    await expect(stale.run()).rejects.toThrow('decision_context_stale');
    expect(stale.created).toHaveLength(0);
  });
});

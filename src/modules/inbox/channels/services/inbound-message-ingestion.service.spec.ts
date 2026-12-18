import { ScheduledItemEntity } from '../../../appointments/entities/scheduled-item.entity';
import { CrmOpportunityEntity } from '../../../crm/entities/crm-opportunity.entity';
import { ContactEntity } from '../../../contacts/entities/contact.entity';
import { LeadFlowAgentEntity } from '../../../leadflow-agents/entities/leadflow-agent.entity';
import { LeadFlowAutomationStatus } from '../../../leadflow-automations/enums/leadflow-automation-status.enum';
import { LeadFlowFollowupIdleDetectorService } from '../../../leadflow-automations/services/leadflow-followup-idle-detector.service';
import { LeadFlowEventDeliveryEntity } from '../../../leadflow-events/entities';
import { InboxAgentDecisionEntity } from '../../entities/inbox-agent-decision.entity';
import { InboxChannelContactIdentityEntity } from '../../entities/inbox-channel-contact-identity.entity';
import { InboxChannelEntity } from '../../entities/inbox-channel.entity';
import { InboxConversationEntity } from '../../entities/inbox-conversation.entity';
import { InboxConversationEventEntity } from '../../entities/inbox-conversation-event.entity';
import { InboxDomainOutboxEntity } from '../../entities/inbox-domain-outbox.entity';
import { InboxMediaAssetEntity } from '../../entities/inbox-media-asset.entity';
import { InboxMessageEntity } from '../../entities/inbox-message.entity';
import { InboxProcessingBatchEntity } from '../../entities/inbox-processing-batch.entity';
import { InboxSettingsEntity } from '../../entities/inbox-settings.entity';
import { INBOX_AGENT_GOLDEN_CASES } from '../../runtime/agent-eval-golden-cases';
import { IgnoredInboxContactError } from '../../services/ignored-inbox-contacts';
import { InboundMessageIngestionService } from './inbound-message-ingestion.service';
import type { NormalizedInboundMessage } from '../types/normalized-inbound-message';

function createHarness(
  internalContact = false,
  activationPolicy?: { evaluate: jest.Mock },
) {
  const settingsRepository = { findOne: jest.fn().mockResolvedValue(null) };
  const agentRepository = { findOne: jest.fn().mockResolvedValue(null) };
  const state: {
    conversation: Record<string, any> | null;
    messages: Array<Record<string, any>>;
    batches: Array<Record<string, any>>;
  } = { conversation: null, messages: [], batches: [] };
  let ids = 0;
  const baseRepository = {
    create: (value: Record<string, unknown>) => value,
    save: async (value: Record<string, any>) => {
      value.id ??= `id-${++ids}`;
      return value;
    },
  };
  const messageRepository = {
    ...baseRepository,
    findOne: jest.fn(
      async ({ where }) =>
        state.messages.find((item) =>
          where.direction
            ? item.direction === where.direction &&
              item.occurredAt > where.occurredAt.value
            : item.externalMessageId === where.externalMessageId,
        ) ?? null,
    ),
    save: jest.fn(async (value) => {
      await baseRepository.save(value);
      if (!state.messages.includes(value)) state.messages.push(value);
      return value;
    }),
    find: jest.fn(
      async ({ where }: { where: { occurredAt: { value: Date[] } } }) => {
        const [from, to] = where.occurredAt.value;
        return state.messages.filter(
          (item: Record<string, any>) =>
            item.direction === 'inbound' &&
            item.occurredAt >= from &&
            item.occurredAt <= to,
        );
      },
    ),
  };
  const conversationRepository = {
    ...baseRepository,
    // The trusted-sender lookup filters on metadata; nobody is trusted here.
    findOne: jest.fn(async (options?: { where?: { metadata?: unknown } }) =>
      options?.where?.metadata ? null : state.conversation,
    ),
    findOneByOrFail: jest.fn(async () => state.conversation),
    save: jest.fn(async (value) => {
      await baseRepository.save(value);
      state.conversation = value;
      return value;
    }),
  };
  const batchRepository = {
    ...baseRepository,
    findOne: jest.fn(async ({ where }) => {
      if (where.status)
        return (
          state.batches.find((item) => item.status === where.status) ?? null
        );
      return state.batches.at(-1) ?? null;
    }),
    save: jest.fn(async (value) => {
      await baseRepository.save(value);
      if (!state.batches.includes(value)) state.batches.push(value);
      return value;
    }),
    update: jest.fn(async (where, patch) => {
      for (const item of state.batches) {
        if (item.status === where.status) Object.assign(item, patch);
      }
    }),
  };
  const chain = {
    innerJoin: jest.fn(),
    where: jest.fn(),
    andWhere: jest.fn(),
    getOne: jest.fn(async () =>
      internalContact ? { id: 'internal-contact' } : null,
    ),
  };
  chain.innerJoin.mockReturnValue(chain);
  chain.where.mockReturnValue(chain);
  chain.andWhere.mockReturnValue(chain);
  const identityRepository = { findOneBy: jest.fn().mockResolvedValue(null) };
  const opportunityRepository = {
    findOne: jest.fn().mockResolvedValue(null),
    createQueryBuilder: jest.fn().mockReturnThis(),
    setFindOptions: jest.fn().mockReturnThis(),
    setLock: jest.fn().mockReturnThis(),
    getMany: jest.fn().mockResolvedValue([]),
    update: jest.fn(),
    // No order or reservation under way (F4A).
    exists: jest.fn().mockResolvedValue(false),
  };
  const scheduledRepository = {
    exists: jest.fn().mockResolvedValue(false),
  };
  const decisionRepository = { findOne: jest.fn().mockResolvedValue(null) };
  const manager = {
    query: jest.fn().mockResolvedValue([]),
    getRepository: jest.fn((entity) => {
      if (entity === CrmOpportunityEntity) return opportunityRepository;
      if (entity === InboxMessageEntity) return messageRepository;
      if (entity === InboxConversationEntity) return conversationRepository;
      if (entity === InboxProcessingBatchEntity) return batchRepository;
      if (entity === InboxChannelEntity)
        return {
          findOneByOrFail: jest.fn().mockResolvedValue({
            id: 'channel',
            tenantId: 'tenant',
            workspaceId: 'workspace',
            agencyClientId: null,
            companyContextId: null,
            scopeKind: 'agency',
            aiEnabled: true,
            defaultAgentId: 'agent',
            settings: {},
          }),
          findOneBy: jest.fn().mockResolvedValue({
            id: 'channel',
            tenantId: 'tenant',
            workspaceId: 'workspace',
            agencyClientId: null,
            companyContextId: null,
            scopeKind: 'agency',
          }),
        };
      if (entity === ScheduledItemEntity) return scheduledRepository;
      if (entity === InboxAgentDecisionEntity) return decisionRepository;
      if (entity === InboxSettingsEntity) return settingsRepository;
      if (entity === LeadFlowAgentEntity) return agentRepository;
      if (entity === InboxChannelContactIdentityEntity)
        return identityRepository;
      if (entity === ContactEntity) return { createQueryBuilder: () => chain };
      if (entity === InboxMediaAssetEntity) return baseRepository;
      if (
        entity === InboxConversationEventEntity ||
        entity === InboxDomainOutboxEntity
      )
        return baseRepository;
      throw new Error(`Unexpected repository ${entity?.name}`);
    }),
  };
  const dataSource = {
    transaction: jest.fn(async (callback) => callback(manager)),
  };
  const notification = {
    publishInboundMessage: jest.fn().mockResolvedValue(undefined),
  };
  return {
    state,
    manager,
    settingsRepository,
    agentRepository,
    identityRepository,
    service: new InboundMessageIngestionService(
      dataSource as never,
      notification as never,
      activationPolicy as never,
    ),
    notification,
    activationPolicy,
    opportunityRepository,
    scheduledRepository,
    decisionRepository,
    savedContact: chain.getOne,
  };
}

function message(externalMessageId: string): NormalizedInboundMessage {
  return {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    channelId: 'channel',
    channelType: 'whatsapp',
    provider: 'meta',
    externalThreadId: '5511999999999',
    externalMessageId,
    sender: { externalId: '5511999999999', phone: null },
    messageType: 'text',
    content: `message ${externalMessageId}`,
    occurredAt: new Date(),
  };
}

describe('InboundMessageIngestionService hide and block (§8B.4)', () => {
  it('discards a contact on the block list', async () => {
    const harness = createHarness();
    harness.settingsRepository.findOne.mockResolvedValue({
      ignoredContacts: { 'whatsapp:5511999999999': {} },
    });

    await expect(harness.service.ingest(message('blocked'))).rejects.toThrow(
      IgnoredInboxContactError,
    );
    expect(harness.state.messages).toEqual([]);
    expect(harness.state.conversation).toBeNull();
  });

  it('discards a contact marked by the old block flag', async () => {
    const harness = createHarness();
    await harness.service.ingest(message('first'));
    harness.state.conversation!.metadata.blocked = true;

    await expect(harness.service.ingest(message('again'))).rejects.toThrow(
      IgnoredInboxContactError,
    );
    expect(harness.state.messages).toHaveLength(1);
  });

  it('brings a hidden conversation back when the contact writes', async () => {
    const harness = createHarness();
    await harness.service.ingest(message('first'));
    Object.assign(harness.state.conversation!.metadata, {
      hiddenAt: '2026-12-15T10:00:00.000Z',
      hiddenBy: 'user',
    });

    const result = await harness.service.ingest(message('second'));

    expect(result.conversation.metadata).not.toHaveProperty('hiddenAt');
    expect(result.conversation.metadata).not.toHaveProperty('hiddenBy');
    expect(harness.state.messages).toHaveLength(2);
  });
});

describe('InboundMessageIngestionService durable invariants', () => {
  it.each(['Não quero nada, obrigado!', 'Não tenho interesse.', 'Não quero'])(
    'only suspends the follow-up on %j and leaves the verdict to the agent',
    async (content) => {
      const harness = createHarness();
      const result = await harness.service.ingest({
        ...message('declined'),
        content,
      });
      expect(result.conversation).toMatchObject({
        qualificationStatus: 'qualified',
        status: 'new',
        ownershipState: 'ai_active',
        aiEnabled: true,
        metadata: {
          leadflowOutreachStopped: {
            source: 'refusal_recognized',
            awaitingAgent: true,
          },
        },
      });
      expect(harness.state.batches).toHaveLength(1);
    },
  );

  it.each(['handoff', 'close_proposed'])(
    'preserves the recorded %s after another refusal',
    async (source) => {
      const harness = createHarness();
      await harness.service.ingest(message('previous'));
      const stop = {
        at: '2026-12-14T12:00:00.000Z',
        source,
        decisionId: 'd-1',
      };
      harness.state.conversation!.metadata = { leadflowOutreachStopped: stop };

      const result = await harness.service.ingest({
        ...message('declined'),
        content: 'Não quero',
      });

      expect(result.conversation.metadata.leadflowOutreachStopped).toEqual(
        stop,
      );
      expect(harness.opportunityRepository.update).not.toHaveBeenCalled();
    },
  );

  it('does not arm another timer after the agent replies to a refusal', async () => {
    const harness = createHarness();
    const initial = await harness.service.ingest(message('initial'));
    const scenario = INBOX_AGENT_GOLDEN_CASES.find(
      ({ id }) => id === 'refusal-with-farewell',
    )!;
    const schedule = jest.fn();
    const detector = new LeadFlowFollowupIdleDetectorService(
      {
        findMatchingTrigger: jest.fn().mockResolvedValue([
          {
            source: {
              id: 'automation-1',
              status: LeadFlowAutomationStatus.Active,
            },
            automation: { triggerConfig: { delayHours: 24 } },
          },
        ]),
      } as never,
      { schedule } as never,
      {
        findOne: async () => harness.state.conversation,
        manager: harness.manager,
      } as never,
      {
        find: async () => [{ status: 'open', followMode: 'automatic' }],
      } as never,
      { findOne: async () => null } as never,
      { findOne: async () => null } as never,
    );
    const outbound = (messageId: string) =>
      Object.assign(new LeadFlowEventDeliveryEntity(), {
        eventName: 'leadflow.inbox.conversation.message.sent',
        aggregateType: 'inbox_conversation',
        aggregateId: initial.conversation.id,
        tenantId: initial.conversation.tenantId,
        workspaceId: initial.conversation.workspaceId,
        occurredAt: new Date(),
        payload: { messageId, authorType: 'agent' },
      });
    expect(await detector.observeDelivery(outbound('offer'))).toBe(1);

    await harness.service.ingest({
      ...message('declined'),
      content: scenario.messages[0],
    });

    expect(await detector.observeDelivery(outbound('farewell'))).toBe(0);
    expect(schedule).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['Não, obrigado, não preciso.', 'no_longer_interested'],
    ['Cliquei sem querer, valeu.', 'wrong_contact'],
  ])(
    'stops card outreach on %j before the agent decides',
    async (content, refusalKind) => {
      const harness = createHarness();
      await harness.service.ingest(message('previous'));
      harness.opportunityRepository.getMany.mockResolvedValue([
        {
          id: 'card',
          followMode: 'automatic',
          followMessage: 'Tudo bem?',
          metadata: {
            followUp: { texts: { d1: 'Passando de novo' } },
            keep: 1,
          },
        },
      ]);
      const input = { ...message('refusal'), content };
      const result = await harness.service.ingest(input);
      const retry = await harness.service.ingest(input);

      expect(result.conversation).toMatchObject({
        status: 'new',
        qualificationStatus: 'qualified',
        metadata: {
          leadflowOutreachStopped: {
            at: input.occurredAt!.toISOString(),
            source: 'refusal_recognized',
            decisionId: null,
            awaitingAgent: true,
            refusalKind,
            sourceMessageId: result.message.id,
          },
        },
      });
      expect(retry.deduplicated).toBe(true);
      expect(harness.opportunityRepository.update).toHaveBeenCalledTimes(1);
      expect(harness.opportunityRepository.update).toHaveBeenCalledWith(
        'card',
        {
          followMode: 'disabled',
          // Provisional until the agent judges: the drafts stay for a release.
          followMessage: 'Tudo bem?',
          nextFollowUpAt: null,
          rowVersion: expect.any(Function),
          metadata: {
            keep: 1,
            followUp: expect.objectContaining({
              texts: expect.objectContaining({
                d0: 'Tudo bem?',
                d1: 'Passando de novo',
              }),
              stopped: expect.objectContaining({
                reason: 'refusal_recognized',
                refusalKind,
              }),
            }),
          },
        },
      );
    },
  );

  it('keeps a confirmed refusal closed when the lead repeats it', async () => {
    const harness = createHarness();
    await harness.service.ingest(message('initial'));
    harness.state.batches[0].status = 'completed';
    Object.assign(harness.state.conversation!, {
      status: 'closed',
      ownershipState: 'closed',
      aiEnabled: false,
      qualificationStatus: 'disqualified',
      qualificationReason: 'commercial_refusal',
    });

    const repeated = await harness.service.ingest({
      ...message('declined-again'),
      content: 'Não tenho interesse.',
    });

    expect(repeated.conversation).toMatchObject({
      status: 'closed',
      qualificationStatus: 'disqualified',
    });
    expect(
      repeated.conversation.metadata.leadflowOutreachStopped,
    ).not.toHaveProperty('awaitingAgent');
    expect(harness.state.batches).toHaveLength(1);
  });

  it.each([
    ['closed', 'disqualified'],
    ['resolved', 'qualified'],
  ])(
    'does not reopen a %s conversation when an inexact confirmed refusal repeats',
    async (status, qualificationStatus) => {
      const harness = createHarness();
      await harness.service.ingest(message('initial'));
      harness.state.batches[0].status = 'completed';
      Object.assign(harness.state.conversation!, {
        status,
        ownershipState: 'closed',
        aiEnabled: false,
        qualificationStatus,
        metadata: {
          leadflowOutreachStopped: {
            source: 'refusal_recognized',
            awaitingAgent: false,
            closeReason: 'lost',
          },
        },
      });

      const repeated = await harness.service.ingest({
        ...message('declined-again'),
        content: 'Não quero',
      });

      expect(repeated.conversation).toMatchObject({
        status,
        ownershipState: 'closed',
        qualificationStatus,
      });
      expect(harness.state.batches).toHaveLength(1);
    },
  );

  it.each([
    'Não tenho interesse nesse plano, mas quero ver o outro',
    'Agora não, obrigado',
    'Não quero esse sabor',
    'Quero cancelar a consulta',
    'Não tenho interesse?',
  ])('keeps a conversation eligible after %s', async (content) => {
    const harness = createHarness();
    const result = await harness.service.ingest({
      ...message('reply'),
      content,
    });
    expect(result.conversation.qualificationStatus).toBe('qualified');
    expect(result.conversation.metadata).not.toHaveProperty(
      'leadflowOutreachStopped',
    );
    expect(harness.opportunityRepository.update).not.toHaveBeenCalled();
    expect(harness.state.batches).toHaveLength(1);
  });

  it.each(['Não tenho interesse.', 'Não quero mais.'])(
    'preserves the newer inbound intent when %j arrives out of order',
    async (content) => {
      const harness = createHarness();
      await harness.service.ingest({
        ...message('interest'),
        content: 'Quero contratar.',
        occurredAt: new Date('2026-11-30T15:00:00Z'),
      });
      const result = await harness.service.ingest({
        ...message('delayed-refusal'),
        content,
        occurredAt: new Date('2026-11-30T14:59:00Z'),
      });

      expect(result.conversation.qualificationStatus).toBe('qualified');
      expect(result.conversation.metadata).not.toHaveProperty(
        'leadflowOutreachStopped',
      );
      expect(harness.opportunityRepository.update).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['whatsapp', '+55 (11) 99999-9999', 'whatsapp:5511999999999'],
    ['sms', '+15550001111', 'sms:15550001111'],
    [
      'instagram',
      'instagram:profile-1:sender-1',
      'instagram:profile-1:sender-1',
    ],
    [
      'facebook_messenger',
      'facebook_messenger:page-1:sender-1',
      'facebook_messenger:page-1:sender-1',
    ],
  ] as const)(
    'discards ignored %s contacts in the channel scope before side effects',
    async (channelType, externalThreadId, key) => {
      const activation = { evaluate: jest.fn() };
      const harness = createHarness(false, activation);
      harness.settingsRepository.findOne.mockResolvedValue({
        ignoredContacts: {
          [key]: { key, channel: channelType, label: '@old-name' },
        },
      });

      const input = { ...message('ignored'), channelType, externalThreadId };
      input.sender.username = 'new-name';
      await expect(harness.service.ingest(input)).rejects.toBeInstanceOf(
        IgnoredInboxContactError,
      );
      expect(harness.settingsRepository.findOne).toHaveBeenCalledWith({
        select: { ignoredContacts: true },
        where: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          agencyClientId: expect.objectContaining({ _type: 'isNull' }),
          companyContextId: expect.objectContaining({ _type: 'isNull' }),
          scopeKind: 'agency',
        },
      });
      expect(harness.state).toEqual({
        conversation: null,
        messages: [],
        batches: [],
      });
      expect(activation.evaluate).not.toHaveBeenCalled();
      expect(harness.notification.publishInboundMessage).not.toHaveBeenCalled();
    },
  );

  it('keeps social sender IDs isolated by the receiving account', async () => {
    const harness = createHarness();
    const key = 'instagram:profile-1:sender-1';
    harness.settingsRepository.findOne.mockResolvedValue({
      ignoredContacts: {
        [key]: { key, channel: 'instagram', label: '@contato' },
      },
    });
    await harness.service.ingest({
      ...message('ig.accepted'),
      channelType: 'instagram',
      externalThreadId: 'instagram:profile-2:sender-1',
    });
    expect(harness.state.messages).toHaveLength(1);
  });

  it('preserves SMS carrier opt-out from an ignored contact without notifying or activating', async () => {
    const activation = { evaluate: jest.fn() };
    const harness = createHarness(false, activation);
    const key = 'sms:15550001111';
    harness.settingsRepository.findOne.mockResolvedValue({
      ignoredContacts: {
        [key]: { key, channel: 'sms', label: '+15550001111' },
      },
    });
    const result = await harness.service.ingest({
      ...message('sms.stop'),
      channelType: 'sms',
      externalThreadId: '+15550001111',
      content: 'STOP',
    });
    expect(result.smsKeyword).toBe('opt_out');
    expect(result.conversation.aiEnabled).toBe(false);
    expect(harness.state.batches).toHaveLength(0);
    expect(activation.evaluate).not.toHaveBeenCalled();
    expect(harness.notification.publishInboundMessage).not.toHaveBeenCalled();
  });

  it('deduplicates provider retries before creating message, batch, or notification', async () => {
    const harness = createHarness();
    await harness.service.ingest(message('wamid.same'));
    const retry = await harness.service.ingest(message('wamid.same'));
    expect(retry.deduplicated).toBe(true);
    expect(harness.state.messages).toHaveLength(1);
    expect(harness.state.batches).toHaveLength(1);
    expect(harness.notification.publishInboundMessage).toHaveBeenCalledTimes(1);
  });

  it('extends one durable 20-second batch for three messages in the silence window', async () => {
    const harness = createHarness();
    await harness.service.ingest(message('wamid.1'));
    const firstDueAt = harness.state.batches[0].dueAt as Date;
    await harness.service.ingest(message('wamid.2'));
    await harness.service.ingest(message('wamid.3'));
    expect(harness.state.batches).toHaveLength(1);
    expect(harness.state.batches[0].messageCount).toBe(3);
    expect(
      (harness.state.batches[0].dueAt as Date).getTime(),
    ).toBeGreaterThanOrEqual(firstDueAt.getTime());
    expect(
      (harness.state.batches[0].dueAt as Date).getTime() - Date.now(),
    ).toBeGreaterThan(19_000);
  });

  it('does not activate AI or create a batch for an internal WhatsApp contact', async () => {
    const harness = createHarness(true);
    const input = message('wamid.internal');
    input.sender.phone = '5511999999999';
    const result = await harness.service.ingest(input);
    expect(result.conversation).toMatchObject({
      qualificationStatus: 'internal',
      ownershipState: 'paused',
      aiEnabled: false,
      contactId: 'internal-contact',
    });
    expect(harness.state.batches).toHaveLength(0);
  });

  it('creates a new generation after the prior silence batch has completed', async () => {
    const harness = createHarness();
    await harness.service.ingest(message('wamid.window-1'));
    harness.state.batches[0].status = 'completed';
    await harness.service.ingest(message('wamid.window-2'));
    expect(harness.state.batches).toHaveLength(2);
    expect(harness.state.batches[1].generation).toBe(2);
  });

  it.each([
    ['closed', 'closed'],
    ['archived', 'paused'],
  ])(
    'starts a fresh AI cycle for an existing contact when the conversation was %s',
    async (status, ownershipState) => {
      const activationPolicy = {
        evaluate: jest.fn().mockResolvedValue({
          wouldActivate: true,
          policyVersion: 1,
          reasonCode: 'eligible_channel',
          exclusions: [],
        }),
      };
      const harness = createHarness(false, activationPolicy);
      await harness.service.ingest(message('wamid.first-cycle'));
      harness.state.batches[0].status = 'completed';
      Object.assign(harness.state.conversation!, {
        contactId: 'existing-contact',
        status,
        ownershipState,
        aiEnabled: false,
        assignedAgentId: null,
        closedAt: status === 'closed' ? new Date() : null,
        archivedAt: status === 'archived' ? new Date() : null,
      });

      const result = await harness.service.ingest(
        message(`wamid.returning-${status}`),
      );

      expect(result.conversation).toMatchObject({
        contactId: 'existing-contact',
        status: 'new',
        ownershipState: 'ai_active',
        aiEnabled: true,
        assignedAgentId: 'agent',
        assignedUserId: null,
        closedAt: null,
        archivedAt: null,
      });
      expect(activationPolicy.evaluate).toHaveBeenLastCalledWith(
        expect.objectContaining({ conversationState: undefined }),
      );
      expect(harness.state.batches).toHaveLength(2);
    },
  );

  it('lifts the "stop contacting" marker when a refused lead comes back as a fresh cycle (§8A.4)', async () => {
    const harness = createHarness();
    await harness.service.ingest(message('wamid.stop-first'));
    harness.state.batches[0].status = 'completed';
    const refusal = await harness.service.ingest({
      ...message('wamid.stop'),
      content: 'Não tenho interesse, obrigado.',
    });
    expect(refusal.conversation.metadata).toHaveProperty(
      'leadflowOutreachStopped',
    );
    // The agent confirms the refusal and the runtime closes the conversation.
    Object.assign(refusal.conversation, {
      status: 'closed',
      ownershipState: 'closed',
      aiEnabled: false,
      qualificationStatus: 'disqualified',
      qualificationReason: 'commercial_refusal',
    });
    refusal.conversation.metadata = {
      ...refusal.conversation.metadata,
      keep: 'me',
    };

    const result = await harness.service.ingest(message('wamid.stop-return'));

    expect(result.conversation.status).toBe('new');
    expect(result.conversation.metadata).toMatchObject({ keep: 'me' });
    expect(result.conversation.metadata).not.toHaveProperty(
      'leadflowOutreachStopped',
    );
  });

  it('reopens a resolved conversation and gives its card the cadence back', async () => {
    const harness = createHarness();
    await harness.service.ingest(message('wamid.resolved-first'));
    harness.state.batches[0].status = 'completed';
    Object.assign(harness.state.conversation!, {
      status: 'resolved',
      ownershipState: 'closed',
      aiEnabled: false,
      metadata: {
        leadflowOutreachStopped: {
          source: 'refusal_recognized',
          decisionId: 'd-1',
        },
      },
    });
    harness.opportunityRepository.getMany.mockResolvedValue([
      {
        id: 'card',
        followMode: 'disabled',
        metadata: {
          followUp: {
            stopped: {
              reason: 'refusal_recognized',
              previousMode: 'automatic',
            },
          },
        },
      },
    ]);

    const result = await harness.service.ingest(
      message('wamid.resolved-return'),
    );

    expect(result.conversation).toMatchObject({ status: 'new' });
    expect(result.conversation.metadata).not.toHaveProperty(
      'leadflowOutreachStopped',
    );
    expect(harness.opportunityRepository.update).toHaveBeenCalledWith(
      'card',
      expect.objectContaining({ followMode: 'automatic' }),
    );
    expect(harness.state.batches).toHaveLength(2);
  });

  it('keeps an open paused conversation under human control', async () => {
    const activationPolicy = {
      evaluate: jest
        .fn()
        .mockResolvedValueOnce({
          wouldActivate: true,
          policyVersion: 1,
          reasonCode: 'eligible_channel',
          exclusions: [],
        })
        .mockResolvedValue({
          wouldActivate: false,
          policyVersion: 1,
          reasonCode: 'conversation_human_or_closed',
          exclusions: ['conversation_human_or_closed'],
        }),
    };
    const harness = createHarness(false, activationPolicy);
    await harness.service.ingest(message('wamid.open-first'));
    harness.state.batches[0].status = 'completed';
    Object.assign(harness.state.conversation!, {
      contactId: 'existing-contact',
      status: 'open',
      ownershipState: 'paused',
      aiEnabled: false,
      assignedAgentId: null,
    });

    const result = await harness.service.ingest(message('wamid.open-return'));

    expect(result.conversation).toMatchObject({
      status: 'open',
      ownershipState: 'paused',
      aiEnabled: false,
      assignedAgentId: null,
    });
    expect(activationPolicy.evaluate).toHaveBeenLastCalledWith(
      expect.objectContaining({ conversationState: 'paused' }),
    );
    expect(harness.state.batches).toHaveLength(1);
  });

  it('reopens an archived opt-out conversation without reactivating AI', async () => {
    const harness = createHarness();
    await harness.service.ingest(message('wamid.opt-out-first'));
    harness.state.batches[0].status = 'completed';
    Object.assign(harness.state.conversation!, {
      status: 'archived',
      ownershipState: 'ai_active',
      aiEnabled: true,
      assignedAgentId: 'agent',
      archivedAt: new Date(),
    });
    const optOut = message('wamid.opt-out-return');
    optOut.content = 'parar';

    const result = await harness.service.ingest(optOut);

    expect(result.conversation).toMatchObject({
      status: 'new',
      ownershipState: 'paused',
      ownershipReason: 'contact_opt_out',
      aiEnabled: false,
      assignedAgentId: null,
      archivedAt: null,
    });
    expect(harness.state.batches).toHaveLength(1);
  });
});

describe('InboundMessageIngestionService service cycle (§8A.6)', () => {
  const HOUR = 3_600_000;
  const memory = {
    leadflowPlaybookProgress: { schemaVersion: 1, phase: 'offer' },
    leadflowScope: { redirects: { sales_interest: {} } },
    leadflowDisposition: { outOfScopeStreak: 1 },
    keep: 'me',
  };

  async function ended(
    overrides: Record<string, unknown> = {},
    endedHoursAgo = 1,
  ) {
    const harness = createHarness();
    const endedAt = new Date(Date.now() - endedHoursAgo * HOUR);
    await harness.service.ingest({
      ...message('before'),
      occurredAt: new Date(endedAt.getTime() - HOUR),
    });
    harness.state.batches[0].status = 'completed';
    Object.assign(harness.state.conversation!, {
      status: 'resolved',
      ownershipState: 'closed',
      aiEnabled: false,
      unreadCount: 0,
      closedAt: endedAt,
      metadata: { ...memory },
      ...overrides,
    });
    harness.notification.publishInboundMessage.mockClear();
    return { harness, endedAt };
  }

  it.each(['ok', 'OK! Combinado', 'Valeu, obrigado 👍🏽', '🙏'])(
    'keeps %j after the end without reopening, answering or notifying',
    async (content) => {
      const { harness, endedAt } = await ended();

      const result = await harness.service.ingest({
        ...message('thanks'),
        content,
      });

      expect(result.conversation).toMatchObject({
        status: 'resolved',
        ownershipState: 'closed',
        aiEnabled: false,
        unreadCount: 0,
        closedAt: endedAt,
        metadata: memory,
      });
      expect(result.conversation.metadata).not.toHaveProperty('cycle');
      expect(harness.state.messages).toHaveLength(2);
      expect(harness.state.batches).toHaveLength(1);
      expect(harness.notification.publishInboundMessage).not.toHaveBeenCalled();
    },
  );

  it('does not requalify a disqualified contact over a thank-you', async () => {
    const { harness } = await ended({
      status: 'closed',
      qualificationStatus: 'disqualified',
      qualificationReason: 'commercial_refusal',
    });

    const result = await harness.service.ingest({
      ...message('thanks'),
      content: 'ok obrigado',
    });

    expect(result.conversation).toMatchObject({
      status: 'closed',
      qualificationStatus: 'disqualified',
    });
  });

  it('keeps it even while the card is still open', async () => {
    const { harness } = await ended();
    harness.opportunityRepository.findOne.mockResolvedValue({ id: 'card' });

    const result = await harness.service.ingest({
      ...message('thanks'),
      content: 'combinado',
    });

    expect(result.conversation.status).toBe('resolved');
  });

  it.each([
    ['a question', 'ok?', 1],
    ['a request', 'ok, quanto custa?', 1],
    ['a greeting', 'oi, tudo bem', 1],
    ['a thank-you past the window', 'obrigado', 25],
  ])('opens a new cycle on %s', async (_label, content, hours) => {
    const { harness } = await ended({}, hours);

    const result = await harness.service.ingest({
      ...message('back'),
      content,
    });

    expect(result.conversation.status).toBe('new');
    expect(result.conversation.metadata).toHaveProperty('cycle.index', 2);
  });

  it('starts over: memory reset and the ended service summarised', async () => {
    const { harness, endedAt } = await ended({ status: 'closed' });
    harness.decisionRepository.findOne.mockResolvedValue({
      proposal: { service: 'Plano mensal' },
    });
    harness.opportunityRepository.findOne.mockImplementation(
      async ({ where }) =>
        where.status === 'lost' ? { lostReason: 'no_response' } : null,
    );
    const input = { ...message('back'), content: 'Oi, quero um orçamento' };

    const result = await harness.service.ingest(input);

    expect(result.conversation.metadata).toMatchObject({
      keep: 'me',
      cycle: {
        index: 2,
        startedAt: input.occurredAt!.toISOString(),
        previous: [
          {
            closedAt: endedAt.toISOString(),
            closure: 'closed',
            lostReason: 'no_response',
            summary: 'Plano mensal',
          },
        ],
      },
    });
    expect(result.conversation.metadata).not.toHaveProperty(
      'leadflowPlaybookProgress',
    );
    expect(result.conversation.metadata).not.toHaveProperty('leadflowScope');
    expect(result.conversation.metadata).not.toHaveProperty(
      'leadflowDisposition',
    );
    expect(harness.state.batches).toHaveLength(2);
  });

  it('starts the cycle at what the business wrote after the end', async () => {
    const { harness, endedAt } = await ended();
    const offer = {
      id: 'offer',
      direction: 'outbound',
      occurredAt: new Date(endedAt.getTime() + 60_000),
      content: 'Quer remarcar?',
    };
    harness.state.messages.push(offer);

    const result = await harness.service.ingest({
      ...message('answer'),
      content: 'ok',
    });

    expect(result.conversation.status).toBe('new');
    expect(result.conversation.metadata).toHaveProperty(
      'cycle.startedAt',
      offer.occurredAt.toISOString(),
    );
  });

  it('takes a late delivery written before the opening message', async () => {
    const { harness, endedAt } = await ended();
    await harness.service.ingest({ ...message('second'), content: 'Oi?' });
    const late = {
      ...message('first'),
      content: 'Quero outro pedido',
      occurredAt: new Date(endedAt.getTime() + 60_000),
    };

    const result = await harness.service.ingest(late);

    expect(result.conversation.metadata).toHaveProperty(
      'cycle.startedAt',
      late.occurredAt.toISOString(),
    );
  });

  it.each([
    ['an open card', {}, 'card'],
    ['a person on the thread', { ownershipState: 'human_active' }, 'person'],
    ['something on the agenda', {}, 'agenda'],
  ])('continues the same cycle with %s', async (_label, overrides, reason) => {
    const { harness } = await ended({ status: 'archived', ...overrides });
    if (reason === 'card') {
      harness.opportunityRepository.findOne.mockResolvedValue({ id: 'card' });
    }
    if (reason === 'agenda') {
      harness.scheduledRepository.exists.mockResolvedValue(true);
    }

    const result = await harness.service.ingest({
      ...message('back'),
      content: 'Ainda dá tempo?',
    });

    expect(result.conversation.status).toBe('new');
    expect(result.conversation.metadata).toMatchObject(memory);
    expect(result.conversation.metadata).not.toHaveProperty('cycle');
  });
});

describe('InboundMessageIngestionService.ingestEcho', () => {
  it('records an echo as outbound/external instead of routing it through ingest()', async () => {
    const harness = createHarness();
    harness.state.conversation = {
      id: 'conversation-1',
      tenantId: 'tenant',
      workspaceId: 'workspace',
      agencyClientId: null,
      companyContextId: null,
      scopeKind: 'agency',
      contactId: 'contact-1',
      lastMessagePreview: '',
      lastMessageAt: null,
    };

    const result = await harness.service.ingestEcho(message('mid-echo-1'));

    expect(result?.deduplicated).toBe(false);
    expect(result?.message).toMatchObject({
      direction: 'outbound',
      senderType: 'external',
      externalMessageId: 'mid-echo-1',
      status: 'sent',
    });
    expect(harness.state.conversation.lastMessagePreview).toBe(
      'message mid-echo-1',
    );
    expect(harness.notification.publishInboundMessage).not.toHaveBeenCalled();
  });

  it('deduplicates against a message that already carries the same externalMessageId', async () => {
    const harness = createHarness();
    harness.state.conversation = {
      id: 'conversation-1',
      tenantId: 'tenant',
      workspaceId: 'workspace',
      agencyClientId: null,
      companyContextId: null,
      scopeKind: 'agency',
      contactId: 'contact-1',
    };
    harness.state.messages.push({
      id: 'existing-message',
      conversationId: 'conversation-1',
      externalMessageId: 'mid-echo-2',
      direction: 'outbound',
    });

    const result = await harness.service.ingestEcho(message('mid-echo-2'));

    expect(result?.deduplicated).toBe(true);
    expect(result?.message.id).toBe('existing-message');
  });

  it('does not fabricate a conversation when none exists for the thread', async () => {
    const harness = createHarness();
    harness.state.conversation = null;

    const result = await harness.service.ingestEcho(message('mid-echo-3'));

    expect(result).toBeNull();
    expect(harness.state.messages).toHaveLength(0);
  });
});

describe('InboundMessageIngestionService solicitation filter (§8B.3)', () => {
  const spam = 'Oferta imperdível! Responda SAIR para não receber.';

  it('keeps obvious spam, flags it and lets nothing answer it', async () => {
    const harness = createHarness();
    const result = await harness.service.ingest({
      ...message('spam'),
      content: spam,
    });

    expect(result.conversation).toMatchObject({
      qualificationStatus: 'non_lead',
      qualificationReason: 'inbound_marketing',
      ownershipState: 'paused',
      aiEnabled: false,
      assignedAgentId: null,
      status: 'new',
      metadata: {
        inboundFilter: {
          kind: 'marketing',
          signal: 'unsubscribe_footer',
          sourceMessageId: result.message.id,
        },
      },
    });
    expect(harness.state.messages).toHaveLength(1);
    expect(harness.state.batches).toHaveLength(0);
    expect(harness.notification.publishInboundMessage).not.toHaveBeenCalled();

    const next = await harness.service.ingest({
      ...message('next'),
      content: 'E aí, vai querer?',
    });
    expect(next.conversation.qualificationStatus).toBe('non_lead');
    expect(harness.state.batches).toHaveLength(0);
  });

  it('opens the model screening only for an unknown first contact (F8A)', async () => {
    const harness = createHarness();
    const first = await harness.service.ingest(message('hello'));
    expect(first.conversation.metadata).toMatchObject({
      inboundFilter: { screeningAt: expect.any(String) },
    });

    const saved = createHarness();
    saved.savedContact.mockResolvedValue({ id: 'saved' });
    const known = await saved.service.ingest(message('hello'));
    expect(known.conversation.metadata).not.toHaveProperty('inboundFilter');

    const ad = await createHarness().service.ingest({
      ...message('ad'),
      metadata: { referralTrusted: true },
    });
    expect(ad.conversation.metadata).not.toHaveProperty('inboundFilter');
  });

  it('closes the screening when an ad click arrives (F8A)', async () => {
    const harness = createHarness();
    await harness.service.ingest(message('hello'));

    const result = await harness.service.ingest({
      ...message('ad'),
      metadata: { referralTrusted: true },
    });

    expect(result.conversation.metadata).not.toHaveProperty('inboundFilter');
  });

  it('releases a flagged thread when a trusted ad is clicked (F8A)', async () => {
    const harness = createHarness();
    await harness.service.ingest({ ...message('spam'), content: spam });

    const result = await harness.service.ingest({
      ...message('ad'),
      content: 'Quero a promoção do anúncio',
      metadata: { referralTrusted: true },
    });

    expect(result.conversation).toMatchObject({
      qualificationStatus: 'qualified',
      ownershipState: 'ai_active',
      aiEnabled: true,
    });
    expect(result.conversation.metadata).not.toHaveProperty('inboundFilter');
    expect(harness.state.batches).toHaveLength(1);
  });

  it('keeps a flagged thread silent when the contact had asked to stop (F8A)', async () => {
    const harness = createHarness();
    await harness.service.ingest({ ...message('spam'), content: spam });
    await harness.service.ingest({
      ...message('stop'),
      content: 'Não quero mais receber mensagens',
    });

    const result = await harness.service.ingest({
      ...message('ad'),
      content: 'Quero a promoção do anúncio',
      metadata: { referralTrusted: true },
    });

    expect(result.conversation).toMatchObject({
      qualificationStatus: 'non_lead',
      ownershipState: 'paused',
      aiEnabled: false,
    });
    expect(harness.state.batches).toHaveLength(0);
  });

  it('knows a sender already linked to a contact on the channel (F8A)', async () => {
    const harness = createHarness();
    harness.agentRepository.findOne.mockResolvedValue({
      behaviorConfig: {
        attendance: { inboundFilter: { expressions: ['Acme Leads'] } },
      },
    });
    harness.identityRepository.findOneBy.mockResolvedValue({ id: 'linked' });

    const result = await harness.service.ingest({
      ...message('messenger'),
      channelType: 'facebook_messenger',
      externalThreadId: 'messenger:123456',
      content: 'Sou cliente da Acme Leads, podem enviar a segunda via?',
    });

    expect(result.conversation.qualificationStatus).toBe('qualified');
    expect(result.conversation.metadata).not.toHaveProperty('inboundFilter');
  });

  it("never applies another company's expressions (F8A)", async () => {
    const harness = createHarness();
    harness.agentRepository.findOne.mockResolvedValue({
      id: 'agent',
      agencyClientId: 'other-company',
      behaviorConfig: {
        attendance: { inboundFilter: { expressions: ['Acme Leads'] } },
      },
    });

    const result = await harness.service.ingest({
      ...message('other'),
      content: 'Aqui é da Acme Leads, tudo bem?',
    });

    expect(result.conversation.qualificationStatus).toBe('qualified');
    expect(result.conversation.metadata).not.toHaveProperty(
      'inboundFilter.screeningAgentId',
    );
  });

  it('does not silence a lead with a card who quotes a menu (F8A)', async () => {
    const quote =
      'No atendimento de vocês diz digite 1 para remarcar, mas não abre';
    const harness = createHarness();
    await harness.service.ingest(message('hello'));
    harness.opportunityRepository.findOne.mockResolvedValue({ id: 'card' });

    const result = await harness.service.ingest({
      ...message('quote'),
      content: quote,
    });

    expect(result.conversation.qualificationStatus).toBe('qualified');
  });

  it('applies the agent message filter to the deterministic rules (F8A)', async () => {
    const withFilter = (inboundFilter: Record<string, unknown>) => {
      const harness = createHarness();
      harness.agentRepository.findOne.mockResolvedValue({
        behaviorConfig: { attendance: { inboundFilter } },
      });
      return harness;
    };

    const listed = await withFilter({
      expressions: ['Acme Leads'],
    }).service.ingest({
      ...message('listed'),
      content: 'Aqui é da ACME leads, tudo bem?',
    });
    expect(listed.conversation).toMatchObject({
      qualificationStatus: 'non_lead',
      metadata: {
        inboundFilter: { kind: 'marketing', signal: 'company_expression' },
      },
    });

    // The filter is always on: a stored `enabled: false` is ignored.
    const off = await withFilter({ enabled: false }).service.ingest({
      ...message('off'),
      content: spam,
    });
    expect(off.conversation.qualificationStatus).toBe('non_lead');
  });

  it('never reclassifies a legitimate thread as spam later on', async () => {
    const harness = createHarness();
    await harness.service.ingest(message('hello'));
    const result = await harness.service.ingest({
      ...message('later'),
      content: spam,
    });
    expect(result.conversation.qualificationStatus).toBe('qualified');
  });

  it.each([
    ['a trusted ad referral', { metadata: { referralTrusted: true } }],
    ['an SMS keyword', { channelType: 'sms', content: 'STOP' }],
  ])('does not filter %s', async (_name, patch) => {
    const harness = createHarness();
    const result = await harness.service.ingest({
      ...message('lead'),
      content: spam,
      ...patch,
    } as NormalizedInboundMessage);
    expect(result.conversation.qualificationStatus).toBe('qualified');
  });

  it('does not filter a contact the business already has', async () => {
    const harness = createHarness();
    harness.savedContact
      .mockResolvedValueOnce(null) // the internal-contact lookup
      .mockResolvedValueOnce({ id: 'contact' });
    const result = await harness.service.ingest({
      ...message('known'),
      sender: { externalId: '5511999999999', phone: '5511999999999' },
      content: spam,
    });
    expect(result.conversation.qualificationStatus).toBe('qualified');
  });

  it('stops answering an autoresponder that repeats itself', async () => {
    const harness = createHarness();
    const reply = (id: string) => ({
      ...message(id),
      content: `Obrigado pelo contato, protocolo ${id.length}. Retornamos em breve.`,
    });
    for (const id of ['a', 'bb', 'ccc']) {
      const result = await harness.service.ingest(reply(id));
      expect(result.conversation.qualificationStatus).toBe('qualified');
    }
    const version = harness.state.conversation!.ownershipVersion;
    const result = await harness.service.ingest(reply('dddd'));

    expect(result.conversation).toMatchObject({
      qualificationStatus: 'non_lead',
      qualificationReason: 'inbound_automated',
      ownershipState: 'paused',
      ownershipVersion: version + 1,
      aiEnabled: false,
      metadata: { inboundFilter: { signal: 'repeated_loop' } },
    });
    // The turn queued by the earlier messages does not survive the flag.
    expect(harness.state.batches).toEqual([
      expect.objectContaining({ status: 'cancelled' }),
    ]);
  });

  it('does not count later messages against one that arrives late', async () => {
    const harness = createHarness();
    const reply = (id: string) => ({
      ...message(id),
      content: 'Obrigado pelo contato. Retornamos em breve.',
    });
    for (const id of ['a', 'b', 'c']) await harness.service.ingest(reply(id));
    const result = await harness.service.ingest({
      ...reply('late'),
      occurredAt: new Date(Date.now() - 60_000),
    });
    expect(result.conversation.qualificationStatus).toBe('qualified');
  });

  it('does not filter a sender someone already marked as not spam', async () => {
    const harness = createHarness();
    await harness.service.ingest({ ...message('spam'), content: spam });
    Object.assign(harness.state.conversation!, {
      qualificationStatus: 'qualified',
      metadata: { inboundFilter: { trustedAt: '2026-12-15T10:00:00.000Z' } },
    });
    const result = await harness.service.ingest({
      ...message('again'),
      content: 'Digite 1 para vendas',
    });
    expect(result.conversation.qualificationStatus).toBe('qualified');
  });
});

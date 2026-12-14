import { CrmOpportunityEntity } from '../../../crm/entities/crm-opportunity.entity';
import { ContactEntity } from '../../../contacts/entities/contact.entity';
import { InboxChannelEntity } from '../../entities/inbox-channel.entity';
import { InboxConversationEntity } from '../../entities/inbox-conversation.entity';
import { InboxConversationEventEntity } from '../../entities/inbox-conversation-event.entity';
import { InboxDomainOutboxEntity } from '../../entities/inbox-domain-outbox.entity';
import { InboxMediaAssetEntity } from '../../entities/inbox-media-asset.entity';
import { InboxMessageEntity } from '../../entities/inbox-message.entity';
import { InboxProcessingBatchEntity } from '../../entities/inbox-processing-batch.entity';
import { InboxSettingsEntity } from '../../entities/inbox-settings.entity';
import { IgnoredInboxContactError } from '../../services/ignored-inbox-contacts';
import { InboundMessageIngestionService } from './inbound-message-ingestion.service';
import type { NormalizedInboundMessage } from '../types/normalized-inbound-message';

function createHarness(
  internalContact = false,
  activationPolicy?: { evaluate: jest.Mock },
) {
  const settingsRepository = { findOne: jest.fn().mockResolvedValue(null) };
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
      async ({ where }) => {
        if (!where.direction)
          return (
            state.messages.find(
              (item) => item.externalMessageId === where.externalMessageId,
            ) ?? null
          );
        const before = where.occurredAt.type === 'lessThanOrEqual';
        const matches = state.messages
          .filter(
            (item) =>
              item.direction === where.direction &&
              (before
                ? item.occurredAt <= where.occurredAt.value
                : item.occurredAt > where.occurredAt.value),
          )
          .sort((a, b) => b.occurredAt - a.occurredAt);
        return matches[0] ?? null;
      },
    ),
    save: jest.fn(async (value) => {
      await baseRepository.save(value);
      if (!state.messages.includes(value)) state.messages.push(value);
      return value;
    }),
  };
  const conversationRepository = {
    ...baseRepository,
    findOne: jest.fn(async () => state.conversation),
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
  const opportunityRepository = {
    createQueryBuilder: jest.fn().mockReturnThis(),
    setFindOptions: jest.fn().mockReturnThis(),
    setLock: jest.fn().mockReturnThis(),
    getMany: jest.fn().mockResolvedValue([]),
    update: jest.fn(),
  };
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
      if (entity === InboxSettingsEntity)
        return settingsRepository;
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
  const opportunityCommands = {
    recordCommercialRefusalWithinTransaction: jest.fn(),
  };
  return {
    state,
    settingsRepository,
    service: new InboundMessageIngestionService(
      dataSource as never,
      notification as never,
      activationPolicy as never,
      undefined,
      undefined,
      opportunityCommands as never,
    ),
    notification,
    activationPolicy,
    opportunityCommands,
    opportunityRepository,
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

describe('InboundMessageIngestionService durable invariants', () => {
  it('disqualifies and closes a clear first-message refusal before creating an agent batch', async () => {
    const harness = createHarness();
    const result = await harness.service.ingest({
      ...message('declined'),
      content: 'Não quero nada, obrigado!',
    });
    expect(result.conversation).toMatchObject({
      qualificationStatus: 'disqualified',
      qualificationReason: 'commercial_refusal',
      status: 'closed',
      ownershipState: 'closed',
      aiEnabled: false,
    });
    expect(result.conversation.metadata).not.toHaveProperty('leadflowOutboundOptOut');
    expect(harness.state.batches).toHaveLength(0);
  });

  it.each([
    ['Não, obrigado, não preciso.', 'no_longer_interested'],
    ['Cliquei sem querer, valeu.', 'wrong_contact'],
  ])('stops card outreach on %j before the agent decides', async (content, refusalKind) => {
    const harness = createHarness();
    await harness.service.ingest(message('previous'));
    harness.opportunityRepository.getMany.mockResolvedValue([{
      id: 'card',
      followMode: 'automatic',
      followMessage: 'Tudo bem?',
      metadata: { followUp: { texts: { d1: 'Passando de novo' } }, keep: 1 },
    }]);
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
          refusalKind,
          sourceMessageId: result.message.id,
        },
      },
    });
    expect(retry.deduplicated).toBe(true);
    expect(harness.opportunityRepository.update).toHaveBeenCalledTimes(1);
    expect(harness.opportunityRepository.update).toHaveBeenCalledWith('card', {
      followMode: 'disabled',
      followMessage: null,
      nextFollowUpAt: null,
      rowVersion: expect.any(Function),
      metadata: {
        keep: 1,
        followUp: expect.objectContaining({
          texts: expect.objectContaining({ d0: null, d1: null }),
          stopped: expect.objectContaining({ reason: 'refusal_recognized', refusalKind }),
        }),
      },
    });
    expect(harness.opportunityCommands.recordCommercialRefusalWithinTransaction)
      .not.toHaveBeenCalled();
  });

  it.each([
    ['Anotado! Mais alguma coisa?', 'Não quero nada, obrigado!', false],
    ['Quer adicionar uma bebida?', 'Não quero', false],
    ['Pedido anotado.', 'Não quero nada, obrigado!', true],
  ])(
    'reads %j before treating %j as a refusal of the relationship',
    async (question, content, refused) => {
      const harness = createHarness();
      await harness.service.ingest(message('previous'));
      harness.state.messages.push({
        direction: 'outbound',
        content: question,
        occurredAt: new Date(),
      });

      const result = await harness.service.ingest({
        ...message('answer'),
        content,
      });

      expect(result.conversation.status).toBe(refused ? 'closed' : 'new');
      expect(
        'leadflowOutreachStopped' in (result.conversation.metadata ?? {}),
      ).toBe(refused);
      expect(
        harness.opportunityCommands.recordCommercialRefusalWithinTransaction,
      ).toHaveBeenCalledTimes(refused ? 1 : 0);
    },
  );

  it('records the refusal on an existing lead once and keeps a repeated refusal closed', async () => {
    const harness = createHarness();
    await harness.service.ingest(message('initial'));
    const input = { ...message('declined'), content: 'Não tenho interesse.' };
    const result = await harness.service.ingest(input);
    const retry = await harness.service.ingest(input);
    const repeated = await harness.service.ingest({
      ...input,
      externalMessageId: 'declined-again',
    });

    expect(result.conversation).toMatchObject({
      qualificationStatus: 'disqualified',
      status: 'closed',
      ownershipVersion: 2,
    });
    expect(retry.deduplicated).toBe(true);
    expect(repeated.conversation.status).toBe('closed');
    expect(harness.opportunityCommands.recordCommercialRefusalWithinTransaction)
      .toHaveBeenCalledTimes(1);
    expect(harness.state.batches[0].messageCount).toBe(1);
  });

  it.each([
    'Não tenho interesse nesse plano, mas quero ver o outro',
    'Agora não, obrigado',
    'Não quero esse sabor',
    'Quero cancelar a consulta',
    'Não tenho interesse?',
  ])('keeps a conversation eligible after %s', async (content) => {
    const harness = createHarness();
    const result = await harness.service.ingest({ ...message('reply'), content });
    expect(result.conversation.qualificationStatus).toBe('qualified');
    expect(result.conversation.metadata).not.toHaveProperty('leadflowOutreachStopped');
    expect(harness.opportunityRepository.update).not.toHaveBeenCalled();
    expect(harness.state.batches).toHaveLength(1);
  });

  it.each(['Não tenho interesse.', 'Não quero mais.'])('preserves the newer inbound intent when %j arrives out of order', async (content) => {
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
    expect(result.conversation.metadata).not.toHaveProperty('leadflowOutreachStopped');
    expect(harness.opportunityRepository.update).not.toHaveBeenCalled();
    expect(harness.opportunityCommands.recordCommercialRefusalWithinTransaction)
      .not.toHaveBeenCalled();
  });

  it.each([
    ['whatsapp', '+55 (11) 99999-9999', 'whatsapp:5511999999999'],
    ['sms', '+15550001111', 'sms:15550001111'],
    ['instagram', 'instagram:profile-1:sender-1', 'instagram:profile-1:sender-1'],
    ['facebook_messenger', 'facebook_messenger:page-1:sender-1', 'facebook_messenger:page-1:sender-1'],
  ] as const)('discards ignored %s contacts in the channel scope before side effects', async (channelType, externalThreadId, key) => {
    const activation = { evaluate: jest.fn() };
    const harness = createHarness(false, activation);
    harness.settingsRepository.findOne.mockResolvedValue({
      ignoredContacts: { [key]: { key, channel: channelType, label: '@old-name' } },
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
    expect(harness.state).toEqual({ conversation: null, messages: [], batches: [] });
    expect(activation.evaluate).not.toHaveBeenCalled();
    expect(harness.notification.publishInboundMessage).not.toHaveBeenCalled();
  });

  it('keeps social sender IDs isolated by the receiving account', async () => {
    const harness = createHarness();
    const key = 'instagram:profile-1:sender-1';
    harness.settingsRepository.findOne.mockResolvedValue({
      ignoredContacts: { [key]: { key, channel: 'instagram', label: '@contato' } },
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
      ignoredContacts: { [key]: { key, channel: 'sms', label: '+15550001111' } },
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
    expect(refusal.conversation.status).toBe('closed');
    expect(refusal.conversation.metadata).toHaveProperty('leadflowOutreachStopped');
    refusal.conversation.metadata = { ...refusal.conversation.metadata, keep: 'me' };

    const result = await harness.service.ingest(message('wamid.stop-return'));

    expect(result.conversation.status).toBe('new');
    expect(result.conversation.metadata).toMatchObject({ keep: 'me' });
    expect(result.conversation.metadata).not.toHaveProperty(
      'leadflowOutreachStopped',
    );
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

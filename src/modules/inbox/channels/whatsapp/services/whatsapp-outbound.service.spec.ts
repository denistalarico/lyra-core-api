import { WhatsAppOutboundService } from './whatsapp-outbound.service';

describe('WhatsAppOutboundService idempotency', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each(['agency', 'client_area'] as const)(
    'does not send a second Meta request when the human reply is retried with the same key (%s)',
    async (surface) => {
      const companyScope =
        surface === 'client_area'
          ? {
              agencyClientId: 'client',
              companyContextId: 'company',
              scopeKind: 'company',
            }
          : {
              agencyClientId: null,
              companyContextId: null,
              scopeKind: 'agency',
            };
      const channel = {
        id: 'channel',
        tenantId: 'tenant',
        workspaceId: 'workspace',
        type: 'whatsapp',
        provider: 'meta',
        status: 'active',
        externalPhoneNumberId: 'phone-test',
        accessTokenEncrypted: 'encrypted',
        metadata: {},
        ...companyScope,
      };
      const conversation = {
        id: 'conversation',
        tenantId: 'tenant',
        workspaceId: 'workspace',
        channelId: 'channel',
        contactId: null,
        ownershipState: 'human_active',
        lastMessagePreview: null,
        lastMessageAt: null,
        ...companyScope,
      };
      let storedMessage: Record<string, unknown> | null = null;
      const messagesRepository = {
        findOne: jest.fn().mockImplementation(() => storedMessage),
        createQueryBuilder: jest.fn(() => {
          const queryBuilder = {
            innerJoin: jest.fn(),
            where: jest.fn(),
            andWhere: jest.fn(),
            getOne: jest.fn(() => Promise.resolve(storedMessage)),
          };
          queryBuilder.innerJoin.mockReturnValue(queryBuilder);
          queryBuilder.where.mockReturnValue(queryBuilder);
          queryBuilder.andWhere.mockReturnValue(queryBuilder);
          return queryBuilder;
        }),
        create: jest.fn((value: Record<string, unknown>) => ({
          id: 'message',
          ...value,
        })),
        save: jest.fn((value: Record<string, unknown>) => {
          storedMessage = value;
          return Promise.resolve(value);
        }),
      };
      const manager = {
        getRepository: jest.fn().mockReturnValue({
          save: jest.fn((value: unknown) => Promise.resolve(value)),
          update: jest.fn(() => Promise.resolve({ affected: 1 })),
        }),
      };
      const dataSource = {
        query: jest.fn().mockResolvedValue([
          {
            policy_outcome: 'allowed',
            status: 'claimed',
            reply_enabled: true,
          },
        ]),
        transaction: jest.fn(
          (callback: (value: typeof manager) => Promise<unknown>) =>
            callback(manager),
        ),
      };
      const service = new WhatsAppOutboundService(
        dataSource as never,
        { findOne: jest.fn().mockResolvedValue(channel) } as never,
        { findOne: jest.fn().mockResolvedValue(conversation) } as never,
        messagesRepository as never,
        { decrypt: jest.fn().mockReturnValue('test-access-token') } as never,
        {
          uploadRawFile: jest
            .fn()
            .mockResolvedValue({ url: 'https://files.test/x', path: 'x' }),
        } as never,
        {
          authorize: jest.fn((to: string) => ({
            canonicalE164: `+${to.replace(/^\+/, '')}`,
            transportRecipient: to.replace(/^\+/, ''),
            recipientHash: 'a'.repeat(64),
            recipientMasked: '+55******9999',
          })),
        } as never,
        {
          reserve: jest.fn().mockResolvedValue({}),
          started: jest.fn(),
          succeeded: jest.fn(),
          failed: jest.fn(),
          replay: jest.fn(),
        } as never,
      );
      const fetchMock = jest
        .spyOn(global, 'fetch')
        .mockImplementation(() =>
          Promise.resolve(
            Response.json({ messages: [{ id: 'wamid.synthetic' }] }),
          ),
        );
      const input = {
        ctx: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          userId: 'operator',
          role: surface === 'client_area' ? 'client_area_actor' : 'manager',
          ...(surface === 'client_area'
            ? {
                managedContext: {
                  productKey: 'leadflow' as const,
                  operatingMode: 'client' as const,
                  clientId: 'client',
                  companyContextId: 'company',
                  managedTenantId: 'managed',
                },
              }
            : {}),
        },
        channelId: 'channel',
        conversationId: 'conversation',
        to: '5511999999999',
        text: 'Resposta humana sintética',
        idempotencyKey: 'human-reply:test:1',
      };
      const first = await service.sendText(input);
      const second = await service.sendText(input);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(second.message).toBe(first.message);
      expect(first.message).toMatchObject({
        senderType: 'user',
        senderUserId: 'operator',
      });

      storedMessage = null;
      conversation.ownershipState = 'ai_active';
      Object.assign(conversation, { aiEnabled: true, ownershipVersion: 4 });
      const agentInput = {
        ...input,
        ctx: { ...input.ctx, userId: undefined },
        text: 'Resposta automática sintética',
        idempotencyKey: 'agent-reply:test:1',
        agentId: 'agent',
        ownershipVersion: 4,
        decisionId: 'decision',
        policyVersion: 'inbox-autonomy-policy-v1',
      };
      const agentFirst = await service.sendAgentText(agentInput);
      const agentReplay = await service.sendAgentText(agentInput);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(agentReplay.message).toBe(agentFirst.message);
      expect(agentFirst.message).toMatchObject({
        senderType: 'agent',
        senderAgentId: 'agent',
        idempotencyKey: 'agent-reply:test:1',
      });

      dataSource.query.mockResolvedValueOnce([]);
      await expect(
        service.sendAgentText({
          ...agentInput,
          idempotencyKey: 'agent-reply:without-policy',
        }),
      ).rejects.toThrow('Automatic reply blocked by governed policy.');
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );
});

describe('WhatsAppOutboundService automation window', () => {
  afterEach(() => jest.restoreAllMocks());

  const conversation = {
    id: 'conversation',
    tenantId: 'tenant',
    workspaceId: 'workspace',
    channelId: 'channel',
    externalThreadId: '5511999999999',
    ownershipState: 'ai_active',
    aiEnabled: true,
  };

  function build(lastInboundAt: Date | null) {
    const service = new WhatsAppOutboundService(
      {} as never,
      {} as never,
      { findOne: jest.fn().mockResolvedValue(conversation) } as never,
      {
        findOne: jest
          .fn()
          .mockResolvedValue(
            lastInboundAt
              ? { id: 'inbound-1', occurredAt: lastInboundAt }
              : null,
          ),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    return service;
  }

  it('uses free-form text only inside the rolling 24-hour window', async () => {
    const service = build(new Date(Date.now() - 60 * 60 * 1_000));
    const sendText = jest
      .spyOn(service as never, 'sendTextForActor' as never)
      .mockResolvedValue({
        message: { id: 'message-text', status: 'sent' },
      } as never);

    await service.sendAutomationMessage({
      tenantId: 'tenant',
      workspaceId: 'workspace',
      conversationId: 'conversation',
      automationId: 'automation',
      idempotencyKey: 'followup-1',
      text: 'Podemos continuar?',
      templateRef: 'followup_v1',
    });

    expect(sendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Podemos continuar?' }),
      { type: 'automation', automationId: 'automation' },
    );
  });

  it('uses the configured template outside the 24-hour window', async () => {
    const service = build(new Date(Date.now() - 25 * 60 * 60 * 1_000));
    const sendTemplate = jest
      .spyOn(service as never, 'sendAutomationTemplate' as never)
      .mockResolvedValue({
        message: { id: 'message-template', status: 'sent' },
      } as never);

    await service.sendAutomationMessage({
      tenantId: 'tenant',
      workspaceId: 'workspace',
      conversationId: 'conversation',
      automationId: 'automation',
      idempotencyKey: 'followup-1',
      text: 'Texto livre bloqueado',
      templateRef: 'followup_v1',
    });

    expect(sendTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ templateRef: 'followup_v1' }),
    );
  });

  it('does not treat an uncertain idempotent replay as confirmed', async () => {
    const service = build(new Date(Date.now() - 60 * 60 * 1_000));
    jest
      .spyOn(service as never, 'sendTextForActor' as never)
      .mockResolvedValue({
        message: { id: 'message-pending', status: 'pending' },
      } as never);

    await expect(
      service.sendAutomationMessage({
        tenantId: 'tenant',
        workspaceId: 'workspace',
        conversationId: 'conversation',
        automationId: 'automation',
        idempotencyKey: 'followup-uncertain',
        text: 'Podemos continuar?',
      }),
    ).rejects.toThrow('Automation message delivery is not confirmed.');
  });

  it('fails closed outside the window when no template is configured', async () => {
    const service = build(new Date(Date.now() - 25 * 60 * 60 * 1_000));
    await expect(
      service.sendAutomationMessage({
        tenantId: 'tenant',
        workspaceId: 'workspace',
        conversationId: 'conversation',
        automationId: 'automation',
        idempotencyKey: 'followup-1',
        text: 'Texto livre bloqueado',
      }),
    ).rejects.toThrow(
      'whatsapp_template_required_outside_customer_service_window',
    );
  });

  it('lets an order notice leave while a person attends, nothing else', async () => {
    const service = build(new Date(Date.now() - 60 * 60 * 1_000));
    conversation.ownershipState = 'human_active';
    const sendText = jest
      .spyOn(service as never, 'sendTextForActor' as never)
      .mockResolvedValue({
        message: { id: 'message-text', status: 'sent' },
      } as never);
    const send = (transactional?: boolean) =>
      service.sendAutomationMessage({
        tenantId: 'tenant',
        workspaceId: 'workspace',
        conversationId: 'conversation',
        automationId: 'automation',
        idempotencyKey: 'fulfillment-1',
        text: 'Seu pedido saiu.',
        transactional,
      });

    await expect(send()).rejects.toThrow('conversation ownership');
    await send(true);
    conversation.ownershipState = 'ai_active';

    expect(sendText).toHaveBeenCalledTimes(1);
    expect(sendText).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ transactional: true }),
    );
  });

  it('carries the ordered parameters through to the template send', async () => {
    const service = build(new Date(Date.now() - 25 * 60 * 60 * 1_000));
    const sendTemplate = jest
      .spyOn(service as never, 'sendAutomationTemplate' as never)
      .mockResolvedValue({
        message: { id: 'message-template', status: 'sent' },
      } as never);

    await service.sendAutomationMessage({
      tenantId: 'tenant',
      workspaceId: 'workspace',
      conversationId: 'conversation',
      automationId: 'automation',
      idempotencyKey: 'reminder-1',
      text: 'Texto livre bloqueado',
      templateRef: 'lembrete_v1',
      templateParameters: ['Marina', '14:30'],
    });

    expect(sendTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ parameters: ['Marina', '14:30'] }),
    );
  });
});

describe('WhatsAppOutboundService template components', () => {
  afterEach(() => jest.restoreAllMocks());

  function callMeta(parameters?: readonly string[]) {
    const service = new WhatsAppOutboundService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {
        authorize: jest
          .fn()
          .mockReturnValue({ transportRecipient: '5511999999999' }),
      } as never,
      {} as never,
    );
    const fetchMock = jest.spyOn(global, 'fetch' as never).mockResolvedValue({
      ok: true,
      json: async () => ({ messages: [{ id: 'wamid.1' }] }),
    } as never);

    return {
      fetchMock,
      send: () =>
        (
          service as unknown as {
            sendTemplateToMeta: (input: unknown) => Promise<unknown>;
          }
        ).sendTemplateToMeta({
          phoneNumberId: 'phone-1',
          accessToken: 'token',
          to: '5511999999999',
          expectedTo: '5511999999999',
          templateRef: 'lembrete_v1',
          language: 'pt_BR',
          parameters,
        }),
    };
  }

  it('sends the body parameters Meta matches by position', async () => {
    const { fetchMock, send } = callMeta(['Marina', '14:30']);

    await send();

    const body = JSON.parse(
      (fetchMock.mock.calls[0][1] as { body: string }).body,
    );
    expect(body.template.components).toEqual([
      {
        type: 'body',
        parameters: [
          { type: 'text', text: 'Marina' },
          { type: 'text', text: '14:30' },
        ],
      },
    ]);
  });

  it('omits components entirely for a template with no variables', async () => {
    // Meta rejects an empty `components` array as readily as a missing
    // parameter, so the body of a variable-free template must not change.
    const { fetchMock, send } = callMeta([]);

    await send();

    const body = JSON.parse(
      (fetchMock.mock.calls[0][1] as { body: string }).body,
    );
    expect(body.template).toEqual({
      name: 'lembrete_v1',
      language: { code: 'pt_BR' },
    });
  });
});

describe('WhatsAppOutboundService blocked contact (§8B.4)', () => {
  const conversation = {
    id: 'conversation',
    tenantId: 'tenant',
    workspaceId: 'workspace',
    agencyClientId: null,
    companyContextId: null,
    scopeKind: 'agency',
    channelId: 'channel',
    source: 'whatsapp',
    externalThreadId: '5511999999999',
    ownershipState: 'ai_active',
    aiEnabled: true,
    metadata: {},
  };
  const channel = {
    id: 'channel',
    tenantId: 'tenant',
    workspaceId: 'workspace',
    agencyClientId: null,
    companyContextId: null,
    scopeKind: 'agency',
    externalPhoneNumberId: 'phone',
    accessTokenEncrypted: 'token',
  };

  function build(existing: typeof conversation | null) {
    const conversations = {
      findOne: jest.fn().mockResolvedValue(existing),
      save: jest.fn(),
    };
    const messages = {
      findOne: jest.fn().mockResolvedValue(null),
      save: jest.fn(),
    };
    const service = new WhatsAppOutboundService(
      {
        manager: {
          getRepository: () => ({
            findOne: jest.fn().mockResolvedValue({
              ignoredContacts: { 'whatsapp:5511999999999': {} },
            }),
          }),
        },
      } as never,
      { findOne: jest.fn().mockResolvedValue(channel) } as never,
      conversations as never,
      messages as never,
      { decrypt: jest.fn().mockReturnValue('token') } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    return { service, conversations, messages };
  }

  const send = (service: WhatsAppOutboundService) =>
    service.sendText({
      ctx: { tenantId: 'tenant', workspaceId: 'workspace', userId: 'user' },
      channelId: 'channel',
      to: '5511999999999',
      text: 'Oi',
    });

  it('sends no template outside the window', async () => {
    const { service, messages } = build(conversation);
    await expect(
      service.sendAutomationMessage({
        tenantId: 'tenant',
        workspaceId: 'workspace',
        conversationId: 'conversation',
        automationId: 'automation',
        idempotencyKey: 'reminder',
        text: 'Lembrete',
        templateRef: 'lembrete_v1',
      }),
    ).rejects.toThrow('inbox_contact_blocked');
    expect(messages.save).not.toHaveBeenCalled();
  });

  it('sends no text to it, and opens no conversation for its number', async () => {
    for (const existing of [conversation, null]) {
      const { service, conversations, messages } = build(existing);
      await expect(send(service)).rejects.toThrow('inbox_contact_blocked');
      expect(conversations.save).not.toHaveBeenCalled();
      expect(messages.save).not.toHaveBeenCalled();
    }
  });
});

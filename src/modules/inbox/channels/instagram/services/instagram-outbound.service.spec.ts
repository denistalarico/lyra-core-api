/* eslint-disable @typescript-eslint/no-base-to-string, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return -- focused service/repository doubles expose dynamic Jest values */
import { BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import { InboxChannelEntity } from '../../../entities/inbox-channel.entity';
import { InboxConversationEntity } from '../../../entities/inbox-conversation.entity';
import { InboxMessageEntity } from '../../../entities/inbox-message.entity';
import {
  INSTAGRAM_MESSAGING_WINDOW_CLOSED,
  InstagramOutboundService,
} from './instagram-outbound.service';

describe('InstagramOutboundService', () => {
  const originalFetch = global.fetch;
  const originalHumanAgentFlag = process.env.INBOX_META_HUMAN_AGENT_TAG_ENABLED;

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalHumanAgentFlag === undefined) {
      delete process.env.INBOX_META_HUMAN_AGENT_TAG_ENABLED;
    } else {
      process.env.INBOX_META_HUMAN_AGENT_TAG_ENABLED = originalHumanAgentFlag;
    }
    jest.restoreAllMocks();
  });

  it('sends nothing to a blocked contact', async () => {
    const harness = createHarness();
    harness.conversation.source = 'instagram';
    harness.blockList.mockResolvedValue({
      ignoredContacts: { [harness.conversation.externalThreadId!]: {} },
    });
    global.fetch = jest.fn();

    await expect(
      harness.service.sendText({
        ctx: {
          tenantId: 'tenant-1',
          workspaceId: 'workspace-1',
          userId: 'user-1',
        },
        channelId: 'channel-1',
        conversationId: 'conversation-1',
        to: harness.conversation.externalThreadId!,
        text: 'Oi',
      }),
    ).rejects.toThrow('inbox_contact_blocked');
    expect(global.fetch).not.toHaveBeenCalled();
    expect(harness.messagesRepository.save).not.toHaveBeenCalled();
  });

  it('delivers text through the Instagram Messages API and persists the Meta id', async () => {
    const harness = createHarness();
    const loggerErrorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const fetchMock = jest.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          recipient_id: 'ig-scoped-user',
          message_id: 'ig-message-1',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    global.fetch = fetchMock;

    const result = await harness.service.sendText({
      ctx: {
        tenantId: 'tenant-1',
        workspaceId: 'workspace-1',
        userId: 'user-1',
      },
      channelId: 'channel-1',
      conversationId: 'conversation-1',
      to: harness.conversation.externalThreadId!,
      text: 'Olá pelo Instagram',
      idempotencyKey: 'instagram-text-1',
    });

    expect(fetchMock).toHaveBeenCalledWith(
      'https://graph.instagram.com/v24.0/ig-professional-account/messages',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer decrypted-token',
        }),
        body: JSON.stringify({
          recipient: { id: 'ig-scoped-user' },
          message: { text: 'Olá pelo Instagram' },
        }),
      }),
    );
    expect(result.message).toMatchObject({
      externalMessageId: 'ig-message-1',
      status: 'sent',
      content: 'Olá pelo Instagram',
    });
    expect(harness.conversation).toMatchObject({
      status: 'open',
      lastMessagePreview: 'Olá pelo Instagram',
    });
    expect(loggerErrorSpy).not.toHaveBeenCalled();
  });

  it('takes the thread advisory lock before recording the Meta message id', async () => {
    const harness = createHarness();
    global.fetch = jest.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          recipient_id: 'ig-scoped-user',
          message_id: 'ig-message-1',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    await harness.service.sendText({
      ctx: {
        tenantId: 'tenant-1',
        workspaceId: 'workspace-1',
        userId: 'user-1',
      },
      channelId: 'channel-1',
      conversationId: 'conversation-1',
      to: harness.conversation.externalThreadId!,
      text: 'Olá pelo Instagram',
      idempotencyKey: 'instagram-text-lock',
    });

    expect(harness.manager.query).toHaveBeenCalledWith(
      expect.stringContaining('pg_advisory_xact_lock'),
      [
        'tenant-1:workspace-1:channel-1:instagram:ig-professional-account:ig-scoped-user',
      ],
    );
  });

  it('routes Facebook Login channels through the Page Messages API', async () => {
    const harness = createHarness({
      externalPageId: 'facebook-page-id',
      metadata: { authorizationMethod: 'facebook_login' },
    });
    const loggerErrorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const fetchMock = jest.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          recipient_id: 'ig-scoped-user',
          message_id: 'ig-message-facebook-1',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    global.fetch = fetchMock;

    await harness.service.sendText({
      ctx: {
        tenantId: 'tenant-1',
        workspaceId: 'workspace-1',
        userId: 'user-1',
      },
      channelId: 'channel-1',
      conversationId: 'conversation-1',
      to: harness.conversation.externalThreadId!,
      text: 'Olá via Facebook Login',
    });

    expect(fetchMock).toHaveBeenCalledWith(
      'https://graph.facebook.com/v24.0/facebook-page-id/messages',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer decrypted-token',
        }),
        body: JSON.stringify({
          recipient: { id: 'ig-scoped-user' },
          message: { text: 'Olá via Facebook Login' },
        }),
      }),
    );
    expect(loggerErrorSpy).not.toHaveBeenCalled();
  });

  it('logs only sanitized Meta diagnostics for Facebook Login failures', async () => {
    const harness = createHarness({
      externalPageId: 'facebook-page-id',
      metadata: { authorizationMethod: 'facebook_login' },
    });
    const loggerErrorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    global.fetch = jest.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            message:
              'Permission denied. Authorization: Bearer decrypted-token; recipient=ig-scoped-user; app_secret=meta-app-secret; oauth_code=private-oauth-code; credentialsEncrypted=encrypted-token; channelId=channel-1; conversationId=conversation-1; https://graph.facebook.com/v24.0/facebook-page-id/messages?access_token=decrypted-token',
            type: 'OAuthException',
            code: 100,
            error_subcode: 2018001,
            fbtrace_id: 'private-trace',
          },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const error = await harness.service
      .sendText({
        ctx: {
          tenantId: 'tenant-1',
          workspaceId: 'workspace-1',
          userId: 'user-1',
        },
        channelId: 'channel-1',
        conversationId: 'conversation-1',
        to: harness.conversation.externalThreadId!,
        text: 'Olá via Facebook Login',
      })
      .catch((caught: unknown) => caught);

    expect(error).toEqual(
      new BadRequestException('Não foi possível enviar pelo canal Instagram.'),
    );
    expect(loggerErrorSpy).toHaveBeenCalledWith(
      'Meta Instagram outbound failed',
      expect.objectContaining({
        operation: 'sendInstagramMessageViaFacebookLogin',
        status: 400,
        type: 'OAuthException',
        code: 100,
        subcode: 2018001,
        message: expect.stringContaining('Permission denied.'),
      }),
    );

    const diagnostic = loggerErrorSpy.mock.calls[0][1] as Record<
      string,
      unknown
    >;
    expect(Object.keys(diagnostic).sort()).toEqual(
      ['operation', 'status', 'type', 'code', 'subcode', 'message'].sort(),
    );
    const serializedLog = JSON.stringify(loggerErrorSpy.mock.calls);
    for (const sensitiveValue of [
      'decrypted-token',
      'ig-scoped-user',
      'Authorization',
      'meta-app-secret',
      'private-oauth-code',
      'encrypted-token',
      'channel-1',
      'conversation-1',
      'facebook-page-id',
      'private-trace',
    ]) {
      expect(serializedLog).not.toContain(sensitiveValue);
    }
  });

  it('uses the Meta-documented love reaction payload', async () => {
    const harness = createHarness();
    const fetchMock = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ recipient_id: 'ig-scoped-user' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    global.fetch = fetchMock;

    await expect(
      harness.service.deliverReaction({
        conversation: harness.conversation,
        message: {
          channelId: 'channel-1',
          externalMessageId: 'ig-message-inbound',
        } as InboxMessageEntity,
        emoji: '❤️',
      }),
    ).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/ig-professional-account/messages'),
      expect.objectContaining({
        body: JSON.stringify({
          recipient: { id: 'ig-scoped-user' },
          sender_action: 'react',
          payload: {
            message_id: 'ig-message-inbound',
            reaction: 'love',
          },
        }),
      }),
    );
  });

  it('does not expose a channel from another managed client context', async () => {
    const harness = createHarness({
      agencyClientId: 'client-a',
      companyContextId: 'company-a',
      scopeKind: 'company',
    });

    await expect(
      harness.service.sendText({
        ctx: {
          tenantId: 'tenant-1',
          workspaceId: 'workspace-1',
          userId: 'user-1',
          managedContext: {
            productKey: 'leadflow',
            operatingMode: 'client',
            clientId: 'client-b',
            companyContextId: 'company-b',
            managedTenantId: null,
          },
        },
        channelId: 'channel-1',
        conversationId: 'conversation-1',
        to: 'ig-scoped-user',
        text: 'não deve sair',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  describe('standard messaging window', () => {
    it('blocks text when the latest inbound message is older than 24 hours', async () => {
      process.env.INBOX_META_HUMAN_AGENT_TAG_ENABLED = 'false';
      const harness = createHarness();
      harness.messagesRepository.findOne.mockImplementation(
        ({ where }: { where: Record<string, unknown> }) =>
          Promise.resolve(
            where.direction === 'inbound'
              ? lastInboundMessage(Date.now() - 25 * 60 * 60 * 1_000)
              : null,
          ),
      );
      global.fetch = jest.fn();

      await expect(
        harness.service.sendText({
          ctx: {
            tenantId: 'tenant-1',
            workspaceId: 'workspace-1',
            userId: 'user-1',
          },
          channelId: 'channel-1',
          conversationId: 'conversation-1',
          to: 'ig-scoped-user',
          text: 'fora da janela',
        }),
      ).rejects.toThrow(INSTAGRAM_MESSAGING_WINDOW_CLOSED);
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('blocks media when the contact never opened the window', async () => {
      const harness = createHarness();
      harness.messagesRepository.findOne.mockResolvedValue(null);
      global.fetch = jest.fn();

      await expect(
        harness.service.sendMedia({
          ctx: {
            tenantId: 'tenant-1',
            workspaceId: 'workspace-1',
            userId: 'user-1',
          },
          channelId: 'channel-1',
          conversationId: 'conversation-1',
          to: 'ig-scoped-user',
          file: {
            originalname: 'foto.jpg',
            mimetype: 'image/jpeg',
            buffer: Buffer.from('image'),
            size: 5,
          } as Express.Multer.File,
        }),
      ).rejects.toThrow(INSTAGRAM_MESSAGING_WINDOW_CLOSED);
      expect(harness.filesService.uploadRawFile).not.toHaveBeenCalled();
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('allows the send inside the rolling 24-hour window', async () => {
      const harness = createHarness();
      global.fetch = jest.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            recipient_id: 'ig-scoped-user',
            message_id: 'ig-message-window-open',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      await expect(
        harness.service.sendText({
          ctx: {
            tenantId: 'tenant-1',
            workspaceId: 'workspace-1',
            userId: 'user-1',
          },
          channelId: 'channel-1',
          conversationId: 'conversation-1',
          to: 'ig-scoped-user',
          text: 'dentro da janela',
        }),
      ).resolves.toMatchObject({
        message: { status: 'sent' },
      });
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });
  });

  it('normalizes browser audio before exposing it to the Instagram Send API', async () => {
    const harness = createHarness();
    process.env.API_PUBLIC_URL = 'https://api.example.com';
    global.fetch = jest.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          recipient_id: 'ig-scoped-user',
          message_id: 'ig-audio-1',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const browserFile = {
      originalname: 'audio.webm',
      mimetype: 'audio/webm;codecs=opus',
      buffer: Buffer.from('browser-audio'),
      size: 13,
    } as Express.Multer.File;

    try {
      const result = await harness.service.sendMedia({
        ctx: {
          tenantId: 'tenant-1',
          workspaceId: 'workspace-1',
          userId: 'user-1',
        },
        channelId: 'channel-1',
        conversationId: 'conversation-1',
        to: 'ig-scoped-user',
        file: browserFile,
        idempotencyKey: 'instagram-audio-1',
      });

      expect(harness.audioNormalizer.normalize).toHaveBeenCalledWith(
        browserFile,
      );
      expect(harness.filesService.uploadRawFile).toHaveBeenCalledWith(
        expect.objectContaining({
          file: expect.objectContaining({
            originalname: 'audio.m4a',
            mimetype: 'audio/mp4',
          }),
        }),
      );
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/ig-professional-account/messages'),
        expect.any(Object),
      );
      const request = (global.fetch as jest.Mock).mock
        .calls[0][1] as RequestInit;
      expect(JSON.parse(String(request.body))).toEqual({
        recipient: { id: 'ig-scoped-user' },
        message: {
          attachment: {
            type: 'audio',
            payload: {
              url: 'https://api.example.com/api/assets/audio/audio.m4a?au=provider%3Ameta&ae=9999999999&as=test-signature',
            },
          },
        },
      });
      expect(result.message.attachments).toEqual([
        expect.objectContaining({
          name: 'audio.m4a',
          mimeType: 'audio/mp4',
          kind: 'audio',
        }),
      ]);
    } finally {
      delete process.env.API_PUBLIC_URL;
    }
  });
});

function createHarness(channelOverrides: Partial<InboxChannelEntity> = {}) {
  const channel = {
    id: 'channel-1',
    tenantId: 'tenant-1',
    workspaceId: 'workspace-1',
    agencyClientId: null,
    companyContextId: null,
    scopeKind: 'agency',
    type: 'instagram',
    provider: 'meta',
    status: 'active',
    connectionStatus: 'connected',
    externalAccountId: 'ig-professional-account',
    accessTokenEncrypted: 'encrypted-token',
    metadata: {},
    ...channelOverrides,
  } as InboxChannelEntity;
  const conversation = {
    id: 'conversation-1',
    tenantId: 'tenant-1',
    workspaceId: 'workspace-1',
    agencyClientId: null,
    companyContextId: null,
    scopeKind: 'agency',
    channelId: 'channel-1',
    contactId: null,
    externalThreadId: 'instagram:ig-professional-account:ig-scoped-user',
    status: 'new',
    ownershipState: 'human_active',
    ownershipVersion: 2,
    aiEnabled: false,
    metadata: { externalParticipantId: 'ig-scoped-user' },
  } as unknown as InboxConversationEntity;
  const channelsRepository = {
    findOne: jest.fn().mockResolvedValue(channel),
  };
  const conversationsRepository = {
    findOne: jest.fn().mockResolvedValue(conversation),
  };
  let messageSequence = 0;
  const messagesRepository = {
    findOne: jest
      .fn()
      .mockImplementation(({ where }) =>
        Promise.resolve(
          where.direction === 'inbound' ? lastInboundMessage() : null,
        ),
      ),
    create: jest.fn((value) => value),
    save: jest.fn((value) => {
      if (!value.id) value.id = `message-${++messageSequence}`;
      return Promise.resolve(value);
    }),
  };
  const manager = {
    query: jest.fn().mockResolvedValue([]),
    getRepository: jest.fn(() => ({
      save: jest.fn((value) => Promise.resolve(value)),
      update: jest.fn(() => Promise.resolve({ affected: 1 })),
    })),
  };
  const blockList = jest.fn().mockResolvedValue(null);
  const dataSource = {
    transaction: jest.fn((callback) => callback(manager)),
    query: jest.fn(),
    manager: { getRepository: () => ({ findOne: blockList }) },
  };
  const metaLedger = {
    reserve: jest.fn().mockResolvedValue({ id: 'ledger-1' }),
    started: jest.fn().mockResolvedValue(undefined),
    succeeded: jest.fn().mockResolvedValue(undefined),
    failed: jest.fn().mockResolvedValue(undefined),
    replay: jest.fn().mockResolvedValue(undefined),
  };
  const normalizedAudio = {
    originalname: 'audio.m4a',
    mimetype: 'audio/mp4',
    buffer: Buffer.from('normalized-audio'),
    size: 16,
  } as Express.Multer.File;
  const audioNormalizer = {
    normalize: jest.fn().mockResolvedValue(normalizedAudio),
  };
  const filesService = {
    uploadRawFile: jest.fn().mockImplementation(({ file }) =>
      Promise.resolve({
        path: `audio/${file.originalname}`,
        url: `/api/assets/audio/${file.originalname}`,
      }),
    ),
  };
  const service = new InstagramOutboundService(
    dataSource as never,
    channelsRepository as never,
    conversationsRepository as never,
    messagesRepository as never,
    { decrypt: jest.fn().mockReturnValue('decrypted-token') } as never,
    filesService as never,
    metaLedger as never,
    audioNormalizer as never,
    {
      issueGrant: jest.fn().mockReturnValue({
        query: 'au=provider%3Ameta&ae=9999999999&as=test-signature',
      }),
    } as never,
  );

  return {
    service,
    channel,
    conversation,
    blockList,
    messagesRepository,
    manager,
    metaLedger,
    audioNormalizer,
    filesService,
  };
}

function lastInboundMessage(occurredAtMs = Date.now() - 60_000) {
  return {
    id: 'inbound-1',
    occurredAt: new Date(occurredAtMs),
  } as InboxMessageEntity;
}

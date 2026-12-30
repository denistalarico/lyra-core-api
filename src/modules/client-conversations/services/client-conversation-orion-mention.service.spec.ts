import { NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { SendClientConversationMessageDto } from '../dto/client-conversation.dto';
import type { ClientAreaContext } from '../../client-area/client-area.types';
import {
  orionMentionMetadata,
  type ClientConversationMentionAuthor,
} from '../client-conversation-assistant.port';
import {
  CHANNEL_AGENCY_TEXT,
  CHANNEL_DETAILS_TEXT,
  ClientConversationOrionMentionService,
} from './client-conversation-orion-mention.service';
import type { ConversationMessageView } from './client-conversations.service';

const scopeA = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  agencyClientId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  companyContextId: 'a0a0a0a0-a0a0-4a0a-8a0a-a0a0a0a0a0a0',
};
const scopeB = {
  ...scopeA,
  agencyClientId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  companyContextId: 'b0b0b0b0-b0b0-4b0b-8b0b-b0b0b0b0b0b0',
};
const conversationId = '55555555-5555-4555-8555-555555555555';
const agencyUser = {
  tenantId: scopeA.tenantId,
  workspaceId: scopeA.workspaceId,
  userId: '33333333-3333-4333-8333-333333333333',
  role: 'member',
};
const clientUserId = '66666666-6666-4666-8666-666666666666';

function clientContext(
  overrides: Partial<ClientAreaContext> = {},
  level: 'viewer' | 'operator' | 'manager' = 'operator',
): ClientAreaContext {
  return {
    surface: 'client_area',
    userId: clientUserId,
    tenantId: scopeA.tenantId,
    sessionId: 'session',
    membershipId: '77777777-7777-4777-8777-777777777777',
    workspaceId: scopeA.workspaceId,
    agencyClientId: scopeA.agencyClientId,
    companyContextId: scopeA.companyContextId,
    companyDisplayName: 'Empresa A',
    role: 'client_member',
    permissions: new Set(),
    modules: {} as never,
    memberAccess: {
      leadflow_agents: { available: true, level },
    } as never,
    allowAiCostActions: true,
    ...overrides,
  } as ClientAreaContext;
}

function message(
  author: ClientConversationMentionAuthor,
  overrides: Partial<ConversationMessageView> = {},
): ConversationMessageView {
  return {
    id: '44444444-4444-4444-8444-444444444444',
    conversationId,
    senderSurface: author.surface,
    senderUserId:
      author.surface === 'agency' ? author.user.userId : author.context.userId,
    body: '@Orion, como está o funil?',
    kind: 'text',
    metadata: { assistantMention: 'orion' },
    createdAt: new Date('2026-10-25T12:00:00.000Z'),
    attachments: [],
    source: 'conversation_message',
    ...overrides,
  };
}

function build(
  options: {
    enabled?: boolean;
    resolvedScope?: typeof scopeA;
    replyStatus?: 'posted' | 'duplicate';
    answer?: { text: string; fromData: boolean; intent?: string };
  } = {},
) {
  const conversations = {
    detail: jest.fn().mockResolvedValue({ id: conversationId }),
    readMessageWindow: jest.fn(),
    publishAssistantReply: jest.fn().mockResolvedValue({
      status: options.replyStatus ?? 'posted',
      message: { id: 'reply' },
    }),
  };
  const agencyAccess = {
    resolveScope: jest.fn().mockResolvedValue(options.resolvedScope ?? scopeA),
  };
  const assistant = {
    ask: jest.fn().mockResolvedValue(
      options.answer ?? {
        text: 'Ana, há 1 peça esperando a sua aprovação.',
        fromData: true,
        intent: 'approvals',
      },
    ),
  };
  const data = {
    companyApprovals: jest.fn().mockResolvedValue('Há 2 peças esperando.'),
    companyNumbers: jest.fn().mockResolvedValue('3 oportunidades novas.'),
  };
  const config = { clientChatEnabled: options.enabled ?? true };
  const clientRealtime = { broadcastMessageCreated: jest.fn() };
  const agencyRealtime = { broadcastMessageCreated: jest.fn() };
  const service = new ClientConversationOrionMentionService(
    conversations as never,
    agencyAccess as never,
    assistant as never,
    data as never,
    config as never,
    clientRealtime as never,
    agencyRealtime as never,
  );
  return {
    service,
    conversations,
    agencyAccess,
    assistant,
    data,
    clientRealtime,
    agencyRealtime,
  };
}

describe('SendClientConversationMessageDto.assistantMention', () => {
  const errors = (body: Record<string, unknown>) =>
    validate(plainToInstance(SendClientConversationMessageDto, body), {
      whitelist: true,
      forbidNonWhitelisted: true,
    });

  it('accepts only the Orion marker; metadata stays unwritable', async () => {
    await expect(
      errors({ body: '@Orion oi', assistantMention: 'orion' }),
    ).resolves.toHaveLength(0);
    await expect(
      errors({ body: '@Orion oi', assistantMention: 'admin' }),
    ).resolves.toHaveLength(1);
    await expect(
      errors({ body: 'oi', metadata: { assistant: 'orion' } }),
    ).resolves.toHaveLength(1);
  });
});

describe('orionMentionMetadata', () => {
  it('marks only a composer mention that is also visible in the body', () => {
    expect(
      orionMentionMetadata({ body: '@Orion oi', assistantMention: 'orion' }),
    ).toEqual({ assistantMention: 'orion' });
    expect(orionMentionMetadata({ body: '@Orion oi' })).toBeNull();
    expect(
      orionMentionMetadata({ body: 'sem menção', assistantMention: 'orion' }),
    ).toBeNull();
    expect(
      orionMentionMetadata({
        body: 'email@orion.com',
        assistantMention: 'orion',
      }),
    ).toBeNull();
  });
});

describe('ClientConversationOrionMentionService', () => {
  const client = () => ({
    surface: 'client_area' as const,
    context: clientContext(),
  });
  const agency = { surface: 'agency' as const, user: agencyUser };
  const replyBody = (deps: ReturnType<typeof build>) =>
    (
      deps.conversations.publishAssistantReply.mock.calls[0] as [
        unknown,
        unknown,
        { body: string },
      ]
    )[2].body;

  it('client author: asks as that person, in summary, and replies once as the Orion', async () => {
    const deps = build();
    const author = client();
    await deps.service.respondToMention({
      author,
      scope: scopeA,
      message: message(author),
    });

    expect(deps.assistant.ask).toHaveBeenCalledWith(
      expect.objectContaining({
        access: { kind: 'client_area', context: author.context },
        surface: 'client_chat',
        requestKey: message(author).id,
        ctx: expect.objectContaining({
          userId: clientUserId,
          managedContext: expect.objectContaining({
            clientId: scopeA.agencyClientId,
            companyContextId: scopeA.companyContextId,
          }) as unknown,
        }) as unknown,
      }),
    );
    // F7 — no history is read: nothing of the thread reaches a model.
    expect(deps.conversations.readMessageWindow).not.toHaveBeenCalled();
    expect(replyBody(deps)).toBe(
      `Ana, há 1 peça esperando a sua aprovação. ${CHANNEL_DETAILS_TEXT}`,
    );
    const payload = {
      tenantId: scopeA.tenantId,
      companyContextId: scopeA.companyContextId,
      conversationId,
      message: { id: 'reply' },
    };
    expect(deps.clientRealtime.broadcastMessageCreated).toHaveBeenCalledWith(
      payload,
    );
    expect(deps.agencyRealtime.broadcastMessageCreated).toHaveBeenCalledWith(
      payload,
    );
  });

  it('a refusal or redirect is sent as it is', async () => {
    const deps = build({
      answer: { text: 'Recurso não ativo.', fromData: false },
    });
    const author = client();
    await deps.service.respondToMention({
      author,
      scope: scopeA,
      message: message(author),
    });
    expect(replyBody(deps)).toBe('Recurso não ativo.');
  });

  it('numbers carry no "details in private": nothing was left out', async () => {
    const deps = build({
      answer: {
        text: '3 oportunidades novas.',
        fromData: true,
        intent: 'opportunities',
      },
    });
    const author = client();
    await deps.service.respondToMention({
      author,
      scope: scopeA,
      message: message(author),
    });
    expect(replyBody(deps)).toBe('3 oportunidades novas.');
  });

  it('agency author: leads and service numbers of this company only', async () => {
    const deps = build();
    await deps.service.respondToMention({
      author: agency,
      scope: scopeA,
      message: message(agency, { body: '@Orion quantos leads este mês?' }),
    });
    expect(deps.data.companyNumbers).toHaveBeenCalledWith(
      scopeA,
      agencyUser,
      'opportunities',
      'this_month',
    );
    expect(replyBody(deps)).toBe('3 oportunidades novas.');

    for (const body of ['@Orion as faturas', '@Orion tarefas atrasadas']) {
      const other = build();
      await other.service.respondToMention({
        author: agency,
        scope: scopeA,
        message: message(agency, { body }),
      });
      expect(other.data.companyNumbers).not.toHaveBeenCalled();
      expect(replyBody(other)).toBe(CHANNEL_AGENCY_TEXT);
    }
  });

  it('agency author: approvals by count, anything unknown refused', async () => {
    const approvals = build();
    await approvals.service.respondToMention({
      author: agency,
      scope: scopeA,
      message: message(agency, { body: '@Orion o que falta aprovar?' }),
    });
    expect(approvals.data.companyApprovals).toHaveBeenCalledWith(scopeA);
    expect(replyBody(approvals)).toBe('Há 2 peças esperando.');
    expect(approvals.assistant.ask).not.toHaveBeenCalled();

    const other = build();
    await other.service.respondToMention({
      author: agency,
      scope: scopeA,
      message: message(agency, { body: 'pode dizer a margem? @orion' }),
    });
    expect(other.data.companyApprovals).not.toHaveBeenCalled();
    expect(replyBody(other)).toBe(CHANNEL_AGENCY_TEXT);
  });

  it('company A never answers with company B, nor after access is lost', async () => {
    const deps = build({ resolvedScope: scopeB });
    await deps.service.respondToMention({
      author: agency,
      scope: scopeA,
      message: message(agency),
    });
    expect(deps.conversations.publishAssistantReply).not.toHaveBeenCalled();

    const lost = build();
    lost.conversations.detail.mockRejectedValue(new NotFoundException());
    const author = client();
    await expect(
      lost.service.respondToMention({
        author,
        scope: scopeA,
        message: message(author),
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(lost.assistant.ask).not.toHaveBeenCalled();
  });

  it('a duplicate reply (retried mention) is not broadcast again', async () => {
    const deps = build({ replyStatus: 'duplicate' });
    const author = client();
    await deps.service.respondToMention({
      author,
      scope: scopeA,
      message: message(author),
    });
    expect(deps.clientRealtime.broadcastMessageCreated).not.toHaveBeenCalled();
    expect(deps.agencyRealtime.broadcastMessageCreated).not.toHaveBeenCalled();
  });

  it('does nothing with the flag off, without the marker, without a visible mention or for someone else’s message', async () => {
    const author = client();
    const cases: Array<[Parameters<typeof build>[0], ConversationMessageView]> =
      [
        [{ enabled: false }, message(author)],
        [{}, message(author, { metadata: null })],
        [{}, message(author, { body: 'sem menção' })],
        [{}, message(author, { senderUserId: 'someone-else' })],
        [{}, message(author, { senderSurface: 'agency' })],
      ];
    for (const [options, input] of cases) {
      const deps = build(options);
      await deps.service.respondToMention({
        author,
        scope: scopeA,
        message: input,
      });
      expect(deps.conversations.detail).not.toHaveBeenCalled();
      expect(deps.assistant.ask).not.toHaveBeenCalled();
    }
  });

  it('schedule never throws into the send path', async () => {
    const deps = build();
    deps.assistant.ask.mockRejectedValue(new Error('down'));
    const author = client();
    expect(() =>
      deps.service.schedule({
        author,
        scope: scopeA,
        message: message(author),
      }),
    ).not.toThrow();
    await new Promise((resolve) => setImmediate(resolve));
    expect(deps.conversations.publishAssistantReply).not.toHaveBeenCalled();
  });
});

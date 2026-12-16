import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ClientAreaBridgeRegistry } from '../../common/client-area-bridge/client-area-bridge.registry';
import { LeadFlowClientAreaScopeService } from '../leadflow-client-area/leadflow-client-area-scope.service';
import { LeadFlowFulfillmentReplyAccessService } from './leadflow-fulfillment-reply-access.service';

const conversation = { channelId: 'channel', externalThreadId: '5511' };

function setup(found: object | null = conversation) {
  const assertAny = jest.fn().mockResolvedValue(undefined);
  const assertClientAreaScope = jest.fn().mockResolvedValue(undefined);
  const service = new LeadFlowFulfillmentReplyAccessService(
    { assertAny } as never,
    { assertClientAreaScope } as never,
    {
      getRepository: () => ({ findOne: () => Promise.resolve(found) }),
    } as never,
  );
  const client = (level: string | null) =>
    ({
      user: { surface: 'client_area', tenantId: 't', sub: 'u' },
      clientAreaContext: {
        memberAccess: level
          ? { leadflow_inbox: { available: true, level } }
          : {},
      },
    }) as never;
  const agency = { user: { tenantId: 't', sub: 'u' } } as never;
  return { service, assertAny, assertClientAreaScope, client, agency };
}

describe('who may send a notice by hand', () => {
  it('asks for the Inbox reply permission in the Agency', async () => {
    const { service, assertAny, agency } = setup();

    await expect(service.canReply(agency, 'c')).resolves.toBe(true);
    assertAny.mockRejectedValueOnce(new ForbiddenException());
    await expect(service.canReply(agency, 'c')).resolves.toBe(false);
  });

  it.each([null, 'viewer'])(
    'refuses a company member whose Inbox level is %s',
    async (level) => {
      const { service, assertClientAreaScope, client } = setup();

      await expect(service.canReply(client(level), 'c')).resolves.toBe(false);
      expect(assertClientAreaScope).not.toHaveBeenCalled();
    },
  );

  it('keeps an operator to their own conversations', async () => {
    const { service, assertClientAreaScope, client } = setup();
    assertClientAreaScope.mockRejectedValueOnce(new NotFoundException());

    await expect(service.canReply(client('operator'), 'c')).resolves.toBe(
      false,
    );
    expect(assertClientAreaScope).toHaveBeenCalledWith(
      expect.anything(),
      'leadflow_inbox',
      'leadflow.inbox.conversation.reply.client',
      expect.objectContaining({
        body: { conversationId: 'c', channelId: 'channel', to: '5511' },
      }),
      true,
    );
  });

  it('refuses a conversation outside the tenant', async () => {
    const { service, agency } = setup(null);

    await expect(service.canReply(agency, 'c')).resolves.toBe(false);
  });
});

describe('the real Client Area rule behind a manual send', () => {
  const id = randomUUID;
  const userId = id();
  const company = {
    tenantId: id(),
    workspaceId: id(),
    agencyClientId: id(),
    companyContextId: id(),
  };
  const conversationId = id();
  const channelId = id();

  const canReply = (level: string, assignee: string) => {
    const rules = new LeadFlowClientAreaScopeService(
      {
        query: (_sql: string, params: unknown[]) =>
          Promise.resolve([
            {
              id: params[4],
              client: company.agencyClientId,
              company: company.companyContextId,
              creator: assignee,
              channel: channelId,
              external: '5511',
            },
          ]),
      } as never,
      new ClientAreaBridgeRegistry(),
    );
    return new LeadFlowFulfillmentReplyAccessService(
      {} as never,
      {
        assertClientAreaScope: async (
          context: never,
          module: never,
          key: string,
          request: never,
        ) => {
          if (!(await rules.resolve(module, context, key, request))) {
            throw new NotFoundException();
          }
        },
      } as never,
      {
        getRepository: () => ({
          findOne: () =>
            Promise.resolve({ channelId, externalThreadId: '5511' }),
        }),
      } as never,
    ).canReply(
      {
        user: { surface: 'client_area', tenantId: company.tenantId },
        clientAreaContext: {
          ...company,
          userId,
          memberAccess: { leadflow_inbox: { available: true, level } },
        },
      } as never,
      conversationId,
    );
  };

  it('lets an operator write only where the conversation is theirs', async () => {
    await expect(canReply('operator', userId)).resolves.toBe(true);
    await expect(canReply('operator', id())).resolves.toBe(false);
    await expect(canReply('manager', id())).resolves.toBe(true);
  });
});

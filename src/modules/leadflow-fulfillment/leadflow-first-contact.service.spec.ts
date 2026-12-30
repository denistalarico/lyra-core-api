import { ConflictException } from '@nestjs/common';
import {
  firstContactParameters,
  firstContactPhone,
  phoneVariants,
  renderFirstContact,
} from '../leadflow-automations/catalog/first-contact.catalog';
import { FormEntity } from '../forms/entities/form.entity';
import { InboxChannelEntity } from '../inbox/entities/inbox-channel.entity';
import { InboxMessageEntity } from '../inbox/entities/inbox-message.entity';
import { LeadFlowAutomationEntity } from '../leadflow-automations/entities/leadflow-automation.entity';
import { LeadFlowFirstContactService } from './leadflow-first-contact.service';

describe('first contact text and numbers', () => {
  it('greets by first name and keeps a lead without one readable', () => {
    expect(
      renderFirstContact(firstContactParameters('Mariana Souza', 'Studio $&')),
    ).toContain('Olá, Mariana! Aqui é Studio $&.');
    expect(firstContactParameters('  ', 'Studio')[0]).toBe('tudo bem');
  });

  it('reads a Brazilian number with or without the ninth digit', () => {
    expect(firstContactPhone('(11) 98888-7777')).toBe('5511988887777');
    expect(firstContactPhone('+1 415 555 0100')).toBe('14155550100');
    expect(firstContactPhone('123')).toBeNull();
    expect(phoneVariants('5511988887777')).toEqual([
      '5511988887777',
      '551188887777',
    ]);
    expect(phoneVariants('551188887777')).toEqual([
      '551188887777',
      '5511988887777',
    ]);
  });
});

describe('who is offered the first contact template', () => {
  const card = {
    id: 'card',
    tenantId: 't',
    workspaceId: 'w',
    agencyClientId: null,
    companyContextId: null,
    status: 'open',
    contactName: 'Mariana',
    contactPhone: '11988887777',
    inboxConversationId: null,
    metadata: { formId: 'form' },
  };

  function setup(
    options: {
      automation?: boolean;
      consent?: boolean;
      messages?: Array<Record<string, unknown>>;
    } = {},
  ) {
    const rows = new Map<unknown, Record<string, unknown>>([
      [
        InboxMessageEntity,
        { find: () => Promise.resolve(options.messages ?? []) },
      ],
      [
        LeadFlowAutomationEntity,
        {
          findOne: () =>
            Promise.resolve(
              options.automation === false ? null : { id: 'automation' },
            ),
        },
      ],
      [
        FormEntity,
        {
          findOne: () =>
            Promise.resolve({
              destination: { whatsappConsent: options.consent ?? true },
            }),
        },
      ],
      [InboxChannelEntity, { find: () => Promise.resolve([]) }],
    ]);
    const whatsapp = { sendFirstContactTemplate: jest.fn() };
    const service = new LeadFlowFirstContactService(
      {
        getRepository: (entity: unknown) => rows.get(entity),
        query: () => Promise.resolve([{ name: 'Studio' }]),
      } as never,
      whatsapp as never,
      {} as never,
    );
    return { service, whatsapp };
  }

  it('shows nothing with the automation off or a card not from a form', async () => {
    await expect(
      setup({ automation: false }).service.status(card as never),
    ).resolves.toMatchObject({ state: 'hidden' });
    await expect(
      setup().service.status({ ...card, metadata: {} } as never),
    ).resolves.toMatchObject({ state: 'hidden' });
  });

  it('blocks a form that does not announce the WhatsApp contact', async () => {
    const { service, whatsapp } = setup({ consent: false });

    await expect(service.status(card as never)).resolves.toMatchObject({
      state: 'blocked',
    });
    await expect(
      service.send({} as never, card as never, undefined),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(whatsapp.sendFirstContactTemplate).not.toHaveBeenCalled();
  });

  it('never sends a second time once one went out', async () => {
    const { service, whatsapp } = setup({
      messages: [
        {
          status: 'delivered',
          conversationId: 'thread',
          occurredAt: new Date('2026-12-30T12:00:00Z'),
          sentAt: null,
        },
      ],
    });

    await expect(service.status(card as never)).resolves.toMatchObject({
      state: 'sent',
      conversationId: 'thread',
    });
    await expect(
      service.send({} as never, card as never, undefined),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(whatsapp.sendFirstContactTemplate).not.toHaveBeenCalled();
  });
});

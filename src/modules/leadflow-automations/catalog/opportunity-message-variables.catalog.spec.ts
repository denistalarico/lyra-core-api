import {
  literalOpportunityMessage,
  opportunityMessageValues,
  opportunityTemplateParameters,
  renderOpportunityMessage,
} from './opportunity-message-variables.catalog';

const facts = (fulfillment: object, card: Record<string, unknown> = {}) =>
  opportunityMessageValues({
    fulfillment: {
      status: 'preparing',
      statusUpdatedAt: '',
      etaMinutes: null,
      kind: 'order',
      ...fulfillment,
    },
    card,
    contactName: 'Marina Souza',
    companyName: 'Cantina',
    companyPhone: null,
    timeZone: 'America/Sao_Paulo',
  });

describe('order and reservation message variables (F4B)', () => {
  it('renders the order from the card fields', () => {
    const values = facts(
      { etaMinutes: 75 },
      { orderItems: '2 pizzas', orderTotal: 89.9 },
    );

    expect(
      renderOpportunityMessage(
        'Olá {{contact.firstName}}, {{ order.summary }} chega em {{order.eta}}.',
        values,
      ),
    ).toEqual({
      text: 'Olá Marina, 2 pizzas (total R$ 89,90) chega em 1h15.',
      missing: [],
    });
  });

  it('quotes only the confirmed date of a reservation', () => {
    const template = '{{reservation.date}} {{reservation.time}}';
    const wished = facts(
      { kind: 'reservation' },
      { requestedSchedule: 'sexta às 20h' },
    );
    expect(renderOpportunityMessage(template, wished)).toEqual({
      text: template,
      missing: ['reservation.date', 'reservation.time'],
    });

    for (const scheduledAt of ['2026-12-20T20:30', '2026-12-20T23:30:00Z']) {
      expect(
        renderOpportunityMessage(
          template,
          facts({ kind: 'reservation' }, { scheduledAt }),
        ),
      ).toEqual({ text: '20/12 20:30', missing: [] });
    }
  });

  it('never fills a hole, but greets without a name', () => {
    expect(
      renderOpportunityMessage('Olá {{contact.firstName}}, {{order.typo}}', {}),
    ).toEqual({ text: 'Olá, {{order.typo}}', missing: ['order.typo'] });
  });

  it('orders the template parameters as the text uses them', () => {
    expect(
      opportunityTemplateParameters(
        '{{order.eta}} {{contact.firstName}} {{order.eta}}',
        { 'order.eta': '20 minutos' },
      ),
    ).toEqual(['20 minutos', '—']);
  });

  it('ignores what a reopened reservation still says about the last one', () => {
    const template = '{{reservation.date}} {{reservation.partySize}}';
    const reopened = {
      kind: 'reservation',
      staleCard: { scheduledAt: '2026-12-01T20:00', partySize: 2 },
    };

    expect(
      renderOpportunityMessage(
        template,
        facts(reopened, { scheduledAt: '2026-12-01T20:00', partySize: 2 }),
      ).missing,
    ).toEqual(['reservation.date', 'reservation.partySize']);
    expect(
      renderOpportunityMessage(
        template,
        facts(reopened, { scheduledAt: '2026-12-22T21:00', partySize: 5 }),
      ),
    ).toEqual({ text: '22/12 5', missing: [] });
  });

  it('treats values and edited text as data, and holds stray braces', () => {
    const values = facts({}, { orderItems: '1x {{company.name}}\n2x suco' });

    expect(renderOpportunityMessage('{{order.items}}', values)).toEqual({
      text: '1x {{company.name}} 2x suco',
      missing: [],
    });
    expect(
      renderOpportunityMessage('Olá {{order.eta}', values).missing,
    ).toEqual(['marcador']);
    expect(literalOpportunityMessage('{{company.name}}')).toEqual({
      text: '{{company.name}}',
      missing: ['marcador'],
    });
  });
});

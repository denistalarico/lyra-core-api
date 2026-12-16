import { BadRequestException } from '@nestjs/common';
import {
  FULFILLMENT_STATUS_CATALOG,
  listFulfillmentKinds,
  normalizeFulfillmentTracking,
  readFulfillmentTracking,
} from './fulfillment-status.catalog';

describe('fulfillment status catalog', () => {
  it('offers each Business Mode only what it tracks', () => {
    const kinds = (mode: string) =>
      listFulfillmentKinds(mode).map((item) => item.kind);

    expect(kinds('restaurants_food')).toEqual(['order', 'reservation']);
    expect(kinds('retail_store')).toEqual(['order']);
    expect(kinds('clinics_esthetics')).toEqual(['reservation']);
    expect(kinds('agency_services')).toEqual([]);
  });

  it('stores every status of the kind, with defaults for what was not sent', () => {
    const tracking = normalizeFulfillmentTracking({
      mode: 'field',
      kind: 'order',
      statuses: [
        { key: 'preparing', messageTemplate: ' No forno! ', sendMode: 'auto' },
      ],
    });

    expect(tracking.statuses.map((item) => item.key)).toEqual(
      FULFILLMENT_STATUS_CATALOG.order.map((item) => item.key),
    );
    expect(tracking.statuses[1]).toEqual({
      key: 'preparing',
      enabled: true,
      messageTemplate: 'No forno!',
      templateRef: null,
      requireEta: false,
      sendMode: 'auto',
    });
    expect(
      tracking.statuses.find((item) => item.key === 'out_for_delivery'),
    ).toMatchObject({ requireEta: true, sendMode: 'ask' });
  });

  it.each([
    { mode: 'sometimes', kind: 'order' },
    { mode: 'field' },
    { mode: 'field', kind: 'order', statuses: [{ key: 'confirmed' }] },
    { mode: 'stage', kind: 'order', stageMap: { a: 'confirmed' } },
    {
      mode: 'field',
      kind: 'order',
      statuses: [{ key: 'preparing', messageTemplate: 'x'.repeat(1001) }],
    },
  ])('rejects %j', (raw) => {
    expect(() => normalizeFulfillmentTracking(raw)).toThrow(
      BadRequestException,
    );
  });

  it('reads tracking that is off or broken as absent', () => {
    expect(readFulfillmentTracking({})).toBeNull();
    expect(
      readFulfillmentTracking({ fulfillmentTracking: { mode: 'off' } }),
    ).toBeNull();
    expect(
      readFulfillmentTracking({ fulfillmentTracking: 'broken' }),
    ).toBeNull();
  });
});

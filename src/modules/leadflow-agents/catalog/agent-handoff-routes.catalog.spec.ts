import {
  activeHandoffRoutes,
  HandoffRoutesError,
  normalizeHandoffRoutes,
  pickHandoffRoute,
  readHandoffRoutes,
} from './agent-handoff-routes.catalog';

const MARINA = '3f0f0d3e-6f4e-4c3a-8f0a-1b2c3d4e5f60';
const PAULO = '5a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const PIPELINE = '7c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f';

const route = (id: string, targetId = MARINA) => ({
  id,
  description: 'falar sobre uma reclamação',
  targetType: 'user',
  targetId,
});

describe('reception handoff routes', () => {
  describe('normalizeHandoffRoutes (what the operator saves)', () => {
    it('accepts routes to people and a default among them', () => {
      expect(
        normalizeHandoffRoutes({
          routes: [route('a'), { ...route('b', PAULO), description: '  orçamento \n novo ' }],
          defaultRouteId: 'b',
        }),
      ).toEqual({
        routes: [
          { ...route('a') },
          { ...route('b', PAULO), description: 'orçamento novo' },
        ],
        defaultRouteId: 'b',
      });
    });

    it('accepts a route to a pipeline, with or without an entry stage', () => {
      const stageId = '9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a';
      const normalized = normalizeHandoffRoutes({
        routes: [
          { ...route('p1'), targetType: 'pipeline', targetId: PIPELINE },
          {
            ...route('p2'),
            targetType: 'pipeline',
            targetId: PIPELINE,
            stageId,
          },
          // A person has no stage: it is dropped, never trusted.
          { ...route('u'), stageId },
        ],
      });
      expect(normalized.routes[0]).not.toHaveProperty('stageId');
      expect(normalized.routes[1].stageId).toBe(stageId);
      expect(normalized.routes[2]).not.toHaveProperty('stageId');
    });

    it('treats no default as no default', () => {
      expect(
        normalizeHandoffRoutes({ routes: [route('a')] }).defaultRouteId,
      ).toBeNull();
    });

    it.each([
      ['routes_invalid', { routes: 'x' }],
      ['route_invalid', { routes: ['x'] }],
      ['route_id_invalid', { routes: [{ ...route('a'), id: 'a b' }] }],
      ['route_id_duplicated', { routes: [route('a'), route('a', PAULO)] }],
      ['route_description_empty', { routes: [{ ...route('a'), description: '  ' }] }],
      ['route_target_invalid', { routes: [{ ...route('a'), targetId: 'maria' }] }],
      [
        'route_target_type_unsupported',
        { routes: [{ ...route('a'), targetType: 'sector' }] },
      ],
      [
        'route_stage_invalid',
        {
          routes: [
            {
              ...route('a'),
              targetType: 'pipeline',
              targetId: PIPELINE,
              stageId: 'primeira',
            },
          ],
        },
      ],
      ['default_route_unknown', { routes: [route('a')], defaultRouteId: 'z' }],
    ])('refuses with %s', (code, input) => {
      expect(() => normalizeHandoffRoutes(input)).toThrow(
        expect.objectContaining({ code }) as unknown as HandoffRoutesError,
      );
    });

    it('limits how many routes there are', () => {
      const many = Array.from({ length: 9 }, (_, i) => route(`r${i}`));
      expect(() => normalizeHandoffRoutes({ routes: many })).toThrow(
        expect.objectContaining({ code: 'routes_too_many' }) as unknown as HandoffRoutesError,
      );
    });
  });

  describe('readHandoffRoutes (what the runtime tolerates)', () => {
    it('drops malformed and repeated routes instead of failing', () => {
      const read = readHandoffRoutes({
        routes: [route('a'), route('a', PAULO), { id: 'x' }, null, route('b')],
        defaultRouteId: 'b',
      });
      expect(read.routes.map((item) => item.id)).toEqual(['a', 'b']);
      expect(read.defaultRouteId).toBe('b');
    });

    it('ignores a default that is not among the routes', () => {
      expect(
        readHandoffRoutes({ routes: [route('a')], defaultRouteId: 'gone' })
          .defaultRouteId,
      ).toBeNull();
    });

    it('reads nothing from a policy without routes', () => {
      expect(readHandoffRoutes({ targetUserIds: [MARINA] })).toEqual({
        routes: [],
        defaultRouteId: null,
      });
      expect(readHandoffRoutes(null).routes).toEqual([]);
    });
  });

  describe('activeHandoffRoutes (what acts)', () => {
    const policy = {
      routes: [
        route('a'),
        { ...route('p'), targetType: 'pipeline', targetId: PIPELINE },
      ],
      defaultRouteId: 'p',
    };

    it('only acts for the reception agent', () => {
      expect(activeHandoffRoutes('reception', policy).routes).toHaveLength(2);
      for (const type of ['sales', 'qualifier', 'support', 'custom', null]) {
        expect(activeHandoffRoutes(type, policy)).toEqual({
          routes: [],
          defaultRouteId: null,
        });
      }
    });

    it('acts on people and on pipelines', () => {
      const active = activeHandoffRoutes('reception', policy);
      expect(active.routes.map((item) => item.id)).toEqual(['a', 'p']);
      expect(active.defaultRouteId).toBe('p');
    });

    it('does not act on a destination type it does not know', () => {
      const active = activeHandoffRoutes('reception', {
        routes: [route('a'), { ...route('s'), targetType: 'sector' }],
      });
      expect(active.routes.map((item) => item.id)).toEqual(['a']);
    });
  });

  describe('pickHandoffRoute', () => {
    const active = {
      routes: [
        { ...route('a'), targetType: 'user' as const },
        { ...route('b', PAULO), targetType: 'user' as const },
      ],
      defaultRouteId: 'b',
    };

    it('uses the route the model chose', () => {
      expect(pickHandoffRoute(active, 'a')).toMatchObject({
        source: 'model',
        route: { id: 'a' },
      });
    });

    it.each([[null], [undefined], ['inventada'], [42]])(
      'falls to the default route for %p',
      (chosen) => {
        expect(pickHandoffRoute(active, chosen)).toMatchObject({
          source: 'default',
          route: { id: 'b' },
        });
      },
    );

    it('keeps the usual handoff without a default route', () => {
      expect(
        pickHandoffRoute({ ...active, defaultRouteId: null }, 'inventada'),
      ).toEqual({ route: null, source: 'none' });
    });

    it('keeps the usual handoff when there are no routes', () => {
      expect(
        pickHandoffRoute({ routes: [], defaultRouteId: null }, 'a'),
      ).toEqual({ route: null, source: 'none' });
    });
  });
});

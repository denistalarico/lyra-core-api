import type { ExecutionContext } from '@nestjs/common';
import {
  CreativeImageInternalGuard,
  creativeImageConsumption,
  creativeImageLimits,
  type CreativeImageUsageRow,
  isCreativeImageInternalUser,
} from './creative-image-access';
import {
  CreativeImageGenerationController,
  CreativeVersionVariationController,
} from './creative-image-generation.controller';

const TENANT = 'aaaaaaaa-0000-4000-8000-000000000001';
const STAFF = 'bbbbbbbb-0000-4000-8000-000000000001';

describe('AI-ECO-E0 — internal image generation', () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env.CREATIVE_IMAGE_INTERNAL_TENANT_ID = TENANT;
    process.env.CREATIVE_IMAGE_INTERNAL_USER_IDS = ` ${STAFF.toUpperCase()} , other`;
  });
  afterEach(() => {
    process.env = { ...env };
  });

  it('needs the tenant AND the user; unset means nobody', () => {
    expect(isCreativeImageInternalUser(TENANT, STAFF)).toBe(true);
    // A client of the same tenant, another tenant, or no user at all.
    expect(isCreativeImageInternalUser(TENANT, 'client-user')).toBe(false);
    expect(isCreativeImageInternalUser('other-tenant', STAFF)).toBe(false);
    expect(isCreativeImageInternalUser(TENANT, null)).toBe(false);
    delete process.env.CREATIVE_IMAGE_INTERNAL_TENANT_ID;
    expect(isCreativeImageInternalUser(TENANT, STAFF)).toBe(false);
    process.env.CREATIVE_IMAGE_INTERNAL_TENANT_ID = TENANT;
    process.env.CREATIVE_IMAGE_INTERNAL_USER_IDS = '';
    expect(isCreativeImageInternalUser(TENANT, STAFF)).toBe(false);
  });

  it('refuses the Client Area even for a listed user', () => {
    const activate = (request: object) =>
      new CreativeImageInternalGuard().canActivate({
        switchToHttp: () => ({ getRequest: () => request }),
      } as unknown as ExecutionContext);
    const user = { tenantId: TENANT, sub: STAFF };
    expect(activate({ user })).toBe(true);
    for (const request of [
      { user, clientAreaContext: {} },
      { user, clientAreaSelfContext: {} },
      { user: { tenantId: TENANT, sub: 'client-user' } },
      {},
    ])
      expect(() => activate(request)).toThrow('equipe interna');
  });

  it('guards exactly the four paid routes', () => {
    const guarded = [
      CreativeImageGenerationController,
      CreativeVersionVariationController,
    ].flatMap((controller) =>
      Object.getOwnPropertyNames(controller.prototype).filter((name) =>
        (
          (Reflect.getMetadata(
            '__guards__',
            Reflect.get(controller.prototype, name) as object,
          ) as unknown[] | undefined) ?? []
        ).includes(CreativeImageInternalGuard),
      ),
    );
    expect(guarded.sort()).toEqual([
      'generateImages',
      'regenerate',
      'varyOutput',
      'varyVersion',
    ]);
  });

  it('defaults to 20 a day, 100 and US$ 5 a month; 0 blocks', () => {
    expect(creativeImageLimits()).toEqual({
      dailyImages: 20,
      monthlyImages: 100,
      monthlyMicroUsd: 5_000_000,
    });
    process.env.CREATIVE_IMAGE_DAILY_LIMIT = '0';
    expect(creativeImageLimits().dailyImages).toBe(0);
  });

  it('counts every attempt, and the measured price only for a first-try success', () => {
    const now = new Date('2027-01-15T12:00:00Z');
    const row = (
      over: Partial<CreativeImageUsageRow>,
    ): CreativeImageUsageRow => ({
      id: 'g',
      status: 'completed',
      attempts: 1,
      outputCount: 2,
      quality: 'standard',
      provider: 'openai',
      model: 'gpt-image-2.5-flare',
      usageMetrics: { output_image_tokens: 1000 },
      createdAt: now,
      ...over,
    });
    // 1000 × US$ 30/1M = US$ 0.03 measured.
    expect(creativeImageConsumption([row({})], now)).toEqual({
      dailyImages: 2,
      monthlyImages: 2,
      monthlyMicroUsd: 30_000,
    });
    // Retried: 2 outputs × 3 attempts, held at the reserve.
    expect(creativeImageConsumption([row({ attempts: 3 })], now)).toEqual({
      dailyImages: 6,
      monthlyImages: 6,
      monthlyMicroUsd: 360_000,
    });
    // Queued, never tried, earlier this month: reserved, not today's.
    expect(
      creativeImageConsumption(
        [
          row({
            status: 'queued',
            attempts: 0,
            quality: 'high',
            usageMetrics: null,
            createdAt: new Date('2027-01-02T00:00:00Z'),
          }),
        ],
        now,
      ),
    ).toEqual({ dailyImages: 0, monthlyImages: 2, monthlyMicroUsd: 240_000 });
  });
});

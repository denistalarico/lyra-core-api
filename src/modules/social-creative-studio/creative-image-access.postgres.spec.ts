import { randomUUID } from 'node:crypto';
import { DataSource, type DataSourceOptions } from 'typeorm';
import { getAgencyTypeOrmConfig } from '../../config/typeorm.config';
import { CreateSocialCreativeGenerations1797900000000 } from '../../database/migrations/1797900000000-create-social-creative-generations';
import { describePostgresIntegration } from '../../testing/postgres-integration';
import {
  assertCreativeImageBudget,
  creativeImageAttemptRefusal,
} from './creative-image-access';
import type { CreativeImageQuality } from './creative-image-generation.provider';

const run = describePostgresIntegration();

/**
 * AI-ECO-E0 against real PostgreSQL: the limits under concurrent connections,
 * in a throwaway schema of the guarded `_test` database.
 */
run('AI-ECO-E0 image limits (real PostgreSQL)', () => {
  const schema = `e0img_${randomUUID().replace(/-/g, '')}`;
  const env = { ...process.env };
  const staff = randomUUID();
  let db: DataSource;
  let tenant: string;

  beforeAll(async () => {
    const base = getAgencyTypeOrmConfig() as Extract<
      DataSourceOptions,
      { type: 'postgres' }
    >;
    db = new DataSource({
      ...base,
      name: schema,
      entities: [],
      migrations: [],
      migrationsRun: false,
      synchronize: false,
      extra: { options: `-c search_path=${schema},public`, max: 12 },
    });
    await db.initialize();
    await db.query(`CREATE SCHEMA "${schema}"`);
    await db.query(`
      CREATE TABLE agency_client_company_contexts (
        id uuid PRIMARY KEY,
        tenant_id uuid NOT NULL,
        workspace_id uuid NOT NULL,
        agency_client_id uuid NOT NULL,
        UNIQUE (id, tenant_id, workspace_id, agency_client_id)
      )`);
    const runner = db.createQueryRunner();
    await new CreateSocialCreativeGenerations1797900000000().up(runner);
    await runner.release();
  });

  afterAll(async () => {
    if (db?.isInitialized) {
      await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await db.destroy();
    }
  });

  beforeEach(() => {
    tenant = randomUUID();
    process.env.CREATIVE_IMAGE_INTERNAL_TENANT_ID = tenant;
    process.env.CREATIVE_IMAGE_INTERNAL_USER_IDS = staff;
  });

  afterEach(() => {
    process.env = { ...env };
  });

  /** The enqueue's transaction: check under the lock, then the row. */
  const enqueue = (
    outputCount: number,
    quality: CreativeImageQuality = 'standard',
    owner = tenant,
  ) =>
    db.transaction(async (manager) => {
      await assertCreativeImageBudget(manager, {
        tenantId: owner,
        outputCount,
        quality,
      });
      const [row] = await manager.query(
        `INSERT INTO social_creative_generations
           (tenant_id, workspace_id, generation_type, prompt,
            output_count, aspect_ratio, quality, max_attempts, requested_by_id)
         VALUES ($1,$2,'image','x',$3,'1:1',$4,3,$5) RETURNING id`,
        [owner, randomUUID(), outputCount, quality, staff],
      );
      return row.id as string;
    });

  const claim = (id: string) =>
    db.query(
      `UPDATE social_creative_generations
          SET status = 'processing', attempts = attempts + 1,
              locked_at = now(), locked_by = 'w'
        WHERE id = $1`,
      [id],
    );

  const check = (id: string, owner = tenant, requestedById = staff) =>
    db.transaction((manager) =>
      creativeImageAttemptRefusal(manager, {
        id,
        tenantId: owner,
        requestedById,
      }),
    );

  const settled = async (work: Promise<unknown>[]) =>
    (await Promise.allSettled(work)).filter((r) => r.status === 'fulfilled')
      .length;

  it('never goes past the daily limit, however many ask at once', async () => {
    await expect(
      settled(Array.from({ length: 10 }, () => enqueue(4))),
    ).resolves.toBe(5);
    await expect(enqueue(1)).rejects.toMatchObject({
      response: { code: 'image_generation_limit_reached' },
    });
  });

  it('applies the monthly image limit and the budget, whichever comes first', async () => {
    process.env.CREATIVE_IMAGE_DAILY_LIMIT = '1000';
    process.env.CREATIVE_IMAGE_MONTHLY_BUDGET_USD = '1';
    // High holds US$ 0.12 an image: 8 fit in US$ 1, the 9th does not.
    await expect(
      settled(Array.from({ length: 12 }, () => enqueue(1, 'high'))),
    ).resolves.toBe(8);
    await expect(enqueue(1, 'high')).rejects.toThrow('Orçamento mensal');
    process.env.CREATIVE_IMAGE_MONTHLY_BUDGET_USD = '5';
    process.env.CREATIVE_IMAGE_MONTHLY_LIMIT = '8';
    await expect(enqueue(1)).rejects.toThrow('mensal de imagens');
  });

  it('counts each tenant apart', async () => {
    process.env.CREATIVE_IMAGE_DAILY_LIMIT = '4';
    await enqueue(4);
    await expect(enqueue(1)).rejects.toThrow('diário');
    await expect(enqueue(4, 'standard', randomUUID())).resolves.toBeDefined();
  });

  it('revalidates each attempt: user, tenant and what retries have used', async () => {
    process.env.CREATIVE_IMAGE_DAILY_LIMIT = '8';
    const first = await enqueue(4);
    const second = await enqueue(4);
    await claim(first);
    await expect(check(first)).resolves.toBeNull();
    await expect(check(first, tenant, randomUUID())).resolves.toBe(
      'not_internal',
    );
    await expect(check(first, randomUUID())).resolves.toBe('not_internal');
    // The retry of the first would be a ninth to twelfth image.
    await claim(first);
    await expect(check(first)).resolves.toBe('limit');
    await claim(second);
    await expect(check(second)).resolves.toBe('limit');
  });
});

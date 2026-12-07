import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { describePostgresIntegration } from '../../testing/postgres-integration';
import { FiscalHardeningF05a1807000000000 } from './1807000000000-fiscal-hardening-f05a';

/**
 * FIS-05A, criteria 7 and 8: up and down through the TypeORM migration runner,
 * in a throwaway schema of the disposable database (never `public`). The
 * schema holds only what the migration touches, as it was before 1807000000000:
 * the regime enum without `mei` and `cnae varchar(20)`.
 */
const run = describePostgresIntegration();

run('FiscalHardeningF05a migration (disposable PostgreSQL)', () => {
  const schema = `fiscal_f05a_${randomUUID().replace(/-/g, '')}`;
  const connection = {
    type: 'postgres' as const,
    host: process.env.AGENCY_DB_HOST,
    port: Number(process.env.AGENCY_DB_PORT),
    username: process.env.AGENCY_DB_USERNAME,
    password: process.env.AGENCY_DB_PASSWORD,
    database: process.env.AGENCY_DB_NAME,
  };
  let admin: DataSource;
  let db: DataSource;

  const ids = {
    plain: randomUUID(),
    spaced: randomUUID(),
    messy: randomUUID(),
    single: randomUUID(),
    empty: randomUUID(),
  };

  const rows = async () =>
    await db.query<
      Array<{ id: string; cnae: string | null; secondary_cnaes: string[] }>
    >(`SELECT "id", "cnae", "secondary_cnaes" FROM "finance_fiscal_profiles"`);
  const byId = async () =>
    Object.fromEntries((await rows()).map((row) => [row.id, row]));
  const hasColumn = async () =>
    (
      await db.query<unknown[]>(
        `SELECT 1 FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = 'finance_fiscal_profiles'
            AND column_name = 'secondary_cnaes'`,
        [schema],
      )
    ).length === 1;

  beforeAll(async () => {
    admin = await new DataSource(connection).initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    db = await new DataSource({
      ...connection,
      schema,
      extra: { options: `-c search_path="${schema}"` },
      migrations: [FiscalHardeningF05a1807000000000],
      migrationsTableName: 'migrations',
    }).initialize();
    await db.query(`
      CREATE TYPE "finance_fiscal_profiles_brazil_tax_regime_enum" AS ENUM (
        'none', 'simples_nacional', 'simples_nacional_excess',
        'normal_lucro_presumido', 'normal_lucro_real')
    `);
    await db.query(`
      CREATE TABLE "finance_fiscal_profiles" (
        "id" uuid PRIMARY KEY,
        "cnae" varchar(20),
        "brazil_tax_regime" "finance_fiscal_profiles_brazil_tax_regime_enum"
          NOT NULL DEFAULT 'none'
      )
    `);
    await db.query(
      `INSERT INTO "finance_fiscal_profiles" ("id", "cnae") VALUES
         ($1, '7311400,7319002'),
         ($2, '7311400, 7319002'),
         ($3, ' 6201501 ,6202300, '),
         ($4, '6201501'),
         ($5, NULL)`,
      [ids.plain, ids.spaced, ids.messy, ids.single, ids.empty],
    );
  });

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.destroy();
    }
  });

  it('up splits `a,b` and `a, b` without spaces and adds `mei`', async () => {
    const applied = await db.runMigrations();
    expect(applied.map((m) => m.name)).toEqual([
      'FiscalHardeningF05a1807000000000',
    ]);

    const after = await byId();
    expect(after[ids.plain]).toMatchObject({
      cnae: '7311400',
      secondary_cnaes: ['7319002'],
    });
    expect(after[ids.spaced]).toMatchObject({
      cnae: '7311400',
      secondary_cnaes: ['7319002'],
    });
    expect(after[ids.messy]).toMatchObject({
      cnae: '6201501',
      secondary_cnaes: ['6202300'],
    });
    expect(after[ids.single]).toMatchObject({
      cnae: '6201501',
      secondary_cnaes: [],
    });
    expect(after[ids.empty]).toMatchObject({ cnae: null, secondary_cnaes: [] });
    for (const row of Object.values(after)) {
      expect(row.cnae ?? '').not.toMatch(/\s|,/);
      for (const code of row.secondary_cnaes) expect(code).toMatch(/^\d{7}$/);
    }

    const labels = await db.query<Array<{ v: string }>>(
      `SELECT unnest(enum_range(NULL::"finance_fiscal_profiles_brazil_tax_regime_enum"))::text AS v`,
    );
    expect(labels.map((l) => l.v)).toContain('mei');
  });

  it('up is a no-op when run again on migrated data', async () => {
    const before = await rows();
    const runner = db.createQueryRunner();
    try {
      await new FiscalHardeningF05a1807000000000().up(runner);
    } finally {
      await runner.release();
    }
    expect(await rows()).toEqual(before);
  });

  it('down refuses while a profile uses MEI and changes nothing', async () => {
    await db.query(
      `UPDATE "finance_fiscal_profiles" SET "brazil_tax_regime" = 'mei' WHERE "id" = $1`,
      [ids.single],
    );
    const before = await rows();

    await expect(db.undoLastMigration()).rejects.toThrow(/MEI regime/);

    expect(await hasColumn()).toBe(true);
    expect(await rows()).toEqual(before);
    const executed = await db.query<Array<{ name: string }>>(
      `SELECT "name" FROM "migrations"`,
    );
    expect(executed.map((m) => m.name)).toEqual([
      'FiscalHardeningF05a1807000000000',
    ]);
  });

  it('down refuses when the secondary CNAEs do not fit `cnae`', async () => {
    await db.query(
      `UPDATE "finance_fiscal_profiles" SET "brazil_tax_regime" = 'none' WHERE "id" = $1`,
      [ids.single],
    );
    await db.query(
      `UPDATE "finance_fiscal_profiles"
          SET "secondary_cnaes" = '["6202300","6203100"]'::jsonb
        WHERE "id" = $1`,
      [ids.single],
    );

    await expect(db.undoLastMigration()).rejects.toThrow(/do not fit/);
    expect(await hasColumn()).toBe(true);

    await db.query(
      `UPDATE "finance_fiscal_profiles" SET "secondary_cnaes" = '[]'::jsonb WHERE "id" = $1`,
      [ids.single],
    );
  });

  it('down folds the secondary codes back into `cnae` and drops the column', async () => {
    await db.undoLastMigration();

    expect(await hasColumn()).toBe(false);
    const after = Object.fromEntries(
      (
        await db.query<Array<{ id: string; cnae: string | null }>>(
          `SELECT "id", "cnae" FROM "finance_fiscal_profiles"`,
        )
      ).map((row) => [row.id, row.cnae]),
    );
    expect(after).toEqual({
      [ids.plain]: '7311400,7319002',
      [ids.spaced]: '7311400,7319002',
      [ids.messy]: '6201501,6202300',
      [ids.single]: '6201501',
      [ids.empty]: null,
    });
    expect(
      await db.query<unknown[]>(`SELECT "name" FROM "migrations"`),
    ).toEqual([]);
  });

  it('up runs again after down (round trip)', async () => {
    await db.runMigrations();
    const after = await byId();
    expect(after[ids.spaced]).toMatchObject({
      cnae: '7311400',
      secondary_cnaes: ['7319002'],
    });
  });
});

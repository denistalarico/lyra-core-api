import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 2026-12-07 — Fiscal F0.5-A (docs/sprints/fiscal/fiscal-implementation-roadmap.md §2).
 *
 * FIS-MEI: `mei` joins the tax regime enum. Existing rows are not touched:
 * a profile mapped to `simples_nacional` before this change is not
 * reclassified by inference (the accountant's next intake, or the Owner,
 * sets MEI explicitly).
 *
 * FIS-CNAE: `cnae` keeps the main code (7 digits) and the secondary codes get
 * their own column. A value the old screens wrote as a comma list (`a,b` or
 * `a, b`, the Settings page joins with ", ") is split deterministically:
 * first code → `cnae`, the rest → `secondary_cnaes`. Each code is trimmed and
 * empty items (`a,,b`, trailing comma) are dropped; nothing else is changed.
 */
export class FiscalHardeningF05a1807000000000 implements MigrationInterface {
  name = 'FiscalHardeningF05a1807000000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TYPE "finance_fiscal_profiles_brazil_tax_regime_enum"
      ADD VALUE IF NOT EXISTS 'mei'
    `);
    await q.query(`
      ALTER TABLE "finance_fiscal_profiles"
        ADD COLUMN IF NOT EXISTS "secondary_cnaes" jsonb NOT NULL DEFAULT '[]'::jsonb
    `);
    await q.query(`
      WITH "split" AS (
        SELECT "id",
               array_remove(
                 regexp_split_to_array(btrim("cnae"), '\\s*,\\s*'),
                 ''
               ) AS "codes"
          FROM "finance_fiscal_profiles"
         WHERE "cnae" LIKE '%,%'
      )
      UPDATE "finance_fiscal_profiles" AS "p"
         SET "cnae" = "s"."codes"[1],
             "secondary_cnaes" = to_jsonb(
               COALESCE("s"."codes"[2:], ARRAY[]::text[])
             )
        FROM "split" AS "s"
       WHERE "p"."id" = "s"."id"
    `);
  }

  /**
   * Folds the secondary codes back into `cnae` as `a,b` and drops the column.
   * Refuses, changing nothing, when that would lose data: a profile uses MEI
   * (Postgres cannot drop an enum value, so the row would keep a regime the
   * old code does not know) or the list does not fit `cnae` (varchar 20).
   */
  async down(q: QueryRunner): Promise<void> {
    const [blockers] = (await q.query(`
      SELECT count(*) FILTER (WHERE "brazil_tax_regime" = 'mei')::text AS "mei",
             count(*) FILTER (
               WHERE jsonb_array_length("secondary_cnaes") > 0
                 AND length(concat_ws(',', "cnae",
                       (SELECT string_agg(value, ',' ORDER BY ordinality)
                          FROM jsonb_array_elements_text("secondary_cnaes")
                               WITH ORDINALITY))) > 20
             )::text AS "overflow"
        FROM "finance_fiscal_profiles"
    `)) as Array<{ mei: string; overflow: string }>;
    if (Number(blockers?.mei ?? 0) > 0)
      throw new Error(
        'FiscalHardeningF05a down: profiles use the MEI regime; reclassify them explicitly first.',
      );
    if (Number(blockers?.overflow ?? 0) > 0)
      throw new Error(
        'FiscalHardeningF05a down: secondary CNAEs do not fit the 20-character cnae column; nothing was changed.',
      );
    await q.query(`
      UPDATE "finance_fiscal_profiles"
         SET "cnae" = concat_ws(',', "cnae",
               (SELECT string_agg(value, ',' ORDER BY ordinality)
                  FROM jsonb_array_elements_text("secondary_cnaes")
                       WITH ORDINALITY))
       WHERE jsonb_array_length("secondary_cnaes") > 0
    `);
    await q.query(
      `ALTER TABLE "finance_fiscal_profiles" DROP COLUMN IF EXISTS "secondary_cnaes"`,
    );
  }
}

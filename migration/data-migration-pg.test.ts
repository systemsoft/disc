/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * PG end-to-end: `.data.ts` files run with `disc migrate`.
 *
 * The bug: the schema manager gave the engine no directory to look in, and the
 * engine wanted a file with the migration's own timestamp, which exists only
 * once the migration runs. So no data migration ever ran.
 *
 * Requires PostgreSQL — set DISC_PG_AUTO=1 or DISC_PG_TEST_URL.
 */

import { assert, assertEquals, assertStringIncludes } from "@ende/assert";
import { ConnectionPool } from "../lib/connection-pool.ts";
import { canRunPgTests, getTestDsn, resetTestDatabase } from "../tests/pg-test-harness.ts";
import { SchemaManager } from "./schema-manager.ts";

async function rowsOf(pool: ConnectionPool, sql: string): Promise<Record<string, unknown>[]> {
  return (await pool.query(sql)).rows as Record<string, unknown>[];
}

const V1 = "module default { type Note { required body: str; } }";
const V2 = "module default { type Note { required body: str; title: str; } }";

function dataFile(up: string, down?: string): string {
  return `export default {
  name: "x",
  async up(ctx: { sql(query: string): Promise<unknown[]> }) { ${up} }${
    down ? `,\n  async down(ctx: { sql(query: string): Promise<unknown[]> }) { ${down} }` : ""
  }
};`;
}

const BACKFILL = dataFile("await ctx.sql(`UPDATE note SET title = upper(body) || coalesce(title, '')`);", "await ctx.sql(`UPDATE note SET body = 'undone'`);");

async function withDatabase(
  fn: (setup: { dir: string; manager: (dryRun?: boolean) => Promise<SchemaManager>; pool: ConnectionPool; }) => Promise<void>
): Promise<void> {
  /*** One connection: a data migration must run on the transaction's own ***/
  const pool = new ConnectionPool({ cleanupInterval: 0, connectionString: await getTestDsn(), maxConnections: 1, minConnections: 1 });
  await pool.initialize();
  await resetTestDatabase(pool);
  const dir = await Ende.makeTempDir();

  try {
    await fn({
      dir,
      manager: async (dryRun = false) => {
        const manager = new SchemaManager({ dryRun, migrationsDir: dir, pool });
        await manager.initialize();
        return manager;
      },
      pool
    });
  } finally {
    await pool.close();
    await Ende.remove(dir, { recursive: true });
  }
}

function pgTest(name: string, fn: Parameters<typeof withDatabase>[0]): void {
  Ende.test({ fn: () => withDatabase(fn), ignore: !canRunPgTests(), name: `PG data migrations: ${name}`, sanitizeOps: false, sanitizeResources: false });
}

async function applied(manager: SchemaManager, sdl: string): Promise<number> {
  const result = await manager.applySchema(sdl);
  assert(result.ok, `applySchema failed: ${JSON.stringify(result)}`);
  return result.value.length;
}

pgTest("a file runs once, after the schema change it came with", async ({ dir, manager, pool }) => {
  await applied(await manager(), V1);
  await pool.execute("INSERT INTO note (body) VALUES ('a')");
  await Ende.writeTextFile(`${dir}/m20260101T000000_titles.data.ts`, BACKFILL);
  assertEquals(await applied(await manager(), V2), 1);
  assertEquals(await rowsOf(pool, "SELECT title FROM note"), [{ title: "A" }]);
  assertEquals(await applied(await manager(), V2), 0);
  assertEquals(await rowsOf(pool, "SELECT title FROM note"), [{ title: "A" }]);
});

pgTest("a file runs without a schema change, and a dry run leaves it pending", async ({ dir, manager, pool }) => {
  await applied(await manager(), V2);
  await pool.execute("INSERT INTO note (body) VALUES ('a')");
  await Ende.writeTextFile(`${dir}/m20260101T000000_titles.data.ts`, BACKFILL);
  await applied(await manager(true), V2);
  assertEquals(await rowsOf(pool, "SELECT title FROM note"), [{ title: null }]);
  assertEquals(await applied(await manager(), V2), 1);
  assertEquals(await rowsOf(pool, "SELECT title FROM note"), [{ title: "A" }]);
});

pgTest("a failing file undoes the schema change", async ({ dir, manager, pool }) => {
  await applied(await manager(), V1);
  await Ende.writeTextFile(`${dir}/m20260101T000000_bad.data.ts`, dataFile("await ctx.sql(`SELECT 1 / 0`);"));
  const result = await (await manager()).applySchema(V2);
  assert(!result.ok);
  assertStringIncludes(result.error.message, "m20260101T000000_bad");
  assertEquals(await rowsOf(pool, "SELECT column_name FROM information_schema.columns WHERE table_name = 'note' AND column_name = 'title'"), []);
  assertEquals((await rowsOf(pool, "SELECT id FROM disc_migrations")).length, 1);
});

pgTest("a file that can't be loaded stops the migration before it starts", async ({ dir, manager, pool }) => {
  await applied(await manager(), V1);
  await Ende.writeTextFile(`${dir}/m20260101T000000_broken.data.ts`, "export default {");
  const result = await (await manager()).applySchema(V2);
  assert(!result.ok);
  assertStringIncludes(result.error.message, "m20260101T000000_broken");
  assertEquals((await rowsOf(pool, "SELECT id FROM disc_migrations")).length, 1);
});

pgTest("a new database has no data to migrate: the files there are counted as done", async ({ dir, manager, pool }) => {
  await Ende.writeTextFile(`${dir}/m20260101T000000_old.data.ts`, dataFile("await ctx.sql(`UPDATE note SET since_removed = 1`);"));
  await applied(await manager(), V2);
  assertEquals(await applied(await manager(), V2), 0);
  assertEquals((await rowsOf(pool, "SELECT id FROM disc_migrations")).length, 1);
});

pgTest("rolling back runs down() first, and is refused without one", async ({ dir, manager, pool }) => {
  await applied(await manager(), V1);
  await pool.execute("INSERT INTO note (body) VALUES ('a')");
  const file = `${dir}/m20260101T000000_titles.data.ts`;
  await Ende.writeTextFile(file, BACKFILL);
  await applied(await manager(), V2);

  await Ende.rename(file, `${file}.away`);
  const refused = await (await manager()).rollbackLastMigration();
  assert(!refused.ok);
  assertStringIncludes(refused.error.message, "m20260101T000000_titles");
  await Ende.rename(`${file}.away`, file);

  const previewed = await (await manager(true)).rollbackLastMigration();
  assert(previewed.ok);
  assertEquals(await rowsOf(pool, "SELECT body FROM note"), [{ body: "a" }]);

  const undone = await (await manager()).rollbackLastMigration();
  assert(undone.ok, JSON.stringify(undone));
  assertEquals(await rowsOf(pool, "SELECT * FROM note").then(rows => rows.map(row => [row.body, "title" in row])), [["undone", false]]);

  /*** Pending again ***/
  assertEquals(await applied(await manager(), V2), 1);
  assertEquals(await rowsOf(pool, "SELECT title FROM note"), [{ title: "UNDONE" }]);
});

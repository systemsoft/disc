/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * PG end-to-end: a running server follows `disc migrate`.
 *
 * The bug: a server kept the schema it started with, so fields added by a
 * migration from another process were refused until a restart. And the reload it
 * was told to use, `POST /admin/schema-apply`, compared the files with that old
 * schema and failed with "column … already exists".
 *
 * Requires PostgreSQL — set DISC_PG_AUTO=1 or DISC_PG_TEST_URL.
 */

import { assert, assertEquals } from "@ende/assert";
import { ConnectionPool } from "../lib/connection-pool.ts";
import { MigrationEngine } from "../migration/engine.ts";
import { legacySchemaHash } from "../migration/schema-hash.ts";
import { SchemaManager } from "../migration/schema-manager.ts";
import { canRunPgTests, getTestDsn, resetTestDatabase } from "../tests/pg-test-harness.ts";
import { handleSchemaApply } from "./admin/schema-apply.ts";
import { DiscServer, SchemaDriftProviderImpl } from "./server.ts";

const BEFORE = "module default { type Note { required body: str; } }";
const AFTER = "module default { type Note { required body: str; title: str; } }";
const DENIED = `module default {
  type Note { required body: str; title: str; access policy nobody deny all using (true); access policy all_in allow all using (true); }
}`;

/*** What `disc migrate` does, on its own connections like the separate process it is ***/
async function migrate(dsn: string, sdl: string): Promise<void> {
  const pool = new ConnectionPool({ cleanupInterval: 0, connectionString: dsn, maxConnections: 2, minConnections: 1 });
  await pool.initialize();

  try {
    const manager = new SchemaManager({ pool });
    await manager.initialize();
    const applied = await manager.applySchema(sdl);
    assert(applied.ok, `applySchema failed: ${JSON.stringify(applied)}`);
  } finally {
    await pool.close();
  }
}

async function fresh(): Promise<string> {
  const dsn = await getTestDsn();
  const pool = new ConnectionPool({ cleanupInterval: 0, connectionString: dsn, maxConnections: 2, minConnections: 1 });
  await pool.initialize();
  await resetTestDatabase(pool);
  await pool.close();
  return dsn;
}

Ende.test({
  name: "PG schema follow: a running server answers what a separate migrate added",
  ignore: !canRunPgTests(),
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async t => {
    const dsn = await fresh();
    await migrate(dsn, BEFORE);

    const file = await Ende.makeTempFile({ suffix: ".disc" });
    await Ende.writeTextFile(file, BEFORE);

    const baseline = new SchemaManager({});
    assert(baseline.loadBaseline(BEFORE).ok);
    const schema = baseline.getSchema();
    assert(schema);

    /*** DiscServer takes port 0 as "the default" ***/
    const probe = Ende.listen({ hostname: "127.0.0.1", port: 0 });
    const { port } = probe.addr;
    probe.close();

    const server = new DiscServer({
      databaseUrl: dsn,
      enableAccessPolicies: true,
      enableDataWatch: false,
      enableWebsockets: false,
      host: "127.0.0.1",
      maxConnections: 4,
      port,
      schema
    });
    server.setSchemaWatchSource({ kind: "file", path: file }, BEFORE);

    const running = server.start();
    const until = Date.now() + 10_000;

    while (Date.now() < until) {
      try {
        if (server.getHttpServer()?.boundPort)
          break;
      } catch { /*** not listening yet ***/ }

      await new Promise(resolve => setTimeout(resolve, 20));
    }

    async function query(text: string): Promise<{ data?: unknown; errors?: { message: string; }[]; }> {
      const response = await fetch(`http://127.0.0.1:${port}/query`, {
        body: JSON.stringify({ query: text }),
        headers: { "Content-Type": "application/json" },
        method: "POST"
      });
      return await response.json();
    }

    /*** Asks again until `done`, for as long as a reload may reasonably take ***/
    async function eventually(text: string, done: (answer: Awaited<ReturnType<typeof query>>) => boolean) {
      const deadline = Date.now() + 8000;
      let answer = await query(text);

      while (!done(answer) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 100));
        answer = await query(text);
      }

      return answer;
    }

    try {
      await t.step("a new property", async () => {
        assert((await query("select Note { title }")).errors, "the property doesn't exist yet");
        await Ende.writeTextFile(file, AFTER);
        await migrate(dsn, AFTER);
        const answer = await eventually("insert Note { body := 'b', title := 't' }", a => !a.errors);
        assertEquals(answer.errors, undefined);
        assertEquals((await query("select Note { title }")).errors, undefined);
      });

      await t.step("schema-apply compares with what was migrated", async () => {
        const url = `http://127.0.0.1:${port}/admin/schema-apply`;
        const response = await fetch(url, { method: "POST" });
        assertEquals([response.status, (await response.json()).applied], [200, []]);
      });

      await t.step("an access policy, which changes no table", async () => {
        const count = (a: { data?: unknown; }) => JSON.stringify(a.data);
        const before = count(await query("select count(Note)"));
        await migrate(dsn, DENIED);
        const after = await eventually("select count(Note)", a => count(a) !== before);
        assert(count(after) !== before, `still ${before} after the policy was migrated`);
      });
    } finally {
      await server.stop();
      await running;
      await Ende.remove(file);
    }
  }
});

Ende.test({
  name: "PG schema-apply: a stale copy of the applied schema doesn't override the migration record",
  ignore: !canRunPgTests(),
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const dsn = await fresh();
    await migrate(dsn, AFTER);
    const file = await Ende.makeTempFile({ suffix: ".disc" });
    await Ende.writeTextFile(file, AFTER);

    try {
      const url = new URL("http://localhost/admin/schema-apply");
      const response = await handleSchemaApply({
        appliedSdl: BEFORE,
        databaseUrl: dsn,
        request: new Request(url, { method: "POST" }),
        source: { kind: "file", path: file },
        url
      });
      assertEquals([response.status, (await response.json()).applied], [200, []]);
    } finally {
      await Ende.remove(file);
    }
  }
});

/*** What `disc codegen` bakes into a client as its SCHEMA_EPOCH ***/
function epochOf(sdl: string): string {
  const parsed = new SchemaManager({}).parseSDL(sdl);
  assert(parsed.ok);
  return new MigrationEngine({
    autoApprove: false,
    backupBeforeMigration: false,
    databaseUrl: "",
    dryRun: true,
    migrationsDir: "",
    rollbackOnError: false,
    schemaFile: ""
  })
    .hashSchemaForBaseline(parsed.value);
}

Ende.test({
  name: "PG schema drift: a client is told when the server's schema isn't the one it was generated from",
  ignore: !canRunPgTests(),
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const dsn = await fresh();
    const pool = new ConnectionPool({ cleanupInterval: 0, connectionString: dsn, maxConnections: 2, minConnections: 1 });
    await pool.initialize();
    const verdict = (sdl: string) => new SchemaDriftProviderImpl(() => pool).classify(epochOf(sdl));
    const recorded = async () => (await pool.query("SELECT schema_hash FROM disc_migrations ORDER BY applied_order DESC LIMIT 1")).rows[0].schema_hash;

    try {
      await migrate(dsn, BEFORE);
      assertEquals(await verdict(BEFORE), "none");

      await migrate(dsn, AFTER);
      assertEquals([await verdict(BEFORE), await verdict(AFTER), await verdict("module default { type Other; }")], ["compatible", "none", "unknown"]);

      /*** A change without a table change updates the record's hash as well ***/
      await migrate(dsn, DENIED);
      assertEquals(await verdict(DENIED), "none");
      assertEquals(await recorded(), epochOf(DENIED));

      /*** Recorded before hashes told schemas apart: a new client is recognized before the next
           migrate, an old one is not compared with whichever schema comes first ***/
      await pool.execute("UPDATE disc_migrations SET schema_hash = '4uky30'");
      assertEquals(await verdict(DENIED), "none");
      assertEquals(await new SchemaDriftProviderImpl(() => pool).classify("4uky30"), "unknown");
      await migrate(dsn, DENIED);
      assertEquals(await recorded(), epochOf(DENIED));

      /*** Older still, without the schema itself: nothing to compare with, so it counts as unchanged ***/
      await pool.execute("UPDATE disc_migrations SET schema_hash = $1, schema_modules = NULL", [legacySchemaHash(1)]);
      await migrate(dsn, DENIED);
      assertEquals(await recorded(), epochOf(DENIED));
      assertEquals(await verdict(DENIED), "none");
    } finally {
      await pool.close();
    }
  }
});

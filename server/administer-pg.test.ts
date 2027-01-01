/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * PG end-to-end, over HTTP:
 *   - `administer statistics_update(T)` analyzes the tables of a type, for an
 *     administrator only. After a bulk load PostgreSQL plans without statistics
 *     until autovacuum gets to the table, and there was no way to ask for them.
 *   - with `denyByDefault`, a type without an access policy answers nobody but
 *     the service credential. By default it answers everyone.
 *
 * Requires PostgreSQL — set DISC_PG_AUTO=1 or DISC_PG_TEST_URL.
 */

import { assert, assertEquals, assertStringIncludes } from "@ende/assert";
import { ConnectionPool } from "../lib/connection-pool.ts";
import { SchemaManager } from "../migration/schema-manager.ts";
import { canRunPgTests, getTestDsn, resetTestDatabase } from "../tests/pg-test-harness.ts";
import { EdgeQLProtocolHandler } from "./edgeql-protocol.ts";
import { HttpServer } from "./http.ts";

const SERVICE_TOKEN = "administer-pg-service-token-0123456789abcdef";

const SDL = `
module default {
  abstract type Named { required name: str; }
  type Tag extending Named;
  type Post extending Named { multi tags: Tag; multi words: str; hook: ci::Webhook; }
  type Open extending Named { access policy everyone allow all using (true); link hook: ci::Webhook; }
  type Readable extending Named { access policy everyone allow select using (true); }
}
module ci { type Webhook { required secret: str; } }`;

interface Answer {
  code?: string;
  data?: unknown;
  error?: string;
}

async function withServer(
  options: { denyByDefault?: boolean; readOnly?: boolean; },
  fn: (ask: (query: string, service?: boolean) => Promise<Answer>, pool: ConnectionPool) => Promise<void>
): Promise<void> {
  const connectionString = await getTestDsn();
  const pool = new ConnectionPool({ cleanupInterval: 0, connectionString, maxConnections: 2, minConnections: 1 });
  await pool.initialize();
  await resetTestDatabase(pool);
  const manager = new SchemaManager({ pool });
  await manager.initialize();
  const applied = await manager.applySchema(SDL);
  assert(applied.ok, `applySchema failed: ${JSON.stringify(applied)}`);

  const server = new HttpServer({
    config: {
      databaseUrl: connectionString,
      enableCors: false,
      enableWebsockets: false,
      host: "127.0.0.1",
      maxConnections: 2,
      port: 0,
      requestTimeout: 30000,
      serviceToken: SERVICE_TOKEN
    },
    protocolHandler: new EdgeQLProtocolHandler({ connectionPool: pool, enableAccessPolicies: true, schema: manager.getSchema()!, ...options })
  });
  const listener = Ende.serve(
    { hostname: "127.0.0.1", onListen() {}, port: 0 },
    // ende-lint-ignore no-explicit-any
    (request: Request, info: Ende.ServeHandlerInfo) => (server as any).handleRequest(request, info)
  );

  try {
    await fn(async (query, service = true) => {
      const response = await fetch(`http://127.0.0.1:${listener.addr.port}/query`, {
        body: JSON.stringify({ query }),
        headers: { "Content-Type": "application/json", ...(service ? { Authorization: `Bearer ${SERVICE_TOKEN}` } : {}) },
        method: "POST"
      });
      const { data, errors } = await response.json();
      return errors ? { code: errors[0].extensions?.code, error: errors[0].message } : { data };
    }, pool);
  } finally {
    await listener.shutdown();
    await pool.close();
  }
}

function pgTest(name: string, options: Parameters<typeof withServer>[0], fn: Parameters<typeof withServer>[1]): void {
  Ende.test({ fn: () => withServer(options, fn), ignore: !canRunPgTests(), name, sanitizeOps: false, sanitizeResources: false });
}

/*** The user tables that have statistics ***/
async function analyzed(pool: ConnectionPool): Promise<string[]> {
  const result = await pool.query(
    "SELECT relname FROM pg_class WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace AND reltuples >= 0 AND relname !~ '^disc_' ORDER BY 1"
  );
  return result.rows.map(row => row.relname as string);
}

pgTest("PG administer: statistics_update analyzes a type's tables, its links' included", {}, async (ask, pool) => {
  assertEquals(await analyzed(pool), []);
  assertEquals((await ask("administer statistics_update(ci::Webhook)")).error, undefined);
  assertEquals(await analyzed(pool), ["webhook"]);

  assertEquals((await ask("administer statistics_update(Post, Tag)")).error, undefined);
  const tables = await analyzed(pool);
  assert(["post", "tag"].every(table => tables.includes(table)), tables.join());
  assert(tables.some(table => /^post.*tags/.test(table)), `the link table is missing: ${tables.join()}`);
  assert(!tables.includes("readable"), tables.join());

  assertEquals((await ask("administer statistics_update(Named)")).error, undefined);
  assert((await analyzed(pool)).includes("readable"), "an abstract type stands for its subtypes");
  assertEquals((await ask("administer statistics_update()")).error, undefined);
  const every = await analyzed(pool);
  assert(every.length > tables.length);
});

pgTest("PG administer: refused to anyone but an administrator, cached or not", {}, async (ask, pool) => {
  for (let i = 0; i < 2; i++) {
    const refused = await ask("administer statistics_update(Tag)", false);
    assertEquals(refused.code, "DISABLED_CAPABILITY");
    assertStringIncludes(refused.error ?? "", "administrator");
    assertEquals((await ask("administer statistics_update(ci::Webhook)")).error, undefined);
  }

  assertEquals((await ask("administer statistics_update(ci::Webhook)", false)).code, "DISABLED_CAPABILITY");
  assertEquals(await analyzed(pool), ["webhook"]);
  assertStringIncludes((await ask("administer statistics_update(Nothing)")).error ?? "", "Nothing");
  assertStringIncludes((await ask("administer drop_everything()")).error ?? "", "statistics_update");
});

const SEED = [
  "insert ci::Webhook { secret := 's3cret' }",
  "insert Open { name := 'o', hook := (select ci::Webhook limit 1) }",
  "insert Readable { name := 'r' }",
  "insert Tag { name := 't' }"
];

pgTest("PG deny by default: off, a type without a policy answers everyone", {}, async ask => {
  for (const query of SEED)
    assertEquals((await ask(query)).error, undefined);

  assertEquals((await ask("select ci::Webhook { secret }", false)).data, [{ secret: "s3cret" }]);
});

pgTest("PG deny by default: on, a type without a policy answers only the service", { denyByDefault: true }, async ask => {
  for (const query of SEED)
    assertEquals((await ask(query)).error, undefined);

  assertEquals((await ask("select ci::Webhook { secret }")).data, [{ secret: "s3cret" }]);
  const hidden = JSON.stringify([
    await ask("select ci::Webhook { secret }", false),
    await ask("select ci::Webhook.secret", false),
    await ask("select count(ci::Webhook)", false),
    await ask("select Open { name, hook: { secret } }", false),
    await ask("select Open.hook.secret", false),
    await ask("with h := ci::Webhook select h { secret }", false),
    await ask("select Open { x := (select ci::Webhook { secret } limit 1) }", false),
    await ask("for h in ci::Webhook union (select h.secret)", false)
  ]);
  assert(!hidden.includes("s3cret"), hidden);
  assertEquals((await ask("select count(ci::Webhook)", false)).data, [0]);
  assertEquals((await ask("select Open { name }", false)).data, [{ name: "o" }]);

  for (const query of ["insert ci::Webhook { secret := 'mine' }", "insert Readable { name := 'mine' }"])
    assert((await ask(query, false)).error, `${query} was allowed`);

  await ask("update ci::Webhook set { secret := 'changed' }", false);
  await ask("delete ci::Webhook", false);
  assertEquals((await ask("select ci::Webhook { secret }")).data, [{ secret: "s3cret" }]);
  assertEquals((await ask("insert Open { name := 'p' }", false)).error, undefined);
});

pgTest("PG administer: a read-only server refuses it", { readOnly: true }, async (ask, pool) => {
  assertEquals((await ask("administer statistics_update()")).code, "READ_ONLY_MODE");
  assertEquals(await analyzed(pool), []);
});

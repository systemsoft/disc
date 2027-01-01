/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * PG end-to-end, over HTTP: a statement answered with `TIMEOUT` has stopped.
 *
 * The bug: the 408 was sent while the statement went on, so an insert the
 * caller was told had timed out could still commit, and one still waiting for
 * a connection would start afterwards.
 *
 * A lock another session holds keeps each statement from finishing, so nothing
 * here depends on how fast the machine is.
 *
 * Requires PostgreSQL — set DISC_PG_AUTO=1 or DISC_PG_TEST_URL.
 */

import { assert, assertEquals } from "@ende/assert";
import { ConnectionPool } from "../lib/connection-pool.ts";
import { SchemaManager } from "../migration/schema-manager.ts";
import { canRunPgTests, getTestDsn, resetTestDatabase } from "../tests/pg-test-harness.ts";
import { EdgeQLProtocolHandler } from "./edgeql-protocol.ts";
import { HttpServer } from "./http.ts";

const INSERT = "insert Note { body := <str>$body }";
const REQUEST_TIMEOUT = 300;
const SDL = "module default { type Note { required body: str; } }";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

Ende.test({
  name: "PG query timeout: what was answered with TIMEOUT never commits",
  ignore: !canRunPgTests(),
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async t => {
    const dsn = await getTestDsn();
    const other = new ConnectionPool({ cleanupInterval: 0, connectionString: dsn, maxConnections: 2, minConnections: 1 });
    await other.initialize();
    await resetTestDatabase(other);

    const manager = new SchemaManager({ pool: other });
    await manager.initialize();
    const applied = await manager.applySchema(SDL);
    assert(applied.ok, `applySchema failed: ${JSON.stringify(applied)}`);
    const schema = manager.getSchema();
    assert(schema);

    /*** One connection, so a second statement has to wait for the first ***/
    const pool = new ConnectionPool({ cleanupInterval: 0, connectionString: dsn, maxConnections: 1, minConnections: 1 });
    await pool.initialize();

    const server = new HttpServer({
      config: { databaseUrl: dsn, enableCors: false, enableWebsockets: false, host: "127.0.0.1", maxConnections: 1, port: 0, requestTimeout: REQUEST_TIMEOUT },
      protocolHandler: new EdgeQLProtocolHandler({ connectionPool: pool, schema })
    });
    const listener = Ende.serve(
      { hostname: "127.0.0.1", onListen() {}, port: 0 },
      (request: Request, info: Ende.ServeHandlerInfo) =>
        // ende-lint-ignore no-explicit-any
        (server as any).handleRequest(request, info)
    );

    async function insert(body: string): Promise<{ code?: string; status: number; }> {
      const response = await fetch(`http://127.0.0.1:${listener.addr.port}/query`, {
        body: JSON.stringify({ query: INSERT, variables: { body } }),
        headers: { "Content-Type": "application/json" },
        method: "POST"
      });
      return { code: (await response.json()).errors?.[0].extensions.code, status: response.status };
    }

    /*** Runs `fn` while another session holds the table, then gives any statement left over time to finish ***/
    async function whileLocked(fn: () => Promise<void>): Promise<void> {
      await other.transaction(async connection => {
        await connection.execute("LOCK TABLE note IN ACCESS EXCLUSIVE MODE");
        await fn();
      });
      await sleep(REQUEST_TIMEOUT);
    }

    async function bodies(): Promise<string[]> {
      return (await other.query("SELECT body FROM note ORDER BY body")).rows.map(row => row.body);
    }

    try {
      await t.step("a running statement is canceled", async () => {
        await whileLocked(async () => assertEquals(await insert("running"), { code: "TIMEOUT", status: 408 }));
        assertEquals(await bodies(), []);
      });

      await t.step("a statement still waiting for a connection never starts", async () => {
        await whileLocked(async () => {
          const both = await Promise.all([insert("first"), insert("second")]);
          assertEquals(both, [{ code: "TIMEOUT", status: 408 }, { code: "TIMEOUT", status: 408 }]);
        });
        assertEquals(await bodies(), []);
      });

      await t.step("the pool serves the next statement", async () => {
        assertEquals(await insert("after"), { code: undefined, status: 200 });
        assertEquals(await bodies(), ["after"]);
        assertEquals([pool.getPoolSize(), pool.getActiveConnections()], [1, 0]);
      });
    } finally {
      await listener.shutdown();
      await server.stop();
      await pool.close();
      await other.close();
    }
  }
});

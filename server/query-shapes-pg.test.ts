/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * PG end-to-end, over HTTP, for shapes of query the compiler refused or
 * compiled to something the code generator crashed on:
 *   - a path off a parenthesized select: `(select T filter …).name`
 *   - a path off an object cast: `(<T><uuid>$id).name`
 *   - a select of a `for` that writes: `select (for … union (insert …)) { id }`
 *   - an update or delete in a `for` over a function: `for x in json_array_unpack(…)`
 *
 * Requires PostgreSQL — set DISC_PG_AUTO=1 or DISC_PG_TEST_URL.
 */

import { assert, assertEquals, assertStringIncludes } from "@ende/assert";
import { ConnectionPool } from "../lib/connection-pool.ts";
import { SchemaManager } from "../migration/schema-manager.ts";
import { canRunPgTests, getTestDsn, resetTestDatabase } from "../tests/pg-test-harness.ts";
import { EdgeQLProtocolHandler } from "./edgeql-protocol.ts";
import { HttpServer } from "./http.ts";

const SDL = `module default {
  type User { required name: str { constraint exclusive; }; }
  type Program {
    required name: str;
    derezzed: bool;
    n: int64;
    owner: User;
    multi fans: User;
    access policy shown allow all using (true);
    access policy frozen deny update, delete using (.name = 'frozen');
  }
}`;

Ende.test({
  name: "PG query shapes: paths off selects and casts, selects of writing loops, updates per JSON row",
  ignore: !canRunPgTests(),
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async t => {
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
        requestTimeout: 30000
      },
      protocolHandler: new EdgeQLProtocolHandler({ connectionPool: pool, enableAccessPolicies: true, schema: manager.getSchema()! })
    });
    const listener = Ende.serve(
      { hostname: "127.0.0.1", onListen() {}, port: 0 },
      // ende-lint-ignore no-explicit-any
      (request: Request, info: Ende.ServeHandlerInfo) => (server as any).handleRequest(request, info)
    );

    async function ask(query: string, variables: Record<string, unknown> = {}): Promise<{ data?: unknown; error?: string; }> {
      const response = await fetch(`http://127.0.0.1:${listener.addr.port}/query`, {
        body: JSON.stringify({ query, variables }),
        headers: { "Content-Type": "application/json" },
        method: "POST"
      });
      const { data, errors } = await response.json();
      return errors ? { error: errors[0].message } : { data };
    }

    async function rows(query: string, variables: Record<string, unknown> = {}): Promise<unknown[]> {
      const { data, error } = await ask(query, variables);
      assertEquals(error, undefined, `${query}: ${error}`);
      return data as unknown[];
    }

    const names = (answer: unknown[]) => (answer as { name: string; }[]).map(row => row.name).sort();

    try {
      await rows("for n in {'ann', 'bob'} union (insert User { name := n })");
      await rows("insert Program { name := 'a', derezzed := true, n := 1, owner := (select User filter .name = 'ann'), fans := (select User) }");
      await rows("insert Program { name := 'b', n := 2, owner := (select User filter .name = 'bob') }");
      await rows("insert Program { name := 'frozen', n := 3 }");
      const [{ id }] = await rows("select Program { id } filter .name = 'a'") as { id: string; }[];

      await t.step("a path off a filtered select", async () => {
        assertEquals(await rows("select (select Program filter .name = 'a').name"), ["a"]);
        assertEquals((await rows("select (select Program filter .n < 3).name")).sort(), ["a", "b"]);
        assertEquals(await rows("select (select Program filter .name = 'a').owner.name"), ["ann"]);
        assertEquals((await rows("select (select Program filter .name = 'a').fans.name")).sort(), ["ann", "bob"]);
        assertEquals(await rows("select (select Program filter .name = 'a').owner { name }"), [{ name: "ann" }]);
        assertEquals(await rows("select (select Program filter .name = 'nobody').name"), []);
        assertEquals(await rows("select (select Program filter .name = 'a').derezzed ?? false"), [true]);
        assertEquals(await rows("select (select Program filter .name = 'a').name ++ '!'"), ["a!"]);
        assertEquals(names(await rows("select User { name } filter .name = (select Program filter .n = 2).owner.name")), ["bob"]);
      });

      await t.step("a path off an object cast", async () => {
        assertEquals(await rows("select (<Program><uuid>$id).derezzed", { id }), [true]);
        assertEquals(await rows("select (<Program><uuid>$id).owner.name", { id }), ["ann"]);
        assertEquals((await rows("select (<Program><uuid>$id).fans.name", { id })).sort(), ["ann", "bob"]);
        assertEquals(names(await rows("select (<Program><uuid>$id).fans { name }", { id })), ["ann", "bob"]);
        assertEquals(names(await rows("select User { name } filter .id = (<Program><uuid>$id).owner.id", { id })), ["ann"]);
        const missing = await ask("select (<Program><uuid>$id).derezzed", { id: "00000000-0000-4000-8000-000000000000" });
        assertStringIncludes(missing.error ?? "no error", "does not exist");
      });

      await t.step("a select of a for that writes", async () => {
        assertEquals(names(await rows("select (for n in {'c', 'd'} union (insert User { name := n })) { id, name }")), ["c", "d"]);
        assertEquals(Object.keys((await rows("select (for n in {'e'} union (insert User { name := n })) { id }"))[0] as object), ["id"]);
        const json = [{ name: "f" }, { name: "g" }];
        assertEquals(
          names(await rows("select (for n in json_array_unpack(<json>$rows) union (insert User { name := <str>n['name'] })) { name }", { rows: json })),
          ["f", "g"]
        );
        assertEquals(await rows("with made := (for n in {'h', 'i'} union (insert User { name := n })) select made { name } filter .name = 'h'"), [{
          name: "h"
        }]);
        assertEquals(await rows("with made := (for n in {'j', 'k'} union (insert User { name := n })) select count(made)"), [2]);
        assertEquals(
          names(await rows("select (for u in (select User filter .name = 'f') union (update Program filter .n = 2 set { name := u.name })) { name }")),
          ["f"]
        );
        assertEquals(names(await rows("select (for n in {1, 2} union (update Program filter .n = n set { derezzed := false })) { name }")), ["a", "f"]);
        assertEquals((await rows("select (for n in {'l', 'm'} union (insert User { name := n }))") as { name: string; }[]).map(row => row.name).sort(), [
          "l",
          "m"
        ]);
      });

      await t.step("an update per JSON row", async () => {
        const changes = [{ n: 10, name: "a" }, { n: 20, name: "f" }, { n: 30, name: "frozen" }, { n: 40, name: "nobody" }];
        const query = "for item in json_array_unpack(<json>$rows) union (update Program filter .name = <str>item['name'] set { n := <int64>item['n'] })";
        assertEquals((await rows(query, { rows: changes })).length, 2);
        assertEquals(await rows("select Program { name, n } order by .name"), [{ n: 10, name: "a" }, { n: 20, name: "f" }, { n: 3, name: "frozen" }]);
        assertEquals(await rows("select (select Program filter .name = 'a').owner.name"), ["ann"]);
        assertEquals(
          (await rows("for name in array_unpack(<array<str>>$names) union (update Program filter .name = name set { derezzed := true })", { names: ["f"] }))
            .length,
          1
        );
        assertEquals((await rows("for name in (select User.name) union (update Program filter .name = name set { n := 21 })")).length, 1);
        assertEquals(
          await rows("select (for name in array_unpack(<array<str>>$names) union (update Program filter .name = name set { n := .n + 1 })) { name, n }", {
            names: ["f"]
          }),
          [{ n: 22, name: "f" }]
        );
      });

      await t.step("a delete per row", async () => {
        const query = "for item in json_array_unpack(<json>$rows) union (delete Program filter .name = <str>item['name'])";
        assertEquals((await rows(query, { rows: [{ name: "f" }, { name: "frozen" }] })).length, 1);
        assertEquals(names(await rows("select Program { name }")), ["a", "frozen"]);
      });
    } finally {
      await listener.shutdown();
      await pool.close();
    }
  }
});

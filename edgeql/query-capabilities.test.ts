/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * Tests for `isWriteQuery` AST classifier.
 * Ports geldata/gel#5543 (gh/geldata#5524).
 */

import { assertEquals } from "@ende/assert";
import type { Query } from "./ast.ts";
import { EdgeQLParser } from "./parser.ts";
import { administratorCommands, containsPersistentConfigure, isWriteQuery } from "./query-capabilities.ts";

function parse(q: string): Query {
  return new EdgeQLParser(q).parse();
}

Ende.test("isWriteQuery - SELECT is a read", () => {
  assertEquals(isWriteQuery(parse("SELECT 1")), false);
});

Ende.test("isWriteQuery - SELECT with shape is a read", () => {
  assertEquals(
    isWriteQuery(parse("SELECT User { name, email }")),
    false
  );
});

Ende.test("isWriteQuery - INSERT is a write", () => {
  assertEquals(
    isWriteQuery(parse("INSERT User { name := 'alice' }")),
    true
  );
});

Ende.test("isWriteQuery - UPDATE is a write", () => {
  assertEquals(
    isWriteQuery(
      parse("UPDATE User FILTER .id = <uuid>$id SET { name := 'bob' }")
    ),
    true
  );
});

Ende.test("isWriteQuery - DELETE is a write", () => {
  assertEquals(
    isWriteQuery(parse("DELETE User FILTER .id = <uuid>$id")),
    true
  );
});

Ende.test("isWriteQuery - CONFIGURE SESSION is a read (session-local)", () => {
  assertEquals(
    isWriteQuery(parse("CONFIGURE SESSION SET query_execution_timeout := 1")),
    false
  );
});

Ende.test("isWriteQuery - CONFIGURE DATABASE is a write", () => {
  assertEquals(
    isWriteQuery(parse("CONFIGURE DATABASE SET query_execution_timeout := 1")),
    true
  );
});

Ende.test("isWriteQuery - CONFIGURE INSTANCE is a write", () => {
  assertEquals(
    isWriteQuery(parse("CONFIGURE INSTANCE SET query_execution_timeout := 1")),
    true
  );
});

Ende.test("isWriteQuery - DESCRIBE TYPE is a read", () => {
  assertEquals(isWriteQuery(parse("DESCRIBE TYPE User")), false);
});

Ende.test("isWriteQuery - SET GLOBAL is a read (session-scoped)", () => {
  assertEquals(
    isWriteQuery(parse("SET GLOBAL current_user := <uuid>$id")),
    false
  );
});

// Nested mutations: a write anywhere in the AST makes the query a write.

Ende.test("isWriteQuery - with-bound UPDATE selected in the body is a write", () => {
  assertEquals(
    isWriteQuery(parse("WITH u := (UPDATE User SET { name := 'bob' }) SELECT u")),
    true
  );
});

Ende.test("isWriteQuery - with-bound DELETE and INSERT are writes", () => {
  assertEquals(isWriteQuery(parse("WITH d := (DELETE User) SELECT d")), true);
  assertEquals(
    isWriteQuery(parse("WITH i := (INSERT User { name := 'alice' }) SELECT i { id }")),
    true
  );
});

Ende.test("isWriteQuery - SELECT over a mutation operand is a write", () => {
  assertEquals(
    isWriteQuery(parse("SELECT (UPDATE User SET { name := 'bob' }) { id }")),
    true
  );
  assertEquals(isWriteQuery(parse("SELECT (DELETE User) { id }")), true);
  assertEquals(
    isWriteQuery(parse("SELECT (INSERT User { name := 'alice' }) { id }")),
    true
  );
});

Ende.test("isWriteQuery - FOR with a mutation body is a write", () => {
  assertEquals(
    isWriteQuery(parse("FOR n IN {'a', 'b'} UNION (INSERT User { name := n })")),
    true
  );
});

Ende.test("isWriteQuery - mutation nested in a with block inside a FOR body is a write", () => {
  assertEquals(
    isWriteQuery(
      parse("FOR n IN {'a'} UNION (WITH i := (INSERT User { name := n }) SELECT i)")
    ),
    true
  );
});

Ende.test("isWriteQuery - with-bound SELECT stays a read", () => {
  assertEquals(
    isWriteQuery(parse("WITH u := (SELECT User FILTER .name = 'bob') SELECT u")),
    false
  );
});

Ende.test("isWriteQuery - FOR with a SELECT body stays a read", () => {
  assertEquals(
    isWriteQuery(parse("FOR n IN {'a', 'b'} UNION (SELECT User FILTER .name = n)")),
    false
  );
});

Ende.test("isWriteQuery - EXPLAIN ANALYZE of a mutation executes it, so it is a write", () => {
  assertEquals(
    isWriteQuery(parse("EXPLAIN ANALYZE UPDATE User SET { name := 'bob' }")),
    true
  );
});

Ende.test("isWriteQuery - plain EXPLAIN of a mutation only plans it, so it is a read", () => {
  assertEquals(
    isWriteQuery(parse("EXPLAIN UPDATE User SET { name := 'bob' }")),
    false
  );
  assertEquals(isWriteQuery(parse("EXPLAIN ANALYZE SELECT User { name }")), false);
});

Ende.test("isWriteQuery - unknown kind defaults to write (fail closed)", () => {
  // Forge an AST with an unrecognized kind to lock in fail-closed semantics.
  const fakeAst = { kind: "BogusQuery" } as unknown as Query;
  assertEquals(isWriteQuery(fakeAst), true);
});

// Persistent configuration: only an administrator may run it, wherever it sits in the query.

Ende.test("containsPersistentConfigure - CONFIGURE DATABASE / INSTANCE / SYSTEM, SET or RESET", () => {
  for (
    const query of [
      "CONFIGURE DATABASE SET query_execution_timeout := 1",
      "CONFIGURE INSTANCE RESET query_execution_timeout",
      "CONFIGURE SYSTEM SET shared_buffers := '1GB'",
      "CONFIGURE SYSTEM RESET shared_buffers"
    ]
  ) {
    assertEquals(containsPersistentConfigure(parse(query)), true, query);
  }
});

Ende.test("containsPersistentConfigure - CONFIGURE SESSION and ordinary queries are not", () => {
  for (
    const query of [
      "CONFIGURE SESSION SET query_execution_timeout := 1",
      "CONFIGURE SESSION RESET lock_timeout",
      "SELECT 1",
      "INSERT User { name := 'alice' }",
      "SET GLOBAL current_user := <uuid>$id"
    ]
  ) {
    assertEquals(containsPersistentConfigure(parse(query)), false, query);
  }
});

Ende.test("containsPersistentConfigure - a CONFIGURE under a WITH block is found", () => {
  // `with x := 1 configure system set …` compiles to `ALTER SYSTEM SET …`.
  assertEquals(containsPersistentConfigure(parse("WITH x := 1 CONFIGURE SYSTEM SET work_mem := '1GB'")), true);
});

Ende.test("isWriteQuery - a persistent CONFIGURE under a WITH block is a write", () => {
  assertEquals(isWriteQuery(parse("WITH x := 1 CONFIGURE SYSTEM SET work_mem := '1GB'")), true);
  assertEquals(isWriteQuery(parse("WITH x := 1 CONFIGURE SESSION SET lock_timeout := '1s'")), false);
});

Ende.test("administratorCommands - persistent configure and administer, also under a WITH block", () => {
  assertEquals(administratorCommands(parse("administer statistics_update(User, auth::Session)")), "administration");
  assertEquals(administratorCommands(parse("with x := 1 administer statistics_update()")), "administration");
  assertEquals(administratorCommands(parse("configure system set work_mem := '1GB'")), "configuration");
  assertEquals(administratorCommands(parse("select User { administer := 1 }")), undefined);
  assertEquals(isWriteQuery(parse("administer statistics_update()")), true);
});

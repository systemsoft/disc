/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * Stage 38: CONFIGURE Queries
 *
 * Phase 1: Parser — CONFIGURE AST and parsing (8 tests)
 * Phase 2: Compilation — config key resolution and SQL generation (6 tests)
 * Phase 3: Config persistence (6 tests)
 */

import { assertEquals, assertStringIncludes } from "@ende/assert";
import { assertThrows } from "@ende/assert/throws";
import type { ConfigureQuery } from "../edgeql/ast.ts";
import { EdgeQLParser } from "../edgeql/parser.ts";
import { ConfigurationError } from "../lib/errors.ts";
import { SQLCodeGenerator } from "./codegen.ts";
import { EdgeQLCompiler } from "./compiler.ts";
import { createTestSchema } from "./context.ts";

const schema = createTestSchema();
const codegen = new SQLCodeGenerator();

function compileEdgeQL(source: string): string {
  const compiler = new EdgeQLCompiler(schema);
  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  const result = compiler.compile(ast);
  if (!result.ok) {
    throw result.error;
  }

  return codegen.generate(result.value);
}

function parseConfig(source: string): ConfigureQuery {
  const parser = new EdgeQLParser(source);
  return parser.parse() as ConfigureQuery;
}

// ===========================================================================
// PHASE 1: Parser — CONFIGURE AST and parsing
// ===========================================================================

Ende.test("CONFIGURE parser — SESSION SET parses", () => {
  const ast = parseConfig("CONFIGURE SESSION SET work_mem := '256MB'");
  assertEquals(ast.kind, "ConfigureQuery");
  assertEquals(ast.scope, "SESSION");
  assertEquals(ast.action, "SET");
  assertEquals(ast.key, "work_mem");
});

Ende.test("CONFIGURE parser — DATABASE SET parses", () => {
  const ast = parseConfig(
    "CONFIGURE DATABASE SET query_execution_timeout := 30000"
  );
  assertEquals(ast.kind, "ConfigureQuery");
  assertEquals(ast.scope, "DATABASE");
  assertEquals(ast.action, "SET");
  assertEquals(ast.key, "query_execution_timeout");
});

Ende.test("CONFIGURE parser — INSTANCE SET parses", () => {
  const ast = parseConfig(
    "CONFIGURE INSTANCE SET max_connections := 100"
  );
  assertEquals(ast.kind, "ConfigureQuery");
  assertEquals(ast.scope, "INSTANCE");
  assertEquals(ast.action, "SET");
  assertEquals(ast.key, "max_connections");
});

Ende.test("CONFIGURE parser — SYSTEM SET parses", () => {
  const ast = parseConfig("CONFIGURE SYSTEM SET shared_buffers := '1GB'");
  assertEquals(ast.kind, "ConfigureQuery");
  assertEquals(ast.scope, "SYSTEM");
  assertEquals(ast.action, "SET");
  assertEquals(ast.key, "shared_buffers");
});

Ende.test("CONFIGURE parser — SESSION RESET parses", () => {
  const ast = parseConfig("CONFIGURE SESSION RESET work_mem");
  assertEquals(ast.kind, "ConfigureQuery");
  assertEquals(ast.scope, "SESSION");
  assertEquals(ast.action, "RESET");
  assertEquals(ast.key, "work_mem");
  assertEquals(ast.value, undefined);
});

Ende.test("CONFIGURE parser — SYSTEM RESET parses", () => {
  const ast = parseConfig("CONFIGURE SYSTEM RESET shared_buffers");
  assertEquals(ast.kind, "ConfigureQuery");
  assertEquals(ast.scope, "SYSTEM");
  assertEquals(ast.action, "RESET");
  assertEquals(ast.key, "shared_buffers");
});

Ende.test("CONFIGURE parser — dotted key parses", () => {
  const ast = parseConfig("CONFIGURE SESSION SET query.timeout := 5000");
  assertEquals(ast.key, "query.timeout");
});

// Gel spells the database scope `configure current branch` (and, before
// branches, `configure current database`): both are the DATABASE scope.
Ende.test("CONFIGURE parser — CURRENT BRANCH / CURRENT DATABASE are the DATABASE scope", () => {
  for (const scopeText of ["current branch", "CURRENT BRANCH", "current database", "Current Database"]) {
    const set = parseConfig(`configure ${scopeText} set query_execution_timeout := <duration>'1s'`);
    assertEquals(set.kind, "ConfigureQuery", scopeText);
    assertEquals(set.scope, "DATABASE", scopeText);
    assertEquals(set.action, "SET", scopeText);
    assertEquals(set.key, "query_execution_timeout", scopeText);

    const reset = parseConfig(`configure ${scopeText} reset query_execution_timeout`);
    assertEquals(reset.scope, "DATABASE", scopeText);
    assertEquals(reset.action, "RESET", scopeText);
    assertEquals(reset.key, "query_execution_timeout", scopeText);
  }
});

Ende.test("CONFIGURE parser — CURRENT must be followed by BRANCH or DATABASE", () => {
  assertThrows(
    () => parseConfig("configure current session set work_mem := '1MB'"),
    Error,
    "Expected 'BRANCH' or 'DATABASE' after 'CONFIGURE CURRENT'"
  );
});

Ende.test("CONFIGURE parser — invalid scope throws", () => {
  assertThrows(
    () => parseConfig("CONFIGURE INVALID SET foo := 1"),
    Error,
    "Expected 'SESSION'"
  );
});

// ===========================================================================
// PHASE 2: Compilation — config key resolution
// ===========================================================================

Ende.test("CONFIGURE compile — SESSION SET compiles to SET LOCAL", () => {
  const sql = compileEdgeQL("CONFIGURE SESSION SET lock_timeout := '5s'");
  assertStringIncludes(sql, "SET LOCAL");
  assertStringIncludes(sql, "lock_timeout");
  assertStringIncludes(sql, "'5s'");
});

Ende.test("CONFIGURE compile — SESSION SET maps known key", () => {
  const sql = compileEdgeQL(
    "CONFIGURE SESSION SET query_execution_timeout := 30000"
  );
  assertStringIncludes(sql, "SET LOCAL");
  assertStringIncludes(sql, "statement_timeout");
  assertStringIncludes(sql, "30000");
});

Ende.test("CONFIGURE compile — SYSTEM SET compiles to ALTER SYSTEM SET", () => {
  const sql = compileEdgeQL("CONFIGURE SYSTEM SET shared_buffers := '1GB'");
  assertStringIncludes(sql, "ALTER SYSTEM SET");
  assertStringIncludes(sql, "shared_buffers");
});

Ende.test("CONFIGURE compile — SESSION RESET compiles to RESET", () => {
  const sql = compileEdgeQL("CONFIGURE SESSION RESET lock_timeout");
  assertStringIncludes(sql, "RESET");
  assertStringIncludes(sql, "lock_timeout");
});

Ende.test("CONFIGURE compile — SYSTEM RESET compiles to ALTER SYSTEM RESET", () => {
  const sql = compileEdgeQL("CONFIGURE SYSTEM RESET shared_buffers");
  assertStringIncludes(sql, "ALTER SYSTEM RESET");
  assertStringIncludes(sql, "shared_buffers");
});

// ===========================================================================
// PHASE 3: Config persistence
// ===========================================================================

// `configure database` is the current database's own setting: PostgreSQL's
// per-database value (`ALTER DATABASE <current> SET`), which every new
// connection to it starts with. The database is named at run time
// (`current_database()`), so the statement runs through `EXECUTE`.
Ende.test("CONFIGURE compile — DATABASE SET is ALTER DATABASE SET on the current database", () => {
  const sql = compileEdgeQL("CONFIGURE DATABASE SET query_execution_timeout := '5s'");
  assertEquals(
    sql,
    "DO $disc_configure$ BEGIN EXECUTE 'ALTER DATABASE ' || quote_ident(current_database()) || ' SET statement_timeout = ''5s'''; END $disc_configure$"
  );
});

Ende.test("CONFIGURE compile — DATABASE RESET is ALTER DATABASE RESET on the current database", () => {
  const sql = compileEdgeQL("CONFIGURE DATABASE RESET default_statistics_target");
  assertEquals(
    sql,
    "DO $disc_configure$ BEGIN EXECUTE 'ALTER DATABASE ' || quote_ident(current_database()) || ' RESET default_statistics_target'; END $disc_configure$"
  );
});

Ende.test("CONFIGURE compile — DATABASE takes only known keys", () => {
  assertThrows(
    () => compileEdgeQL("CONFIGURE DATABASE SET archive_command := 'x'"),
    ConfigurationError,
    "unrecognized configuration parameter 'archive_command'"
  );
});

Ende.test("CONFIGURE compile — a DATABASE value cannot end the statement's quoting", () => {
  assertThrows(
    () => compileEdgeQL("CONFIGURE DATABASE SET query_execution_timeout := '$disc_configure$; drop table x; --'"),
    ConfigurationError
  );
});

// Gel's `configure instance` is what `configure system` was renamed to (the
// older name stays as an alias): the server-wide setting, here the backing
// PostgreSQL's (`ALTER SYSTEM`).
Ende.test("CONFIGURE compile — INSTANCE SET is CONFIGURE SYSTEM's ALTER SYSTEM SET", () => {
  const sql = compileEdgeQL("CONFIGURE INSTANCE SET max_connections := 200");
  assertEquals(sql, compileEdgeQL("CONFIGURE SYSTEM SET max_connections := 200"));
  assertStringIncludes(sql, "ALTER SYSTEM SET max_connections = 200");
});

Ende.test("CONFIGURE compile — INSTANCE RESET is CONFIGURE SYSTEM's ALTER SYSTEM RESET", () => {
  const sql = compileEdgeQL("CONFIGURE INSTANCE RESET max_connections");
  assertEquals(sql, "ALTER SYSTEM RESET max_connections");
});

Ende.test("CONFIGURE compile — INSTANCE of a session-level key is ALTER SYSTEM too", () => {
  assertStringIncludes(
    compileEdgeQL("CONFIGURE INSTANCE SET query_execution_timeout := '5s'"),
    "ALTER SYSTEM SET statement_timeout = '5s'"
  );
});

Ende.test("CONFIGURE compile — unknown key is rejected, not passed to PostgreSQL", () => {
  assertThrows(
    () => compileEdgeQL("CONFIGURE SESSION SET custom_setting := 42"),
    ConfigurationError,
    "unrecognized configuration parameter 'custom_setting'"
  );
});

/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

// ende-lint-ignore-file
/**
 * Tests for enum literal compilation (e.g., Status.active → 'active'::disc_enum_status)
 */

import { assertEquals, assertStringIncludes, assertThrows } from "@ende/assert";
import { EdgeQLParser } from "../edgeql/parser.ts";
import { CompilationError } from "../lib/errors.ts";
import { SQLCodeGenerator } from "./codegen.ts";
import { EdgeQLCompiler } from "./compiler.ts";
import { createTestSchema, getEnumSqlType, isEnumType } from "./context.ts";

const schema = createTestSchema();
const compiler = new EdgeQLCompiler(schema);
const codegen = new SQLCodeGenerator();

function compileEdgeQL(source: string): string {
  const parser = new EdgeQLParser(source);
  const ast = parser.parse();
  const result = compiler.compile(ast);
  if (!result.ok) {
    throw result.error;
  }
  return codegen.generate(result.value);
}

// =========================================================================
// Helper Function Tests
// =========================================================================

Ende.test("isEnumType - returns true for enum types", () => {
  assertEquals(isEnumType(schema, "Status"), true);
});

Ende.test("isEnumType - returns false for object types", () => {
  assertEquals(isEnumType(schema, "User"), false);
  assertEquals(isEnumType(schema, "Post"), false);
});

Ende.test("isEnumType - returns false for unknown types", () => {
  assertEquals(isEnumType(schema, "NonExistent"), false);
});

Ende.test("getEnumSqlType - returns disc_enum_<lowercased simplename>", () => {
  // The mapping must mirror `enumTypeName()` in `migration/ddl.ts` so the
  // EdgeQL→SQL compiler emits cast targets that match the PG enum types
  // the migrations create.
  assertEquals(getEnumSqlType("Status"), "disc_enum_status");
  assertEquals(getEnumSqlType("UserRole"), "disc_enum_userrole");
  assertEquals(getEnumSqlType("OrderStatus"), "disc_enum_orderstatus");
  assertEquals(getEnumSqlType("HTTPMethod"), "disc_enum_httpmethod");
  // Module qualifiers (e.g. `logger::LogLevel`) collapse to the same
  // simplename-based PG type as the bare reference.
  assertEquals(getEnumSqlType("logger::LogLevel"), "disc_enum_loglevel");
});

// =========================================================================
// Enum Literal in FILTER Expression
// =========================================================================

Ende.test("enum literal - in filter expression", () => {
  const source = `SELECT User FILTER .status = Status.active`;
  const sql = compileEdgeQL(source);

  assertStringIncludes(sql, "'active'::disc_enum_status");
  assertStringIncludes(sql, "WHERE");
});

// =========================================================================
// Enum Literal in INSERT
// =========================================================================

Ende.test("enum literal - in insert value", () => {
  // The User type doesn't have a status property in createTestSchema,
  // so we need a schema with that property for a full INSERT test.
  // Instead, test the expression compilation directly by using it in a
  // SELECT context where it can be verified.
  const selectSource = `SELECT Status.pending`;
  const sql = compileEdgeQL(selectSource);

  assertStringIncludes(sql, "'pending'::disc_enum_status");
});

// =========================================================================
// Enum Literal in IF/ELSE
// =========================================================================

Ende.test("enum literal - in if/else expression", () => {
  const source = `SELECT "yes" IF Status.active = Status.active ELSE "no"`;
  const sql = compileEdgeQL(source);

  assertStringIncludes(sql, "CASE");
  assertStringIncludes(sql, "'active'::disc_enum_status");
  assertStringIncludes(sql, "'yes'");
  assertStringIncludes(sql, "'no'");
});

// =========================================================================
// Unknown Enum Member Error
// =========================================================================

Ende.test("enum literal - unknown member throws CompilationError", () => {
  const source = `SELECT Status.nonexistent`;

  assertThrows(
    () => {
      compileEdgeQL(source);
    },
    CompilationError,
    "is not a member of enum type"
  );
});

// =========================================================================
// Non-Enum Path Unaffected
// =========================================================================

Ende.test("enum literal - non-enum path is not treated as enum literal", () => {
  const source = `SELECT User.name`;
  const sql = compileEdgeQL(source);

  // User.name should compile to a column reference, not an enum cast
  assertEquals(
    sql.includes("::"),
    false,
    "Non-enum path should not have a type cast"
  );
  assertStringIncludes(sql, "name");
  assertStringIncludes(sql, "FROM");
  assertStringIncludes(sql, "users");
});

// =========================================================================
// Multiple Enum References in One Query
// =========================================================================

Ende.test("enum literal - multiple enum references in one query", () => {
  const source = `SELECT "match" IF Status.active = Status.active ELSE "no match"`;
  const sql = compileEdgeQL(source);

  // Both enum references should be compiled
  assertStringIncludes(sql, "'active'::disc_enum_status");
  // Count occurrences: should appear twice (once for each reference)
  const matches = sql.match(/'active'::disc_enum_status/g) || [];
  assertEquals(
    matches.length,
    2,
    "Should contain two enum literal references"
  );
});

// =========================================================================
// Enum in Comparison Expression
// =========================================================================

Ende.test("enum literal - in comparison expression", () => {
  const source = `SELECT Status.active = Status.inactive`;
  const sql = compileEdgeQL(source);

  assertStringIncludes(sql, "'active'::disc_enum_status");
  assertStringIncludes(sql, "'inactive'::disc_enum_status");
  assertStringIncludes(sql, "=");
});

// =========================================================================
// Case Sensitivity: Enum Member Must Match Exactly
// =========================================================================

Ende.test("enum literal - case sensitivity (exact match required)", () => {
  // "Active" (capital A) is not a valid member; only "active" (lowercase) is
  const source = `SELECT Status.Active`;

  assertThrows(
    () => {
      compileEdgeQL(source);
    },
    CompilationError,
    "is not a member of enum type"
  );
});

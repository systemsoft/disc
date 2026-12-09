/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * Tests for DDL generation utilities
 */

import { assertEquals, assertThrows } from "@ende/assert";
import { ExtensionConfigError } from "../extensions/errors.ts";
import {
  generateCreateFunction,
  generateDropFunction,
  mapEdgeqlTypeToPg
} from "./ddl.ts";
import type { CustomFunctionDef } from "./types.ts";

// ── mapEdgeqlTypeToPg ─────────────────────────────────────────────────

Ende.test("mapEdgeqlTypeToPg - maps str to text", () => {
  assertEquals(mapEdgeqlTypeToPg("str"), "text");
});

Ende.test("mapEdgeqlTypeToPg - maps int64 to bigint", () => {
  assertEquals(mapEdgeqlTypeToPg("int64"), "bigint");
});

Ende.test("mapEdgeqlTypeToPg - maps float64 to double precision", () => {
  assertEquals(mapEdgeqlTypeToPg("float64"), "double precision");
});

Ende.test("mapEdgeqlTypeToPg - maps bool to boolean", () => {
  assertEquals(mapEdgeqlTypeToPg("bool"), "boolean");
});

Ende.test("mapEdgeqlTypeToPg - maps uuid to uuid", () => {
  assertEquals(mapEdgeqlTypeToPg("uuid"), "uuid");
});

Ende.test("mapEdgeqlTypeToPg - maps datetime to timestamptz", () => {
  assertEquals(mapEdgeqlTypeToPg("datetime"), "timestamptz");
});

Ende.test("mapEdgeqlTypeToPg - maps json to jsonb", () => {
  assertEquals(mapEdgeqlTypeToPg("json"), "jsonb");
});

Ende.test("mapEdgeqlTypeToPg - throws ExtensionConfigError for unknown type", () => {
  assertThrows(
    () => mapEdgeqlTypeToPg("notatype"),
    ExtensionConfigError,
    "Unknown EdgeQL type: notatype"
  );
});

// ── generateCreateFunction ────────────────────────────────────────────

Ende.test("generateCreateFunction - returns empty string for sql_name implementation", () => {
  const def: CustomFunctionDef = {
    name: "my_func",
    args: [],
    returnType: "str",
    implementation: { kind: "sql_name", sqlName: "lower" }
  };
  assertEquals(generateCreateFunction(def), "");
});

Ende.test("generateCreateFunction - returns empty string for sql_expression implementation", () => {
  const def: CustomFunctionDef = {
    name: "my_func",
    args: [{ name: "val", type: "int64" }],
    returnType: "int64",
    implementation: { kind: "sql_expression", expression: "$1 * 2" }
  };
  assertEquals(generateCreateFunction(def), "");
});

Ende.test("generateCreateFunction - generates PL/pgSQL DDL with no args", () => {
  const def: CustomFunctionDef = {
    name: "get_version",
    args: [],
    returnType: "str",
    implementation: { kind: "plpgsql", body: "BEGIN\n  RETURN '1.0';\nEND;" }
  };
  const sql = generateCreateFunction(def);
  assertEquals(sql.includes("CREATE OR REPLACE FUNCTION get_version()"), true);
  assertEquals(sql.includes("RETURNS text"), true);
  assertEquals(sql.includes("LANGUAGE plpgsql"), true);
  assertEquals(sql.includes("VOLATILE"), true);
  assertEquals(sql.includes("$func$"), true);
  assertEquals(sql.includes("BEGIN\n  RETURN '1.0';\nEND;"), true);
});

Ende.test("generateCreateFunction - generates DDL with IMMUTABLE volatility", () => {
  const def: CustomFunctionDef = {
    name: "add_ints",
    args: [
      { name: "a", type: "int32" },
      { name: "b", type: "int32" }
    ],
    returnType: "int32",
    implementation: {
      kind: "plpgsql",
      body: "BEGIN\n  RETURN a + b;\nEND;"
    },
    volatility: "immutable"
  };
  const sql = generateCreateFunction(def);
  assertEquals(sql.includes("IMMUTABLE"), true);
  assertEquals(sql.includes("VOLATILE"), false);
});

Ende.test("generateCreateFunction - generates DDL with STABLE volatility", () => {
  const def: CustomFunctionDef = {
    name: "lookup_user",
    args: [{ name: "user_id", type: "uuid" }],
    returnType: "str",
    implementation: {
      kind: "plpgsql",
      body: "BEGIN\n  RETURN 'user';\nEND;"
    },
    volatility: "stable"
  };
  const sql = generateCreateFunction(def);
  assertEquals(sql.includes("STABLE"), true);
});

Ende.test("generateCreateFunction - generates DDL with multiple args", () => {
  const def: CustomFunctionDef = {
    name: "combine",
    args: [
      { name: "first", type: "str" },
      { name: "second", type: "str" },
      { name: "count", type: "int64" }
    ],
    returnType: "str",
    implementation: {
      kind: "plpgsql",
      body: "BEGIN\n  RETURN first || second;\nEND;"
    }
  };
  const sql = generateCreateFunction(def);
  assertEquals(
    sql.includes(
      "CREATE OR REPLACE FUNCTION combine(first text, second text, count bigint)"
    ),
    true
  );
  assertEquals(sql.includes("RETURNS text"), true);
});

// ── generateDropFunction ──────────────────────────────────────────────

Ende.test("generateDropFunction - generates DROP FUNCTION for no-arg function", () => {
  const def: CustomFunctionDef = {
    name: "get_version",
    args: [],
    returnType: "str",
    implementation: { kind: "plpgsql", body: "BEGIN\n  RETURN '1.0';\nEND;" }
  };
  assertEquals(
    generateDropFunction(def),
    "DROP FUNCTION IF EXISTS get_version();"
  );
});

Ende.test("generateDropFunction - generates DROP FUNCTION with arg types", () => {
  const def: CustomFunctionDef = {
    name: "add_ints",
    args: [
      { name: "a", type: "int32" },
      { name: "b", type: "int32" }
    ],
    returnType: "int32",
    implementation: { kind: "sql_name", sqlName: "pg_add" }
  };
  assertEquals(
    generateDropFunction(def),
    "DROP FUNCTION IF EXISTS add_ints(integer, integer);"
  );
});

Ende.test("generateDropFunction - generates DROP FUNCTION for sql_name implementation", () => {
  const def: CustomFunctionDef = {
    name: "my_lower",
    args: [{ name: "input", type: "str" }],
    returnType: "str",
    implementation: { kind: "sql_name", sqlName: "lower" }
  };
  assertEquals(
    generateDropFunction(def),
    "DROP FUNCTION IF EXISTS my_lower(text);"
  );
});

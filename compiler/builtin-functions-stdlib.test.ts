/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * Tests for Stage 27: Built-in Functions — Complete Standard Library
 *
 * Tests both function registration (via getBuiltinFunctions()) and
 * end-to-end EdgeQL → SQL compilation for all new functions added
 * in Stage 27.
 */

import { assertEquals, assertExists, assertStringIncludes, assertThrows } from "@ende/assert";
import { EdgeQLParser } from "../edgeql/parser.ts";
import { InvalidValueError } from "../lib/errors.ts";
import { getBuiltinFunctions } from "./builtin-functions.ts";
import { SQLCodeGenerator } from "./codegen.ts";
import { EdgeQLCompiler } from "./compiler.ts";
import { createTestSchema } from "./context.ts";

const schema = createTestSchema();
const codegen = new SQLCodeGenerator();

/**
 * Compile an EdgeQL query string to a SQL string.
 * Creates a fresh compiler per call to avoid state leaks.
 */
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

// ---------------------------------------------------------------------------
// String functions
// ---------------------------------------------------------------------------

Ende.test("Stage 27 — str_title compiles to INITCAP", () => {
  const sql = compileEdgeQL(`SELECT str_title('hello world')`);
  assertStringIncludes(sql, "INITCAP");
});

Ende.test("Stage 27 — str_split compiles to STRING_TO_ARRAY", () => {
  const sql = compileEdgeQL(`SELECT str_split('a,b,c', ',')`);
  assertStringIncludes(sql, "STRING_TO_ARRAY");
});

Ende.test("Stage 27 — str_starts_with compiles to STARTS_WITH", () => {
  const sql = compileEdgeQL(`SELECT str_starts_with('hello', 'he')`);
  assertStringIncludes(sql, "STARTS_WITH");
});

Ende.test("Stage 27 — str_ends_with compiles to RIGHT and LENGTH", () => {
  const sql = compileEdgeQL(`SELECT str_ends_with('hello', 'lo')`);
  assertStringIncludes(sql, "RIGHT");
  assertStringIncludes(sql, "LENGTH");
});

// ---------------------------------------------------------------------------
// Math functions
// ---------------------------------------------------------------------------

Ende.test("Stage 27 — math::sqrt compiles to SQRT", () => {
  const sql = compileEdgeQL(`SELECT math::sqrt(16)`);
  assertStringIncludes(sql, "SQRT");
});

Ende.test("Stage 27 — math::pow compiles to POWER", () => {
  const sql = compileEdgeQL(`SELECT math::pow(2, 10)`);
  assertStringIncludes(sql, "POWER");
});

Ende.test("Stage 27 — math::log compiles to LOG", () => {
  const sql = compileEdgeQL(`SELECT math::log(10, 100)`);
  assertStringIncludes(sql, "LOG");
});

Ende.test("Stage 27 — math::ln compiles to LN", () => {
  const sql = compileEdgeQL(`SELECT math::ln(2.718)`);
  assertStringIncludes(sql, "LN");
});

Ende.test("Stage 27 — math::pi compiles to PI", () => {
  const sql = compileEdgeQL(`SELECT math::pi()`);
  assertStringIncludes(sql, "PI");
});

Ende.test("Stage 27 — math::e compiles to EXP(1)", () => {
  const sql = compileEdgeQL(`SELECT math::e()`);
  assertStringIncludes(sql, "EXP");
  assertStringIncludes(sql, "1");
});

Ende.test("Stage 27 — math_mean is registered as a function", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("math_mean");
  assertExists(fn, "math_mean should be registered");
  assertEquals(fn.sqlName, "AVG");
  assertEquals(fn.returnType, "float64");
  assertEquals(fn.windowCompatible, true);
});

// ---------------------------------------------------------------------------
// Regex functions
// ---------------------------------------------------------------------------

Ende.test("Stage 27 — re_match compiles to REGEXP_MATCH with args swapped", () => {
  const sql = compileEdgeQL(`SELECT re_match('^[a-z]+$', 'hello')`);
  assertStringIncludes(sql, "REGEXP_MATCH");
  // In PG: REGEXP_MATCH(string, pattern) — the string arg comes first
  // The compiled SQL should have 'hello' before the pattern
  const matchIdx = sql.indexOf("REGEXP_MATCH");
  const helloIdx = sql.indexOf("'hello'", matchIdx);
  const patternIdx = sql.indexOf("'^[a-z]+$'", matchIdx);
  assertEquals(
    helloIdx < patternIdx,
    true,
    "string arg should come before pattern arg (swapped from EdgeQL order)"
  );
});

Ende.test("Stage 27 — re_match_all compiles to REGEXP_MATCHES with 'g' flag", () => {
  const sql = compileEdgeQL(`SELECT re_match_all('[0-9]+', 'a1b2c3')`);
  assertStringIncludes(sql, "REGEXP_MATCHES");
  assertStringIncludes(sql, "'g'");
});

Ende.test("Stage 27 — re_replace compiles to REGEXP_REPLACE with args reordered", () => {
  const sql = compileEdgeQL(`SELECT re_replace('[0-9]', 'X', 'a1b2')`);
  assertStringIncludes(sql, "REGEXP_REPLACE");
  // In PG: REGEXP_REPLACE(string, pattern, replacement) — string arg first
  const replaceIdx = sql.indexOf("REGEXP_REPLACE");
  const stringIdx = sql.indexOf("'a1b2'", replaceIdx);
  const patternIdx = sql.indexOf("'[0-9]'", replaceIdx);
  assertEquals(
    stringIdx < patternIdx,
    true,
    "string arg should come before pattern arg (reordered from EdgeQL order)"
  );
});

Ende.test("Stage 27 — re_test compiles to ~ operator", () => {
  const sql = compileEdgeQL(`SELECT re_test('^[a-z]+$', 'hello')`);
  assertStringIncludes(sql, "~");
});

// ---------------------------------------------------------------------------
// Datetime functions
// ---------------------------------------------------------------------------

Ende.test("Stage 27 — datetime_of_transaction compiles to TRANSACTION_TIMESTAMP", () => {
  const sql = compileEdgeQL(`SELECT datetime_of_transaction()`);
  assertStringIncludes(sql, "TRANSACTION_TIMESTAMP");
});

// Gel's datetime_current() is the wall-clock time, not the transaction start.
Ende.test("datetime_current compiles to CLOCK_TIMESTAMP, not NOW", () => {
  const sql = compileEdgeQL(`SELECT datetime_current()`);
  assertStringIncludes(sql, "CLOCK_TIMESTAMP()");
  assertEquals(sql.includes("NOW()"), false);
});

Ende.test("Stage 27 — datetime_get compiles to date_part with the unit as a quoted literal", () => {
  const sql = compileEdgeQL(`SELECT datetime_get(datetime_current(), 'year')`);
  assertStringIncludes(sql, "date_part('year', CLOCK_TIMESTAMP())");
});

Ende.test("datetime_get: epochseconds is PostgreSQL's epoch", () => {
  const sql = compileEdgeQL(`SELECT datetime_get(datetime_current(), 'epochseconds')`);
  assertStringIncludes(sql, "date_part('epoch', CLOCK_TIMESTAMP())");
});

// The unit used to be spliced into `EXTRACT(<unit> FROM …)` unquoted, so any
// text in the string literal became SQL.
Ende.test("datetime_get: a unit that is not one of Gel's is InvalidValueError and never reaches the SQL", () => {
  const error = assertThrows(
    () => compileEdgeQL(`SELECT datetime_get(datetime_current(), 'year FROM NOW()) + (SELECT 1')`),
    InvalidValueError
  );
  assertEquals(error.message, "invalid unit for std::datetime_get: 'year FROM NOW()) + (SELECT 1'");
  assertThrows(() => compileEdgeQL(`SELECT datetime_get(datetime_current(), 'epoch')`), InvalidValueError);
  assertThrows(() => compileEdgeQL(`SELECT datetime_get(datetime_current(), 'timezone')`), InvalidValueError);
});

Ende.test("datetime_get: a unit that is not a literal is checked when the query runs", () => {
  const sql = compileEdgeQL(`SELECT datetime_get(datetime_current(), <str>$unit)`);
  assertStringIncludes(sql, "disc_date_part('std::datetime_get', CAST($1 AS text), CLOCK_TIMESTAMP(), ARRAY[");
  assertStringIncludes(sql, "'epochseconds'");
});

Ende.test("duration_get: units by duration type, as in Gel", () => {
  assertStringIncludes(compileEdgeQL(`SELECT duration_get(<duration>'1 hour', 'totalseconds')`), "date_part('epoch', ");
  assertStringIncludes(compileEdgeQL(`SELECT duration_get(<duration>'1 hour', 'minutes')`), "date_part('minutes', ");
  assertThrows(() => compileEdgeQL(`SELECT duration_get(<duration>'1 hour', 'day')`), InvalidValueError, "invalid unit for std::duration_get: 'day'");
  assertStringIncludes(compileEdgeQL(`SELECT duration_get(<cal::relative_duration>'1 day', 'day')`), "date_part('day', ");
  assertStringIncludes(compileEdgeQL(`SELECT duration_get(<cal::date_duration>'1 day', 'month')`), "date_part('month', ");
  assertThrows(() => compileEdgeQL(`SELECT duration_get(<cal::date_duration>'1 day', 'hour')`), InvalidValueError);
  assertThrows(() => compileEdgeQL(`SELECT duration_get(<duration>'1 hour', 'x\\')--')`), InvalidValueError, "invalid unit for std::duration_get: 'x'')--'");
});

Ende.test("cal::time_get and cal::date_get: Gel's units only", () => {
  assertStringIncludes(compileEdgeQL(`SELECT cal::time_get(<cal::local_time>'10:00', 'midnightseconds')`), "date_part('epoch', ");
  assertStringIncludes(compileEdgeQL(`SELECT cal::date_get(<cal::local_date>'2024-01-01', 'isodow')`), "date_part('isodow', ");
  assertThrows(() => compileEdgeQL(`SELECT cal::time_get(<cal::local_time>'10:00', 'year')`), InvalidValueError, "invalid unit for std::time_get: 'year'");
  assertThrows(() => compileEdgeQL(`SELECT cal::date_get(<cal::local_date>'2024-01-01', 'hour')`), InvalidValueError, "invalid unit for std::date_get: 'hour'");
});

Ende.test("Stage 27 — datetime_truncate compiles to DATE_TRUNC", () => {
  const sql = compileEdgeQL(
    `SELECT datetime_truncate(datetime_current(), 'month')`
  );
  assertStringIncludes(sql, "DATE_TRUNC");
});

Ende.test("Stage 27 — to_datetime compiles to CAST with timestamp with time zone", () => {
  const sql = compileEdgeQL(`SELECT to_datetime('2024-01-01')`);
  assertStringIncludes(sql, "CAST");
  assertStringIncludes(sql, "timestamp with time zone");
});

Ende.test("Stage 27 — to_duration compiles to CAST with interval", () => {
  const sql = compileEdgeQL(`SELECT to_duration('PT1H')`);
  assertStringIncludes(sql, "CAST");
  assertStringIncludes(sql, "interval");
});

// ---------------------------------------------------------------------------
// Calendar conversion functions
// ---------------------------------------------------------------------------

Ende.test("Stage 27 — cal::to_local_date compiles to CAST with date", () => {
  const sql = compileEdgeQL(`SELECT cal::to_local_date('2024-01-01')`);
  assertStringIncludes(sql, "CAST");
  assertStringIncludes(sql, "date");
});

Ende.test("Stage 27 — cal::to_local_time compiles to CAST with time without time zone", () => {
  const sql = compileEdgeQL(`SELECT cal::to_local_time('12:00:00')`);
  assertStringIncludes(sql, "CAST");
  assertStringIncludes(sql, "time without time zone");
});

Ende.test("Stage 27 — cal::to_local_datetime compiles to CAST with timestamp without time zone", () => {
  const sql = compileEdgeQL(
    `SELECT cal::to_local_datetime('2024-01-01T12:00:00')`
  );
  assertStringIncludes(sql, "CAST");
  assertStringIncludes(sql, "timestamp without time zone");
});

// ---------------------------------------------------------------------------
// JSON functions
// ---------------------------------------------------------------------------

Ende.test("Stage 27 — to_json parses its JSON text (a cast to jsonb)", () => {
  const sql = compileEdgeQL(`SELECT to_json('hello')`);
  assertStringIncludes(sql, "CAST('hello' AS jsonb)");
});

Ende.test("Stage 27 — json_typeof compiles to JSONB_TYPEOF", () => {
  const sql = compileEdgeQL(`SELECT json_typeof(to_json(42))`);
  assertStringIncludes(sql, "JSONB_TYPEOF");
});

Ende.test("Stage 27 — json_array_unpack compiles to JSONB_ARRAY_ELEMENTS", () => {
  const sql = compileEdgeQL(`SELECT json_array_unpack(to_json('[1,2,3]'))`);
  assertStringIncludes(sql, "JSONB_ARRAY_ELEMENTS");
});

Ende.test("Stage 27 — json_object_unpack compiles to JSONB_EACH", () => {
  const sql = compileEdgeQL(`SELECT json_object_unpack(to_json('{"a":1}'))`);
  assertStringIncludes(sql, "JSONB_EACH");
});

Ende.test("Stage 27 — json_get compiles to jsonb_extract_path", () => {
  const sql = compileEdgeQL(`SELECT json_get(to_json('{"a":1}'), 'a')`);
  assertStringIncludes(sql, "jsonb_extract_path(");
});

// ---------------------------------------------------------------------------
// Array functions
// ---------------------------------------------------------------------------

Ende.test("Stage 27 — array_unpack compiles to UNNEST", () => {
  const sql = compileEdgeQL(`SELECT array_unpack([1, 2, 3])`);
  assertStringIncludes(sql, "UNNEST");
});

Ende.test("Stage 27 — array_join compiles to ARRAY_TO_STRING", () => {
  const sql = compileEdgeQL(`SELECT array_join(['a', 'b', 'c'], ',')`);
  assertStringIncludes(sql, "ARRAY_TO_STRING");
});

Ende.test("Stage 27 — array_get compiles with 1-indexed adjustment (+ 1)", () => {
  const sql = compileEdgeQL(`SELECT array_get([1, 2, 3], 0)`);
  assertStringIncludes(sql, "+ 1");
});

// ---------------------------------------------------------------------------
// Type converter functions
// ---------------------------------------------------------------------------

Ende.test("Stage 27 — to_int16 compiles to CAST with smallint", () => {
  const sql = compileEdgeQL(`SELECT to_int16('42')`);
  assertStringIncludes(sql, "CAST");
  assertStringIncludes(sql, "smallint");
});

Ende.test("Stage 27 — to_int32 compiles to CAST with integer", () => {
  const sql = compileEdgeQL(`SELECT to_int32('42')`);
  assertStringIncludes(sql, "CAST");
  assertStringIncludes(sql, "integer");
});

Ende.test("Stage 27 — to_float32 compiles to CAST with real", () => {
  const sql = compileEdgeQL(`SELECT to_float32('3.14')`);
  assertStringIncludes(sql, "CAST");
  assertStringIncludes(sql, "real");
});

Ende.test("Stage 27 — to_bigint compiles to CAST with numeric", () => {
  const sql = compileEdgeQL(`SELECT to_bigint('999')`);
  assertStringIncludes(sql, "CAST");
  assertStringIncludes(sql, "numeric");
});

Ende.test("Stage 27 — to_decimal compiles to CAST with numeric", () => {
  const sql = compileEdgeQL(`SELECT to_decimal('1.5')`);
  assertStringIncludes(sql, "CAST");
  assertStringIncludes(sql, "numeric");
});

Ende.test("Stage 27 — to_bool compiles to CAST with boolean", () => {
  const sql = compileEdgeQL(`SELECT to_bool('true')`);
  assertStringIncludes(sql, "CAST");
  assertStringIncludes(sql, "boolean");
});

Ende.test("Stage 27 — to_uuid compiles to CAST with uuid", () => {
  const sql = compileEdgeQL(
    `SELECT to_uuid('a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11')`
  );
  assertStringIncludes(sql, "CAST");
  assertStringIncludes(sql, "uuid");
});

// ---------------------------------------------------------------------------
// UUID functions
// ---------------------------------------------------------------------------

Ende.test("Stage 27 — uuid_generate_v4 compiles to GEN_RANDOM_UUID", () => {
  const sql = compileEdgeQL(`SELECT uuid_generate_v4()`);
  assertStringIncludes(sql, "GEN_RANDOM_UUID");
});

// ---------------------------------------------------------------------------
// Set/Generic functions — registration checks
// ---------------------------------------------------------------------------

Ende.test("Stage 27 — set functions are registered: any, all, enumerate, distinct, exists", () => {
  const fns = getBuiltinFunctions();

  const anyFn = fns.get("any");
  assertExists(anyFn, "any should be registered");
  assertEquals(anyFn.sqlName, "BOOL_OR");

  const allFn = fns.get("all");
  assertExists(allFn, "all should be registered");
  assertEquals(allFn.sqlName, "BOOL_AND");

  const enumerateFn = fns.get("enumerate");
  assertExists(enumerateFn, "enumerate should be registered");
  assertEquals(enumerateFn.returnType, "tuple");

  const distinctFn = fns.get("distinct");
  assertExists(distinctFn, "distinct should be registered");
  assertEquals(distinctFn.returnType, "any");

  const existsFn = fns.get("exists");
  assertExists(existsFn, "exists should be registered");
  assertEquals(existsFn.returnType, "bool");
});

// ---------------------------------------------------------------------------
// Set/Generic functions — compilation
// ---------------------------------------------------------------------------

Ende.test("Stage 27 — exists compiles via parser unary operator path", () => {
  // The EdgeQL parser treats `exists` as a unary keyword operator, not a
  // regular function call. So `exists(1)` is parsed as UnaryOp("EXISTS", 1)
  // rather than FunctionCall("exists", [1]). A scalar operand is at most one
  // value, so the unary path tests it with IS NOT NULL (SQL's EXISTS takes a
  // subquery only).
  const sql = compileEdgeQL(`SELECT exists(1)`);
  assertStringIncludes(sql, "1 IS NOT NULL");
});

Ende.test("Stage 27 — sequence_next compiles to NEXTVAL", () => {
  const sql = compileEdgeQL(`SELECT sequence_next('my_seq')`);
  assertStringIncludes(sql, "NEXTVAL");
});

Ende.test("Stage 27 — sequence_reset compiles to SETVAL", () => {
  const sql = compileEdgeQL(`SELECT sequence_reset('my_seq', 1)`);
  assertStringIncludes(sql, "SETVAL");
});

/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * Tests for the built-in functions registry
 */

import { assertEquals, assertExists } from "@ende/assert";
import { getBuiltinFunctions } from "./builtin-functions.ts";

Ende.test("getBuiltinFunctions returns a Map with at least 32 entries", () => {
  const fns = getBuiltinFunctions();
  assertEquals(fns instanceof Map, true);
  assertEquals(
    fns.size >= 32,
    true,
    `Expected at least 32 functions, got ${fns.size}`
  );
});

Ende.test("every entry has a valid FunctionDef shape", () => {
  const fns = getBuiltinFunctions();

  for (const [key, def] of fns) {
    assertEquals(typeof def.name, "string", `${key}: name should be a string`);
    assertEquals(def.name, key, `${key}: name should match the map key`);
    assertEquals(
      Array.isArray(def.args),
      true,
      `${key}: args should be an array`
    );
    assertEquals(
      typeof def.returnType,
      "string",
      `${key}: returnType should be a string`
    );

    for (const arg of def.args) {
      assertEquals(
        typeof arg.name,
        "string",
        `${key}: arg name should be a string`
      );
      assertEquals(
        typeof arg.type,
        "string",
        `${key}: arg type should be a string`
      );
      assertEquals(
        typeof arg.required,
        "boolean",
        `${key}: arg required should be a boolean`
      );
    }
  }
});

Ende.test("count maps to SQL COUNT with return type int64", () => {
  const fns = getBuiltinFunctions();
  const count = fns.get("count");
  assertExists(count);
  assertEquals(count.sqlName, "COUNT");
  assertEquals(count.returnType, "int64");
  assertEquals(count.args.length, 1);
});

Ende.test("len maps to SQL LENGTH with return type int64", () => {
  const fns = getBuiltinFunctions();
  const len = fns.get("len");
  assertExists(len);
  assertEquals(len.sqlName, "LENGTH");
  assertEquals(len.returnType, "int64");
});

Ende.test("datetime_current maps to SQL CLOCK_TIMESTAMP with return type datetime", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("datetime_current");
  assertExists(fn);
  assertEquals(fn.sqlName, "CLOCK_TIMESTAMP");
  assertEquals(fn.returnType, "datetime");
  assertEquals(fn.args.length, 0);
});

Ende.test("datetime_of_statement maps to SQL STATEMENT_TIMESTAMP with return type datetime", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("datetime_of_statement");
  assertExists(fn);
  assertEquals(fn.sqlName, "STATEMENT_TIMESTAMP");
  assertEquals(fn.returnType, "datetime");
  assertEquals(fn.args.length, 0);
});

Ende.test("str_lower maps to SQL LOWER with return type str", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("str_lower");
  assertExists(fn);
  assertEquals(fn.sqlName, "LOWER");
  assertEquals(fn.returnType, "str");
});

Ende.test("str_upper maps to SQL UPPER with return type str", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("str_upper");
  assertExists(fn);
  assertEquals(fn.sqlName, "UPPER");
  assertEquals(fn.returnType, "str");
});

Ende.test("min maps to SQL MIN with return type int64", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("min");
  assertExists(fn);
  assertEquals(fn.sqlName, "MIN");
  assertEquals(fn.returnType, "int64");
});

Ende.test("max maps to SQL MAX with return type int64", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("max");
  assertExists(fn);
  assertEquals(fn.sqlName, "MAX");
  assertEquals(fn.returnType, "int64");
});

Ende.test("sum maps to SQL SUM with return type int64", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("sum");
  assertExists(fn);
  assertEquals(fn.sqlName, "SUM");
  assertEquals(fn.returnType, "int64");
});

Ende.test("array_agg maps to SQL ARRAY_AGG with return type array", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("array_agg");
  assertExists(fn);
  assertEquals(fn.sqlName, "ARRAY_AGG");
  assertEquals(fn.returnType, "array");
});

Ende.test("assert_exists is a pass-through with no sqlName", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("assert_exists");
  assertExists(fn);
  assertEquals(fn.sqlName, undefined);
  assertEquals(fn.returnType, "any");
  assertEquals(fn.args.length, 1);
});

Ende.test("assert_single is a pass-through with no sqlName", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("assert_single");
  assertExists(fn);
  assertEquals(fn.sqlName, undefined);
  assertEquals(fn.returnType, "any");
  assertEquals(fn.args.length, 1);
});

// Aggregate functions - new
Ende.test("avg maps to SQL AVG with return type float64", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("avg");
  assertExists(fn);
  assertEquals(fn.sqlName, "AVG");
  assertEquals(fn.returnType, "float64");
  assertEquals(fn.args.length, 1);
});

Ende.test("stddev maps to SQL STDDEV with return type float64", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("stddev");
  assertExists(fn);
  assertEquals(fn.sqlName, "STDDEV");
  assertEquals(fn.returnType, "float64");
});

Ende.test("stddev_pop maps to SQL STDDEV_POP with return type float64", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("stddev_pop");
  assertExists(fn);
  assertEquals(fn.sqlName, "STDDEV_POP");
  assertEquals(fn.returnType, "float64");
});

Ende.test("stddev_samp maps to SQL STDDEV_SAMP with return type float64", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("stddev_samp");
  assertExists(fn);
  assertEquals(fn.sqlName, "STDDEV_SAMP");
  assertEquals(fn.returnType, "float64");
});

// Math functions
Ende.test("math_abs maps to SQL ABS with return type anyreal", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("math_abs");
  assertExists(fn);
  assertEquals(fn.sqlName, "ABS");
  assertEquals(fn.returnType, "anyreal");
  assertEquals(fn.args.length, 1);
});

Ende.test("math_ceil maps to SQL CEIL with return type float64", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("math_ceil");
  assertExists(fn);
  assertEquals(fn.sqlName, "CEIL");
  assertEquals(fn.returnType, "float64");
});

Ende.test("math_floor maps to SQL FLOOR with return type float64", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("math_floor");
  assertExists(fn);
  assertEquals(fn.sqlName, "FLOOR");
  assertEquals(fn.returnType, "float64");
});

Ende.test("round maps to SQL ROUND with return type float64", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("round");
  assertExists(fn);
  assertEquals(fn.sqlName, "ROUND");
  assertEquals(fn.returnType, "float64");
});

// String functions - new
Ende.test("str_trim maps to SQL TRIM with return type str", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("str_trim");
  assertExists(fn);
  assertEquals(fn.sqlName, "TRIM");
  assertEquals(fn.returnType, "str");
  assertEquals(fn.args.length, 1);
});

Ende.test("str_ltrim maps to SQL LTRIM with return type str", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("str_ltrim");
  assertExists(fn);
  assertEquals(fn.sqlName, "LTRIM");
  assertEquals(fn.returnType, "str");
});

Ende.test("str_rtrim maps to SQL RTRIM with return type str", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("str_rtrim");
  assertExists(fn);
  assertEquals(fn.sqlName, "RTRIM");
  assertEquals(fn.returnType, "str");
});

Ende.test("str_repeat maps to SQL REPEAT with return type str", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("str_repeat");
  assertExists(fn);
  assertEquals(fn.sqlName, "REPEAT");
  assertEquals(fn.returnType, "str");
  assertEquals(fn.args.length, 2);
});

Ende.test("str_replace maps to SQL REPLACE with return type str", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("str_replace");
  assertExists(fn);
  assertEquals(fn.sqlName, "REPLACE");
  assertEquals(fn.returnType, "str");
  assertEquals(fn.args.length, 3);
});

// String search functions
Ende.test("contains has 2 args and returns bool with no sqlName", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("contains");
  assertExists(fn);
  assertEquals(fn.sqlName, undefined);
  assertEquals(fn.returnType, "bool");
  assertEquals(fn.args.length, 2);
});

Ende.test("find has 2 args and returns int64 with no sqlName", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("find");
  assertExists(fn);
  assertEquals(fn.sqlName, undefined);
  assertEquals(fn.returnType, "int64");
  assertEquals(fn.args.length, 2);
});

Ende.test("str_pad_start maps to SQL LPAD with return type str", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("str_pad_start");
  assertExists(fn);
  assertEquals(fn.sqlName, "LPAD");
  assertEquals(fn.returnType, "str");
  assertEquals(fn.args.length, 3);
});

Ende.test("str_pad_end maps to SQL RPAD with return type str", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("str_pad_end");
  assertExists(fn);
  assertEquals(fn.sqlName, "RPAD");
  assertEquals(fn.returnType, "str");
  assertEquals(fn.args.length, 3);
});

// Type casting functions
Ende.test("to_str has a value and an optional format and returns str with no sqlName", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("to_str");
  assertExists(fn);
  assertEquals(fn.sqlName, undefined);
  assertEquals(fn.returnType, "str");
  assertEquals(fn.args.map(arg => [arg.name, arg.required]), [["val", true], ["fmt", false]]);
});

Ende.test("to_int64 has a value and an optional format and returns int64 with no sqlName", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("to_int64");
  assertExists(fn);
  assertEquals(fn.sqlName, undefined);
  assertEquals(fn.returnType, "int64");
  assertEquals(fn.args.map(arg => [arg.name, arg.required]), [["val", true], ["fmt", false]]);
});

Ende.test("to_float64 has a value and an optional format and returns float64 with no sqlName", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("to_float64");
  assertExists(fn);
  assertEquals(fn.sqlName, undefined);
  assertEquals(fn.returnType, "float64");
  assertEquals(fn.args.map(arg => [arg.name, arg.required]), [["val", true], ["fmt", false]]);
});

// Window functions
Ende.test("row_number maps to SQL ROW_NUMBER with return type int64", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("row_number");
  assertExists(fn);
  assertEquals(fn.sqlName, "ROW_NUMBER");
  assertEquals(fn.returnType, "int64");
  assertEquals(fn.args.length, 0);
});

Ende.test("rank maps to SQL RANK with return type int64", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("rank");
  assertExists(fn);
  assertEquals(fn.sqlName, "RANK");
  assertEquals(fn.returnType, "int64");
  assertEquals(fn.args.length, 0);
});

Ende.test("dense_rank maps to SQL DENSE_RANK with return type int64", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("dense_rank");
  assertExists(fn);
  assertEquals(fn.sqlName, "DENSE_RANK");
  assertEquals(fn.returnType, "int64");
  assertEquals(fn.args.length, 0);
});

Ende.test("ntile maps to SQL NTILE with return type int64", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("ntile");
  assertExists(fn);
  assertEquals(fn.sqlName, "NTILE");
  assertEquals(fn.returnType, "int64");
  assertEquals(fn.args.length, 1);
});

Ende.test("lag maps to SQL LAG with return type any", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("lag");
  assertExists(fn);
  assertEquals(fn.sqlName, "LAG");
  assertEquals(fn.returnType, "any");
  assertEquals(fn.args.length, 3);
});

Ende.test("lead maps to SQL LEAD with return type any", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("lead");
  assertExists(fn);
  assertEquals(fn.sqlName, "LEAD");
  assertEquals(fn.returnType, "any");
  assertEquals(fn.args.length, 3);
});

Ende.test("first_value maps to SQL FIRST_VALUE with return type any", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("first_value");
  assertExists(fn);
  assertEquals(fn.sqlName, "FIRST_VALUE");
  assertEquals(fn.returnType, "any");
  assertEquals(fn.args.length, 1);
});

Ende.test("last_value maps to SQL LAST_VALUE with return type any", () => {
  const fns = getBuiltinFunctions();
  const fn = fns.get("last_value");
  assertExists(fn);
  assertEquals(fn.sqlName, "LAST_VALUE");
  assertEquals(fn.returnType, "any");
  assertEquals(fn.args.length, 1);
});

Ende.test("each call returns a fresh Map instance", () => {
  const fns1 = getBuiltinFunctions();
  const fns2 = getBuiltinFunctions();
  assertEquals(fns1 !== fns2, true, "should return distinct Map instances");
  assertEquals(
    fns1.size,
    fns2.size,
    "both should have the same number of entries"
  );
});

// Window function classification tests

Ende.test("window-only functions have windowOnly: true", () => {
  const fns = getBuiltinFunctions();
  const windowOnlyNames = [
    "row_number",
    "rank",
    "dense_rank",
    "ntile",
    "lag",
    "lead",
    "first_value",
    "last_value"
  ];

  for (const name of windowOnlyNames) {
    const fn = fns.get(name);
    assertExists(fn, `${name} should exist in built-in functions`);
    assertEquals(
      fn.windowOnly,
      true,
      `${name} should have windowOnly === true`
    );
  }
});

Ende.test("aggregate functions have windowCompatible: true", () => {
  const fns = getBuiltinFunctions();
  const windowCompatibleNames = [
    "count",
    "min",
    "max",
    "sum",
    "avg",
    "stddev",
    "stddev_pop",
    "stddev_samp",
    "array_agg"
  ];

  for (const name of windowCompatibleNames) {
    const fn = fns.get(name);
    assertExists(fn, `${name} should exist in built-in functions`);
    assertEquals(
      fn.windowCompatible,
      true,
      `${name} should have windowCompatible === true`
    );
  }
});

Ende.test("scalar functions have neither windowOnly nor windowCompatible", () => {
  const fns = getBuiltinFunctions();
  const scalarNames = [
    "len",
    "str_lower",
    "str_upper",
    "math_abs",
    "math_ceil",
    "math_floor",
    "round",
    "str_trim"
  ];

  for (const name of scalarNames) {
    const fn = fns.get(name);
    assertExists(fn, `${name} should exist in built-in functions`);
    assertEquals(
      fn.windowOnly,
      undefined,
      `${name} should not have windowOnly set`
    );
    assertEquals(
      fn.windowCompatible,
      undefined,
      `${name} should not have windowCompatible set`
    );
  }
});

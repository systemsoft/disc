/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * Tests for the visual query builder's EdgeQL synthesizer (#3b).
 *
 * Lives in `tests/` rather than next to the source file in `ui/` so it
 * runs under the project's `deno test` slice. The pure synth module
 * has no DOM/Svelte deps so it imports straight into Deno without a
 * Vite pipeline.
 */

import { assertEquals, assertThrows } from "@ende/assert";
import {
  coerceValue,
  synthesize,
  type QuerySpec
} from "../ui/src/lib/query-builder-synth.ts";

function spec(overrides: Partial<QuerySpec>): QuerySpec {
  return {
    type: "User",
    shape: { fields: [], links: {} },
    filters: [],
    ...overrides
  };
}

Ende.test("synthesize emits bare select with no shape when no fields are picked", () => {
  const out = synthesize(spec({}));
  assertEquals(out.query, "select User");
  assertEquals(out.variables, {});
});

Ende.test("synthesize compiles flat scalar fields", () => {
  const out = synthesize(
    spec({ shape: { fields: ["name", "email"], links: {} } })
  );
  assertEquals(out.query, "select User { name, email }");
});

Ende.test("synthesize compiles one-level link expansion", () => {
  const out = synthesize(
    spec({
      type: "User",
      shape: {
        fields: ["name"],
        links: { posts: { fields: ["title", "body"] } }
      }
    })
  );
  assertEquals(out.query, "select User { name, posts: { title, body } }");
});

Ende.test("single filter parameterizes the value with the chosen cast", () => {
  const out = synthesize(
    spec({
      shape: { fields: ["email"], links: {} },
      filters: [{ field: "email", op: "=", value: "a@b.c", cast: "str" }]
    })
  );
  assertEquals(out.query, "select User { email } filter .email = <str>$p0");
  assertEquals(out.variables, { p0: "a@b.c" });
});

Ende.test("multiple filters AND with parens", () => {
  const out = synthesize(
    spec({
      type: "Post",
      shape: { fields: ["id"], links: {} },
      filters: [
        { field: "score", op: ">", value: "10", cast: "int64" },
        { field: "title", op: "=", value: "hello", cast: "str" }
      ]
    })
  );
  assertEquals(
    out.query,
    "select Post { id } filter (.score > <int64>$p0) and (.title = <str>$p1)"
  );
  assertEquals(out.variables, { p0: 10, p1: "hello" });
});

Ende.test("order asc default; desc explicit", () => {
  const asc = synthesize(
    spec({
      shape: { fields: ["id"], links: {} },
      order: { field: "name", direction: "asc" }
    })
  );
  assertEquals(asc.query, "select User { id } order by .name");

  const desc = synthesize(
    spec({
      shape: { fields: ["id"], links: {} },
      order: { field: "name", direction: "desc" }
    })
  );
  assertEquals(desc.query, "select User { id } order by .name desc");
});

Ende.test("limit and offset emit literal integers in fixed order", () => {
  const out = synthesize(
    spec({
      shape: { fields: ["id"], links: {} },
      filters: [{ field: "active", op: "=", value: "true", cast: "bool" }],
      order: { field: "name", direction: "asc" },
      limit: 10,
      offset: 5
    })
  );
  assertEquals(
    out.query,
    "select User { id } filter .active = <bool>$p0 order by .name limit 10 offset 5"
  );
  assertEquals(out.variables, { p0: true });
});

Ende.test("limit and offset reject non-integers / negatives", () => {
  assertThrows(
    () => synthesize(spec({ limit: 1.5 })),
    Error,
    "non-negative integer"
  );
  assertThrows(
    () => synthesize(spec({ offset: -1 })),
    Error,
    "non-negative integer"
  );
});

Ende.test("identifier safety — type, field, link, and order names are all checked", () => {
  assertThrows(() => synthesize(spec({ type: "User; drop" })), Error);
  assertThrows(
    () =>
      synthesize(
        spec({ shape: { fields: ["name; drop"], links: {} } })
      ),
    Error
  );
  assertThrows(
    () =>
      synthesize(
        spec({
          shape: { fields: [], links: { "p; drop": { fields: ["title"] } } }
        })
      ),
    Error
  );
  assertThrows(
    () =>
      synthesize(
        spec({
          shape: { fields: ["id"], links: {} },
          filters: [{ field: "id; drop", op: "=", value: "x", cast: "str" }]
        })
      ),
    Error
  );
  assertThrows(
    () =>
      synthesize(
        spec({
          shape: { fields: ["id"], links: {} },
          order: { field: "name; drop", direction: "asc" }
        })
      ),
    Error
  );
});

Ende.test("coerceValue: str / uuid / datetime pass through unchanged", () => {
  assertEquals(coerceValue("hello", "str", "x"), "hello");
  assertEquals(
    coerceValue("d3a8b2e6-...", "uuid", "x"),
    "d3a8b2e6-..."
  );
  assertEquals(
    coerceValue("2026-01-15T00:00:00Z", "datetime", "x"),
    "2026-01-15T00:00:00Z"
  );
});

Ende.test("coerceValue: bool accepts true/false/1/0 (case-insensitive)", () => {
  assertEquals(coerceValue("true", "bool", "x"), true);
  assertEquals(coerceValue("TRUE", "bool", "x"), true);
  assertEquals(coerceValue("1", "bool", "x"), true);
  assertEquals(coerceValue("false", "bool", "x"), false);
  assertEquals(coerceValue("0", "bool", "x"), false);
  assertThrows(() => coerceValue("yes", "bool", "x"), Error, "boolean");
});

Ende.test("coerceValue: int casts reject non-integers and trailing chars", () => {
  assertEquals(coerceValue("42", "int64", "x"), 42);
  assertThrows(() => coerceValue("3.14", "int64", "x"), Error, "int64");
  assertThrows(() => coerceValue("42abc", "int64", "x"), Error, "int64");
  assertThrows(() => coerceValue("", "int32", "x"), Error, "int32");
});

Ende.test("coerceValue: float casts accept decimals and integers", () => {
  assertEquals(coerceValue("3.14", "float64", "x"), 3.14);
  assertEquals(coerceValue("42", "float64", "x"), 42);
  assertThrows(() => coerceValue("nope", "float32", "x"), Error, "float32");
});

Ende.test("coerceValue error message names the field for UI surfacing", () => {
  assertThrows(
    () => coerceValue("nope", "int64", "score"),
    Error,
    "score: expected int64"
  );
});

Ende.test("coerceValue: int64 past 2^53 keeps every digit as an exact JSON number", () => {
  const value = coerceValue("9007199254740993", "int64", "x");
  assertEquals(JSON.stringify({ p0: value }), `{"p0":9007199254740993}`);
});

Ende.test("coerceValue: bigint takes any integer and sends it as an exact JSON number", () => {
  assertEquals(coerceValue("42", "bigint", "x"), 42);
  assertEquals(JSON.stringify({ p0: coerceValue("-12345678901234567890", "bigint", "x") }), `{"p0":-12345678901234567890}`);
  assertThrows(() => coerceValue("1.5", "bigint", "x"), Error, "x: expected bigint");
  assertThrows(() => coerceValue("12n", "bigint", "x"), Error, "bigint");
});

Ende.test("coerceValue: decimal takes any number and sends its digits as an exact JSON number", () => {
  assertEquals(coerceValue("0.5", "decimal", "x"), 0.5);
  assertEquals(
    JSON.stringify({ p0: coerceValue(" 0.1000000000000000055511151231257827 ", "decimal", "x") }),
    `{"p0":0.1000000000000000055511151231257827}`
  );
  assertThrows(() => coerceValue("nope", "decimal", "x"), Error, "x: expected decimal");
  assertThrows(() => coerceValue("1.", "decimal", "x"), Error, "decimal");
});

Ende.test("bigint and decimal filters cast their parameter", () => {
  const out = synthesize(
    spec({
      filters: [
        { field: "big", op: "=", value: "12345678901234567890", cast: "bigint" },
        { field: "price", op: ">", value: "1.50", cast: "decimal" }
      ]
    })
  );
  assertEquals(out.query, "select User filter (.big = <bigint>$p0) and (.price > <decimal>$p1)");
  assertEquals(JSON.stringify(out.variables), `{"p0":12345678901234567890,"p1":1.50}`);
});

/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * Casts from a json operand (D8).
 *
 * `CAST(jsonb AS text)` keeps the JSON quotes, and jsonb → bytea / text[] are
 * not valid PostgreSQL. A cast whose operand is json extracts the value as
 * text first (`#>> '{}'`, which also turns JSON null into NULL) and then casts
 * that; an array is rebuilt element by element, in order.
 *
 * The compiler has no expression type inference, so "the operand is json" is
 * read from the operand's syntax — see `isJsonExpression`. Each recognized form
 * has a test below.
 */

import { assert, assertEquals, assertStringIncludes } from "@ende/assert";
import { EdgeQLParser } from "../edgeql/parser.ts";
import { SchemaManager } from "../migration/schema-manager.ts";
import { SQLCodeGenerator } from "./codegen.ts";
import { buildParameterTypeMap, EdgeQLCompiler } from "./compiler.ts";

const SDL = `
module default {
  scalar type Level extending enum<low, high>;

  type Event {
    required name: str;
    meta: json;
    tags: array<str>;
  }
}
`;

async function compileStatement(edgeql: string) {
  const manager = new SchemaManager({ dryRun: true });
  await manager.initialize();
  const parsed = manager.parseSDL(SDL);
  if (!parsed.ok) {
    throw new Error(`Failed to parse SDL: ${parsed.error.message}`);
  }

  const compiler = new EdgeQLCompiler(manager.modulesToSchema(parsed.value), { enableAccessControl: false });
  const result = compiler.compile(new EdgeQLParser(edgeql).parse());
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

async function compile(edgeql: string): Promise<string> {
  return new SQLCodeGenerator().generate(await compileStatement(edgeql)).replace(/\s+/g, " ").trim();
}

const J = "CAST($1 AS jsonb)";

Ende.test("json cast: <str> of a subscript extracts the text, without JSON quotes", async () => {
  assertEquals(await compile("select <str>(<json>$j)['k']"), `SELECT (disc_json_index(${J}, 'k')) #>> '{}'`);
});

Ende.test("json cast: <str> of a json cast itself", async () => {
  assertEquals(await compile("select <str><json>$j"), `SELECT ${J} #>> '{}'`);
});

Ende.test("json cast: numeric, bool and uuid cast the extracted text", async () => {
  assertEquals(await compile("select <int64>(<json>$j)['n']"), `SELECT CAST((disc_json_index(${J}, 'n')) #>> '{}' AS bigint)`);
  assertEquals(await compile("select <float64>(<json>$j)['n']"), `SELECT CAST((disc_json_index(${J}, 'n')) #>> '{}' AS double precision)`);
  assertEquals(await compile("select <bool>(<json>$j)['b']"), `SELECT CAST((disc_json_index(${J}, 'b')) #>> '{}' AS boolean)`);
  assertEquals(await compile("select <uuid>(<json>$j)['id']"), `SELECT CAST((disc_json_index(${J}, 'id')) #>> '{}' AS uuid)`);
});

Ende.test("json cast: an enum casts the extracted text", async () => {
  const sql = await compile("select <Level>(<json>$j)['level']");

  assertStringIncludes(sql, `CAST((disc_json_index(${J}, 'level')) #>> '{}' AS`);
  assert(/AS "?disc_enum_level"?\)/i.test(sql), sql);
});

Ende.test("json cast: <json> of json stays a plain cast", async () => {
  assertEquals(await compile("select <json>(<json>$j)['k']"), `SELECT CAST(disc_json_index(${J}, 'k') AS jsonb)`);
});

Ende.test("json cast: <array<str>> rebuilds the array in order; [] gives an empty array, JSON null gives NULL", async () => {
  const sql = await compile("select <array<str>>(<json>$j)['parents']");
  const operand = `disc_json_index(${J}, 'parents')`;

  assertEquals(
    sql,
    `SELECT CASE WHEN (${operand} IS NULL) OR (JSONB_TYPEOF(${operand}) = 'null') THEN NULL ELSE ` +
      `CAST(ARRAY(SELECT e.v FROM jsonb_array_elements_text(${operand}) WITH ORDINALITY AS e(v, ord) ORDER BY e.ord) AS text[]) END`
  );
});

Ende.test("json cast: <array<int64>> casts the rebuilt array", async () => {
  assertStringIncludes(await compile("select <array<int64>>(<json>$j)['sizes']"), "ORDER BY e.ord) AS bigint[]) END");
});

Ende.test("json cast: <array<json>> keeps the elements as json", async () => {
  const sql = await compile("select <array<json>>(<json>$j)['items']");

  assertStringIncludes(sql, "FROM jsonb_array_elements(disc_json_index(CAST($1 AS jsonb), 'items'))");
  assertStringIncludes(sql, "AS jsonb[]) END");
});

Ende.test("json cast: <bytes> from json is a compile error naming base64_decode", async () => {
  for (const query of ["select <bytes>(<json>$j)['content']", "select <array<bytes>>(<json>$j)['chunks']"]) {
    let message = "";
    try {
      await compile(query);
    } catch (error) {
      message = (error as Error).message;
    }

    assertStringIncludes(message, "std::base64_decode(<str>", query);
  }
});

Ende.test("json cast: the json parameter stays typed jsonb for the binding layer", async () => {
  for (const query of ["select <str>(<json>$j)['k']", "select <array<str>>(<json>$j)['parents']", "select <int64>(<json>$j)['n']"]) {
    assertEquals(buildParameterTypeMap(await compileStatement(query)).get(1), "jsonb", query);
  }
});

// ── Recognized operand forms ─────────────────────────────────────────────

Ende.test("json operand: a string-keyed subscript, whatever its base", async () => {
  assertStringIncludes(await compile("select Event { k := <str>.meta['k'] }"), "(disc_json_index(event_1.meta, 'k')) #>> '{}'");
});

Ende.test("json operand: an integer subscript on a json operand", async () => {
  assertStringIncludes(await compile("select <str>(<json>$j)['items'][0]"), `(disc_json_index(disc_json_index(${J}, 'items'), 0)) #>> '{}'`);
});

Ende.test("json operand: a call to a function that returns json", async () => {
  // `json_get` of a key that isn't there is empty: no row.
  assertEquals(
    await compile("select <str>json_get(<json>$j, 'k')"),
    `SELECT value_1.* FROM ( SELECT (jsonb_extract_path(${J}, CAST('k' AS text))) #>> '{}' ) AS value_1 WHERE value_1 IS NOT NULL`
  );
  assertStringIncludes(await compile("select <str>to_json('1')"), "#>> '{}'");
});

Ende.test("json operand: a with-bound name whose binding is json", async () => {
  assertEquals(await compile("with row := <json>$j select <str>row['k']"), `SELECT (disc_json_index(${J}, 'k')) #>> '{}'`);
  assertEquals(await compile("with row := <json>$j select <int64>row"), `SELECT CAST(${J} #>> '{}' AS bigint)`);
});

Ende.test("json operand: a json property", async () => {
  assertStringIncludes(await compile("select Event { m := <str>.meta }"), "'m', event_1.meta #>> '{}'");
});

Ende.test("json operand: anything else keeps the plain cast", async () => {
  assertEquals(await compile("select <str>$s"), "SELECT CAST($1 AS text)");
  assertStringIncludes(await compile("select Event { n := <str>.name }"), "CAST(event_1.name AS text)");
  assertStringIncludes(await compile("select Event { t := <array<str>>.tags }"), "CAST(event_1.tags AS text[])");
  assertEquals(await compile("select <int64>(<str>$s)"), "SELECT CAST(CAST($1 AS text) AS bigint)");
});

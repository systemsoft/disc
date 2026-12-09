/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * Tests that the binary protocol output type descriptor emits the TRUE
 * per-field cardinality derived from the schema, rather than hard-coding
 * every shape element to ONE (0x41).
 *
 * Mapping under test (matches `protocol/typedesc.ts` buildResultDescriptors):
 *   required + single → ONE          (0x41)
 *   optional + single → AT_MOST_ONE  (0x6f)
 *   required + multi  → AT_LEAST_ONE (0x4d)
 *   optional + multi  → MANY         (0x6d)
 */

import { assertEquals } from "@ende/assert";
import { EdgeQLParser } from "../edgeql/parser.ts";
import {
  buildOutputDescriptor,
  inferOutputShape
} from "./binary-server.ts";
import { BufferReader } from "./buffer.ts";
import { Cardinality } from "./enums.ts";

// Minimal structural schema covering all four cardinality cases.
const schema = {
  types: new Map([
    ["Thing", {
      properties: new Map([
        ["title", {
          edgeqlType: "str",
          type: "str",
          required: true,
          multi: false
        }],
        ["nickname", {
          edgeqlType: "str",
          type: "str",
          required: false,
          multi: false
        }],
        ["visits", { edgeqlType: "Count", multi: false, required: false, type: "bigint" }],
        ["mood", { edgeqlType: "Mood", multi: false, required: false, type: "text" }]
      ]),
      links: new Map([
        ["tags", { required: true, multi: true }],
        ["notes", { required: false, multi: true }],
        ["best", { multi: false, required: false, target: "Post" }],
        ["posts", { multi: true, required: false, target: "Post" }]
      ])
    }],
    ["Post", {
      links: new Map([["author", { multi: false, required: false, target: "Thing" }]]),
      properties: new Map([["title", { edgeqlType: "str", multi: false, required: true, type: "text" }]])
    }],
    ["Mood", { kind: "enum", links: new Map(), properties: new Map() }],
    ["other::Widget", {
      properties: new Map([
        ["size", {
          edgeqlType: "int32",
          type: "integer",
          required: true,
          multi: false
        }]
      ]),
      links: new Map()
    }]
  ]),
  scalars: new Map([["Count", "int64"]])
};

/** Split a packed typedesc block into its length-prefixed descriptors. */
function splitDescriptors(block: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  const view = new DataView(block.buffer, block.byteOffset);
  let off = 0;
  while (off < block.length) {
    const len = view.getUint32(off, false);
    off += 4;
    out.push(block.slice(off, off + len));
    off += len;
  }
  return out;
}

/**
 * Decode the root CTYPE_SHAPE descriptor (tag 0x01, the last one — a
 * link's nested shape comes before it) and return a map of field name →
 * cardinality byte.
 */
function shapeCardinalities(block: Uint8Array): Map<string, number> {
  const shapeDesc = splitDescriptors(block).at(-1);
  if (!shapeDesc || shapeDesc[0] !== 0x01) {
    throw new Error("no CTYPE_SHAPE descriptor in output block");
  }
  const r = new BufferReader(shapeDesc);
  r.readUInt8(); // tag = 1
  r.readUUID(); // tid
  r.readUInt8(); // ephemeral_free_shape
  r.readUInt16(); // object type pos
  const els = r.readUInt16();
  const out = new Map<string, number>();
  for (let i = 0; i < els; i++) {
    r.readUInt32(); // flags
    const cardinality = r.readUInt8();
    const name = r.readString();
    r.readUInt16(); // pos
    r.readUInt16(); // source_type_pos
    out.set(name, cardinality);
  }
  return out;
}

Ende.test("output descriptor emits true per-field cardinality", () => {
  const parser = new EdgeQLParser(
    "select Thing { title, nickname, tags, notes }"
  );
  const query = parser.parse();
  const shape = inferOutputShape(query, schema);
  const desc = buildOutputDescriptor(shape);
  const cards = shapeCardinalities(desc.data);

  assertEquals(cards.get("title"), Cardinality.ONE); // required scalar
  assertEquals(cards.get("nickname"), Cardinality.AT_MOST_ONE); // optional scalar
  assertEquals(cards.get("tags"), Cardinality.AT_LEAST_ONE); // required multi link
  assertEquals(cards.get("notes"), Cardinality.MANY); // optional multi link

  // Guard against regression to the old hard-coded all-ONE behavior.
  const distinct = new Set(cards.values());
  assertEquals(distinct.size > 1, true);
});

/*** Scalar type and result cardinality inferred for `query`. ***/
function inferScalarSet(
  query: string
): { cardinality?: number; isScalar?: boolean; type: string; } {
  const shape = inferOutputShape(new EdgeQLParser(query).parse(), schema);
  return {
    cardinality: shape.cardinality,
    isScalar: shape.isScalar,
    type: shape.fields[0].edgeqlType
  };
}

Ende.test("set literal output shape: element type and Gel union cardinality", () => {
  const cases: [string, string, number][] = [
    ["select {1, 2, 3}", "int64", Cardinality.AT_LEAST_ONE],
    ["select {1, 2.5}", "float64", Cardinality.AT_LEAST_ONE],
    ["select {<int32>$a, 1}", "int64", Cardinality.AT_LEAST_ONE],
    ["select {<str>$a, <str>$b}", "str", Cardinality.AT_LEAST_ONE],
    ["select {<optional str>$a, <optional str>$b}", "str", Cardinality.MANY],
    ["select {<optional str>$a}", "str", Cardinality.AT_MOST_ONE],
    ["select {7}", "int64", Cardinality.ONE],
    ["select {{1, 2}, 3}", "int64", Cardinality.AT_LEAST_ONE],
    ["select {(select 1), 2}", "int64", Cardinality.AT_LEAST_ONE],
    ["with xs := {1, 2} select xs", "int64", Cardinality.AT_LEAST_ONE]
  ];
  for (const [query, type, cardinality] of cases) {
    assertEquals(
      inferScalarSet(query),
      { cardinality, isScalar: true, type },
      query
    );
  }
  const empty = inferScalarSet("select {}");
  assertEquals([empty.cardinality, empty.isScalar], [
    Cardinality.AT_MOST_ONE,
    true
  ]);
});

Ende.test("set literal of object queries is described like the object query", () => {
  const shape = inferOutputShape(
    new EdgeQLParser(
      "select {(select Thing { title }), (select Thing { title })}"
    )
      .parse(),
    schema
  );
  assertEquals(shape.typeName, "Thing");
  assertEquals(shape.isScalar, undefined);
  assertEquals(shape.cardinality, Cardinality.MANY);
  assertEquals(shape.fields.map(f => [f.name, f.edgeqlType]), [[
    "title",
    "str"
  ]]);
});

/*** Type name, field names and field types described for `query`. ***/
function inferObject(
  query: string
): { cardinality?: number; fields: string[][]; isScalar?: boolean; typeName: string; } {
  const shape = inferOutputShape(new EdgeQLParser(query).parse(), schema);
  return {
    cardinality: shape.cardinality,
    fields: shape.fields.map(f => [f.name, f.edgeqlType]),
    isScalar: shape.isScalar,
    typeName: shape.typeName
  };
}

Ende.test("with block is described like its body, with aliases resolved", () => {
  const cases: [string, string, string[][]][] = [
    [
      "with t := (select Thing filter .title = <str>$t) select t { title, nickname }",
      "Thing",
      [["title", "str"], ["nickname", "str"]]
    ],
    ["with t := <str>$t select Thing { title } filter .title = t", "Thing", [["title", "str"]]],
    ["with module default select Thing { title }", "Thing", [["title", "str"]]],
    ["with module other select Widget { size }", "other::Widget", [["size", "int32"]]],
    ["with t := Thing select t { nickname }", "Thing", [["nickname", "str"]]],
    ["with t := (select Thing { title }) select t", "Thing", [["title", "str"]]],
    ["with t := (select Thing { title }) select t { nickname }", "Thing", [["nickname", "str"]]],
    [
      "with t := <str>$t, u := (select Thing filter .title = t) select u { title }",
      "Thing",
      [["title", "str"]]
    ],
    ["select (select Thing { nickname })", "Thing", [["nickname", "str"]]]
  ];
  for (const [query, typeName, fields] of cases) {
    // A select of objects without an exclusive filter is many.
    assertEquals(
      inferObject(query),
      { cardinality: Cardinality.MANY, fields, isScalar: undefined, typeName },
      query
    );
  }
  // The alias's filter keeps one at most, re-selected or not.
  for (const query of ["with t := (select Thing filter .id = <uuid>$id) select t { title }", "select (select Thing filter .id = <uuid>$id) { title }"]) {
    assertEquals(inferObject(query).cardinality, Cardinality.AT_MOST_ONE, query);
  }
});

Ende.test("scalar select reports its own type and result cardinality", () => {
  const cases: [string, string, number][] = [
    ["select 42", "int64", Cardinality.ONE],
    ["select <str>$x", "str", Cardinality.ONE],
    ["select <optional str>$x", "str", Cardinality.AT_MOST_ONE],
    ["select 1 + 2", "int64", Cardinality.ONE],
    ["select -1", "int64", Cardinality.ONE],
    ["select 1 + 2.5", "float64", Cardinality.ONE],
    ["select 7 / 2", "float64", Cardinality.ONE],
    ["select 2 > 1", "bool", Cardinality.ONE],
    ["select <optional str>$a = 'b'", "bool", Cardinality.AT_MOST_ONE],
    ["select <optional str>$a ?= 'b'", "bool", Cardinality.ONE],
    ["select <str>$a ++ 'b'", "str", Cardinality.ONE],
    ["select <optional int64>$a + 1", "int64", Cardinality.AT_MOST_ONE],
    ["select 42 filter false", "int64", Cardinality.AT_MOST_ONE],
    ["select (select 1)", "int64", Cardinality.ONE],
    ["with x := 1 select x + 1", "int64", Cardinality.ONE],
    ["with a := 1, b := a + 1 select b", "int64", Cardinality.ONE],
    ["with x := <optional str>$x select x", "str", Cardinality.AT_MOST_ONE],
    ["with xs := {1, 2} select {xs, 3}", "int64", Cardinality.AT_LEAST_ONE],
    ["with a := 1 select (with a := a + 1.5 select a)", "float64", Cardinality.ONE],
    ["select <int64>-7", "int64", Cardinality.ONE],
    ["select 10n", "bigint", Cardinality.ONE],
    ["select -10n", "bigint", Cardinality.ONE],
    ["select 1.5n", "decimal", Cardinality.ONE],
    ["select -1.5n", "decimal", Cardinality.ONE],
    // Ints widen to bigint; `/` and `^` of bigints, and anything with a
    // decimal, are decimal. A float does not mix with either.
    ["select 10n + 1", "bigint", Cardinality.ONE],
    ["select 10n // 4n", "bigint", Cardinality.ONE],
    ["select 10n / 4n", "decimal", Cardinality.ONE],
    ["select 2n ^ 3n", "decimal", Cardinality.ONE],
    ["select 2 ^ 3", "float64", Cardinality.ONE],
    ["select 1.5n * 2n", "decimal", Cardinality.ONE],
    ["select 1.5n + 1", "decimal", Cardinality.ONE]
  ];
  for (const [query, type, cardinality] of cases) {
    assertEquals(
      inferScalarSet(query),
      { cardinality, isScalar: true, type },
      query
    );
  }
});

Ende.test("std function calls are described by Gel's return type and cardinality", () => {
  const cases: [string, string, number][] = [
    ["select count(Thing)", "int64", Cardinality.ONE],
    ["select count(Thing.posts)", "int64", Cardinality.ONE],
    ["select std::count({1, 2})", "int64", Cardinality.ONE],
    ["select sum({1, 2})", "int64", Cardinality.ONE],
    ["select sum({<int32>$a, <int32>$b})", "int64", Cardinality.ONE],
    ["select sum({1.5, 2.5})", "float64", Cardinality.ONE],
    ["select sum({1n, 2n})", "bigint", Cardinality.ONE],
    ["select min(Thing.title)", "str", Cardinality.AT_MOST_ONE],
    ["select max({1, 2})", "int64", Cardinality.AT_MOST_ONE],
    ["select all({true, false})", "bool", Cardinality.ONE],
    ["select math::mean({1, 2})", "float64", Cardinality.ONE],
    ["select math::mean({1.5n, 2n})", "decimal", Cardinality.ONE],
    ["select len('abc')", "int64", Cardinality.ONE],
    ["select len(<optional str>$x)", "int64", Cardinality.AT_MOST_ONE],
    ["select str_upper('abc')", "str", Cardinality.ONE],
    ["select str_upper(Thing.title)", "str", Cardinality.MANY],
    ["select to_str(42)", "str", Cardinality.ONE],
    ["select contains('abc', 'b')", "bool", Cardinality.ONE],
    ["select find('abc', 'b')", "int64", Cardinality.ONE],
    ["select round(2)", "float64", Cardinality.ONE],
    ["select round(2.5)", "float64", Cardinality.ONE],
    ["select round(2.5n)", "decimal", Cardinality.ONE],
    ["select math::abs(-2)", "int64", Cardinality.ONE],
    ["select math::floor(2.5n)", "decimal", Cardinality.ONE],
    ["select datetime_current()", "datetime", Cardinality.ONE],
    ["select uuid_generate_v4()", "uuid", Cardinality.ONE],
    ["select assert_exists(<optional str>$x)", "str", Cardinality.ONE],
    ["select assert_single(Thing.title)", "str", Cardinality.AT_MOST_ONE]
  ];
  for (const [query, type, cardinality] of cases) {
    assertEquals(inferScalarSet(query), { cardinality, isScalar: true, type }, query);
  }
  // An unknown function is not mis-described as a scalar.
  assertEquals(inferObject("select no_such_function(1)").isScalar, undefined);
});

Ende.test("union, coalesce, if-else, distinct and exists are described by their operands", () => {
  const cases: [string, string, number][] = [
    ["select {1} union {2}", "int64", Cardinality.AT_LEAST_ONE],
    ["select 1 union 2.5", "float64", Cardinality.AT_LEAST_ONE],
    ["select 1 union select 2", "int64", Cardinality.AT_LEAST_ONE],
    ["select <optional str>$x union <optional str>$y", "str", Cardinality.MANY],
    ["select 1 ?? 2", "int64", Cardinality.ONE],
    ["select <optional str>$x ?? 'd'", "str", Cardinality.ONE],
    ["select <optional str>$x ?? <optional str>$y", "str", Cardinality.AT_MOST_ONE],
    ["select Thing.title ?? 'none'", "str", Cardinality.AT_LEAST_ONE],
    ["select 1 if true else 2.5", "float64", Cardinality.ONE],
    ["select 'a' if <optional bool>$c else 'b'", "str", Cardinality.AT_MOST_ONE],
    ["select {1, 2} if true else 3", "int64", Cardinality.AT_LEAST_ONE],
    ["select distinct {1, 1}", "int64", Cardinality.AT_LEAST_ONE],
    ["select count(distinct {1, 1})", "int64", Cardinality.ONE],
    ["select exists Thing", "bool", Cardinality.ONE],
    ["select not exists Thing.posts", "bool", Cardinality.ONE]
  ];
  for (const [query, type, cardinality] of cases) {
    assertEquals(inferScalarSet(query), { cardinality, isScalar: true, type }, query);
  }
  assertEquals(inferObject("select (select Thing { title }) union (select Thing { title })"), {
    cardinality: Cardinality.MANY,
    fields: [["title", "str"]],
    isScalar: undefined,
    typeName: "Thing"
  });
});

Ende.test("path selects and for queries are described by what they reach", () => {
  const scalars: [string, string, number][] = [
    ["select Thing.title", "str", Cardinality.MANY],
    ["select Thing.posts.title", "str", Cardinality.MANY],
    ["select Thing.best.title", "str", Cardinality.MANY],
    ["select Post.author.nickname", "str", Cardinality.MANY],
    ["select Thing.<author[is Post].title", "str", Cardinality.MANY],
    ["select Thing.visits", "int64", Cardinality.MANY],
    ["select Mood.Happy", "str", Cardinality.ONE],
    ["for x in {1, 2} union x + 1", "int64", Cardinality.AT_LEAST_ONE],
    ["for x in {1, 2} union (select x)", "int64", Cardinality.AT_LEAST_ONE],
    ["for x in {<optional str>$a} union x ++ '!'", "str", Cardinality.AT_MOST_ONE],
    ["for t in Thing union t.title", "str", Cardinality.MANY],
    ["for t in Thing union (select t.posts.title)", "str", Cardinality.MANY]
  ];
  for (const [query, type, cardinality] of scalars) {
    assertEquals(inferScalarSet(query), { cardinality, isScalar: true, type }, query);
  }

  const objects: [string, string, string[][]][] = [
    ["select Thing.posts { title }", "Post", [["title", "str"]]],
    ["select Thing.best { title }", "Post", [["title", "str"]]],
    ["select Thing.<author[is Post] { title }", "Post", [["title", "str"]]],
    ["select Post.author { nickname }", "Thing", [["nickname", "str"]]],
    ["for t in Thing union (select t { title })", "Thing", [["title", "str"]]],
    ["for t in Thing union (select t.posts { title })", "Post", [["title", "str"]]]
  ];
  for (const [query, typeName, fields] of objects) {
    assertEquals(inferObject(query), { cardinality: Cardinality.MANY, fields, isScalar: undefined, typeName }, query);
  }
});

Ende.test("user-scalar and enum properties are described by the built-in type they extend", () => {
  assertEquals(inferObject("select Thing { visits, mood }").fields, [["visits", "int64"], ["mood", "str"]]);
  assertEquals(inferScalarSet("select <Count>7"), { cardinality: Cardinality.ONE, isScalar: true, type: "int64" });
});

Ende.test("mixed numeric set literals take Gel's common type", () => {
  const cases: [string, string][] = [
    ["select {1, 2n}", "bigint"],
    ["select {2n, 1}", "bigint"],
    ["select {<int32>$a, 2n}", "bigint"],
    ["select {1, 2.5n}", "decimal"],
    ["select {2n, 2.5n}", "decimal"]
  ];
  for (const [query, type] of cases) {
    assertEquals(inferScalarSet(query), { cardinality: Cardinality.AT_LEAST_ONE, isScalar: true, type }, query);
  }
});

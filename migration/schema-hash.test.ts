/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/*** A schema's hash tells schemas apart, and `disc codegen`, `disc migrate` and a running server
     compute the same one. Every schema with as many modules used to get the same hash, so a client
     generated from another schema was never told. ***/

import { assertEquals, assertNotEquals } from "@ende/assert";
import { normalizeModules, type Module } from "../schema/converter.ts";
import { MigrationEngine } from "./engine.ts";
import { SchemaManager } from "./schema-manager.ts";

const engine = new MigrationEngine({
  autoApprove: false,
  backupBeforeMigration: false,
  databaseUrl: "",
  dryRun: true,
  migrationsDir: "",
  rollbackOnError: false,
  schemaFile: ""
});

function parse(sdl: string): Module[] {
  const result = new SchemaManager({}).parseSDL(sdl);
  if (!result.ok)
    throw result.error;
  return result.value;
}

const hash = (sdl: string) => engine.hashSchemaForBaseline(parse(sdl));
const NOTE = "module default { type Tag { required name: str; } type Note { required body: str; tag: Tag; } }";

Ende.test("schema hash: a changed schema has another hash", () => {
  const changes = [
    NOTE.replace("body: str", "text: str"),
    NOTE.replace("body: str", "body: int64"),
    NOTE.replace("required body", "body"),
    NOTE.replace("tag: Tag;", "tag: Tag; access policy p allow all using (.body = 'x');"),
    NOTE.replace("tag: Tag;", "multi tag: Tag;")
  ];
  assertEquals(new Set([NOTE, ...changes].map(hash)).size, changes.length + 1);
});

Ende.test("schema hash: comments and layout don't change it", () => {
  assertEquals(hash(NOTE.replace("type Note {", "# a comment\n  type Note {\n\n")), hash(NOTE));
});

Ende.test("schema hash: as parsed (codegen), normalized (migrate) and read back from jsonb (server) agree", () => {
  const modules = parse(NOTE);
  /*** jsonb orders an object's keys its own way ***/
  const reordered = JSON.parse(JSON.stringify(normalizeModules(modules)), (_key, value) =>
    value && typeof value === "object" && !Array.isArray(value) ?
      Object.fromEntries(Object.entries(value).reverse()) :
      value) as Module[];

  assertNotEquals(JSON.stringify(reordered), JSON.stringify(normalizeModules(modules)));
  assertEquals(engine.hashSchemaForBaseline(normalizeModules(modules)), engine.hashSchemaForBaseline(modules));
  assertEquals(engine.hashSchemaForBaseline(reordered), engine.hashSchemaForBaseline(modules));
});

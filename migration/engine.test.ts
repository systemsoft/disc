/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * Tests for Migration Engine
 */

import { assertEquals, assertStringIncludes } from "@ende/assert";
import { Module, SDLConverter } from "../schema/converter.ts";
import { SDLParser } from "../schema/parser.ts";
import { DDLGenerator } from "./ddl.ts";
import { SchemaDiffer } from "./differ.ts";
import { MigrationEngine } from "./engine.ts";
import * as Types from "./types.ts";

// Helper functions for creating test schemas
function createTestSchema(): Module[] {
  return [
    {
      name: "default",
      items: [
        {
          kind: "TypeDeclaration",
          name: { kind: "Identifier", value: "User" },
          members: [
            {
              kind: "PropertyDeclaration",
              name: { kind: "Identifier", value: "name" },
              type: {
                kind: "TypeRef",
                name: { kind: "QualifiedName", parts: ["str"] }
              },
              required: true,
              multi: false
            },
            {
              kind: "PropertyDeclaration",
              name: { kind: "Identifier", value: "email" },
              type: {
                kind: "TypeRef",
                name: { kind: "QualifiedName", parts: ["str"] }
              },
              required: true,
              multi: false,
              constraints: [
                {
                  kind: "Constraint",
                  name: { kind: "Identifier", value: "exclusive" },
                  on: { kind: "PathExpression", path: [".email"] }
                }
              ]
            }
          ]
        }
      ]
    }
  ];
}

function createExtendedTestSchema(): Module[] {
  return [
    {
      name: "default",
      items: [
        {
          kind: "TypeDeclaration",
          name: { kind: "Identifier", value: "User" },
          members: [
            {
              kind: "PropertyDeclaration",
              name: { kind: "Identifier", value: "name" },
              type: {
                kind: "TypeRef",
                name: { kind: "QualifiedName", parts: ["str"] }
              },
              required: true,
              multi: false
            },
            {
              kind: "PropertyDeclaration",
              name: { kind: "Identifier", value: "email" },
              type: {
                kind: "TypeRef",
                name: { kind: "QualifiedName", parts: ["str"] }
              },
              required: true,
              multi: false,
              constraints: [
                {
                  kind: "Constraint",
                  name: { kind: "Identifier", value: "exclusive" },
                  on: { kind: "PathExpression", path: [".email"] }
                }
              ]
            },
            {
              kind: "PropertyDeclaration",
              name: { kind: "Identifier", value: "active" },
              type: {
                kind: "TypeRef",
                name: { kind: "QualifiedName", parts: ["bool"] }
              },
              required: false,
              multi: false,
              default: { kind: "Literal", type: "boolean", value: true }
            }
          ]
        },
        {
          kind: "TypeDeclaration",
          name: { kind: "Identifier", value: "Post" },
          members: [
            {
              kind: "PropertyDeclaration",
              name: { kind: "Identifier", value: "title" },
              type: {
                kind: "TypeRef",
                name: { kind: "QualifiedName", parts: ["str"] }
              },
              required: true,
              multi: false
            },
            {
              kind: "LinkDeclaration",
              name: { kind: "Identifier", value: "author" },
              target: {
                kind: "TypeRef",
                name: { kind: "QualifiedName", parts: ["User"] }
              },
              required: true,
              multi: false
            }
          ]
        }
      ]
    }
  ];
}

const config: Types.MigrationConfig = {
  migrationsDir: "./migrations",
  schemaFile: "./schema.disc",
  databaseUrl: "postgresql://localhost:5432/test",
  dryRun: true,
  autoApprove: false,
  backupBeforeMigration: true,
  rollbackOnError: true
};

Ende.test("Schema Differ - Add Type", () => {
  const differ = new SchemaDiffer();
  const oldSchema: Module[] = [];
  const newSchema = createTestSchema();

  const operations = differ.diff(oldSchema, newSchema);

  assertEquals(operations.length, 1);
  assertEquals(operations[0].kind, "CreateType");

  const createOp = operations[0] as Types.CreateTypeOperation;
  assertEquals(createOp.typeName, "User");
  assertEquals(createOp.properties.length, 2);
  assertEquals(createOp.properties[0].name, "name");
  assertEquals(createOp.properties[1].name, "email");
});

Ende.test("Schema Differ - Remove Type", () => {
  const differ = new SchemaDiffer();
  const oldSchema = createTestSchema();
  const newSchema: Module[] = [];

  const operations = differ.diff(oldSchema, newSchema);

  assertEquals(operations.length, 1);
  assertEquals(operations[0].kind, "DropType");

  const dropOp = operations[0] as Types.DropTypeOperation;
  assertEquals(dropOp.typeName, "User");
});

Ende.test("Schema Differ - Add Property", () => {
  const differ = new SchemaDiffer();
  const oldSchema = createTestSchema();
  const newSchema = createExtendedTestSchema();

  const operations = differ.diff(oldSchema, newSchema);

  // Should find: alter User (add active property) and create Post type
  assertEquals(operations.length, 2);

  const alterOp = operations.find(op => op.kind === "AlterType") as Types.AlterTypeOperation;
  assertEquals(alterOp.typeName, "User");
  assertEquals(alterOp.operations.length, 1);
  assertEquals(alterOp.operations[0].kind, "AddProperty");

  const addPropOp = alterOp.operations[0] as Types.AddPropertyOperation;
  assertEquals(addPropOp.property.name, "active");
  assertEquals(addPropOp.property.type, "bool");
  assertEquals(addPropOp.property.required, false);
});

Ende.test("DDL Generator - Create Type", () => {
  const generator = new DDLGenerator();
  const operation: Types.CreateTypeOperation = {
    kind: "CreateType",
    typeName: "User",
    properties: [
      {
        name: "name",
        type: "str",
        required: true,
        multi: false,
        constraints: [],
        annotations: {}
      },
      {
        name: "email",
        type: "str",
        required: true,
        multi: false,
        constraints: ["exclusive"],
        annotations: {}
      }
    ],
    links: []
  };

  const statements = generator.generateDDL([operation]);

  assertEquals(statements.length > 0, true);
  const createTableSQL = statements[0];

  assertStringIncludes(createTableSQL, `CREATE TABLE "user"`);
  assertStringIncludes(createTableSQL, "id UUID PRIMARY KEY");
  assertStringIncludes(createTableSQL, "name TEXT NOT NULL");
  assertStringIncludes(createTableSQL, "email TEXT NOT NULL");
});

Ende.test("DDL Generator - camelCase property → snake_case column", () => {
  // Regression: PostgreSQL lowercases unquoted identifiers, so emitting
  // `"createdAt"` (quoted) breaks unquoted lookups from the EdgeQL compiler.
  // CLAUDE.md requires snake_case for all SQL identifiers.
  const generator = new DDLGenerator();
  const operation: Types.CreateTypeOperation = {
    kind: "CreateType",
    typeName: "Item",
    properties: [
      {
        name: "createdAt",
        type: "datetime",
        required: false,
        multi: false,
        constraints: [],
        annotations: {}
      },
      {
        name: "lastModifiedBy",
        type: "str",
        required: false,
        multi: false,
        constraints: [],
        annotations: {}
      },
      {
        name: "already_snake",
        type: "str",
        required: false,
        multi: false,
        constraints: [],
        annotations: {}
      }
    ],
    links: []
  };

  const statements = generator.generateDDL([operation]);
  const createTableSQL = statements[0];

  assertStringIncludes(createTableSQL, "created_at");
  assertStringIncludes(createTableSQL, "last_modified_by");
  assertStringIncludes(createTableSQL, "already_snake");
  // Negative assertions: the camelCase forms must NOT survive into DDL.
  assertEquals(
    createTableSQL.includes(`"createdAt"`),
    false,
    "createdAt should be converted to snake_case, not quoted as-is"
  );
  assertEquals(
    createTableSQL.includes(`"lastModifiedBy"`),
    false,
    "lastModifiedBy should be converted to snake_case, not quoted as-is"
  );
});

Ende.test("DDL Generator - Add Property", () => {
  const generator = new DDLGenerator();
  const operation: Types.AlterTypeOperation = {
    kind: "AlterType",
    typeName: "User",
    operations: [
      {
        kind: "AddProperty",
        property: {
          name: "active",
          type: "bool",
          required: false,
          multi: false,
          default: true,
          constraints: [],
          annotations: {}
        }
      } as Types.AddPropertyOperation
    ]
  };

  const statements = generator.generateDDL([operation]);

  assertEquals(statements.length, 1);
  assertStringIncludes(statements[0], `ALTER TABLE "user"`);
  assertStringIncludes(statements[0], "ADD COLUMN active");
  assertStringIncludes(statements[0], "BOOLEAN NULL");
  assertStringIncludes(statements[0], "DEFAULT TRUE");
});

Ende.test("DDL Generator - Create Link", () => {
  const generator = new DDLGenerator();
  const operation: Types.CreateTypeOperation = {
    kind: "CreateType",
    typeName: "Post",
    properties: [
      {
        name: "title",
        type: "str",
        required: true,
        multi: false,
        constraints: [],
        annotations: {}
      }
    ],
    links: [
      {
        name: "author",
        target: "User",
        required: true,
        multi: false,
        annotations: {}
      },
      {
        name: "tags",
        target: "Tag",
        required: false,
        multi: true,
        annotations: {}
      }
    ]
  };

  const statements = generator.generateDDL([operation]);

  // Should create main table + junction table for multi link
  assertEquals(statements.length >= 2, true);

  const mainTable = statements[0];
  assertStringIncludes(mainTable, "CREATE TABLE post");
  assertStringIncludes(mainTable, "author_id UUID");

  // Check for junction table creation
  const junctionTable = statements.find(stmt => stmt.includes("post_tags"));
  assertEquals(junctionTable !== undefined, true);
});

Ende.test("Migration Engine - Plan Initial Migration", () => {
  const engine = new MigrationEngine(config);
  const schema = createTestSchema();

  const result = engine.planMigration(null, schema);

  assertEquals(result.ok, true);
  if (result.ok) {
    const plan = result.value;

    assertEquals(plan.migrations.length, 1);
    assertEquals(plan.migrations[0].operations.length, 1);
    assertEquals(plan.migrations[0].operations[0].kind, "CreateType");
    assertEquals(plan.operationsCount, 1);
  }
});

Ende.test("Migration Engine - a new type's index does not change the migration name", () => {
  const engine = new MigrationEngine(config);
  const schema = new SDLConverter().convertToModules(
    new SDLParser(`module default { type Item { required name: str; index on (.name); }; };`).parse()
  );

  const result = engine.planMigration(null, schema);

  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value.migrations[0].operations.map(op => op.kind), ["CreateType", "CreateIndex"]);
    assertEquals(result.value.migrations[0].name, "create_item");
  }
});

Ende.test("Migration Engine - Plan Schema Evolution", () => {
  const engine = new MigrationEngine(config);
  const oldSchema = createTestSchema();
  const newSchema = createExtendedTestSchema();

  const result = engine.planMigration(oldSchema, newSchema);

  assertEquals(result.ok, true);
  if (result.ok) {
    const plan = result.value;

    assertEquals(plan.migrations.length, 1);
    assertEquals(plan.operationsCount >= 1, true);

    // Should include alter User and create Post
    const operations = plan.migrations[0].operations;
    const hasAlterUser = operations.some(op =>
      op.kind === "AlterType" &&
      (op as Types.AlterTypeOperation).typeName === "User"
    );
    const hasCreatePost = operations.some(op =>
      op.kind === "CreateType" &&
      (op as Types.CreateTypeOperation).typeName === "Post"
    );

    assertEquals(hasAlterUser, true);
    assertEquals(hasCreatePost, true);
  }
});

Ende.test("Migration Engine - Generate DDL", () => {
  const engine = new MigrationEngine(config);
  const schema = createTestSchema();

  const planResult = engine.planMigration(null, schema);
  assertEquals(planResult.ok, true);

  if (planResult.ok) {
    const ddlResult = engine.generateDDL(planResult.value);
    assertEquals(ddlResult.ok, true);

    if (ddlResult.ok) {
      const statements = ddlResult.value;
      assertEquals(statements.length > 0, true);

      const hasCreateTable = statements.some(stmt => stmt.includes("CREATE TABLE"));
      assertEquals(hasCreateTable, true);
    }
  }
});

Ende.test("Migration Engine - Validate Migration", () => {
  const engine = new MigrationEngine(config);

  // Create a plan with potentially dangerous operations
  const plan: Types.MigrationPlan = {
    migrations: [{
      id: "test-migration",
      name: "test",
      description: "Test migration",
      createdAt: new Date(),
      schemaHash: "test",
      operations: [
        {
          kind: "DropType",
          typeName: "User"
        } as Types.DropTypeOperation
      ]
    }],
    targetSchemaHash: "test",
    operationsCount: 1
  };

  const result = engine.validateMigration(plan);

  // Should return an error due to potentially destructive operation
  assertEquals(result.ok, false);
  if (!result.ok) {
    assertStringIncludes(result.error.message, "data loss");
  }
});

Ende.test("Migration Engine - Execute Migration", async () => {
  const engine = new MigrationEngine({ ...config, dryRun: true });
  const schema = createTestSchema();

  const planResult = engine.planMigration(null, schema);
  assertEquals(planResult.ok, true);

  if (planResult.ok) {
    const executeResult = await engine.executeMigration(planResult.value);
    assertEquals(executeResult.ok, true);

    if (executeResult.ok) {
      const results = executeResult.value;
      assertEquals(results.length, 1);
      assertEquals(results[0].success, true);
      assertEquals(typeof results[0].durationMs, "number");
    }
  }
});

Ende.test("Migration Engine - Track Migration State", async () => {
  const engine = new MigrationEngine(config);
  const schema = createTestSchema();

  // Initially no migrations applied
  let state = engine.getMigrationState();
  assertEquals(state.appliedMigrations.length, 0);

  // Execute a migration
  const planResult = engine.planMigration(null, schema);
  assertEquals(planResult.ok, true);

  if (planResult.ok) {
    const executeResult = await engine.executeMigration(planResult.value);
    assertEquals(executeResult.ok, true);

    // Check that migration is now tracked
    state = engine.getMigrationState();
    assertEquals(state.appliedMigrations.length, 1);
    assertEquals(
      engine.isMigrationApplied(planResult.value.migrations[0].id),
      true
    );
  }
});

Ende.test("DDL Generator - Type Mapping", () => {
  const generator = new DDLGenerator();
  const operation: Types.CreateTypeOperation = {
    kind: "CreateType",
    typeName: "TestTypes",
    properties: [
      {
        name: "str_field",
        type: "str",
        required: true,
        multi: false,
        constraints: [],
        annotations: {}
      },
      {
        name: "int_field",
        type: "int32",
        required: true,
        multi: false,
        constraints: [],
        annotations: {}
      },
      {
        name: "float_field",
        type: "float64",
        required: true,
        multi: false,
        constraints: [],
        annotations: {}
      },
      {
        name: "bool_field",
        type: "bool",
        required: true,
        multi: false,
        constraints: [],
        annotations: {}
      },
      {
        name: "uuid_field",
        type: "uuid",
        required: true,
        multi: false,
        constraints: [],
        annotations: {}
      },
      {
        name: "datetime_field",
        type: "datetime",
        required: true,
        multi: false,
        constraints: [],
        annotations: {}
      }
    ],
    links: []
  };

  const statements = generator.generateDDL([operation]);
  const createTable = statements[0];

  assertStringIncludes(createTable, "str_field TEXT");
  assertStringIncludes(createTable, "int_field INTEGER");
  assertStringIncludes(createTable, "float_field DOUBLE PRECISION");
  assertStringIncludes(createTable, "bool_field BOOLEAN");
  assertStringIncludes(createTable, "uuid_field UUID");
  assertStringIncludes(createTable, "datetime_field TIMESTAMP WITH TIME ZONE");
});

Ende.test("DDL Generator - Identifier Escaping", () => {
  const generator = new DDLGenerator();
  const operation: Types.CreateTypeOperation = {
    kind: "CreateType",
    typeName: "TestEscaping",
    properties: [
      {
        name: "order",
        type: "str",
        required: true,
        multi: false,
        constraints: [],
        annotations: {}
      },
      {
        name: "select",
        type: "str",
        required: true,
        multi: false,
        constraints: [],
        annotations: {}
      }
    ],
    links: []
  };

  const statements = generator.generateDDL([operation]);
  const createTable = statements[0];

  // Reserved keywords should be quoted
  assertStringIncludes(createTable, "\"order\"");
  assertStringIncludes(createTable, "\"select\"");
});

// gh/geldata#7490: per-step progress hooks for the migration engine
// ------------------------------------------------------------------
// These tests use the same `dryRun: true` config so `executeStatements`
// short-circuits and we can run on a stub-free in-memory engine.

function makeTwoMigrationPlan(engine: MigrationEngine): Types.MigrationPlan {
  // Plan an initial migration, then synthesize a second migration in the
  // same plan so we can assert per-migration ordering.
  const planResult = engine.planMigration(null, createTestSchema());
  if (!planResult.ok) {
    throw new Error("planMigration failed in test setup");
  }
  const first = planResult.value.migrations[0];
  const second: Types.Migration = {
    id: "m20260101000000_second",
    name: "second_migration",
    description: "Second migration for progress test",
    createdAt: new Date(),
    schemaHash: "second-hash",
    operations: first.operations // reuse — DDL is dry-run
  };
  return {
    migrations: [first, second],
    targetSchemaHash: "second-hash",
    operationsCount: first.operations.length + second.operations.length
  };
}

Ende.test("Migration Engine - executeMigration emits progress events in order", async () => {
  const events: Types.MigrationProgressEvent[] = [];
  const engine = new MigrationEngine({
    ...config,
    dryRun: true,
    onProgress: e => events.push(e)
  });

  const plan = makeTwoMigrationPlan(engine);
  const result = await engine.executeMigration(plan);

  assertEquals(result.ok, true);

  const kinds = events.map(e => e.kind);
  // First event must be plan-started, last must be plan-completed
  assertEquals(kinds[0], "plan-started");
  assertEquals(kinds[kinds.length - 1], "plan-completed");

  // For two migrations with non-empty DDL we expect:
  //   plan-started,
  //   migration-started, ddl-executing, migration-completed,
  //   migration-started, ddl-executing, migration-completed,
  //   plan-completed
  assertEquals(
    kinds.filter(k => k === "migration-started").length,
    2
  );
  assertEquals(
    kinds.filter(k => k === "migration-completed").length,
    2
  );
  assertEquals(
    kinds.filter(k => k === "ddl-executing").length,
    2
  );

  // plan-started carries the right totals
  const planStarted = events[0] as Extract<
    Types.MigrationProgressEvent,
    { kind: "plan-started"; }
  >;
  assertEquals(planStarted.totalMigrations, 2);
  assertEquals(planStarted.totalOperations, plan.operationsCount);

  // First migration-started event has index 1 of total 2
  const firstStart = events.find(e => e.kind === "migration-started") as
    | Extract<Types.MigrationProgressEvent, { kind: "migration-started"; }>
    | undefined;
  assertEquals(firstStart?.index, 1);
  assertEquals(firstStart?.total, 2);
});

Ende.test("Migration Engine - listener throws are swallowed", async () => {
  const engine = new MigrationEngine({
    ...config,
    dryRun: true,
    onProgress: () => {
      throw new Error("listener boom");
    }
  });

  const planResult = engine.planMigration(null, createTestSchema());
  assertEquals(planResult.ok, true);
  if (!planResult.ok) {
    return;
  }

  // Migration must succeed despite the listener throwing on every call.
  const result = await engine.executeMigration(planResult.value);
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value.length, 1);
    assertEquals(result.value[0].success, true);
  }
});

Ende.test("Migration Engine - executeMigrationWithRollback emits failed event with rollbackAttempted", async () => {
  const events: Types.MigrationProgressEvent[] = [];
  const engine = new MigrationEngine({
    ...config,
    dryRun: true,
    rollbackOnError: true,
    onProgress: e => events.push(e)
  });

  // Build a plan whose forward DDL generation throws. The engine's
  // rollback path uses generateRollbackDDL (a separate method) so it
  // still produces SQL — that's enough for `rollbackAttempted: true`.
  const planResult = engine.planMigration(null, createTestSchema());
  assertEquals(planResult.ok, true);
  if (!planResult.ok) {
    return;
  }

  // ende-lint-ignore no-explicit-any
  const generator = (engine as any).ddlGenerator as DDLGenerator;
  generator.generateDDL = (_ops: Types.MigrationOperation[]) => {
    throw new Error("simulated DDL failure");
  };

  const result = await engine.executeMigrationWithRollback(planResult.value);
  assertEquals(result.ok, false);

  const failed = events.find(e => e.kind === "migration-failed") as
    | Extract<Types.MigrationProgressEvent, { kind: "migration-failed"; }>
    | undefined;
  assertEquals(failed !== undefined, true);
  // rollbackOnError is true and rollback SQL was generated → attempted.
  assertEquals(failed?.rollbackAttempted, true);

  // plan-failed must be the terminal event
  assertEquals(events[events.length - 1].kind, "plan-failed");
});

Ende.test("Migration Engine - colon-form and link-keyword links produce identical DDL", async () => {
  const { SDLParser } = await import("../schema/parser.ts");
  const { normalizeModules, SDLConverter } = await import("../schema/converter.ts");

  // Strip `-- Migration:` / `-- ID:` / `-- Created:` headers — they carry
  // ids and timestamps that differ between runs.
  const ddlFor = (sdl: string): string[] => {
    const converter = new SDLConverter();
    const modules = normalizeModules(
      converter.convertToModules(new SDLParser(sdl).parse())
    );
    const engine = new MigrationEngine(config);
    const plan = engine.planMigration(null, modules);
    assertEquals(plan.ok, true);
    if (!plan.ok)
      throw plan.error;

    const ddl = engine.generateDDL(plan.value);
    assertEquals(ddl.ok, true);
    if (!ddl.ok)
      throw ddl.error;

    return ddl.value.filter(line => !line.startsWith("--"));
  };

  const colonDdl = ddlFor(`
    type User { required email: str; }
    type Post { required title: str; required author: User; }
  `);
  const keywordDdl = ddlFor(`
    type User { required email: str; }
    type Post { required title: str; required link author -> User; }
  `);

  assertEquals(colonDdl, keywordDdl);

  // Both lay down the snake_case FK column with a REFERENCES constraint —
  // not a bare text column named after the link.
  const joined = colonDdl.join("\n");
  assertStringIncludes(joined, "author_id");
  assertStringIncludes(joined, "REFERENCES");
  assertEquals(/\bauthor\b(?!_id)[^\n]*TEXT/i.test(joined), false);
});

// classifyDrift: how a client's generated-against schema (old) compares to
// the server's current schema. The diff runs old→current, so a field the old
// client still references but current dropped surfaces as a Drop* op → breaking.
// ------------------------------------------------------------------------

/** A `str` property declaration with the given name/required flag. */
function strProp(name: string, required: boolean) {
  return {
    kind: "PropertyDeclaration",
    name: { kind: "Identifier", value: name },
    type: { kind: "TypeRef", name: { kind: "QualifiedName", parts: ["str"] } },
    required,
    multi: false
  };
}

/** Build a single-module schema with one `User` type from the given members. */
function userSchema(
  members: ReturnType<typeof strProp>[],
  extraTypes: unknown[] = []
): Module[] {
  return [
    {
      name: "default",
      items: [
        {
          kind: "TypeDeclaration",
          name: { kind: "Identifier", value: "User" },
          members
        },
        ...extraTypes
      ]
    }
  ] as Module[];
}

Ende.test("classifyDrift - identical schemas → none", () => {
  const engine = new MigrationEngine(config);
  const schema = userSchema([strProp("name", true), strProp("email", true)]);
  // Two independently built but identical schemas — zero diff ops.
  const current = userSchema([strProp("name", true), strProp("email", true)]);

  assertEquals(engine.classifyDrift(schema, current), "none");
});

Ende.test("classifyDrift - added optional property + new type → compatible", () => {
  const engine = new MigrationEngine(config);
  const old = userSchema([strProp("name", true), strProp("email", true)]);
  // current adds an optional `bio` prop AND a brand-new Post type. Both are
  // additive — old clients keep working.
  const current = userSchema(
    [strProp("name", true), strProp("email", true), strProp("bio", false)],
    [
      {
        kind: "TypeDeclaration",
        name: { kind: "Identifier", value: "Post" },
        members: [strProp("title", true)]
      }
    ]
  );

  assertEquals(engine.classifyDrift(old, current), "compatible");
});

Ende.test("classifyDrift - removed property → breaking", () => {
  const engine = new MigrationEngine(config);
  // old has `email`; current dropped it. Direction matters: an old client
  // still selecting `email` would break, so old→current must be breaking.
  const old = userSchema([strProp("name", true), strProp("email", true)]);
  const current = userSchema([strProp("name", true)]);

  assertEquals(engine.classifyDrift(old, current), "breaking");
});

Ende.test("classifyDrift - changed property type → breaking", () => {
  const engine = new MigrationEngine(config);
  const old = userSchema([strProp("name", true), strProp("email", true)]);
  // `email` changes from str to int32 — an unsafe/ambiguous conversion.
  const current = userSchema([
    strProp("name", true),
    {
      kind: "PropertyDeclaration",
      name: { kind: "Identifier", value: "email" },
      type: {
        kind: "TypeRef",
        name: { kind: "QualifiedName", parts: ["int32"] }
      },
      required: true,
      multi: false
    } as ReturnType<typeof strProp>
  ]);

  assertEquals(engine.classifyDrift(old, current), "breaking");
});

Ende.test("classifyDrift - optional property made required → breaking", () => {
  const engine = new MigrationEngine(config);
  // old `bio` is optional; current makes it required — existing NULL rows
  // would fail SET NOT NULL, so this is breaking.
  const old = userSchema([strProp("name", true), strProp("bio", false)]);
  const current = userSchema([strProp("name", true), strProp("bio", true)]);

  assertEquals(engine.classifyDrift(old, current), "breaking");
});

Ende.test("MigrationEngine - initial migration creates tables for linked abstract types", async () => {
  // Regression: `planMigration(null, …)` used to route through a separate
  // initial-migration path that skipped abstract types while still emitting
  // FKs to them — a concrete type linking to an abstract target (here
  // `Reaction.target -> Content`) produced "relation content does not exist"
  // on apply. Null must behave like an empty baseline (differ.diff([], …)).
  const { SDLParser } = await import("../schema/parser.ts");
  const { SDLConverter, normalizeModules } = await import("../schema/converter.ts");
  const sdl = `module default {
    abstract type Content { required body -> str; }
    type Comment extending Content { note -> str; }
    type Reaction { required target -> Content; }
  }`;
  const doc = new SDLParser(sdl).parse();
  const modules = normalizeModules(new SDLConverter().convertToModules(doc));

  const engine = new MigrationEngine(config);
  const nullPlan = engine.planMigration(null, modules);
  const emptyPlan = engine.planMigration([], modules);
  assertEquals(nullPlan.ok, true);
  assertEquals(emptyPlan.ok, true);
  if (!nullPlan.ok || !emptyPlan.ok)
    return;

  // null baseline must produce the same op count as an empty baseline.
  assertEquals(
    nullPlan.value.migrations[0].operations.length,
    emptyPlan.value.migrations[0].operations.length
  );

  const ddl = engine.generateDDL(nullPlan.value);
  assertEquals(ddl.ok, true);
  if (!ddl.ok)
    return;
  const flat = ddl.value.map(s => s.replace(/\s+/g, " "));
  // The abstract type's table is created...
  assertEquals(
    flat.some(s => /CREATE TABLE content \(/i.test(s)),
    true,
    "abstract type 'Content' must get a CREATE TABLE"
  );
  // ...before any FK references it.
  const createIdx = flat.findIndex(s => /CREATE TABLE content \(/i.test(s));
  const refIdx = flat.findIndex(s => /\bcontent\b/i.test(s) && !/CREATE TABLE content \(/i.test(s));
  assertEquals(refIdx === -1 || refIdx > createIdx, true, "content referenced before it is created");
});

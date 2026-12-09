/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * Tests for SchemaManager
 *
 * Unit tests that exercise SDL parsing, Module-to-Schema conversion,
 * and dry-run migration without requiring a live PostgreSQL instance.
 */

import { assert, assertEquals, assertNotEquals } from "@ende/assert";
import { ConnectionPool } from "../lib/connection-pool.ts";
import {
  canRunPgTests,
  cleanupTestTables,
  getTestDsn
} from "../tests/pg-test-harness.ts";
import { SchemaManager } from "./schema-manager.ts";

// ---------------------------------------------------------------------------
// 1. parseSDL -- valid SDL produces Module[]
// ---------------------------------------------------------------------------
Ende.test("SchemaManager - parseSDL - valid SDL produces modules", () => {
  const manager = new SchemaManager({});
  const sdl = `
    type User {
      required name: str;
      email: str;
    }
  `;

  const result = manager.parseSDL(sdl);

  assertEquals(result.ok, true);
  if (result.ok) {
    assertNotEquals(result.value.length, 0);

    const defaultModule = result.value.find(m => m.name === "default");
    assert(defaultModule !== undefined, "Expected a 'default' module");

    const userType = defaultModule.items.find(
      item => item.kind === "TypeDeclaration" && item.name.value === "User"
    );
    assert(userType !== undefined, "Expected a 'User' type declaration");
  }
});

// ---------------------------------------------------------------------------
// 2. parseSDL -- invalid SDL returns error
// ---------------------------------------------------------------------------
Ende.test("SchemaManager - parseSDL - invalid SDL returns error", () => {
  const manager = new SchemaManager({});
  const sdl = "type { broken";

  const result = manager.parseSDL(sdl);

  assertEquals(result.ok, false);
  if (!result.ok) {
    assert(result.error !== undefined, "Expected an error to be present");
  }
});

Ende.test("SchemaManager - parseSDL - reports multiple SDL errors at once (P2-06)", () => {
  // Three malformed top-level declarations interleaved with one good.
  // parseSDL should now surface all three errors in a single message,
  // not just the first one — that's the user-facing payoff of
  // SDLParser.parseWithRecovery.
  const manager = new SchemaManager({});
  const sdl = `
    type Bad1 { @@@ }
    type Good { required name: str; }
    type Bad2 { 123 }
    type Bad3 { ??? unknown garbage }
  `;

  const result = manager.parseSDL(sdl);
  // ??? doesn't lex, so this is one of the cases parseWithRecovery can't
  // recover from. Either the lexer throws (single-error path) or
  // recovery kicks in (multi-error path) — both are valid; just verify
  // we ALWAYS surface SOME error.
  assertEquals(result.ok, false);
});

Ende.test("SchemaManager - parseSDL - lexable multi-error SDL surfaces every error", () => {
  // Use only lexable bad input so parseWithRecovery actually runs and
  // the multi-error message path is exercised.
  const manager = new SchemaManager({});
  const sdl = `
    type Bad1 { @@@ }
    type Good { required name: str; }
    type Bad2 { 123 garbage }
  `;

  const result = manager.parseSDL(sdl);
  assertEquals(result.ok, false);
  if (!result.ok) {
    // Two distinct error sites should appear in the message.
    const msg = result.error.message;
    assert(
      msg.includes("2 error") || msg.includes("3 error"),
      `Expected multi-error message, got: ${msg}`
    );
  }
});

// ---------------------------------------------------------------------------
// 3. modulesToSchema -- correct TypeDef with tableName, properties
// ---------------------------------------------------------------------------
Ende.test("SchemaManager - modulesToSchema - correct TypeDef with tableName and properties", () => {
  const manager = new SchemaManager({});
  const sdl = `
    type User {
      required name: str;
      email: str;
    }
  `;

  const parseResult = manager.parseSDL(sdl);
  assertEquals(parseResult.ok, true);
  if (!parseResult.ok) {
    return;
  }

  const schema = manager.modulesToSchema(parseResult.value);
  const userType = schema.types.get("User");

  assert(userType !== undefined, "Expected a 'User' TypeDef");
  assertEquals(userType.tableName, "user");

  assert(userType.properties.has("name"), "Expected 'name' property");
  assert(userType.properties.has("email"), "Expected 'email' property");
});

// ---------------------------------------------------------------------------
// 4. modulesToSchema -- SDL type to SQL column type mapping
// ---------------------------------------------------------------------------
Ende.test("SchemaManager - modulesToSchema - SDL type to SQL column type mapping", () => {
  const manager = new SchemaManager({});
  const sdl = `
    type AllTypes {
      str_field: str;
      int32_field: int32;
      bool_field: bool;
      datetime_field: datetime;
      uuid_field: uuid;
      float64_field: float64;
    }
  `;

  const parseResult = manager.parseSDL(sdl);
  assertEquals(parseResult.ok, true);
  if (!parseResult.ok) {
    return;
  }

  const schema = manager.modulesToSchema(parseResult.value);
  const typeDef = schema.types.get("AllTypes");

  assert(typeDef !== undefined, "Expected an 'AllTypes' TypeDef");

  const expectedMappings: Record<string, string> = {
    // dprint-ignore
    "str_field": "text",
    // dprint-ignore
    "int32_field": "integer",
    // dprint-ignore
    "bool_field": "boolean",
    // dprint-ignore
    "datetime_field": "timestamptz",
    // dprint-ignore
    "uuid_field": "uuid",
    // dprint-ignore
    "float64_field": "double precision"
  };

  for (const [propName, expectedSqlType] of Object.entries(expectedMappings)) {
    const prop = typeDef.properties.get(propName);
    assert(prop !== undefined, `Expected '${propName}' property`);
    assertEquals(
      prop.type,
      expectedSqlType,
      `Expected '${propName}' to map to '${expectedSqlType}', got '${prop.type}'`
    );
  }
});

// ---------------------------------------------------------------------------
// 5. modulesToSchema -- single link gets columnName `_id`, multi link gets no columnName
// ---------------------------------------------------------------------------
Ende.test("SchemaManager - modulesToSchema - single link gets _id columnName, multi link gets undefined", () => {
  const manager = new SchemaManager({});
  const sdl = `
    type Post {
      required link author -> User;
    }
    type User {
      multi link posts -> Post;
      required name: str;
    }
  `;

  const parseResult = manager.parseSDL(sdl);
  assertEquals(parseResult.ok, true);
  if (!parseResult.ok) {
    return;
  }

  const schema = manager.modulesToSchema(parseResult.value);

  // Single link: Post.author should have columnName "author_id"
  const postType = schema.types.get("Post");
  assert(postType !== undefined, "Expected a 'Post' TypeDef");

  const authorLink = postType.links.get("author");
  assert(authorLink !== undefined, "Expected an 'author' link on Post");
  assertEquals(authorLink.columnName, "author_id");

  // Multi link: User.posts should have no columnName
  const userType = schema.types.get("User");
  assert(userType !== undefined, "Expected a 'User' TypeDef");

  const postsLink = userType.links.get("posts");
  assert(postsLink !== undefined, "Expected a 'posts' link on User");
  assertEquals(postsLink.columnName, undefined);
});

// ---------------------------------------------------------------------------
// 5b. modulesToSchema -- arrow shorthand classifies by target type
//     (regression: scalar `name -> str` parses as a LinkDeclaration but
//     must land in `properties`, not `links`, otherwise codegen emits
//     ghost `strQueryBuilder._typeInfo` thunks)
// ---------------------------------------------------------------------------
Ende.test("SchemaManager - modulesToSchema - arrow shorthand reclassifies scalar targets as properties", () => {
  const manager = new SchemaManager({});
  const sdl = `
    module default {
      type Merchant {
        required name -> str;
      }
    }
    module api {
      scalar type Environment extending enum<"PRODUCTION", "SANDBOX">;
      type ApiKey {
        required created -> datetime { readonly := true; };
        required key -> str { constraint exclusive; };
        required merchant -> default::Merchant;
        required name -> str;
        rateLimitSeconds -> int64 { default := 10; };
        required environment -> Environment;
      }
    }
  `;

  const parseResult = manager.parseSDL(sdl);
  assertEquals(parseResult.ok, true);
  if (!parseResult.ok) {
    return;
  }

  const schema = manager.modulesToSchema(parseResult.value);
  const apiKey = schema.types.get("api::ApiKey");
  assert(apiKey !== undefined, "Expected api::ApiKey type");

  // Scalars: must be in properties, NOT links
  for (
    const scalarField of [
      "name",
      "key",
      "created",
      "rateLimitSeconds",
      "environment"
    ]
  ) {
    assert(
      apiKey.properties.has(scalarField),
      `${scalarField} should be a property`
    );
    assertEquals(
      apiKey.links.has(scalarField),
      false,
      `${scalarField} should NOT be a link`
    );
  }

  // Object link: must stay in links
  assert(
    apiKey.links.has("merchant"),
    "merchant must remain a link (object target)"
  );

  // Body metadata carries over from the link AST to the reclassified property
  const keyProp = apiKey.properties.get("key")!;
  assertEquals(keyProp.required, true);
  assertEquals(keyProp.edgeqlType, "str");
  assertEquals(
    keyProp.constraints?.length ?? 0,
    1,
    "exclusive constraint should carry over"
  );

  const createdProp = apiKey.properties.get("created")!;
  assertEquals(createdProp.readonly, true, "readonly flag should carry over");

  const rateLimitProp = apiKey.properties.get("rateLimitSeconds")!;
  assertEquals(
    rateLimitProp.hasDefault,
    true,
    "default expression presence should carry over"
  );
});

// ---------------------------------------------------------------------------
// 6. modulesToSchema -- implicit id property added
// ---------------------------------------------------------------------------
Ende.test("SchemaManager - modulesToSchema - implicit id property added", () => {
  const manager = new SchemaManager({});
  const sdl = `
    type Widget {
      required label: str;
    }
  `;

  const parseResult = manager.parseSDL(sdl);
  assertEquals(parseResult.ok, true);
  if (!parseResult.ok) {
    return;
  }

  const schema = manager.modulesToSchema(parseResult.value);
  const widgetType = schema.types.get("Widget");

  assert(widgetType !== undefined, "Expected a 'Widget' TypeDef");

  const idProp = widgetType.properties.get("id");
  assert(idProp !== undefined, "Expected an 'id' property");
  assertEquals(idProp.type, "uuid");
  assertEquals(idProp.required, true);
  assertEquals(idProp.columnName, "id");
});

// ---------------------------------------------------------------------------
// 6a. modulesToSchema -- computed property captures the EdgeQL expression
// ---------------------------------------------------------------------------
Ende.test("SchemaManager - modulesToSchema - computed property stores serialized expression", () => {
  // Regression: a computed property like `expires := .created + ...` has
  // no physical column. The compiler must be able to re-parse the right-
  // hand side at query time, which requires PropertyDef.computedExpr to
  // carry the EdgeQL source. Without this, `select X { expires }` emits
  // a column reference to a non-existent column.
  const manager = new SchemaManager({});
  const sdl = `
    type Token {
      required created: datetime;
      expires := .created + <duration>'7 days';
    }
  `;

  const parseResult = manager.parseSDL(sdl);
  assertEquals(parseResult.ok, true);
  if (!parseResult.ok) {
    return;
  }

  const schema = manager.modulesToSchema(parseResult.value);
  const tokenType = schema.types.get("Token");
  assert(tokenType !== undefined, "Expected a 'Token' TypeDef");

  const expiresProp = tokenType.properties.get("expires");
  assert(expiresProp !== undefined, "Expected an 'expires' property");
  assertEquals(expiresProp.computed, true);
  assert(
    expiresProp.computedExpr && expiresProp.computedExpr.includes(".created"),
    `Expected computedExpr to reference '.created', got: ${expiresProp.computedExpr}`
  );
  assert(
    expiresProp.computedExpr!.includes("<duration>"),
    `Expected computedExpr to preserve the duration cast, got: ${expiresProp.computedExpr}`
  );
});

// ---------------------------------------------------------------------------
// 6a-2. modulesToSchema -- computed backlink with type intersection
// ---------------------------------------------------------------------------
Ende.test("SchemaManager - modulesToSchema - computed backlink with [is X] round-trips", () => {
  // Regression: `.<options[is PaymentRequirements]` is a backlink with a
  // type intersection. A naive `.`-join in the expression printer produces
  // `.<options.[is X]`, which the EdgeQL parser rejects with
  // "Expected identifier, got [". The printer must attach `[is X]` to its
  // preceding step without a separator.
  const manager = new SchemaManager({});
  const sdl = `
    type PaymentOption {
      requirements := .<options[is PaymentRequirements];
    }
    type PaymentRequirements {
      required options: PaymentOption;
    }
  `;
  const parseResult = manager.parseSDL(sdl);
  assertEquals(parseResult.ok, true);
  if (!parseResult.ok) {
    return;
  }
  const schema = manager.modulesToSchema(parseResult.value);
  const option = schema.types.get("PaymentOption");
  assert(option !== undefined, "Expected 'PaymentOption' TypeDef");
  const reqs = option.properties.get("requirements") ?? option.links.get("requirements");
  assert(reqs !== undefined, "Expected 'requirements' on PaymentOption");
  assertEquals(reqs.computed, true);
  // The serialized form must be re-parseable EdgeQL — exact form:
  // `.<options[is PaymentRequirements]`.
  assertEquals(
    (reqs as { computedExpr?: string; }).computedExpr,
    ".<options[is PaymentRequirements]"
  );
});

// ---------------------------------------------------------------------------
// 6a-3. modulesToSchema -- computed select round-trips as its source text
// ---------------------------------------------------------------------------
Ende.test("SchemaManager - modulesToSchema - computed select keeps its EdgeQL source", () => {
  // Regression: the SDL parser keeps a `select …` computed as raw tokens,
  // which the expression printer joined with `.` — `select.<.post[.is.C.]…`,
  // with string literals unquoted — so the compiler could not re-parse it.
  const manager = new SchemaManager({});
  const parsed = manager.parseSDL(`
    type P {
      required title: str;
      single fc := (select .<post[is C] filter .body != 'x' order by .created limit 1);
    }
    type C {
      required post: P;
      body: str;
      created: datetime;
    }
  `);
  assertEquals(parsed.ok, true, parsed.ok ? "" : parsed.error.message);
  if (!parsed.ok) {
    return;
  }
  const fc = manager.modulesToSchema(parsed.value).types.get("P")?.links.get("fc");
  assertEquals(fc?.computedExpr, "(select .<post[is C] filter .body != 'x' order by .created limit 1)");
});

// ---------------------------------------------------------------------------
// 6a-4. modulesToSchema -- an object-valued computed is a computed link
// ---------------------------------------------------------------------------
Ende.test("SchemaManager - modulesToSchema - object-valued computeds become computed links", () => {
  // Gel models `auth := .author` as a computed link to the target type, with
  // the cardinality the expression infers (or `multi` declared). Classifying
  // it as a property typed `auto` made `auth: { name }` read a column
  // `auth` that does not exist, and codegen typed it `unknown`.
  const manager = new SchemaManager({});
  const parsed = manager.parseSDL(`
    type U {
      required name: str;
      best_friend: U;
    }
    type P {
      required author: U;
      editor: U;
      auth := .author;
      ed := .editor;
      bf := .author.best_friend;
      single fc := (select .<post[is C] order by .created limit 1);
      multi mc := (select .<post[is C] order by .created);
      cs := .<post[is C];
      title_upper := str_upper(.author.name);
    }
    type C {
      required post: P;
      body: str;
      created: datetime;
    }
  `);
  assertEquals(parsed.ok, true, parsed.ok ? "" : parsed.error.message);
  if (!parsed.ok) {
    return;
  }
  const post = manager.modulesToSchema(parsed.value).types.get("P");
  assert(post !== undefined);
  const shape = (name: string) => {
    const link = post.links.get(name);
    return link && { computed: link.computed, multi: link.multi, required: link.required, target: link.target };
  };
  assertEquals(shape("auth"), { computed: true, multi: false, required: true, target: "U" });
  assertEquals(shape("ed"), { computed: true, multi: false, required: false, target: "U" });
  assertEquals(shape("bf"), { computed: true, multi: false, required: false, target: "U" });
  assertEquals(shape("fc"), { computed: true, multi: false, required: false, target: "C" });
  assertEquals(shape("mc"), { computed: true, multi: true, required: false, target: "C" });
  assertEquals(shape("cs"), { computed: true, multi: true, required: false, target: "C" });
  assertEquals(post.links.get("auth")?.columnName, undefined);
  assertEquals(post.links.get("auth")?.computedExpr, ".author");
  for (const name of ["auth", "ed", "bf", "fc", "mc"]) {
    assertEquals(post.properties.has(name), false, `${name} is a link, not a property`);
  }
  // A scalar-valued computed stays a property.
  assertEquals(post.properties.get("title_upper")?.computed, true);
});

// ---------------------------------------------------------------------------
// 6a-5. parseSDL -- computed pointers with `link` / `property` and qualifiers
// ---------------------------------------------------------------------------
Ende.test("SchemaManager - parseSDL - computed pointers in every Gel SDL form", () => {
  // Gel SDL: `[required] [single | multi] [link | property] name := expr;`,
  // and any expression (a set literal) on the right.
  const manager = new SchemaManager({});
  const parsed = manager.parseSDL(`
    type U { required name: str; }
    type P {
      required title: str;
      required author: U;
      link a1 := .author;
      single link a2 := (select .<post[is C] order by .created limit 1);
      multi link a3 := (select .<post[is C] order by .created desc);
      required single link a4 := .author;
      multi a5 := .author;
      property t1 := .title;
      required property t2 := .title;
      multi property t3 := {.title, .title ++ '!'};
      bodies := .<post[is C].body;
      names := .<post[is C].post.author.name;
    }
    type C {
      required post: P;
      body: str;
      created: datetime;
    }
  `);
  assertEquals(parsed.ok, true, parsed.ok ? "" : parsed.error.message);
  if (!parsed.ok) {
    return;
  }
  const post = manager.modulesToSchema(parsed.value).types.get("P");
  assert(post !== undefined);
  const link = (name: string) => {
    const l = post.links.get(name);
    return l && { multi: l.multi, required: l.required, target: l.target };
  };
  assertEquals(link("a1"), { multi: false, required: true, target: "U" });
  assertEquals(link("a2"), { multi: false, required: false, target: "C" });
  assertEquals(link("a3"), { multi: true, required: false, target: "C" });
  assertEquals(link("a4"), { multi: false, required: true, target: "U" });
  assertEquals(link("a5"), { multi: true, required: true, target: "U" });
  const property = (name: string) => {
    const p = post.properties.get(name);
    return p && { computedExpr: p.computedExpr, edgeqlType: p.edgeqlType, multi: p.multi, required: p.required };
  };
  // A path to a property is typed as that property, with the path's cardinality.
  assertEquals(property("t1"), { computedExpr: ".title", edgeqlType: "str", multi: false, required: true });
  assertEquals(property("t2"), { computedExpr: ".title", edgeqlType: "str", multi: false, required: true });
  // Any other expression is typed as Gel infers it: a set literal of required strs is a required multi str.
  // Its expression is kept as written.
  assertEquals(property("t3"), { computedExpr: "{.title, .title ++ '!'}", edgeqlType: "str", multi: true, required: true });
  assertEquals(property("bodies"), { computedExpr: ".<post[is C].body", edgeqlType: "str", multi: true, required: false });
  assertEquals(property("names"), { computedExpr: ".<post[is C].post.author.name", edgeqlType: "str", multi: true, required: false });
});

Ende.test("SchemaManager - parseSDL - rejects what Gel rejects on computed pointers", () => {
  const manager = new SchemaManager({});
  const types = `
    type P { required title: str; }
    type C { required post: P; body: str; }
  `;
  const errorOf = (member: string): string => {
    const parsed = manager.parseSDL(types.replace("required title: str;", `required title: str; ${member}`));
    assertEquals(parsed.ok, false, `expected '${member}' to be rejected`);
    return parsed.ok ? "" : parsed.error.message;
  };
  // Gel: "including a shape on schema-defined computed links is not yet supported".
  for (const member of ["cs := .<post[is C] { body };", "c1 := (select .<post[is C] { body } limit 1);"]) {
    assertEquals(errorOf(member).includes("including a shape on schema-defined computed links is not yet supported"), true, member);
  }
  // Gel: "possibly an empty set returned by an expression for the computed link 'c2' … explicitly declared as 'required'".
  assertEquals(errorOf("required c2 := (select .<post[is C] limit 1);").includes("possibly an empty set"), true);
  assertEquals(errorOf("required cs := .<post[is C];").includes("possibly an empty set"), true);
  assertEquals(errorOf("required bs := .<post[is C].body;").includes("possibly an empty set"), true);
});

// ---------------------------------------------------------------------------
// 6b. modulesToSchema -- camelCase property name → snake_case columnName
// ---------------------------------------------------------------------------
Ende.test("SchemaManager - modulesToSchema - camelCase property name → snake_case columnName", () => {
  // The EdgeQL compiler emits SQL using PropertyDef.columnName. If this
  // diverges from the actual table column written by the DDL generator,
  // queries fail with "column does not exist". Both sides must agree on
  // the snake_case form.
  const manager = new SchemaManager({});
  const sdl = `
    type Item {
      required name: str;
      createdAt: datetime;
      lastModifiedBy: str;
      already_snake: str;
    }
  `;

  const parseResult = manager.parseSDL(sdl);
  assertEquals(parseResult.ok, true);
  if (!parseResult.ok) {
    return;
  }

  const schema = manager.modulesToSchema(parseResult.value);
  const itemType = schema.types.get("Item");

  assert(itemType !== undefined, "Expected an 'Item' TypeDef");
  assertEquals(itemType.properties.get("createdAt")?.columnName, "created_at");
  assertEquals(
    itemType.properties.get("lastModifiedBy")?.columnName,
    "last_modified_by"
  );
  assertEquals(
    itemType.properties.get("already_snake")?.columnName,
    "already_snake",
    "snake_case input should be idempotent"
  );
});

// ---------------------------------------------------------------------------
// 7. getSchema returns null before any load
// ---------------------------------------------------------------------------
Ende.test("SchemaManager - getSchema - returns null before any load", () => {
  const manager = new SchemaManager({});
  const schema = manager.getSchema();

  assertEquals(schema, null);
});

// ---------------------------------------------------------------------------
// 8. applySchema in dryRun mode -- no DB needed
// ---------------------------------------------------------------------------
Ende.test("SchemaManager - applySchema - dryRun mode returns ok without DB", async () => {
  const manager = new SchemaManager({ dryRun: true });
  await manager.initialize();

  const sdl = `
    type User {
      required name: str;
      email: str;
    }
  `;

  const result = await manager.applySchema(sdl);

  assertEquals(result.ok, true);
  if (result.ok) {
    // After a dry-run apply, getSchema should return the new schema
    const schema = manager.getSchema();
    assert(
      schema !== null,
      "Expected schema to be set after dry-run applySchema"
    );
    assert(
      schema.types.has("User"),
      "Expected schema to contain 'User' type after dry-run apply"
    );
  }

  await manager.close();
});

// ---------------------------------------------------------------------------
// 9. applySchema with skipHistory — applies DDL but does not record
//    a row in disc_migrations. (gh/geldata#3761 — `disc db push`.)
// ---------------------------------------------------------------------------
Ende.test({
  name: "SchemaManager - applySchema with skipHistory leaves disc_migrations untouched (Bundle RR — gh/geldata#3761)",
  ignore: !canRunPgTests(),
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const dsn = await getTestDsn();
    await cleanupTestTables(dsn);

    const pool = new ConnectionPool({
      connectionString: dsn,
      applicationName: "disc-test-push"
    });
    await pool.initialize();

    try {
      const manager = new SchemaManager({ pool, dryRun: false });
      await manager.initialize();

      // First apply with skipHistory — DDL runs, no migration recorded.
      const sdl = `
        type Widget {
          required name: str;
        }
      `;
      const result = await manager.applySchema(sdl, { skipHistory: true });
      assertEquals(
        result.ok,
        true,
        "applySchema with skipHistory should succeed"
      );

      // Verify the table was created (DDL ran).
      const widgetExists = await pool.query(
        "SELECT 1 FROM information_schema.tables WHERE table_name = 'widget'"
      );
      assertEquals(
        widgetExists.rowCount,
        1,
        "Widget table must exist (DDL ran)"
      );

      // Verify NO row landed in disc_migrations. The tracker creates
      // the table on initialize, so a zero-count select is the right
      // assertion.
      const migrationCount = await pool.query(
        "SELECT COUNT(*)::int AS c FROM disc_migrations"
      );
      assertEquals(
        (migrationCount.rows[0] as { c: number; }).c,
        0,
        "disc_migrations must be empty after a skipHistory apply (Gel #3761)"
      );

      // Sanity: a second apply *without* skipHistory records normally.
      // This guards against the option leaking into subsequent calls.
      const sdl2 = `
        type Widget {
          required name: str;
        }
        type Gadget {
          required label: str;
        }
      `;
      const result2 = await manager.applySchema(sdl2);
      assertEquals(
        result2.ok,
        true,
        "applySchema without skipHistory should succeed"
      );

      const migrationCount2 = await pool.query(
        "SELECT COUNT(*)::int AS c FROM disc_migrations"
      );
      assertEquals(
        (migrationCount2.rows[0] as { c: number; }).c,
        1,
        "disc_migrations must record the non-skip apply (1 row)"
      );
    } finally {
      await pool.close();
      await cleanupTestTables(dsn);
    }
  }
});

// ---------------------------------------------------------------------------
// Drift reconciliation: a fresh from-scratch apply whose CREATE TABLE targets
// a table that already exists (the DB drifted from migration history, e.g.
// disc_migrations was dropped but the tables remain).
// ---------------------------------------------------------------------------

Ende.test({
  name: "SchemaManager - re-applying a schema over an existing matching table no-ops (drift reconcile)",
  ignore: !canRunPgTests(),
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const dsn = await getTestDsn();
    await cleanupTestTables(dsn);

    const pool = new ConnectionPool({
      connectionString: dsn,
      applicationName: "disc-test-reconcile"
    });
    await pool.initialize();

    const sdl = `
      type Widget {
        required name: str;
        count: int64;
      }
    `;

    try {
      await pool.query("DROP TABLE IF EXISTS widget CASCADE");

      // First apply creates the table.
      const mgr1 = new SchemaManager({ pool });
      await mgr1.initialize();
      const first = await mgr1.applySchema(sdl);
      assertEquals(first.ok, true, "first applySchema should succeed");
      await mgr1.close();

      // Simulate drift: drop migration history but leave the table in place.
      await pool.query("DROP TABLE IF EXISTS disc_migrations CASCADE");
      await pool.query("DROP TABLE IF EXISTS disc_migration_checkpoints CASCADE");

      // A fresh manager re-plans from scratch and would emit CREATE TABLE
      // "widget". Because the existing table MATCHES the intended shape, the
      // reconcile path skips the CREATE and the apply succeeds.
      const mgr2 = new SchemaManager({ pool });
      await mgr2.initialize();
      const second = await mgr2.applySchema(sdl);
      assertEquals(
        second.ok,
        true,
        `re-apply over a matching existing table should succeed: ${second.ok ? "" : second.error.message}`
      );
      await mgr2.close();

      // The table is still present and untouched.
      const exists = await pool.query(
        "SELECT 1 FROM information_schema.tables WHERE table_name = 'widget'"
      );
      assertEquals(exists.rowCount, 1, "widget table must still exist");
    } finally {
      await pool.query("DROP TABLE IF EXISTS widget CASCADE");
      await pool.close();
      await cleanupTestTables(dsn);
    }
  }
});

Ende.test({
  name: "SchemaManager - re-applying a schema over a DRIFTED table fails with a descriptive error",
  ignore: !canRunPgTests(),
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const dsn = await getTestDsn();
    await cleanupTestTables(dsn);

    const pool = new ConnectionPool({
      connectionString: dsn,
      applicationName: "disc-test-drift"
    });
    await pool.initialize();

    const sdl = `
      type Widget {
        required name: str;
        count: int64;
      }
    `;

    try {
      await pool.query("DROP TABLE IF EXISTS widget CASCADE");

      const mgr1 = new SchemaManager({ pool });
      await mgr1.initialize();
      const first = await mgr1.applySchema(sdl);
      assertEquals(first.ok, true, "first applySchema should succeed");
      await mgr1.close();

      // Drop history, then mutate the leftover table so it no longer matches
      // the intended shape (drop the `count` column the schema requires).
      await pool.query("DROP TABLE IF EXISTS disc_migrations CASCADE");
      await pool.query("DROP TABLE IF EXISTS disc_migration_checkpoints CASCADE");
      await pool.query("ALTER TABLE widget DROP COLUMN count");

      const mgr2 = new SchemaManager({ pool });
      await mgr2.initialize();
      const second = await mgr2.applySchema(sdl);
      assertEquals(
        second.ok,
        false,
        "re-apply over a drifted table must fail rather than silently accept it"
      );
      if (!second.ok) {
        const message = second.error.message;
        assert(
          message.includes("widget"),
          `drift error should name the table, got: ${message}`
        );
        assert(
          message.includes("drift") || message.includes("does not match"),
          `drift error should describe the mismatch, got: ${message}`
        );
      }
      await mgr2.close();
    } finally {
      await pool.query("DROP TABLE IF EXISTS widget CASCADE");
      await pool.close();
      await cleanupTestTables(dsn);
    }
  }
});

// ---------------------------------------------------------------------------
// hasPendingChanges — the read-only drift probe `disc serve` uses to decide
// whether "run disc migrate" is worth saying. The case that matters is a
// *fresh* SchemaManager against a database that already has history: that is
// what every `disc serve` boot after the first one looks like.
// ---------------------------------------------------------------------------

Ende.test({
  name: "SchemaManager - hasPendingChanges tracks drift across manager instances",
  ignore: !canRunPgTests(),
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const dsn = await getTestDsn();
    await cleanupTestTables(dsn);

    const pool = new ConnectionPool({
      connectionString: dsn,
      applicationName: "disc-test-pending"
    });
    await pool.initialize();

    const sdl = `
      type Widget {
        required name: str;
      }
    `;

    const changedSdl = `
      type Widget {
        required name: str;
        count: int64;
      }
    `;

    try {
      await pool.query("DROP TABLE IF EXISTS widget CASCADE");

      const mgr1 = new SchemaManager({ pool });
      await mgr1.initialize();

      const parsed = mgr1.parseSDL(sdl);
      assertEquals(parsed.ok, true);
      if (!parsed.ok)
        return;

      // Empty database: everything in the SDL is pending.
      const beforeApply = mgr1.hasPendingChanges(parsed.value);
      assertEquals(beforeApply.ok, true);
      if (beforeApply.ok)
        assertEquals(beforeApply.value, true, "unapplied schema must read as pending");

      assertEquals((await mgr1.applyModules(parsed.value)).ok, true);

      const afterApply = mgr1.hasPendingChanges(parsed.value);
      assertEquals(afterApply.ok, true);
      if (afterApply.ok)
        assertEquals(afterApply.value, false, "just-applied schema must not read as pending");

      await mgr1.close();

      // A new manager priming its baseline from disc_migrations — the state
      // every subsequent `disc serve` starts in. Reporting `true` here is the
      // bug that made serve nag about changes that didn't exist.
      const mgr2 = new SchemaManager({ pool });
      await mgr2.initialize();

      const unchanged = mgr2.hasPendingChanges(parsed.value);
      assertEquals(unchanged.ok, true);
      if (unchanged.ok)
        assertEquals(unchanged.value, false, "unchanged schema must not read as pending on a fresh manager");

      const edited = mgr2.parseSDL(changedSdl);
      assertEquals(edited.ok, true);
      if (!edited.ok)
        return;

      const drifted = mgr2.hasPendingChanges(edited.value);
      assertEquals(drifted.ok, true);
      if (drifted.ok)
        assertEquals(drifted.value, true, "an added property must read as pending");

      // Read-only: the probe must not have recorded anything.
      const migrationCount = await pool.query(
        "SELECT COUNT(*)::int AS c FROM disc_migrations"
      );
      assertEquals(
        (migrationCount.rows[0] as { c: number; }).c,
        1,
        "hasPendingChanges must not write migration history"
      );

      await mgr2.close();
    } finally {
      await pool.query("DROP TABLE IF EXISTS widget CASCADE");
      await pool.close();
      await cleanupTestTables(dsn);
    }
  }
});

Ende.test("SchemaManager - hasPendingChanges before initialize() is an error", () => {
  const manager = new SchemaManager({});
  const result = manager.hasPendingChanges([]);

  assertEquals(result.ok, false);
  if (!result.ok)
    assert(result.error.message.includes("not initialized"));
});

Ende.test("SchemaManager - parseSDL rejects semantically invalid schema", () => {
  const mgr = new SchemaManager({ dryRun: true });
  // `Bogus` is never declared — semantic validation should reject it.
  const result = mgr.parseSDL(
    `module default { type Post { required author -> Bogus; } }`
  );
  assertEquals(result.ok, false);
  if (!result.ok) {
    assert(result.error.message.includes("Schema validation failed"));
    assert(result.error.message.includes("Bogus"));
  }
});

Ende.test("SchemaManager - parseSDL { validate: false } skips semantic checks", () => {
  const mgr = new SchemaManager({ dryRun: true });
  const result = mgr.parseSDL(
    `module default { type Post { required author -> Bogus; } }`,
    { validate: false }
  );
  assertEquals(result.ok, true);
});

Ende.test("SchemaManager - validateModules resolves cross-file references", () => {
  const mgr = new SchemaManager({ dryRun: true });
  // Two fragments: User defined in one, referenced from the other. Each
  // parses without validation; the merged set must validate cleanly.
  const a = mgr.parseSDL(
    `module default { type User { required name -> str; } }`,
    { validate: false }
  );
  const b = mgr.parseSDL(
    `module default { type Post { required author -> User; } }`,
    { validate: false }
  );
  assert(a.ok && b.ok);
  if (a.ok && b.ok) {
    const merged = [...a.value, ...b.value];
    const result = mgr.validateModules(merged);
    assertEquals(result.ok, true);
  }
});

Ende.test("SchemaManager - rejects mutual stored multi-links with guidance", () => {
  const mgr = new SchemaManager({ dryRun: true });
  const result = mgr.parseSDL(`module default {
    type A { required n -> str; multi bs -> B; }
    type B { required m -> str; multi as -> A; }
  }`);
  assertEquals(result.ok, false);
  if (!result.ok) {
    assert(result.error.message.includes("Ambiguous bidirectional links"));
    assert(result.error.message.includes("computed backlink"));
  }
});

Ende.test("SchemaManager - one stored multi + computed backlink is accepted", () => {
  const mgr = new SchemaManager({ dryRun: true });
  const result = mgr.parseSDL(`module default {
    type A { required n -> str; multi bs -> B; }
    type B { required m -> str; as := .<bs[is A]; }
  }`);
  assertEquals(result.ok, true);
});

Ende.test("SchemaManager - self-referential multi-links are not flagged as mutual", () => {
  const mgr = new SchemaManager({ dryRun: true });
  const result = mgr.parseSDL(`module default {
    type C { required n -> str; multi blocks -> C; multi mutes -> C; }
  }`);
  assertEquals(result.ok, true);
});

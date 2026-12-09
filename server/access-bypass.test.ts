/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * Per-request access-policy bypass (gh/geldata#6358).
 *
 * The HTTP layer reads `X-Disc-Apply-Access-Policies: false` and sets
 * `QueryContext.bypassAccessPolicies`, *but only* when the caller has
 * an `admin` role. Non-admins setting the header have it dropped at
 * the boundary so they can't escalate. The compiler's
 * `setAccessContext` call is then skipped, mirroring Gel's
 * `apply_access_policies := false` semantics.
 *
 * These tests pin the protocol-handler side (header → bypass field
 * has already happened by the time the handler sees the context).
 * The role gate itself lives in `server/http.ts:handle_query` and
 * is exercised below via `headerToBypass()`.
 */

import { assert, assertEquals } from "@ende/assert";
import { SchemaManager } from "../migration/schema-manager.ts";
import { EdgeQLProtocolHandler } from "./edgeql-protocol.ts";
import type { AuthContext, QueryContext, QueryRequest } from "./types.ts";

const SDL_WITH_POLICY = `
type User {
  required name: str;
  required email: str;
  access policy owner_only {
    allow select;
    using (.id = global current_user);
  }
}
`;

async function schemaFromSDL(sdlSource: string) {
  const mgr = new SchemaManager({ dryRun: true });
  await mgr.initialize();
  const parseResult = mgr.parseSDL(sdlSource);
  if (!parseResult.ok) {
    throw new Error(`Failed to parse SDL: ${parseResult.error.message}`);
  }
  return mgr.modulesToSchema(parseResult.value);
}

function makeContext(
  auth?: Partial<AuthContext>,
  bypass = false
): QueryContext {
  return {
    session: {
      sessionId: "s",
      database: "test",
      createdAt: new Date(),
      lastActivity: new Date(),
      variables: {}
    },
    auth: { roles: [], permissions: [], ...auth },
    requestId: "r",
    startedAt: new Date(),
    bypassAccessPolicies: bypass
  };
}

/**
 * Mirrors the role gate in `server/http-handlers.ts:handle_query`
 * (`admin` or `superuser` — the role `disc admin create-superuser`
 * grants). The gate itself, through the real `HttpServer`, is covered in
 * `server/service-token.test.ts`.
 */
function headerToBypass(
  header: string | null,
  roles: string[]
): boolean {
  const requested = header !== null &&
    /^(false|0|no)$/i.test(header.trim());
  return requested && (roles.includes("admin") || roles.includes("superuser"));
}

Ende.test("apply_access_policies bypass — admin caller honors header", () => {
  assertEquals(headerToBypass("false", ["admin"]), true);
  assertEquals(headerToBypass("0", ["admin"]), true);
  assertEquals(headerToBypass("NO", ["admin"]), true);
  assertEquals(headerToBypass(" false ", ["admin"]), true);
});

Ende.test("apply_access_policies bypass — superuser caller honors header", () => {
  assertEquals(headerToBypass("false", ["superuser"]), true);
  assertEquals(headerToBypass("false", ["viewer", "superuser"]), true);
});

Ende.test("apply_access_policies bypass — non-admin caller dropped silently", () => {
  assertEquals(headerToBypass("false", []), false);
  assertEquals(headerToBypass("false", ["user"]), false);
  assertEquals(headerToBypass("false", ["editor", "viewer"]), false);
});

Ende.test("apply_access_policies bypass — affirmative or absent → no bypass", () => {
  assertEquals(headerToBypass(null, ["admin"]), false);
  assertEquals(headerToBypass("", ["admin"]), false);
  assertEquals(headerToBypass("true", ["admin"]), false);
  assertEquals(headerToBypass("1", ["admin"]), false);
});

Ende.test("EdgeQLProtocolHandler — bypass=true emits SQL without policy WHERE", async () => {
  const schema = await schemaFromSDL(SDL_WITH_POLICY);
  const handler = new EdgeQLProtocolHandler({
    schema,
    dryRun: true,
    enableExplain: true,
    enableAccessPolicies: true
  });

  const request: QueryRequest = { query: "SELECT User { name, email }" };
  const context = makeContext({ userId: "u1", roles: ["admin"] }, true);
  const response = await handler.handleRequest(request, context);

  const sql = response.extensions?.sql as string | undefined;
  assert(sql, "expected sql in response extensions");
  assert(
    !sql.includes("WHERE"),
    `bypass should drop the policy WHERE clause; got: ${sql}`
  );
});

Ende.test("EdgeQLProtocolHandler — bypass=false applies policy WHERE", async () => {
  const schema = await schemaFromSDL(SDL_WITH_POLICY);
  const handler = new EdgeQLProtocolHandler({
    schema,
    dryRun: true,
    enableExplain: true,
    enableAccessPolicies: true
  });

  const request: QueryRequest = { query: "SELECT User { name, email }" };
  const context = makeContext({ userId: "u1" }, false);
  const response = await handler.handleRequest(request, context);

  const sql = response.extensions?.sql as string | undefined;
  assert(sql, "expected sql in response extensions");
  assert(
    sql.includes("WHERE"),
    `non-bypassed call should apply the policy WHERE; got: ${sql}`
  );
});

Ende.test("EdgeQLProtocolHandler — bypass cache key isolates results", async () => {
  // Pin: the compilation cache key embeds bypass state so a bypassed
  // compilation can't be served from the cache to a non-bypassed call.
  const schema = await schemaFromSDL(SDL_WITH_POLICY);
  const handler = new EdgeQLProtocolHandler({
    schema,
    dryRun: true,
    enableExplain: true,
    enableAccessPolicies: true
  });

  const request: QueryRequest = { query: "SELECT User { name, email }" };

  // Same caller, two requests: one bypassed, one not. Each should
  // get its own SQL even though the query string is identical.
  const ctxAdmin = makeContext({ userId: "u1", roles: ["admin"] }, true);
  const ctxRegular = makeContext({ userId: "u1" }, false);

  const sqlBypass = (await handler.handleRequest(request, ctxAdmin))
    .extensions
    ?.sql as string;
  const sqlNoBypass = (await handler.handleRequest(request, ctxRegular))
    .extensions
    ?.sql as string;

  assert(sqlBypass && sqlNoBypass);
  assert(
    !sqlBypass.includes("WHERE") && sqlNoBypass.includes("WHERE"),
    `expected divergent cache entries: bypass=${sqlBypass} regular=${sqlNoBypass}`
  );
});

Ende.test("EdgeQLProtocolHandler — compiled-query cache never serves one user's policy SQL to another (S1)", async () => {
  // The evaluator inlines `global current_user` as a literal, so compiled SQL
  // is per user. Same role, same query text: each caller must get their own id.
  const schema = await schemaFromSDL(SDL_WITH_POLICY);
  const handler = new EdgeQLProtocolHandler({
    schema,
    dryRun: true,
    enableExplain: true,
    enableAccessPolicies: true
  });

  const request: QueryRequest = { query: "SELECT User { name, email }" };
  const userA = "aaaaaaaa-0000-0000-0000-000000000001";
  const userB = "bbbbbbbb-0000-0000-0000-000000000002";

  const responseA = await handler.handleRequest(request, makeContext({ userId: userA, roles: ["member"] }));
  const responseB = await handler.handleRequest(request, makeContext({ userId: userB, roles: ["member"] }));
  const sqlA = responseA.extensions?.sql as string;
  const sqlB = responseB.extensions?.sql as string;

  assert(sqlA.includes(userA), `A's SQL must be scoped to A: ${sqlA}`);
  assert(sqlB.includes(userB), `B's SQL must be scoped to B: ${sqlB}`);
  assert(!sqlB.includes(userA), `B was served A's compiled policy SQL: ${sqlB}`);

  // A single user's repeated query is still a cache hit.
  const again = await handler.handleRequest(request, makeContext({ userId: userB, roles: ["member"] }));
  assertEquals(again.extensions?.cacheHit, true);
  assertEquals(again.extensions?.sql, sqlB);
});

// Nested mutations (S10): the policy follows the mutation node, so the
// with-form gets the same treatment as the bare form — filtered or denied for
// an ordinary caller, unfiltered for a bypass caller.

const SDL_WITH_WRITE_POLICIES = `
type Doc {
  required owner_id: str;
  required title: str;
  access policy owner_only {
    allow all;
    using (.owner_id = global current_user);
  }
}
type Locked {
  required name: str;
  access policy nobody {
    allow all;
    using (false);
  }
}
`;

Ende.test("EdgeQLProtocolHandler — with-form update is policy-filtered unless bypassed", async () => {
  const schema = await schemaFromSDL(SDL_WITH_WRITE_POLICIES);
  const handler = new EdgeQLProtocolHandler({
    schema,
    dryRun: true,
    enableExplain: true,
    enableAccessPolicies: true
  });

  const request: QueryRequest = {
    query: "with u := (update Doc filter .title = 'a' set { title := 'b' }) select u"
  };

  const sqlRegular = (await handler.handleRequest(request, makeContext({ userId: "u1" }, false)))
    .extensions
    ?.sql as string;
  const sqlBypass = (await handler.handleRequest(request, makeContext({ userId: "u1", roles: ["admin"] }, true)))
    .extensions
    ?.sql as string;

  assert(sqlRegular && sqlBypass);
  assert(
    sqlRegular.includes("owner_id = E'u1'"),
    `with-form update must carry the owner predicate; got: ${sqlRegular}`
  );
  assert(
    !sqlBypass.includes("owner_id = E'"),
    `bypassed with-form update must be unfiltered; got: ${sqlBypass}`
  );
});

Ende.test("EdgeQLProtocolHandler — with-form write on a using(false) type reaches no object unless bypassed", async () => {
  const schema = await schemaFromSDL(SDL_WITH_WRITE_POLICIES);
  const handler = new EdgeQLProtocolHandler({
    schema,
    dryRun: true,
    enableExplain: true,
    enableAccessPolicies: true
  });

  const queries = [
    "with m := (insert Locked { name := 'x' }) select m",
    "with m := (update Locked set { name := 'x' }) select m",
    "with m := (delete Locked) select m"
  ];

  // As in Gel: the update and delete reach no row, and the insert fails each
  // object it writes, when it runs (access policy violation, SQLSTATE 42501).
  for (const query of queries) {
    const denied = await handler.handleRequest({ query }, makeContext({ userId: "u1" }, false));
    const deniedSql = denied.extensions?.sql as string | undefined;
    assert(deniedSql, `${query}: must compile; got: ${JSON.stringify(denied.errors)}`);
    assert(
      query.includes("insert") ? deniedSql.includes("access policy violation on insert of default::Locked") : /WHERE \(?FALSE\b/.test(deniedSql),
      `${query}: ${deniedSql}`
    );

    const bypassed = await handler.handleRequest({ query }, makeContext({ userId: "u1", roles: ["admin"] }, true));
    const sql = bypassed.extensions?.sql as string | undefined;
    assert(sql && /locked/.test(sql), `${query}: bypass must compile; got: ${JSON.stringify(bypassed.errors)}`);
  }
});

// ---------------------------------------------------------------------------
// Per-policy disable (gh/geldata#6432 slice 3 — Bundle UU). The
// `X-Disc-Disable-Policies` header carries qualified policy names
// (`<TypeName>.<policy_name>`), admin-gated identically to
// `X-Disc-Apply-Access-Policies`. Tests below mirror the role-gate
// shape used for the apply bypass above.
// ---------------------------------------------------------------------------

/**
 * Mirrors the disable-policies role gate in
 * `server/http.ts:handle_query`. Same shape as `headerToBypass`
 * but parses a comma-separated name list instead of a single flag.
 */
function headerToDisabled(
  header: string | null,
  roles: string[]
): Set<string> | undefined {
  if (header === null) {
    return undefined;
  }
  if (!roles.includes("admin")) {
    return undefined;
  }
  const names = header
    .split(",")
    .map(s => s.trim())
    .filter(s => s.length > 0);
  return names.length > 0 ? new Set(names) : undefined;
}

Ende.test("disable-policies — admin caller parses comma-separated names", () => {
  const result = headerToDisabled(
    "Doc.owner_only, User.admin_check ,Tenant.global",
    ["admin"]
  );
  assert(result !== undefined);
  assertEquals(result.size, 3);
  assertEquals(result.has("Doc.owner_only"), true);
  assertEquals(result.has("User.admin_check"), true);
  assertEquals(result.has("Tenant.global"), true);
});

Ende.test("disable-policies — non-admin caller dropped silently", () => {
  assertEquals(headerToDisabled("Doc.owner_only", []), undefined);
  assertEquals(headerToDisabled("Doc.owner_only", ["user"]), undefined);
  assertEquals(
    headerToDisabled("Doc.owner_only", ["editor", "viewer"]),
    undefined
  );
});

Ende.test("disable-policies — absent or empty header → undefined", () => {
  assertEquals(headerToDisabled(null, ["admin"]), undefined);
  assertEquals(headerToDisabled("", ["admin"]), undefined);
  assertEquals(headerToDisabled("   ", ["admin"]), undefined);
  assertEquals(headerToDisabled(",,", ["admin"]), undefined);
});

Ende.test("disable-policies — cache key isolates results from regular calls", async () => {
  const schema = await schemaFromSDL(SDL_WITH_POLICY);
  const handler = new EdgeQLProtocolHandler({
    schema,
    dryRun: true,
    enableExplain: true,
    enableAccessPolicies: true
  });
  const request: QueryRequest = { query: "SELECT User { name, email }" };

  // Regular call — policy WHERE applies.
  const ctxRegular = makeContext({ userId: "u1" });

  // Disabled call — `User.owner_only` filtered out.
  const ctxDisabled = makeContext({ userId: "u1" });
  ctxDisabled.disabledPolicies = new Set(["User.owner_only"]);

  const sqlRegular = (await handler.handleRequest(request, ctxRegular))
    .extensions
    ?.sql as string;
  const sqlDisabled = (await handler.handleRequest(request, ctxDisabled))
    .extensions
    ?.sql as string;

  assert(sqlRegular && sqlDisabled);
  // The two SQL strings must differ — regular carries the policy
  // WHERE clause; disabled doesn't.
  assert(
    sqlRegular !== sqlDisabled,
    `Cache keys must isolate disabled-policies calls; got identical SQL: ${sqlRegular}`
  );
  assert(
    sqlRegular.includes("WHERE"),
    `Regular call should emit policy WHERE; got: ${sqlRegular}`
  );
  assert(
    !sqlDisabled.includes("WHERE"),
    `Disabled call should not emit policy WHERE; got: ${sqlDisabled}`
  );
});

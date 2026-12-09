/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * Filter-compiler tests — pure function, no client.
 *
 * The compiler turns a Filter object (or combinator wrapping Filter
 * objects) into an EdgeQL filter clause + a bound-parameter map. The
 * generated `client.<type>.filter()` method delegates to it. These
 * tests pin the EdgeQL output character-for-character so the codegen
 * wiring stage doesn't have to re-derive expectations.
 */

import { assertEquals, assertThrows } from "@ende/assert";
import type { TypeInfo } from "./filter-compiler.ts";
import { compileFilter } from "./filter-compiler.ts";
import { and, not, or } from "./query-builder.ts";

const merchantInfo: TypeInfo = {
  casts: {
    id: "<uuid>",
    email: "<str>"
  },
  links: {}
};

const paymentInfo: TypeInfo = {
  casts: {
    id: "<uuid>",
    amount: "<float64>",
    status: "<str>",
    created: "<datetime>"
  },
  links: {
    merchant: () => merchantInfo
  }
};

Ende.test("compileFilter — bare value compiles to equality with cast + bound parameter", () => {
  const result = compileFilter("Payment", { status: "paid" }, paymentInfo);
  assertEquals(result.clause, ".status = <str>$p0");
  assertEquals(result.variables, { p0: "paid" });
});

Ende.test("compileFilter — multiple top-level keys are implicit AND", () => {
  const result = compileFilter(
    "Payment",
    { status: "paid", amount: 100 },
    paymentInfo
  );
  assertEquals(
    result.clause,
    ".status = <str>$p0 and .amount = <float64>$p1"
  );
  assertEquals(result.variables, { p0: "paid", p1: 100 });
});

const channelInfo: TypeInfo = {
  casts: { id: "<uuid>", name: "<str>" },
  links: {},
  computed: {
    counts: { videos: "<int64>", posts: "<int64>" },
    storage: { bytes: "<int64>" }
  }
};

Ende.test("compileFilter — computed tuple field compiles to a dotted path with the field cast", () => {
  const result = compileFilter(
    "Channel",
    { counts: { videos: { gte: 5 } } },
    channelInfo
  );
  assertEquals(result.clause, "(.counts.videos >= <int64>$p0)");
  assertEquals(result.variables, { p0: 5 });
});

Ende.test("compileFilter — computed tuple coexists with scalar predicate", () => {
  const result = compileFilter(
    "Channel",
    { name: "x", storage: { bytes: { gt: 1000 } } },
    channelInfo
  );
  assertEquals(
    result.clause,
    ".name = <str>$p0 and (.storage.bytes > <int64>$p1)"
  );
  assertEquals(result.variables, { p0: "x", p1: 1000 });
});

Ende.test("compileFilter — undefined field value is skipped (no unbound placeholder)", () => {
  // Pattern: filter by id OR slug, where one is undefined. The undefined
  // field must NOT emit a $param (which would have no bound value and break
  // parameter binding: "supplies 1 parameters, but ... requires 2").
  const result = compileFilter(
    "Payment",
    { status: undefined, amount: 100 },
    paymentInfo
  );
  assertEquals(result.clause, ".amount = <float64>$p0");
  assertEquals(result.variables, { p0: 100 });
});

Ende.test("compileFilter — null is a real value, not skipped", () => {
  const result = compileFilter("Payment", { status: null }, paymentInfo);
  assertEquals(result.clause, ".status = <str>$p0");
  assertEquals(result.variables, { p0: null });
});

Ende.test("compileFilter — operator object emits one clause per op", () => {
  const result = compileFilter(
    "Payment",
    { amount: { gt: 100, lte: 1000 } },
    paymentInfo
  );
  assertEquals(
    result.clause,
    ".amount > <float64>$p0 and .amount <= <float64>$p1"
  );
  assertEquals(result.variables, { p0: 100, p1: 1000 });
});

Ende.test("compileFilter — every operator maps to the right EdgeQL op", () => {
  const cases: Array<[string, string]> = [
    ["eq", "="],
    ["ne", "!="],
    ["gt", ">"],
    ["gte", ">="],
    ["lt", "<"],
    ["lte", "<="],
    ["like", "like"],
    ["ilike", "ilike"]
  ];
  for (const [op, sql] of cases) {
    const result = compileFilter(
      "Payment",
      { amount: { [op]: 5 } },
      paymentInfo
    );
    assertEquals(result.clause, `.amount ${sql} <float64>$p0`);
  }
});

Ende.test("compileFilter — link recursion compiles to dotted path", () => {
  const result = compileFilter(
    "Payment",
    { merchant: { email: "a@b.c" } },
    paymentInfo
  );
  assertEquals(result.clause, "(.merchant.email = <str>$p0)");
  assertEquals(result.variables, { p0: "a@b.c" });
});

Ende.test("compileFilter — link recursion preserves outer scalar clauses", () => {
  const result = compileFilter(
    "Payment",
    {
      status: "paid",
      merchant: { email: "a@b.c" }
    },
    paymentInfo
  );
  assertEquals(
    result.clause,
    ".status = <str>$p0 and (.merchant.email = <str>$p1)"
  );
  assertEquals(result.variables, { p0: "paid", p1: "a@b.c" });
});

Ende.test("compileFilter — or() across two Filter objects emits OR", () => {
  const result = compileFilter(
    "Payment",
    or({ status: "paid" }, { status: "refunded" }),
    paymentInfo
  );
  // An empty value makes a comparison empty, and an `or` over it: `?? false`
  // keeps the other side able to hold, as with SQL NULL.
  assertEquals(
    result.clause,
    "((.status = <str>$p0) ?? false) or ((.status = <str>$p1) ?? false)"
  );
  assertEquals(result.variables, { p0: "paid", p1: "refunded" });
});

Ende.test("compileFilter — and() makes implicit-AND across an object explicit when nested under or()", () => {
  const result = compileFilter(
    "Payment",
    or(
      and({ status: "paid", amount: { gt: 100 } }),
      { status: "refunded" }
    ),
    paymentInfo
  );
  assertEquals(
    result.clause,
    "(((.status = <str>$p0) ?? false and (.amount > <float64>$p1) ?? false)) or ((.status = <str>$p2) ?? false)"
  );
});

Ende.test("compileFilter — not() wraps its argument", () => {
  const result = compileFilter(
    "Payment",
    not({ status: "paid" }),
    paymentInfo
  );
  assertEquals(result.clause, "not (.status = <str>$p0)");
  assertEquals(result.variables, { p0: "paid" });
});

Ende.test("compileFilter — unknown operator inside an op-shaped object throws with field context", () => {
  // The operator-object heuristic triggers when at least one key matches a
  // known op (`gt` here), then iterating finds the unknown key and throws.
  assertThrows(
    () =>
      compileFilter(
        "Payment",
        { amount: { gt: 5, weirdOp: 5 } } as Record<string, unknown>,
        paymentInfo
      ),
    Error,
    "Unknown operator \"weirdOp\""
  );
});

Ende.test("compileFilter — reserved keys (select/order_by/limit/offset) are skipped (Stage D adds them)", () => {
  const result = compileFilter(
    "Payment",
    {
      status: "paid",
      select: { id: true, amount: true },
      order_by: "-created",
      limit: 10,
      offset: 5
    } as Record<string, unknown>,
    paymentInfo
  );
  // Reserved keys do NOT appear in the filter clause
  assertEquals(result.clause, ".status = <str>$p0");
  assertEquals(result.variables, { p0: "paid" });
});

Ende.test("compileFilter — empty filter yields empty clause + no variables", () => {
  const result = compileFilter("Payment", {}, paymentInfo);
  assertEquals(result.clause, "");
  assertEquals(result.variables, {});
});

Ende.test("compileFilter — Date and bigint values pass through to variables verbatim", () => {
  const when = new Date("2026-01-01T00:00:00Z");
  const result = compileFilter(
    "Payment",
    { created: { gte: when } },
    paymentInfo
  );
  assertEquals(result.clause, ".created >= <datetime>$p0");
  assertEquals(result.variables, { p0: when });
});

// --- Stage D: reserved keys (select / order_by / limit / offset) ---

Ende.test("Stage D — selectShape: flat boolean shape compiles to { f1, f2 }", () => {
  const result = compileFilter(
    "Payment",
    { select: { id: true, amount: true } },
    paymentInfo
  );
  assertEquals(result.selectShape, "{ id, amount }");
});

Ende.test("Stage D — selectShape: false / undefined keys are excluded", () => {
  const result = compileFilter(
    "Payment",
    { select: { id: true, amount: false, status: true } },
    paymentInfo
  );
  assertEquals(result.selectShape, "{ id, status }");
});

Ende.test("Stage D — selectShape: nested link narrows sub-selection", () => {
  const result = compileFilter(
    "Payment",
    { select: { id: true, merchant: { email: true } } },
    paymentInfo
  );
  assertEquals(result.selectShape, "{ id, merchant: { email } }");
});

Ende.test("Stage D — selectShape: order_by on a link sub-shape orders that link", () => {
  const result = compileFilter(
    "Payment",
    { select: { id: true, merchant: { email: true, order_by: ["-name"] } } },
    paymentInfo
  );
  assertEquals(
    result.selectShape,
    "{ id, merchant: { email } order by .name desc }"
  );
});

Ende.test("Stage D — selectShape: order_by at the top level of select is ignored", () => {
  // Top-level result ordering uses the sibling `order_by`, not one buried in
  // the select shape — the latter has no parent link to attach to.
  const result = compileFilter(
    "Payment",
    { select: { id: true, order_by: ["-amount"] } },
    paymentInfo
  );
  assertEquals(result.selectShape, "{ id }");
  assertEquals(result.orderBy, null);
});

Ende.test("Stage D — selectShape: link `order_by` coexists with top-level order_by", () => {
  const result = compileFilter(
    "Payment",
    {
      order_by: "-amount",
      select: { merchant: { "*": true, order_by: "name" } }
    },
    paymentInfo
  );
  assertEquals(result.selectShape, "{ merchant: { * } order by .name }");
  assertEquals(result.orderBy, "order by .amount desc");
});

Ende.test("Stage D — selectShape: limit / offset on a link sub-shape cap that link", () => {
  const result = compileFilter(
    "Payment",
    { select: { id: true, merchant: { email: true, limit: 2, offset: 1, order_by: ["-name"] } } },
    paymentInfo
  );
  assertEquals(
    result.selectShape,
    "{ id, merchant: { email } order by .name desc offset 1 limit 2 }"
  );
});

Ende.test("Stage D — selectShape: limit / offset at the top level of select are ignored", () => {
  // Top-level result paging uses the sibling `limit` / `offset`.
  const result = compileFilter(
    "Payment",
    { select: { id: true, limit: 1, offset: 2 } },
    paymentInfo
  );
  assertEquals(result.selectShape, "{ id }");
  assertEquals(result.limit, null);
  assertEquals(result.offset, null);
});

Ende.test("Stage D — selectShape: a link sub-shape's limit must be a non-negative integer", () => {
  assertThrows(
    () => compileFilter("Payment", { select: { merchant: { limit: -1 } } }, paymentInfo),
    Error,
    "limit must be a non-negative integer"
  );
});

Ende.test("Stage D — selectShape: link as `true` pulls all fields (uses *)", () => {
  const result = compileFilter(
    "Payment",
    { select: { id: true, merchant: true } },
    paymentInfo
  );
  assertEquals(result.selectShape, "{ id, merchant: { * } }");
});

Ende.test("Stage D — selectShape: `*` splat key emits a bare splat", () => {
  const result = compileFilter(
    "Payment",
    { select: { "*": true } },
    paymentInfo
  );
  assertEquals(result.selectShape, "{ * }");
});

Ende.test("Stage D — selectShape: `*` splat combines with a nested link", () => {
  const result = compileFilter(
    "Payment",
    { select: { "*": true, merchant: true } },
    paymentInfo
  );
  assertEquals(result.selectShape, "{ *, merchant: { * } }");
});

Ende.test("Stage D — selectShape: `*` splat is honored inside a nested link", () => {
  const result = compileFilter(
    "Payment",
    { select: { id: true, merchant: { "*": true } } },
    paymentInfo
  );
  assertEquals(result.selectShape, "{ id, merchant: { * } }");
});

Ende.test("Stage D — selectShape: `*` splat set to false is skipped", () => {
  const result = compileFilter(
    "Payment",
    { select: { "*": false, id: true } },
    paymentInfo
  );
  assertEquals(result.selectShape, "{ id }");
});

Ende.test("Stage D — selectShape: throws on unknown link in nested select", () => {
  assertThrows(
    () =>
      compileFilter(
        "Payment",
        { select: { mystery: { foo: true } } } as Record<string, unknown>,
        paymentInfo
      ),
    Error,
    "select: unknown link \"mystery\""
  );
});

Ende.test("Stage D — selectShape rejects identifier-injection in keys", () => {
  assertThrows(
    () =>
      compileFilter(
        "Payment",
        { select: { "id; drop table": true } } as Record<string, unknown>,
        paymentInfo
      ),
    Error,
    "Invalid select key"
  );
});

Ende.test("Stage D — orderBy: bare string compiles to ascending order clause", () => {
  const result = compileFilter(
    "Payment",
    { order_by: "amount" },
    paymentInfo
  );
  assertEquals(result.orderBy, "order by .amount");
});

Ende.test("Stage D — orderBy: leading minus sign means desc", () => {
  const result = compileFilter(
    "Payment",
    { order_by: "-created" },
    paymentInfo
  );
  assertEquals(result.orderBy, "order by .created desc");
});

Ende.test("Stage D — orderBy: array of strings joins with `then`", () => {
  const result = compileFilter(
    "Payment",
    { order_by: ["-created", "amount"] },
    paymentInfo
  );
  assertEquals(result.orderBy, "order by .created desc then .amount");
});

Ende.test("Stage D — orderBy: random() compiles to a random ordering", () => {
  const result = compileFilter(
    "Payment",
    { order_by: "random()" },
    paymentInfo
  );
  assertEquals(result.orderBy, "order by random()");
});

Ende.test("Stage D — orderBy: random() composes with field ordering via `then`", () => {
  const result = compileFilter(
    "Payment",
    { order_by: ["-created", "random()"] },
    paymentInfo
  );
  assertEquals(result.orderBy, "order by .created desc then random()");
});

Ende.test("Stage D — orderBy rejects unknown zero-arg functions", () => {
  assertThrows(
    () =>
      compileFilter(
        "Payment",
        { order_by: "now()" } as Record<string, unknown>,
        paymentInfo
      ),
    Error,
    "Invalid order_by function"
  );
});

Ende.test("Stage D — orderBy rejects identifier-injection", () => {
  assertThrows(
    () =>
      compileFilter(
        "Payment",
        { order_by: "amount; drop table" } as Record<string, unknown>,
        paymentInfo
      ),
    Error,
    "Invalid order_by field"
  );
});

Ende.test("Stage D — limit/offset surface as numbers; non-integers throw", () => {
  const ok = compileFilter(
    "Payment",
    { limit: 10, offset: 20 },
    paymentInfo
  );
  assertEquals(ok.limit, 10);
  assertEquals(ok.offset, 20);

  assertThrows(
    () => compileFilter("Payment", { limit: 1.5 }, paymentInfo),
    Error,
    "limit must be a non-negative integer"
  );
  assertThrows(
    () => compileFilter("Payment", { offset: -1 }, paymentInfo),
    Error,
    "offset must be a non-negative integer"
  );
});

Ende.test("Stage D — reserved keys at top-level coexist with predicate keys", () => {
  const result = compileFilter(
    "Payment",
    {
      status: "paid",
      amount: { gte: 100 },
      select: { id: true, amount: true },
      order_by: "-created",
      limit: 5
    },
    paymentInfo
  );
  assertEquals(
    result.clause,
    ".status = <str>$p0 and .amount >= <float64>$p1"
  );
  assertEquals(result.selectShape, "{ id, amount }");
  assertEquals(result.orderBy, "order by .created desc");
  assertEquals(result.limit, 5);
  assertEquals(result.offset, null);
});

Ende.test("Stage D — reserved keys nested inside link object are NOT extracted (links carry no query options)", () => {
  // A `select` inside a link object is treated as part of the link's
  // own filter recursion — not as a top-level shape directive. That
  // would be ambiguous and isn't supported. The compiler should still
  // skip the key (no error), so the link recursion proceeds.
  const result = compileFilter(
    "Payment",
    {
      merchant: { email: "a@b.c", limit: 1 } as Record<string, unknown>
    },
    paymentInfo
  );
  // Top-level limit unset; the inner `limit: 1` is dropped silently.
  assertEquals(result.clause, "(.merchant.email = <str>$p0)");
  assertEquals(result.limit, null);
});

Ende.test("Stage D — combinator-only root has no reserved-key extraction", () => {
  // `or(...)` at root → no reserved keys reachable. selectShape, orderBy,
  // limit, offset all stay null.
  const result = compileFilter(
    "Payment",
    or({ status: "paid" }, { status: "refunded" }),
    paymentInfo
  );
  assertEquals(result.selectShape, null);
  assertEquals(result.orderBy, null);
  assertEquals(result.limit, null);
  assertEquals(result.offset, null);
});

// --- Stage E: in / not_in operators with array_unpack ---

Ende.test("Stage E — in operator emits array_unpack with widened array cast", () => {
  const result = compileFilter(
    "Payment",
    { status: { in: ["paid", "refunded"] } },
    paymentInfo
  );
  assertEquals(
    result.clause,
    ".status in array_unpack(<array<str>>$p0)"
  );
  assertEquals(result.variables, { p0: ["paid", "refunded"] });
});

Ende.test("Stage E — not_in operator emits `not in` with array_unpack", () => {
  const result = compileFilter(
    "Payment",
    { amount: { not_in: [0, -1] } },
    paymentInfo
  );
  assertEquals(
    result.clause,
    ".amount not in array_unpack(<array<float64>>$p0)"
  );
  assertEquals(result.variables, { p0: [0, -1] });
});

Ende.test("Stage E — in coexists with other ops on the same field", () => {
  const result = compileFilter(
    "Payment",
    { amount: { gte: 100, in: [100, 200, 300] } },
    paymentInfo
  );
  assertEquals(
    result.clause,
    ".amount >= <float64>$p0 and .amount in array_unpack(<array<float64>>$p1)"
  );
  assertEquals(result.variables, { p0: 100, p1: [100, 200, 300] });
});

// --- Stage F: `filter` on a link sub-shape (narrows the linked set) ---

/**
 * A sibling link key in the Filter object constrains the *parent*
 * (`.videos.isDraft = …` → EXISTS); `filter` inside that link's `select`
 * sub-shape constrains the *linked set* itself. These pin the distinction,
 * plus the parameter ordering that lets the server bind both in one query.
 */

const videoInfo: TypeInfo = {
  casts: {
    id: "<uuid>",
    title: "<str>",
    isDraft: "<int64>",
    created: "<datetime>"
  },
  links: {}
};

const ownerInfo: TypeInfo = {
  casts: { id: "<uuid>", name: "<str>" },
  links: {}
};

const chanInfo: TypeInfo = {
  casts: { id: "<uuid>", slug: "<str>" },
  links: {
    videos: () => videoInfo,
    owners: () => ownerInfo
  }
};

Ende.test("Stage F — select link `filter` narrows that link's set", () => {
  const result = compileFilter(
    "Channel",
    { select: { "*": true, videos: { "*": true, filter: { isDraft: 0n } } } },
    chanInfo
  );
  assertEquals(
    result.selectShape,
    "{ *, videos: { * } filter .isDraft = <int64>$p0 }"
  );
  assertEquals(result.variables, { p0: 0n });
  // The predicate stays inside the shape — it must not constrain the parent.
  assertEquals(result.clause, "");
});

Ende.test("Stage F — select link `filter` paths are relative to the target type", () => {
  // `.isDraft`, not `.videos.isDraft` — inside the sub-shape the scope is the
  // linked type, so the path prefix resets.
  const result = compileFilter(
    "Channel",
    { select: { videos: { title: true, filter: { isDraft: 0n } } } },
    chanInfo
  );
  assertEquals(
    result.selectShape,
    "{ videos: { title } filter .isDraft = <int64>$p0 }"
  );
});

Ende.test("Stage F — select link `filter` supports operators and implicit AND", () => {
  const result = compileFilter(
    "Channel",
    {
      select: {
        videos: {
          "*": true,
          filter: { isDraft: 0n, title: { ilike: "%hi%" } }
        }
      }
    },
    chanInfo
  );
  assertEquals(
    result.selectShape,
    "{ videos: { * } filter .isDraft = <int64>$p0 and .title ilike <str>$p1 }"
  );
  assertEquals(result.variables, { p0: 0n, p1: "%hi%" });
});

Ende.test("Stage F — select link `filter` accepts combinators", () => {
  const result = compileFilter(
    "Channel",
    {
      select: {
        videos: { "*": true, filter: or({ isDraft: 0n }, { title: "pinned" }) }
      }
    },
    chanInfo
  );
  assertEquals(
    result.selectShape,
    "{ videos: { * } filter ((.isDraft = <int64>$p0) ?? false) or ((.title = <str>$p1) ?? false) }"
  );
});

Ende.test("Stage F — select link `filter` precedes order_by in clause order", () => {
  const result = compileFilter(
    "Channel",
    {
      select: {
        videos: { "*": true, filter: { isDraft: 0n }, order_by: ["-created"] }
      }
    },
    chanInfo
  );
  assertEquals(
    result.selectShape,
    "{ videos: { * } filter .isDraft = <int64>$p0 order by .created desc }"
  );
});

Ende.test("Stage F — sub-shape `filter` params are bound before where-clause params", () => {
  // The server binds Object.values(variables) positionally and the compiler
  // numbers parameters as it meets them — shape first, then where. If these
  // two orders ever diverge, every parameter binds to the wrong slot.
  const result = compileFilter(
    "Channel",
    {
      slug: "music",
      select: { "*": true, videos: { "*": true, filter: { isDraft: 0n } } }
    },
    chanInfo
  );
  assertEquals(
    result.selectShape,
    "{ *, videos: { * } filter .isDraft = <int64>$p0 }"
  );
  assertEquals(result.clause, ".slug = <str>$p1");
  assertEquals(Object.keys(result.variables), ["p0", "p1"]);
});

Ende.test("Stage F — sub-shape `filter` coexists with a sibling link predicate", () => {
  // `videos:` at the root still filters Channels (EXISTS); the one in `select`
  // filters the returned videos. Both can appear in the same query.
  const result = compileFilter(
    "Channel",
    {
      videos: { isDraft: 0n },
      select: { "*": true, videos: { "*": true, filter: { isDraft: 0n } } }
    },
    chanInfo
  );
  assertEquals(
    result.selectShape,
    "{ *, videos: { * } filter .isDraft = <int64>$p0 }"
  );
  assertEquals(result.clause, "(.videos.isDraft = <int64>$p1)");
  assertEquals(Object.keys(result.variables), ["p0", "p1"]);
});

Ende.test("Stage F — link sub-shape with only a `filter` falls back to { * }", () => {
  const result = compileFilter(
    "Channel",
    { select: { videos: { filter: { isDraft: 0n } } } },
    chanInfo
  );
  assertEquals(
    result.selectShape,
    "{ videos: { * } filter .isDraft = <int64>$p0 }"
  );
});

Ende.test("Stage F — nested links each carry their own `filter`", () => {
  const nestedInfo: TypeInfo = {
    casts: { id: "<uuid>", slug: "<str>" },
    links: { videos: () => ({ ...videoInfo, links: { owners: () => ownerInfo } }) }
  };
  const result = compileFilter(
    "Channel",
    {
      select: {
        videos: {
          "*": true,
          filter: { isDraft: 0n },
          owners: { name: true, filter: { name: "ada" } }
        }
      }
    },
    nestedInfo
  );
  assertEquals(
    result.selectShape,
    "{ videos: { *, owners: { name } filter .name = <str>$p0 } " +
      "filter .isDraft = <int64>$p1 }"
  );
  assertEquals(Object.keys(result.variables), ["p0", "p1"]);
});

Ende.test("Stage F — `filter` at the top level of select is ignored", () => {
  // Root narrowing uses the Filter object's own fields; a `filter` buried in
  // the select shape has no parent link to attach to.
  const result = compileFilter(
    "Channel",
    { select: { "*": true, filter: { slug: "music" } } },
    chanInfo
  );
  assertEquals(result.selectShape, "{ * }");
  assertEquals(result.clause, "");
  assertEquals(result.variables, {});
});

// --- Multi properties and multi links ---
//
// A condition on a multi property, or through a multi link, holds when some
// element satisfies it. It compiles to `any(<comparison>)`: one boolean,
// false when there is no element, so `not` negates it ("no element
// matches"), `or` holds when either side does, and two conditions on one
// multi path are independent — in Gel as in Disc, whatever the scoping mode.

const tagInfo: TypeInfo = { casts: { name: "<str>" }, links: {} };

const postWithTagsInfo: TypeInfo = {
  casts: { title: "<str>" },
  links: { tags: () => tagInfo },
  multi: ["tags"]
};

const memberInfo: TypeInfo = {
  casts: { name: "<str>", nicks: "<str>", visits: "<int64>" },
  links: { best: () => postWithTagsInfo, posts: () => postWithTagsInfo },
  multi: ["nicks", "posts"]
};

Ende.test("compileFilter — a multi property condition is any(<comparison>)", () => {
  const result = compileFilter("Member", { nicks: "a1", name: "ann" }, memberInfo);
  assertEquals(result.clause, "any(.nicks = <str>$p0) and .name = <str>$p1");
  assertEquals(result.variables, { p0: "a1", p1: "ann" });
});

Ende.test("compileFilter — each operator on a multi property is its own any(<comparison>)", () => {
  const result = compileFilter("Member", { nicks: { in: ["a1"], ne: "a2", like: "a%" } }, memberInfo);
  assertEquals(
    result.clause,
    "any(.nicks in array_unpack(<array<str>>$p0)) and any(.nicks != <str>$p1) and any(.nicks like <str>$p2)"
  );
});

Ende.test("compileFilter — not() of a multi property condition negates the any()", () => {
  const result = compileFilter("Member", not({ nicks: "a1" }), memberInfo);
  assertEquals(result.clause, "not (any(.nicks = <str>$p0))");
});

Ende.test("compileFilter — conditions through a multi link are each any(<comparison>)", () => {
  const result = compileFilter("Member", { posts: { title: "Hello", tags: { name: "t2" } } }, memberInfo);
  assertEquals(result.clause, "(any(.posts.title = <str>$p0) and (any(.posts.tags.name = <str>$p1)))");
});

Ende.test("compileFilter — combinators inside a multi link keep any() per condition", () => {
  const result = compileFilter("Member", { posts: or({ title: "a" }, not({ title: "b" })) }, memberInfo);
  assertEquals(result.clause, "((any(.posts.title = <str>$p0)) or (not (any(.posts.title = <str>$p1))))");
});

Ende.test("compileFilter — a single link to a type with a multi link wraps only the multi hop", () => {
  const result = compileFilter("Member", { best: { title: "Hello", tags: { name: "t1" } } }, memberInfo);
  assertEquals(result.clause, "(.best.title = <str>$p0 and (any(.best.tags.name = <str>$p1)))");
});

Ende.test("compileFilter — single properties and links are comparisons, `?? false` under or", () => {
  const result = compileFilter("Member", or({ visits: 3 }, not({ best: { title: "x" } })), memberInfo);
  assertEquals(result.clause, "((.visits = <int64>$p0) ?? false) or (((not (.best.title = <str>$p1)) ?? false))");
  assertEquals(compileFilter("Member", { visits: 3, best: { title: "x" } }, memberInfo).clause, ".visits = <int64>$p0 and (.best.title = <str>$p1)");
  assertEquals(compileFilter("Member", not({ visits: 3 }), memberInfo).clause, "not (.visits = <int64>$p0)");
});

Ende.test("compileFilter — not() moves inwards: of an and it is an or of the negated conditions, of an or an and", () => {
  assertEquals(
    compileFilter("Member", not(and({ visits: 3 }, { name: "x" })), memberInfo).clause,
    "((not (.visits = <int64>$p0)) ?? false) or ((not (.name = <str>$p1)) ?? false)"
  );
  assertEquals(
    compileFilter("Member", not({ visits: 3, name: "x" }), memberInfo).clause,
    "(not (.visits = <int64>$p0)) ?? false or (not (.name = <str>$p1)) ?? false"
  );
  assertEquals(compileFilter("Member", not(or({ visits: 3 }, { name: "x" })), memberInfo).clause, "(not (.visits = <int64>$p0)) and (not (.name = <str>$p1))");
  assertEquals(compileFilter("Member", not(not({ visits: 3 })), memberInfo).clause, ".visits = <int64>$p0");
  assertEquals(
    compileFilter("Member", not(and({ nicks: "a1" }, { visits: 3 })), memberInfo).clause,
    "(not (any(.nicks = <str>$p0))) or ((not (.visits = <int64>$p1)) ?? false)"
  );
});

Ende.test("compileFilter — a link's select filter reads the linked object: only its own multi paths are any()", () => {
  const result = compileFilter(
    "Member",
    { select: { posts: { title: true, filter: { title: "x", tags: { name: "t" } } } } },
    memberInfo
  );
  assertEquals(result.selectShape, "{ posts: { title } filter .title = <str>$p0 and (any(.tags.name = <str>$p1)) }");
});

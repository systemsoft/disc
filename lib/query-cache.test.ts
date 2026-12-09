/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * Tests for QueryCache, hash utilities, and cache key composition
 */

import {
  assertEquals,
  assertNotEquals
} from "@ende/assert";
import {
  hashAccessContext,
  hashString,
  makeCompilationCacheKey,
  QueryCache
} from "./query-cache.ts";

// ── QueryCache basic operations ──────────────────────────────────────

Ende.test("QueryCache - get returns null on miss", () => {
  const cache = new QueryCache<string>();
  assertEquals(cache.get("nonexistent"), null);
});

Ende.test("QueryCache - set and get round-trip", () => {
  const cache = new QueryCache<string>();
  cache.set("key1", "value1");
  assertEquals(cache.get("key1"), "value1");
});

Ende.test("QueryCache - stats track hits and misses", () => {
  const cache = new QueryCache<string>();
  cache.set("a", "1");

  cache.get("a"); // hit
  cache.get("b"); // miss

  const stats = cache.stats();
  assertEquals(stats.hits, 1);
  assertEquals(stats.misses, 1);
  assertEquals(stats.size, 1);
});

Ende.test("QueryCache - LRU eviction when at capacity", () => {
  const cache = new QueryCache<string>(3);
  cache.set("a", "1");
  cache.set("b", "2");
  cache.set("c", "3");
  // At capacity — next set should evict "a" (oldest)
  cache.set("d", "4");

  assertEquals(cache.get("a"), null); // evicted
  assertEquals(cache.get("b"), "2");
  assertEquals(cache.get("d"), "4");
  assertEquals(cache.stats().evictions, 1);
});

Ende.test("QueryCache - get promotes entry to most-recently-used", () => {
  const cache = new QueryCache<string>(3);
  cache.set("a", "1");
  cache.set("b", "2");
  cache.set("c", "3");

  // Access "a" — promotes it so "b" becomes oldest
  cache.get("a");
  cache.set("d", "4"); // evicts "b"

  assertEquals(cache.get("b"), null); // evicted
  assertEquals(cache.get("a"), "1"); // still present
});

Ende.test("QueryCache - overwrite existing key updates value and position", () => {
  const cache = new QueryCache<string>(3);
  cache.set("a", "1");
  cache.set("b", "2");
  cache.set("c", "3");

  // Re-set "a" with new value — promotes it
  cache.set("a", "updated");
  cache.set("d", "4"); // evicts "b" (now oldest)

  assertEquals(cache.get("a"), "updated");
  assertEquals(cache.get("b"), null); // evicted
  assertEquals(cache.stats().evictions, 1);
});

Ende.test("QueryCache - clear resets entries and stats", () => {
  const cache = new QueryCache<string>();
  cache.set("a", "1");
  cache.get("a");
  cache.get("b");

  cache.clear();

  assertEquals(cache.get("a"), null);
  const stats = cache.stats();
  assertEquals(stats.size, 0);
  assertEquals(stats.hits, 0);
  assertEquals(stats.misses, 1); // the get("a") after clear
  assertEquals(stats.evictions, 0);
});

Ende.test("QueryCache - minimum maxSize is 1", () => {
  const cache = new QueryCache<string>(0);
  cache.set("a", "1");
  assertEquals(cache.get("a"), "1");
  assertEquals(cache.stats().maxSize, 1);
});

// ── Hash utilities ───────────────────────────────────────────────────

Ende.test("hashString - deterministic output", () => {
  const a = hashString("select User { name }");
  const b = hashString("select User { name }");
  assertEquals(a, b);
});

Ende.test("hashString - different inputs produce different hashes", () => {
  const a = hashString("select User { name }");
  const b = hashString("select Post { title }");
  assertNotEquals(a, b);
});

Ende.test("hashString - empty string produces a hash", () => {
  const h = hashString("");
  assertEquals(typeof h, "string");
  assertEquals(h, "0");
});

// ── Cache key composition ────────────────────────────────────────────

Ende.test("makeCompilationCacheKey - without access context", () => {
  const key = makeCompilationCacheKey("abc123");
  assertEquals(key, "abc123");
});

Ende.test("makeCompilationCacheKey - with access context", () => {
  const key = makeCompilationCacheKey("abc123", "ctx456");
  assertEquals(key, "abc123:ctx456");
});

Ende.test("hashAccessContext - deterministic", () => {
  const a = hashAccessContext("user1", "admin");
  const b = hashAccessContext("user1", "admin");
  assertEquals(a, b);
});

Ende.test("hashAccessContext - different users with the same role get different keys (S1)", () => {
  // The policy evaluator inlines the caller's id into the compiled SQL as a
  // literal, so a compiled plan belongs to one user. Sharing it by role
  // (the old P1-13 behavior) served user A's row filter to user B.
  const a = hashAccessContext("user1", "admin");
  const b = hashAccessContext("user2", "admin");
  assertNotEquals(a, b);
});

Ende.test("hashAccessContext - user ids that collide under hashString still get different keys (S1)", () => {
  // hashString is a 32-bit string hash; "Aa" and "BB" collide. A key that
  // merely hashed the user id would hand one of these users the other's SQL.
  assertEquals(hashString("Aa"), hashString("BB"));
  assertNotEquals(hashAccessContext("Aa", "admin"), hashAccessContext("BB", "admin"));
});

Ende.test("hashAccessContext - user and role cannot be confused with each other (S1)", () => {
  assertNotEquals(hashAccessContext("a", "b|c"), hashAccessContext("a|b", "c"));
  assertNotEquals(hashAccessContext("admin", undefined), hashAccessContext(undefined, "admin"));
});

Ende.test("hashAccessContext - different roles produce different hashes (P1-13)", () => {
  const a = hashAccessContext("user1", "admin");
  const b = hashAccessContext("user1", "viewer");
  assertNotEquals(a, b);
});

Ende.test("hashAccessContext - handles undefined values", () => {
  const a = hashAccessContext(undefined, undefined);
  const b = hashAccessContext(undefined, undefined);
  assertEquals(a, b);
  assertEquals(typeof a, "string");
});

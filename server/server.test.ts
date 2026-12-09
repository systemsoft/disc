/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * Tests for Disc Server
 */

import { assertEquals, assertInstanceOf, assertStringIncludes } from "@ende/assert";
import type { ConnectionPool } from "../lib/connection-pool.ts";
import { EnvMock } from "../tests/test-utils.ts";
import {
  ConnectionManager,
  SessionManager,
  TransactionManager
} from "./connection.ts";
import { EdgeQLProtocolHandler as FullProtocolHandler } from "./edgeql-protocol.ts";
import { EdgeQLProtocolHandler } from "./protocol.ts";
import { buildEnvOptions, DiscServer } from "./server.ts";
import { SimpleEdgeQLProtocolHandler } from "./simple-edgeql-protocol.ts";

Ende.test("Server Config - Default Values", () => {
  const server = new DiscServer();
  const config = server.get_config();

  assertEquals(config.host, "localhost");
  assertEquals(config.port, 5656);
  assertEquals(config.enableCors, true);
  assertEquals(config.enableWebsockets, true);
  assertEquals(config.maxConnections, 100);
});

Ende.test("Server Config - Custom Values", () => {
  const server = new DiscServer({
    host: "0.0.0.0",
    port: 8080,
    enableCors: false,
    maxConnections: 50
  });

  const config = server.get_config();

  assertEquals(config.host, "0.0.0.0");
  assertEquals(config.port, 8080);
  assertEquals(config.enableCors, false);
  assertEquals(config.maxConnections, 50);
});

Ende.test("Protocol Handler - Validate EdgeQL Request", () => {
  const handler = new EdgeQLProtocolHandler();

  // Valid request
  const validRequest = {
    query: "select User { name, email }",
    variables: {}
  };

  const validErrors = handler.validateRequest(validRequest);
  assertEquals(validErrors.length, 0);

  // Invalid request - missing query
  const invalidRequest = {
    query: "",
    variables: {}
  };

  const invalidErrors = handler.validateRequest(invalidRequest);
  assertEquals(invalidErrors.length > 0, true);
  assertStringIncludes(invalidErrors[0].message, "Query is required");
});

Ende.test("Protocol Handler - Query Too Large", () => {
  const handler = new EdgeQLProtocolHandler();

  const largeQuery = "select User { name }".repeat(10000); // > 100KB
  const request = {
    query: largeQuery,
    variables: {}
  };

  const errors = handler.validateRequest(request);
  assertEquals(errors.length > 0, true);
  assertStringIncludes(errors[0].message, "Query too large");
});

Ende.test("Protocol Handler - Syntax Validation", () => {
  const handler = new EdgeQLProtocolHandler();

  // Unbalanced braces
  const unbalancedRequest = {
    query: "select User { name, email",
    variables: {}
  };

  const errors = handler.validateRequest(unbalancedRequest);
  assertEquals(errors.length > 0, true);
  assertStringIncludes(errors[0].message, "Unbalanced braces");
});

Ende.test("Session Manager - Create and Retrieve Session", () => {
  const manager = new SessionManager();
  const session = manager.createSession("test_db");

  assertEquals(session.database, "test_db");
  assertEquals(typeof session.sessionId, "string");
  assertEquals(session.variables, {});

  const retrieved = manager.getSession(session.sessionId);
  assertEquals(retrieved?.sessionId, session.sessionId);
  assertEquals(retrieved?.database, "test_db");
});

Ende.test("Session Manager - Update Activity", async () => {
  const manager = new SessionManager();
  const session = manager.createSession("test_db");
  const originalTime = session.lastActivity;

  // Wait a bit and update activity
  await new Promise(resolve => setTimeout(resolve, 10));
  manager.updateActivity(session.sessionId);

  const updated = manager.getSession(session.sessionId);
  assertEquals(updated!.lastActivity > originalTime, true);
});

Ende.test("Session Manager - Close Session", () => {
  const manager = new SessionManager();

  const session = manager.createSession("test_db");
  assertEquals(manager.getSession(session.sessionId) !== null, true);

  manager.closeSession(session.sessionId);
  assertEquals(manager.getSession(session.sessionId), null);
});

Ende.test("Connection Manager - Create Connection", () => {
  const manager = new ConnectionManager();
  const connection = manager.createConnection("http", "127.0.0.1");

  assertEquals(connection.type, "http");
  assertEquals(connection.remoteAddr, "127.0.0.1");
  assertEquals(typeof connection.id, "string");
  assertEquals(typeof connection.session.sessionId, "string");
});

Ende.test("Connection Manager - Get Stats", () => {
  const manager = new ConnectionManager();

  manager.createConnection("http", "127.0.0.1");
  manager.createConnection("websocket", "127.0.0.1");
  manager.createConnection("http", "192.168.1.1");

  const stats = manager.get_stats();

  assertEquals(stats.active, 3);
  assertEquals(stats.total, 3);
  assertEquals(stats.http, 2);
  assertEquals(stats.websocket, 1);
});

Ende.test("Transaction Manager - Begin Transaction", () => {
  const manager = new TransactionManager();

  const transaction = manager.beginTransaction("session_001", {
    isolationLevel: "serializable",
    readOnly: true
  });

  assertEquals(transaction.sessionId, "session_001");
  assertEquals(transaction.isolationLevel, "serializable");
  assertEquals(transaction.readOnly, true);
  assertEquals(typeof transaction.id, "string");
  assertEquals(Array.isArray(transaction.statements), true);
});

Ende.test("Transaction Manager - Commit Transaction", async () => {
  const manager = new TransactionManager();
  const transaction = manager.beginTransaction("session_001");
  assertEquals(manager.getTransaction(transaction.id) !== null, true);

  await manager.commitTransaction(transaction.id);
  assertEquals(manager.getTransaction(transaction.id), null);
});

Ende.test("Transaction Manager - Rollback Transaction", async () => {
  const manager = new TransactionManager();
  const transaction = manager.beginTransaction("session_001");
  assertEquals(manager.getTransaction(transaction.id) !== null, true);

  await manager.rollbackTransaction(transaction.id);
  assertEquals(manager.getTransaction(transaction.id), null);
});

Ende.test("Protocol Handler - Mock Query Execution", async () => {
  const handler = new EdgeQLProtocolHandler();

  const request = {
    query: "select User { name, email }",
    variables: {}
  };

  const context = {
    session: {
      sessionId: "test_session",
      database: "test_db",
      createdAt: new Date(),
      lastActivity: new Date(),
      variables: {}
    },
    auth: { roles: [], permissions: [] },
    requestId: "test_request",
    startedAt: new Date()
  };

  const response = await handler.handleRequest(request, context);

  assertEquals(response.errors, undefined);
  assertEquals(Array.isArray(response.data), true);
  assertEquals(response.extensions?.durationMs !== undefined, true);
  assertEquals(typeof response.extensions?.queryHash, "string");
});

Ende.test("Protocol Handler - Error Handling", async () => {
  const handler = new EdgeQLProtocolHandler();

  const request = {
    query: "", // Invalid empty query
    variables: {}
  };

  const context = {
    session: {
      sessionId: "test_session",
      database: "test_db",
      createdAt: new Date(),
      lastActivity: new Date(),
      variables: {}
    },
    auth: { roles: [], permissions: [] },
    requestId: "test_request",
    startedAt: new Date()
  };

  const response = await handler.handleRequest(request, context);

  assertEquals(response.data, undefined);
  assertEquals(Array.isArray(response.errors), true);
  assertEquals(response.errors!.length > 0, true);
});

// --- Transaction identity (HTTP transaction routes, stage 1) ---

Ende.test("Transaction Manager - ids are unguessable", () => {
  const manager = new TransactionManager();
  const ids = new Set<string>();

  for (let i = 0; i < 200; i++) {
    const { id } = manager.beginTransaction("session_001");
    // `txn_<epoch>_<Math.random>` leaked wall-clock time and was trivially
    // guessable; the id is a bearer token over HTTP now.
    assertEquals(/^txn_\d+_/.test(id), false);
    assertEquals(id.startsWith("txn_"), true);
    ids.add(id);
  }

  assertEquals(ids.size, 200);
});

Ende.test("Transaction Manager - records the owning user when given one", () => {
  const manager = new TransactionManager();

  const owned = manager.beginTransaction("session_001", { ownerUserId: "user_42" });
  assertEquals(owned.ownerUserId, "user_42");

  // Auth disabled: no owner recorded, the token alone is the capability.
  const anonymous = manager.beginTransaction("session_001");
  assertEquals(anonymous.ownerUserId, undefined);
});

Ende.test("Transaction Manager - ensureBegun resolves without a pool", async () => {
  const manager = new TransactionManager();
  const transaction = manager.beginTransaction("session_001");

  await manager.ensureBegun(transaction.id);
  assertEquals(manager.getTransaction(transaction.id) !== null, true);
});

Ende.test("Transaction Manager - ensureBegun rejects an unknown id", async () => {
  const manager = new TransactionManager();
  let threw = false;

  try {
    await manager.ensureBegun("txn_does_not_exist");
  } catch {
    threw = true;
  }

  assertEquals(threw, true);
});

// --- Phase 7: pool size and request body limit come from the server config ---

/** The pool the protocol handler built for `databaseUrl` (never connected: `initialize()` is not called). */
function handlerPool(server: DiscServer): ConnectionPool {
  // ende-lint-ignore no-explicit-any
  const pool = (server as any).protocolHandler.pool as ConnectionPool | undefined;
  if (!pool) {
    throw new Error("the protocol handler has no pool");
  }
  return pool;
}

Ende.test("Server Config - S6: the protocol handler's pool is capped by maxConnections", () => {
  const server = new DiscServer({ databaseUrl: "postgresql://localhost:5432/never_connected", maxConnections: 7, protocol: "full" });
  assertEquals(handlerPool(server).getMaxConnections(), 7);
});

Ende.test("Server Config - S6: the default maxConnections (100) reaches the pool", () => {
  const server = new DiscServer({ databaseUrl: "postgresql://localhost:5432/never_connected", protocol: "full" });
  assertEquals(handlerPool(server).getMaxConnections(), 100);
});

Ende.test("Server Config - S6: a handler built on its own keeps its own default of 10", () => {
  const handler = new FullProtocolHandler({ databaseUrl: "postgresql://localhost:5432/never_connected" });
  // ende-lint-ignore no-explicit-any
  assertEquals(((handler as any).pool as ConnectionPool).getMaxConnections(), 10);
});

Ende.test("Server Config - the protocol defaults to the full compiler; \"simple\" is an explicit opt-in", () => {
  // The simple handler enforces no access policies, so an undefined `protocol`
  // must not select it. This matches the env path (`DISC_PROTOCOL` unset → full).
  assertInstanceOf(new DiscServer({}).getProtocolHandler(), FullProtocolHandler);
  assertInstanceOf(new DiscServer().getProtocolHandler(), FullProtocolHandler);
  assertInstanceOf(new DiscServer({ protocol: "full" }).getProtocolHandler(), FullProtocolHandler);
  assertInstanceOf(new DiscServer({ protocol: "simple" }).getProtocolHandler(), SimpleEdgeQLProtocolHandler);
});

Ende.test("Server Config - maxRequestBodyBytes lands on the server config", () => {
  assertEquals(new DiscServer({ maxRequestBodyBytes: 123456 }).get_config().maxRequestBodyBytes, 123456);
  assertEquals(new DiscServer({}).get_config().maxRequestBodyBytes, undefined);
});

Ende.test("Server Config - buildEnvOptions reads DISC_MAX_REQUEST_BODY_BYTES; unset or invalid leaves it undefined", () => {
  const env = new EnvMock();
  try {
    env.clear("DISC_MAX_REQUEST_BODY_BYTES");
    assertEquals(buildEnvOptions().maxRequestBodyBytes, undefined);

    env.set("DISC_MAX_REQUEST_BODY_BYTES", "8388608");
    assertEquals(buildEnvOptions().maxRequestBodyBytes, 8388608);

    for (const invalid of ["0", "-1", "lots", ""]) {
      env.set("DISC_MAX_REQUEST_BODY_BYTES", invalid);
      assertEquals(buildEnvOptions().maxRequestBodyBytes, undefined, JSON.stringify(invalid));
    }
  } finally {
    env.restore();
  }
});

/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * `POST /auth/admin/users/lookup` — service-token-only endpoint that
 * answers another user’s email and whether it is verified.
 *
 * Drives the real dispatcher (`handleRequest`) over the in-memory
 * TestDatabase: the service credential is the only accepted caller (a
 * user JWT, a wrong token, or a server with no service token configured
 * all get 401), an unknown user is a 404, and the answer carries only
 * `email`, `emailVerified` and `id`.
 */

import { assertEquals } from "@ende/assert";
import { AuthRoutes } from "../auth/integration.ts";
import { AuthMiddleware } from "../auth/middleware.ts";
import { AuthProvider } from "../auth/provider.ts";
import { TestDatabase } from "../auth/test-database.ts";
import { HttpServer } from "./http.ts";
import type { ServerConfig } from "./types.ts";

const JWT_SECRET = "auth-lookup-user-tests-jwt-secret-32-bytes!";
const SERVICE_TOKEN = "auth-lookup-user-service-token-0123456789abcdef";

interface Harness {
  close(): Promise<void>;
  request(path: string, options?: { body?: unknown; token?: string; }): Promise<{ body: Record<string, unknown>; status: number; }>;
  unverifiedId: string;
  userToken: string;
  verifiedId: string;
}

async function createHarness(config: Partial<ServerConfig> = { serviceToken: SERVICE_TOKEN }): Promise<Harness> {
  const db = new TestDatabase();
  await db.connect();

  const provider = new AuthProvider({ bcryptRounds: 4, jwtSecret: JWT_SECRET }, db);
  await provider.initialize();
  const verified = await provider.register({ email: "verified@example.com", password: "TestPass123!" });
  const unverified = await provider.register({ email: "unverified@example.com", password: "TestPass123!" });
  /*** Registration marks users verified unless `requireEmailVerification` is on; unmark one ***/
  await db.execute("UPDATE users SET email_verified = FALSE WHERE email = ?", ["unverified@example.com"]);

  const middleware = new AuthMiddleware(provider);
  const routes = new AuthRoutes(provider, middleware, { rateLimiter: null });

  const server = new HttpServer({
    authMiddleware: middleware,
    authProvider: provider,
    authRoutes: routes,
    config: {
      databaseUrl: "postgresql://localhost:5432/test",
      enableAuth: true,
      enableCors: false,
      enableWebsockets: false,
      host: "127.0.0.1",
      jwtSecret: JWT_SECRET,
      maxConnections: 10,
      port: 0,
      requestTimeout: 5000,
      ...config
    },
    protocolHandler: {
      handleRequest: () => Promise.resolve({ data: [] }),
      validateRequest: () => []
    }
  });

  return {
    close: async () => {
      routes.dispose();
      await db.close();
    },
    request: async (path, options = {}) => {
      const headers: Record<string, string> = { "Content-Type": "application/json" };

      if (options.token)
        headers.Authorization = `Bearer ${options.token}`;

      const request = new Request(`http://127.0.0.1${path}`, {
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        headers,
        method: options.body === undefined ? "GET" : "POST"
      });
      const info = {
        completed: Promise.resolve(),
        remoteAddr: { hostname: "127.0.0.1", port: 40000, transport: "tcp" }
      } as unknown as Ende.ServeHandlerInfo;
      // ende-lint-ignore no-explicit-any
      const response: Response = await (server as any).handleRequest(request, info);
      const text = await response.text();

      return { body: text ? JSON.parse(text) : {}, status: response.status };
    },
    unverifiedId: unverified.user.id,
    userToken: verified.token,
    verifiedId: verified.user.id
  };
}

const LOOKUP_PATH = "/auth/admin/users/lookup";

Ende.test("auth lookup user: the service token reads a verified user’s email", async () => {
  const harness = await createHarness();

  try {
    const { body, status } = await harness.request(LOOKUP_PATH, { body: { userId: harness.verifiedId }, token: SERVICE_TOKEN });
    assertEquals(status, 200);
    assertEquals(body, { email: "verified@example.com", emailVerified: true, id: harness.verifiedId });
  } finally {
    await harness.close();
  }
});

Ende.test("auth lookup user: the service token reads an unverified user’s email", async () => {
  const harness = await createHarness();

  try {
    const { body, status } = await harness.request(LOOKUP_PATH, { body: { userId: harness.unverifiedId }, token: SERVICE_TOKEN });
    assertEquals(status, 200);
    assertEquals(body, { email: "unverified@example.com", emailVerified: false, id: harness.unverifiedId });
  } finally {
    await harness.close();
  }
});

Ende.test("auth lookup user: works when requireAuth is on", async () => {
  const harness = await createHarness({ requireAuth: true, serviceToken: SERVICE_TOKEN });

  try {
    const { status } = await harness.request(LOOKUP_PATH, { body: { userId: harness.verifiedId }, token: SERVICE_TOKEN });
    assertEquals(status, 200);
  } finally {
    await harness.close();
  }
});

Ende.test("auth lookup user: an unknown user is a 404", async () => {
  const harness = await createHarness();

  try {
    const { body, status } = await harness.request(LOOKUP_PATH, { body: { userId: "no-such-user" }, token: SERVICE_TOKEN });
    assertEquals(status, 404);
    assertEquals(body.code, "USER_NOT_FOUND");
  } finally {
    await harness.close();
  }
});

Ende.test("auth lookup user: a missing userId is a 400", async () => {
  const harness = await createHarness();

  try {
    const { body, status } = await harness.request(LOOKUP_PATH, { body: {}, token: SERVICE_TOKEN });
    assertEquals(status, 400);
    assertEquals(body.code, "MISSING_USER_ID");
  } finally {
    await harness.close();
  }
});

Ende.test("auth lookup user: requires the service token", async () => {
  const harness = await createHarness();

  try {
    for (
      const [label, token] of [
        ["no credential", undefined],
        ["a user JWT", harness.userToken],
        ["a wrong token", "not-the-service-token"]
      ] as const
    ) {
      const { body, status } = await harness.request(LOOKUP_PATH, { body: { userId: harness.verifiedId }, token });
      assertEquals(status, 401, `${label} must be rejected`);
      assertEquals(body, { error: "Service token required" }, `${label} must not see the user`);
    }
  } finally {
    await harness.close();
  }
});

Ende.test("auth lookup user: refused when no service token is configured", async () => {
  const harness = await createHarness({});

  try {
    const { body, status } = await harness.request(LOOKUP_PATH, { body: { userId: harness.verifiedId }, token: harness.userToken });
    assertEquals(status, 401);
    assertEquals(body, { error: "Service token required" });
  } finally {
    await harness.close();
  }
});

/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * Tests for the `POST /auth/verify/resend` HTTP route.
 *
 * The answer must be identical for an unverified, an already-verified
 * and an unknown email, so the route can't be used to probe account
 * state. Only the unverified account gets a new token (and with it an
 * `EmailVerificationRequested` event for the email listener).
 */

/*** NATIVE ------------------------------------------- ***/

import { assertEquals } from "@ende/assert";

/*** UTILITY ------------------------------------------ ***/

import { AuthMiddleware } from "./middleware.ts";
import { AuthProvider } from "./provider.ts";
import { AuthRoutes } from "./integration.ts";
import { TestDatabase } from "./test-database.ts";

/*** RUNTIME ------------------------------------------ ***/

Ende.test("POST /auth/verify/resend - unverified email gets a new link; the old one stops working", async () => {
  const { db, events, provider, routes } = await makeRoutes();

  try {
    const registered = await provider.register({ email: "pending@example.com", password: "ValidPass123!" });
    const original = registered.verificationToken!;
    events.length = 0;

    const res = await resend(routes, "pending@example.com");

    assertEquals(res.status, 200);
    assertEquals(await res.json(), SAME_ANSWER);
    assertEquals(events, ["EmailVerificationRequested"]);

    const stale = await routes.verifyEmail()(new Request(`http://localhost/auth/verify?token=${encodeURIComponent(original)}`));
    assertEquals(stale.status, 400);
    assertEquals((await stale.json()).code, "INVALID_TOKEN");
  } finally {
    await db.close();
  }
});

Ende.test("POST /auth/verify/resend - already-verified email gets the same answer and no email", async () => {
  const { db, events, provider, routes } = await makeRoutes();

  try {
    const registered = await provider.register({ email: "done@example.com", password: "ValidPass123!" });
    await provider.verifyEmail(registered.verificationToken!);
    events.length = 0;

    const res = await resend(routes, "done@example.com");

    assertEquals(res.status, 200);
    assertEquals(await res.json(), SAME_ANSWER);
    assertEquals(events, []);
  } finally {
    await db.close();
  }
});

Ende.test("POST /auth/verify/resend - unknown email gets the same answer and no email", async () => {
  const { db, events, routes } = await makeRoutes();

  try {
    const res = await resend(routes, "nobody@example.com");

    assertEquals(res.status, 200);
    assertEquals(await res.json(), SAME_ANSWER);
    assertEquals(events, []);
  } finally {
    await db.close();
  }
});

Ende.test("POST /auth/verify/resend - missing email is a 400", async () => {
  const { db, routes } = await makeRoutes();

  try {
    const res = await routes.resendVerification()(
      new Request("http://localhost/auth/verify/resend", {
        body: JSON.stringify({}),
        headers: { "content-type": "application/json" },
        method: "POST"
      })
    );

    assertEquals(res.status, 400);
    assertEquals(await res.json(), { error: "Email is required" });
  } finally {
    await db.close();
  }
});

/*** HELPER ------------------------------------------- ***/

/*** Same shape as `/auth/reset`: sent whether or not an email actually went out. ***/
const SAME_ANSWER = { message: "Verification email sent", success: true };

function resend(routes: AuthRoutes, email: string): Promise<Response> {
  return routes.resendVerification()(
    new Request("http://localhost/auth/verify/resend", {
      body: JSON.stringify({ email }),
      headers: { "content-type": "application/json" },
      method: "POST"
    })
  );
}

/*** Provider with verification on; `events` collects the type of every webhook it fires. ***/
async function makeRoutes(): Promise<{ db: TestDatabase; events: string[]; provider: AuthProvider; routes: AuthRoutes; }> {
  const db = new TestDatabase();
  await db.connect();

  const events: string[] = [];

  const fetchImpl = ((_input: string | URL | Request, init?: RequestInit) => {
    events.push(JSON.parse(String(init?.body)).eventType);
    return Promise.resolve(new Response(null, { status: 204 }));
  }) as typeof fetch;

  const provider = new AuthProvider(
    {
      bcryptRounds: 4,
      jwtSecret: "test-secret-key-32-bytes-minimum-len",
      requireEmailVerification: true,
      webhooks: [{ events: ["EmailVerificationRequested"], url: "http://hooks.test/" }]
    },
    db,
    { fetchImpl, synchronous: true }
  );

  await provider.initialize();

  const middleware = new AuthMiddleware(provider);
  const routes = new AuthRoutes(provider, middleware, { rateLimiter: null });

  return { db, events, provider, routes };
}

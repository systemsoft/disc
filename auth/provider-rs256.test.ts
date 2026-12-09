/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

// ende-lint-ignore-file no-explicit-any

/*** NATIVE ------------------------------------------- ***/

import { afterEach, beforeEach, describe, it } from "@ende/testing/bdd";
import { assert, assertEquals, assertExists, assertRejects } from "@ende/assert";

/*** UTILITY ------------------------------------------ ***/

import { AuthProvider } from "./provider.ts";
import { TestDatabase } from "./test-database.ts";
import type { AuthConfig } from "./types.ts";

/*** RUNTIME ------------------------------------------ ***/

/**
 * P3-04: RS256 (asymmetric-key) JWT signing tests. The HS256 path keeps
 * its dedicated suite in `provider.test.ts`; this file exercises only
 * the RS256-specific behavior — key import, sign+verify, cross-algorithm
 * rejection, and configuration error reporting.
 */

describe("AuthProvider — RS256", () => {
  let db: TestDatabase;
  let privatePem: string;
  let publicPem: string;

  beforeEach(async () => {
    db = new TestDatabase();
    await db.connect();

    const pair = await generateRsaPemPair();
    privatePem = pair.privatePem;
    publicPem = pair.publicPem;
  });

  afterEach(async () => {
    await db.close();
  });

  it("registers a user and mints an RS256 token", async () => {
    const provider = new AuthProvider(
      {
        bcryptRounds: 4,
        jwtAlgorithm: "RS256",
        jwtPrivateKey: privatePem,
        jwtPublicKey: publicPem
      },
      db as any
    );

    await provider.initialize();
    const response = await provider.register({ email: "rs@example.com", password: "SecurePass123!" });
    assertExists(response.token);
    /*** RS256 JWT header decodes to {"alg":"RS256","typ":"JWT"} ***/
    const headerB64 = response.token.split(".")[0];
    const header = JSON.parse(atob(headerB64.replace(/-/g, "+").replace(/_/g, "/")));
    assertEquals(header.alg, "RS256");
  });

  it("verifies its own RS256 tokens end-to-end", async () => {
    const provider = new AuthProvider(
      {
        bcryptRounds: 4,
        jwtAlgorithm: "RS256",
        jwtPrivateKey: privatePem,
        jwtPublicKey: publicPem
      },
      db as any
    );

    await provider.initialize();

    const response = await provider.register({ email: "verify@example.com", password: "SecurePass123!" });
    const payload = await provider.verifyToken(response.token);
    assertEquals(payload.email, "verify@example.com");
  });

  it("rejects HS256-signed tokens", async () => {
    /*** Mint an HS256 token from a parallel HS256 provider, then ask the RS256 provider to verify —
         must fail because the algorithm doesn’t match the imported key. Same DB instance is reused
         so the session row exists; only the signature check should fail. ***/
    const hsProvider = new AuthProvider({ bcryptRounds: 4, jwtSecret: "test-secret-key-for-testing-only-32+" }, db as any);
    await hsProvider.initialize();
    const hsResponse = await hsProvider.register({ email: "cross@example.com", password: "SecurePass123!" });

    const rsProvider = new AuthProvider(
      {
        bcryptRounds: 4,
        jwtAlgorithm: "RS256",
        jwtPrivateKey: privatePem,
        jwtPublicKey: publicPem
      },
      db as any
    );

    await rsProvider.initialize();
    await assertRejects(() => rsProvider.verifyToken(hsResponse.token));
  });

  it("the reverse: HS256 provider rejects RS256-signed tokens", async () => {
    const rsProvider = new AuthProvider(
      {
        bcryptRounds: 4,
        jwtAlgorithm: "RS256",
        jwtPrivateKey: privatePem,
        jwtPublicKey: publicPem
      },
      db as any
    );

    await rsProvider.initialize();
    const rsResponse = await rsProvider.register({ email: "rev@example.com", password: "SecurePass123!" });

    const hsProvider = new AuthProvider({ bcryptRounds: 4, jwtSecret: "test-secret-key-for-testing-only-32+" }, db as any);
    await hsProvider.initialize();
    await assertRejects(() => hsProvider.verifyToken(rsResponse.token));
  });

  it("throws when jwtPublicKey is missing under RS256", async () => {
    const provider = new AuthProvider(
      {
        bcryptRounds: 4,
        jwtAlgorithm: "RS256",
        jwtPrivateKey: privatePem
      },
      db as any
    );

    await assertRejects(() => provider.initialize(), Error, "jwtPublicKey");
  });

  it("throws when jwtPrivateKey is missing under RS256", async () => {
    const provider = new AuthProvider(
      {
        bcryptRounds: 4,
        jwtAlgorithm: "RS256",
        jwtPublicKey: publicPem
      },
      db as any
    );

    await assertRejects(() => provider.initialize(), Error, "jwtPrivateKey");
  });

  it("throws on malformed PEM armor", async () => {
    const provider = new AuthProvider(
      {
        bcryptRounds: 4,
        jwtAlgorithm: "RS256",
        jwtPrivateKey: "not a real pem block",
        jwtPublicKey: publicPem
      },
      db as any
    );

    await assertRejects(() => provider.initialize(), Error, "PEM key missing");
  });

  it("HS256 still requires jwtSecret (regression — config validation)", async () => {
    /*** No jwtSecret, no jwtAlgorithm → defaults to HS256 ***/
    const provider = new AuthProvider({ bcryptRounds: 4 } as AuthConfig, db as any);
    await assertRejects(() => provider.initialize(), Error, "jwtSecret");
  });

  it("dropping jwtAlgorithm preserves HS256 default behavior", async () => {
    const provider = new AuthProvider({ bcryptRounds: 4, jwtSecret: "test-secret-key-for-testing-only-32+" }, db as any);
    await provider.initialize();

    const response = await provider.register({ email: "default@example.com", password: "SecurePass123!" });
    const headerB64 = response.token.split(".")[0];
    const header = JSON.parse(atob(headerB64.replace(/-/g, "+").replace(/_/g, "/")));
    assertEquals(header.alg, "HS256");
    assert(response.token.length > 0);
  });
});

/*** HELPER ------------------------------------------- ***/

function derToPem(der: Uint8Array, label: string): string {
  let bin = "";

  for (let i = 0; i < der.length; i++) {
    bin += String.fromCharCode(der[i]);
  }

  const b64 = btoa(bin);
  const lines: string[] = [];

  for (let i = 0; i < b64.length; i += 64) {
    lines.push(b64.slice(i, i + 64));
  }

  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

async function generateRsaPemPair(): Promise<{ privatePem: string; publicPem: string; }> {
  const keyPair = await crypto.subtle.generateKey(
    {
      hash: "SHA-256",
      modulusLength: 2048,
      name: "RSASSA-PKCS1-v1_5",
      publicExponent: new Uint8Array([0x01, 0x00, 0x01])
    },
    true,
    ["sign", "verify"]
  );

  const privatePkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", keyPair.privateKey));
  const publicSpki = new Uint8Array(await crypto.subtle.exportKey("spki", keyPair.publicKey));

  return {
    privatePem: derToPem(privatePkcs8, "PRIVATE KEY"),
    publicPem: derToPem(publicSpki, "PUBLIC KEY")
  };
}

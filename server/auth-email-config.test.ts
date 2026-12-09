/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * Auth email — configuration side (`disc serve`).
 *
 * `DISC_SMTP_*`, `DISC_EMAIL_BASE_URL` and `DISC_AUTH_APP_NAME` are read by
 * `readAuthEmailEnv` (via `buildEnvOptions`), land on `authConfig`, and are
 * handed to the `AuthProvider` by `buildAuthConfig`. A half-configured
 * transport refuses to boot; nothing set keeps today’s behaviour.
 */

import { assert, assertEquals, assertRejects, assertStringIncludes, assertThrows } from "@ende/assert";
import { AuthRoutes } from "../auth/integration.ts";
import { AuthMiddleware } from "../auth/middleware.ts";
import { AuthProvider } from "../auth/provider.ts";
import { TestDatabase } from "../auth/test-database.ts";
import { EnvMock } from "../tests/test-utils.ts";
import { buildAuthConfig, buildEnvOptions, readAuthEmailEnv } from "./server.ts";

const EMAIL_ENV_KEYS = [
  "DISC_AUTH_APP_NAME",
  "DISC_EMAIL_BASE_URL",
  "DISC_REQUIRE_EMAIL_VERIFICATION",
  "DISC_SMTP_FROM",
  "DISC_SMTP_HOST",
  "DISC_SMTP_PASSWORD",
  "DISC_SMTP_PORT",
  "DISC_SMTP_SECURE",
  "DISC_SMTP_USER"
];

const JWT_SECRET = "auth-email-config-test-secret-0123456789abcdef";
const SMTP_PASSWORD = "smtp-pass-do-not-log-0123";

/*** Run `fn` with every email env var cleared, then `vars` applied. ***/
function withEmailEnv<T>(vars: Record<string, string>, fn: () => T): T {
  const env = new EnvMock();
  try {
    for (const key of EMAIL_ENV_KEYS)
      env.clear(key);

    for (const [key, value] of Object.entries(vars))
      env.set(key, value);

    return fn();
  } finally {
    env.restore();
  }
}

function errorMessage(vars: Record<string, string>): string {
  return withEmailEnv(vars, () => assertThrows(() => readAuthEmailEnv(), Error).message);
}

/*** ENV PARSING ------------------------------------- ***/

Ende.test("auth email config: nothing set leaves authConfig untouched", () => {
  withEmailEnv({}, () => {
    assertEquals(readAuthEmailEnv(), {});
    assertEquals(buildEnvOptions().authConfig, undefined);
  });
});

Ende.test("auth email config: empty values (the deploy env template) count as unset", () => {
  const empty = Object.fromEntries(EMAIL_ENV_KEYS.map(key => [key, ""]));

  withEmailEnv(empty, () => {
    assertEquals(readAuthEmailEnv(), {});
    assertEquals(buildEnvOptions().authConfig, undefined);
  });
});

Ende.test("auth email config: everything set builds smtp, base URL and branding", () => {
  withEmailEnv({
    DISC_AUTH_APP_NAME: "EOL",
    DISC_EMAIL_BASE_URL: "https://app.example.com",
    DISC_SMTP_FROM: "EOL <no-reply@example.com>",
    DISC_SMTP_HOST: "smtp.example.com",
    DISC_SMTP_PASSWORD: SMTP_PASSWORD,
    DISC_SMTP_PORT: "465",
    DISC_SMTP_SECURE: "true",
    DISC_SMTP_USER: "no-reply@example.com"
  }, () => {
    const expected = {
      branding: { appName: "EOL" },
      emailBaseUrl: "https://app.example.com",
      smtp: {
        auth: { pass: SMTP_PASSWORD, user: "no-reply@example.com" },
        from: "EOL <no-reply@example.com>",
        host: "smtp.example.com",
        port: 465,
        secure: true
      }
    };

    assertEquals(readAuthEmailEnv(), expected);
    assertEquals(buildEnvOptions().authConfig, expected);
  });
});

Ende.test("auth email config: host + from + base URL is enough (port/secure/auth fall back to SMTP defaults)", () => {
  withEmailEnv({
    DISC_EMAIL_BASE_URL: "http://localhost:5173",
    DISC_SMTP_FROM: "no-reply@example.com",
    DISC_SMTP_HOST: "localhost"
  }, () => {
    assertEquals(readAuthEmailEnv(), {
      emailBaseUrl: "http://localhost:5173",
      smtp: { from: "no-reply@example.com", host: "localhost" }
    });
  });
});

Ende.test("auth email config: DISC_SMTP_SECURE=false is kept, not dropped", () => {
  withEmailEnv({
    DISC_EMAIL_BASE_URL: "https://app.example.com",
    DISC_SMTP_FROM: "no-reply@example.com",
    DISC_SMTP_HOST: "smtp.example.com",
    DISC_SMTP_SECURE: "no"
  }, () => {
    assertEquals(readAuthEmailEnv().smtp?.secure, false);
  });
});

Ende.test("auth email config: base URL alone is allowed (NoopMailer dry run)", () => {
  withEmailEnv({ DISC_EMAIL_BASE_URL: "https://app.example.com" }, () => {
    assertEquals(readAuthEmailEnv(), { emailBaseUrl: "https://app.example.com" });
  });
});

Ende.test("auth email config: app name alone sets branding only", () => {
  withEmailEnv({ DISC_AUTH_APP_NAME: "EOL" }, () => {
    assertEquals(readAuthEmailEnv(), { branding: { appName: "EOL" } });
  });
});

/*** FAIL FAST --------------------------------------- ***/

Ende.test("auth email config: host without from is refused", () => {
  const message = errorMessage({
    DISC_EMAIL_BASE_URL: "https://app.example.com",
    DISC_SMTP_HOST: "smtp.example.com"
  });

  assertStringIncludes(message, "DISC_SMTP_FROM");
});

Ende.test("auth email config: SMTP settings without a host are refused", () => {
  const message = errorMessage({
    DISC_EMAIL_BASE_URL: "https://app.example.com",
    DISC_SMTP_FROM: "no-reply@example.com",
    DISC_SMTP_PORT: "587"
  });

  assertStringIncludes(message, "DISC_SMTP_HOST");
});

Ende.test("auth email config: SMTP without a base URL is refused", () => {
  const message = errorMessage({
    DISC_SMTP_FROM: "no-reply@example.com",
    DISC_SMTP_HOST: "smtp.example.com"
  });

  assertStringIncludes(message, "DISC_EMAIL_BASE_URL");
});

Ende.test("auth email config: user without password (and the reverse) is refused", () => {
  const base = {
    DISC_EMAIL_BASE_URL: "https://app.example.com",
    DISC_SMTP_FROM: "no-reply@example.com",
    DISC_SMTP_HOST: "smtp.example.com"
  };

  assertStringIncludes(errorMessage({ ...base, DISC_SMTP_USER: "u" }), "DISC_SMTP_PASSWORD");
  assertStringIncludes(errorMessage({ ...base, DISC_SMTP_PASSWORD: SMTP_PASSWORD }), "DISC_SMTP_USER");
});

Ende.test("auth email config: a non-numeric or out-of-range port is refused", () => {
  const base = {
    DISC_EMAIL_BASE_URL: "https://app.example.com",
    DISC_SMTP_FROM: "no-reply@example.com",
    DISC_SMTP_HOST: "smtp.example.com"
  };

  assertStringIncludes(errorMessage({ ...base, DISC_SMTP_PORT: "smtp" }), "DISC_SMTP_PORT");
  assertStringIncludes(errorMessage({ ...base, DISC_SMTP_PORT: "70000" }), "DISC_SMTP_PORT");
  assertStringIncludes(errorMessage({ ...base, DISC_SMTP_PORT: "0" }), "DISC_SMTP_PORT");
});

Ende.test("auth email config: an unrecognised DISC_SMTP_SECURE value is refused", () => {
  const message = errorMessage({
    DISC_EMAIL_BASE_URL: "https://app.example.com",
    DISC_SMTP_FROM: "no-reply@example.com",
    DISC_SMTP_HOST: "smtp.example.com",
    DISC_SMTP_SECURE: "tls"
  });

  assertStringIncludes(message, "DISC_SMTP_SECURE");
});

Ende.test("auth email config: a base URL that isn't an absolute http(s) URL is refused", () => {
  for (const bad of ["app.example.com", "ftp://app.example.com", "javascript:alert(1)", "/auth"]) {
    const message = errorMessage({ DISC_EMAIL_BASE_URL: bad });
    assertStringIncludes(message, "DISC_EMAIL_BASE_URL");
  }
});

Ende.test("auth email config: errors never echo the SMTP password", () => {
  const message = errorMessage({
    DISC_SMTP_PASSWORD: SMTP_PASSWORD,
    DISC_SMTP_USER: "u"
  });

  assert(!message.includes(SMTP_PASSWORD), "the SMTP password must not appear in the error message");
});

Ende.test("auth email config: buildEnvOptions fails fast on a half-configured transport", () => {
  withEmailEnv({ DISC_SMTP_HOST: "smtp.example.com" }, () => {
    assertThrows(() => buildEnvOptions(), Error, "DISC_SMTP_FROM");
  });
});

/*** EMAIL VERIFICATION ------------------------------ ***/

Ende.test("auth email config: DISC_REQUIRE_EMAIL_VERIFICATION=true with a base URL turns verification on", () => {
  withEmailEnv({
    DISC_EMAIL_BASE_URL: "https://app.example.com",
    DISC_REQUIRE_EMAIL_VERIFICATION: "true"
  }, () => {
    const expected = { emailBaseUrl: "https://app.example.com", requireEmailVerification: true };

    assertEquals(readAuthEmailEnv(), expected);
    assertEquals(buildEnvOptions().authConfig, expected);
    assertEquals(buildAuthConfig({ authConfig: buildEnvOptions().authConfig, jwtSecret: JWT_SECRET }).requireEmailVerification, true);
  });
});

Ende.test("auth email config: DISC_REQUIRE_EMAIL_VERIFICATION unset, empty or false leaves verification off", () => {
  for (const value of [undefined, "", "false", "0", "no"]) {
    const vars: Record<string, string> = { DISC_EMAIL_BASE_URL: "https://app.example.com" };

    if (value !== undefined)
      vars.DISC_REQUIRE_EMAIL_VERIFICATION = value;

    withEmailEnv(vars, () => {
      assertEquals(readAuthEmailEnv(), { emailBaseUrl: "https://app.example.com" }, `value ${JSON.stringify(value)}`);
    });
  }

  withEmailEnv({ DISC_REQUIRE_EMAIL_VERIFICATION: "false" }, () => {
    assertEquals(buildEnvOptions().authConfig, undefined);
  });
});

Ende.test("auth email config: DISC_REQUIRE_EMAIL_VERIFICATION without DISC_EMAIL_BASE_URL is refused", () => {
  const message = errorMessage({ DISC_REQUIRE_EMAIL_VERIFICATION: "true" });

  assertStringIncludes(message, "DISC_REQUIRE_EMAIL_VERIFICATION");
  assertStringIncludes(message, "DISC_EMAIL_BASE_URL");

  withEmailEnv({ DISC_REQUIRE_EMAIL_VERIFICATION: "1" }, () => {
    assertThrows(() => buildEnvOptions(), Error, "DISC_EMAIL_BASE_URL");
  });
});

Ende.test("auth email config: an unrecognised DISC_REQUIRE_EMAIL_VERIFICATION value is refused", () => {
  const message = errorMessage({
    DISC_EMAIL_BASE_URL: "https://app.example.com",
    DISC_REQUIRE_EMAIL_VERIFICATION: "required"
  });

  assertStringIncludes(message, "DISC_REQUIRE_EMAIL_VERIFICATION");
});

/*** REACHING THE AUTH PROVIDER ---------------------- ***/

Ende.test("auth email config: buildAuthConfig hands smtp, base URL and branding to the provider config", () => {
  const smtp = { from: "no-reply@example.com", host: "smtp.example.com", port: 2525 };
  const authConfig = buildAuthConfig({
    authConfig: {
      branding: { appName: "EOL" },
      emailBaseUrl: "https://app.example.com",
      jwtIssuer: "disc",
      smtp
    },
    jwtSecret: JWT_SECRET
  });

  assertEquals(authConfig.smtp, smtp);
  assertEquals(authConfig.emailBaseUrl, "https://app.example.com");
  assertEquals(authConfig.branding, { appName: "EOL" });
  assertEquals(authConfig.jwtIssuer, "disc");
  assertEquals(authConfig.jwtSecret, JWT_SECRET);
});

Ende.test("auth email config: buildAuthConfig without email settings matches the pre-email shape", () => {
  const authConfig = buildAuthConfig({ jwtSecret: JWT_SECRET });

  assertEquals(authConfig.smtp, undefined);
  assertEquals(authConfig.emailBaseUrl, undefined);
  assertEquals(authConfig.branding, undefined);
  assertEquals(authConfig.jwtSecret, JWT_SECRET);
});

type FakeMessage = { auth?: string; data: string; };

/*** Minimal plaintext SMTP server: no STARTTLS, AUTH PLAIN, captures `count` messages (one per
     connection, served in turn). ***/
function startFakeSmtp(count = 1): { port: number; received: Promise<FakeMessage[]>; } {
  const listener = Ende.listen({ hostname: "127.0.0.1", port: 0 });
  const port = (listener.addr as Ende.NetAddr).port;

  const received = (async () => {
    const messages: FakeMessage[] = [];

    for (let i = 0; i < count; i++)
      messages.push(await serveFakeSmtpConnection(await listener.accept()));

    listener.close();
    return messages;
  })();

  return { port, received };
}

async function serveFakeSmtpConnection(conn: Ende.Conn): Promise<FakeMessage> {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const reply = (line: string) => conn.write(encoder.encode(line + "\r\n"));

  let buffer = "";
  let inData = false;
  let data = "";
  let auth: string | undefined;

  await reply("220 fake ESMTP");

  const chunk = new Uint8Array(4096);

  while (true) {
    const n = await conn.read(chunk);

    if (n === null)
      break;

    buffer += decoder.decode(chunk.subarray(0, n));

    let idx: number;

    while ((idx = buffer.indexOf("\r\n")) !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);

      if (inData) {
        if (line === ".") {
          inData = false;
          await reply("250 queued");
        } else {
          data += line + "\n";
        }

        continue;
      }

      const verb = line.split(" ")[0].toUpperCase();

      if (verb === "EHLO") {
        await reply("250-fake");
        await reply("250 AUTH PLAIN");
      } else if (verb === "AUTH") {
        auth = line;
        await reply("235 ok");
      } else if (verb === "DATA") {
        inData = true;
        await reply("354 go");
      } else if (verb === "QUIT") {
        await reply("221 bye");
        conn.close();
        return { auth, data };
      } else {
        await reply("250 ok");
      }
    }
  }

  conn.close();
  return { auth, data };
}

Ende.test("auth email config: a password reset is delivered over SMTP with the configured link, sender and app name", async () => {
  const smtp = startFakeSmtp();

  const options = withEmailEnv({
    DISC_AUTH_APP_NAME: "EOL",
    DISC_EMAIL_BASE_URL: "https://app.example.com/",
    DISC_SMTP_FROM: "EOL <no-reply@example.com>",
    DISC_SMTP_HOST: "127.0.0.1",
    DISC_SMTP_PASSWORD: SMTP_PASSWORD,
    DISC_SMTP_PORT: String(smtp.port),
    DISC_SMTP_USER: "mailer"
  }, () => buildEnvOptions());

  const db = new TestDatabase();
  await db.connect();

  const provider = new AuthProvider(
    { ...buildAuthConfig({ authConfig: options.authConfig, jwtSecret: JWT_SECRET }), bcryptRounds: 4 },
    db
  );

  await provider.initialize();
  await provider.register({ email: "ada@example.com", password: "ValidPass123!" });

  const token = await provider.resetPasswordRequest("ada@example.com");
  assert(token.length > 0, "expected a reset token");

  const [{ auth, data }] = await smtp.received;
  await db.close();

  const expectedAuth = btoa(`\u0000mailer\u0000${SMTP_PASSWORD}`);
  assertEquals(auth, `AUTH PLAIN ${expectedAuth}`);
  assertStringIncludes(data, "From: EOL <no-reply@example.com>");
  assertStringIncludes(data, "To: ada@example.com");
  assertStringIncludes(data, "Subject: Reset your EOL password");
  assertStringIncludes(data, `https://app.example.com/auth/reset?token=${encodeURIComponent(token)}`);
});

Ende.test("auth email config: with verification required, register mails a verify link and a resend mails a new one that retires it", async () => {
  const smtp = startFakeSmtp(2);

  const options = withEmailEnv({
    DISC_EMAIL_BASE_URL: "https://app.example.com",
    DISC_REQUIRE_EMAIL_VERIFICATION: "true",
    DISC_SMTP_FROM: "EOL <no-reply@example.com>",
    DISC_SMTP_HOST: "127.0.0.1",
    DISC_SMTP_PORT: String(smtp.port)
  }, () => buildEnvOptions());

  const db = new TestDatabase();
  await db.connect();

  try {
    const provider = new AuthProvider(
      { ...buildAuthConfig({ authConfig: options.authConfig, jwtSecret: JWT_SECRET }), bcryptRounds: 4 },
      db
    );

    await provider.initialize();

    const routes = new AuthRoutes(provider, new AuthMiddleware(provider), { rateLimiter: null });
    const registered = await provider.register({ email: "ada@example.com", password: "ValidPass123!" });
    const original = registered.verificationToken!;

    await assertRejects(
      () => provider.login({ email: "ada@example.com", password: "ValidPass123!" }),
      Error,
      "Email not verified"
    );

    const resent = await routes.resendVerification()(
      new Request("http://localhost/auth/verify/resend", {
        body: JSON.stringify({ email: "ada@example.com" }),
        headers: { "content-type": "application/json" },
        method: "POST"
      })
    );

    assertEquals(resent.status, 200);
    await resent.body?.cancel();

    const messages = (await smtp.received).map(m => m.data);
    const linkPrefix = "https://app.example.com/auth/verify?token=";
    const tokens = messages.map(data => {
      const start = data.indexOf(linkPrefix);
      assert(start !== -1, "expected a verify link in every message");
      return decodeURIComponent(data.slice(start + linkPrefix.length).match(/^[^\s"<&]+/)![0]);
    });

    assert(tokens.includes(original), "register should mail the original link");

    const fresh = tokens.find(token => token !== original);
    assert(fresh, "the resend should mail a different link");

    for (const data of messages)
      assertStringIncludes(data, "To: ada@example.com");

    const verify = (token: string) => routes.verifyEmail()(new Request(`http://localhost/auth/verify?token=${encodeURIComponent(token)}`));

    const stale = await verify(original);
    assertEquals(stale.status, 400);
    assertEquals((await stale.json()).code, "INVALID_TOKEN");

    const ok = await verify(fresh);
    assertEquals(ok.status, 200);
    assertEquals(await ok.json(), { success: true });

    const session = await provider.login({ email: "ada@example.com", password: "ValidPass123!" });
    assert("token" in session, "login should succeed once verified");
  } finally {
    await db.close();
  }
});

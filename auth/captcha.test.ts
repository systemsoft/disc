/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * Tests for the pluggable captcha gate.
 * (gh/geldata#7341)
 */

/*** NATIVE ------------------------------------------- ***/

import { assert, assertEquals } from "@ende/assert";

/*** UTILITY ------------------------------------------ ***/

import {
  createCaptchaVerifier,
  NoopCaptchaVerifier,
  RemoteCaptchaVerifier,
  type CaptchaConfig
} from "./captcha.ts";

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

/*** RUNTIME ------------------------------------------ ***/

/*** NoopCaptchaVerifier ***/

Ende.test("NoopCaptchaVerifier — never gates and always succeeds", async () => {
  const v = new NoopCaptchaVerifier();

  assertEquals(v.isGated("register"), false);
  assertEquals(v.isGated("login"), false);
  assertEquals(v.isGated("magicLink"), false);
  assertEquals(v.isGated("magicCode"), false);
  assertEquals(v.isGated("passwordReset"), false);

  const result = await v.verify("any-token");
  assertEquals(result.success, true);
});

/*** createCaptchaVerifier factory ***/

Ende.test("createCaptchaVerifier — returns NoopCaptchaVerifier when config omitted", () => {
  const v = createCaptchaVerifier(undefined);
  assert(v instanceof NoopCaptchaVerifier);
});

Ende.test("createCaptchaVerifier — returns RemoteCaptchaVerifier when configured", () => {
  const v = createCaptchaVerifier({ provider: "hcaptcha", secret: "x" });
  assert(v instanceof RemoteCaptchaVerifier);
});

Ende.test("RemoteCaptchaVerifier — verifies with the global fetch when none is injected", async () => {
  const provider = Ende.serve({ hostname: "127.0.0.1", onListen() {}, port: 0 }, () => Response.json({ success: true }));

  try {
    const verifyUrl = `http://127.0.0.1:${provider.addr.port}/`;
    const v = new RemoteCaptchaVerifier({ provider: "hcaptcha", secret: "x", verifyUrl });

    assertEquals(await v.verify("token"), { success: true });
  } finally {
    await provider.shutdown();
  }
});

/*** isGated / gate config ***/

Ende.test("RemoteCaptchaVerifier — default gate is register + login only", () => {
  const v = new RemoteCaptchaVerifier({ provider: "hcaptcha", secret: "x" });

  assertEquals(v.isGated("register"), true);
  assertEquals(v.isGated("login"), true);
  assertEquals(v.isGated("magicLink"), false);
  assertEquals(v.isGated("magicCode"), false);
  assertEquals(v.isGated("passwordReset"), false);
});

Ende.test("RemoteCaptchaVerifier — explicit gate config narrows or expands", () => {
  const v = new RemoteCaptchaVerifier({
    gate: ["login", "magicLink"],
    provider: "turnstile",
    secret: "x"
  });

  assertEquals(v.isGated("register"), false);
  assertEquals(v.isGated("login"), true);
  assertEquals(v.isGated("magicLink"), true);
  assertEquals(v.isGated("magicCode"), false);
});

/*** Happy path ***/

Ende.test("RemoteCaptchaVerifier — happy path POSTs form-encoded body and parses success", async () => {
  const { calls, fetchImpl } = makeFetch(() =>
    new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    })
  );

  const v = new RemoteCaptchaVerifier({ provider: "hcaptcha", secret: "shh" }, { fetchImpl });
  const result = await v.verify("user-token", "203.0.113.5");

  assertEquals(result.success, true);
  assertEquals(calls.length, 1);
  assertEquals(calls[0].url, "https://api.hcaptcha.com/siteverify");
  assertEquals(calls[0].method, "POST");
  assertEquals(calls[0].headers["content-type"], "application/x-www-form-urlencoded");

  const params = new URLSearchParams(calls[0].body);

  assertEquals(params.get("secret"), "shh");
  assertEquals(params.get("response"), "user-token");
  assertEquals(params.get("remoteip"), "203.0.113.5");
});

Ende.test("RemoteCaptchaVerifier — omits remoteip when not provided", async () => {
  const { calls, fetchImpl } = makeFetch(() => new Response(JSON.stringify({ success: true }), { status: 200 }));
  const v = new RemoteCaptchaVerifier({ provider: "hcaptcha", secret: "shh" }, { fetchImpl });
  await v.verify("token");

  const params = new URLSearchParams(calls[0].body);
  assertEquals(params.has("remoteip"), false);
});

/*** Provider URL routing ***/

Ende.test("RemoteCaptchaVerifier — turnstile uses Cloudflare verify URL by default", async () => {
  const { calls, fetchImpl } = makeFetch(() => new Response(JSON.stringify({ success: true }), { status: 200 }));
  const v = new RemoteCaptchaVerifier({ provider: "turnstile", secret: "shh" }, { fetchImpl });

  await v.verify("token");
  assertEquals(calls[0].url, "https://challenges.cloudflare.com/turnstile/v0/siteverify");
});

Ende.test("RemoteCaptchaVerifier — verifyUrl override wins", async () => {
  const { calls, fetchImpl } = makeFetch(() => new Response(JSON.stringify({ success: true }), { status: 200 }));

  const v = new RemoteCaptchaVerifier(
    {
      provider: "hcaptcha",
      secret: "shh",
      verifyUrl: "https://hcaptcha.example.com/verify"
    },
    { fetchImpl }
  );

  await v.verify("token");
  assertEquals(calls[0].url, "https://hcaptcha.example.com/verify");
});

/*** Failure modes ***/

Ende.test("RemoteCaptchaVerifier — non-2xx response returns failure", async () => {
  const { fetchImpl } = makeFetch(() => new Response("nope", { status: 502 }));
  const v = new RemoteCaptchaVerifier({ provider: "hcaptcha", secret: "x" }, { fetchImpl });
  const result = await v.verify("token");

  assertEquals(result.success, false);
  assertEquals(result.errorCodes, ["non-2xx-response"]);
});

Ende.test("RemoteCaptchaVerifier — fetch throw is folded into network-error result", async () => {
  const fetchImpl = (() => Promise.reject(new Error("ECONNREFUSED"))) as typeof fetch;
  const v = new RemoteCaptchaVerifier({ provider: "hcaptcha", secret: "x" }, { fetchImpl });
  const result = await v.verify("token");

  assertEquals(result.success, false);
  assertEquals(result.errorCodes, ["network-error"]);
});

Ende.test("RemoteCaptchaVerifier — timeout aborts and returns network-error", async () => {
  const fetchImpl = ((_url: string | URL | Request, init?: RequestInit) => {
    return new Promise<Response>((_resolve, reject) => {
      const sig = init?.signal;

      if (sig) {
        sig.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
        });
      }
    });
  }) as typeof fetch;

  const v = new RemoteCaptchaVerifier({ provider: "hcaptcha", secret: "x", timeoutMs: 10 }, { fetchImpl });
  const result = await v.verify("token");

  assertEquals(result.success, false);
  assertEquals(result.errorCodes, ["network-error"]);
});

Ende.test("RemoteCaptchaVerifier — provider success: false propagates with error codes", async () => {
  const { fetchImpl } = makeFetch(() =>
    new Response(
      JSON.stringify({
        success: false,
        "error-codes": ["invalid-input-response"]
      }),
      { status: 200 }
    )
  );

  const v = new RemoteCaptchaVerifier({ provider: "hcaptcha", secret: "x" }, { fetchImpl });
  const result = await v.verify("token");

  assertEquals(result.success, false);
  assertEquals(result.errorCodes, ["invalid-input-response"]);
});

/*** Config sanity ***/

Ende.test("RemoteCaptchaVerifier — config object literal type sanity", () => {
  const cfg: CaptchaConfig = {
    gate: ["register", "login", "magicLink", "magicCode", "passwordReset"],
    provider: "hcaptcha",
    secret: "x",
    timeoutMs: 1234,
    verifyUrl: "https://example.com/verify"
  };

  const v = new RemoteCaptchaVerifier(cfg);
  assertEquals(v.isGated("passwordReset"), true);
});

/*** HELPER ------------------------------------------- ***/

function makeFetch(
  responder: (req: CapturedRequest) => Response | Promise<Response>
): { calls: CapturedRequest[]; fetchImpl: typeof fetch; } {
  const calls: CapturedRequest[] = [];

  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ?
      input :
      input instanceof URL ?
      input.toString() :
      input.url;
    const headers: Record<string, string> = {};

    if (init?.headers instanceof Headers) {
      init.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
    } else if (init?.headers) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        headers[k.toLowerCase()] = v;
      }
    }

    const captured: CapturedRequest = {
      body: typeof init?.body === "string" ? init.body : "",
      headers,
      method: init?.method ?? "GET",
      url
    };

    calls.push(captured);
    return Promise.resolve(responder(captured));
  }) as typeof fetch;

  return { calls, fetchImpl };
}

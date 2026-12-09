/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * Tests for `auth/branding.ts` — config-time validation of
 * `AuthConfig.branding` and `AuthConfig.magicLinkUrlTemplate` plus
 * the runtime URL builder. (gh/geldata#7938 / #8028 / #6731 / #6732)
 */

/*** NATIVE ------------------------------------------- ***/

import { assertEquals, assertThrows } from "@ende/assert";

/*** UTILITY ------------------------------------------ ***/

import {
  buildMagicLinkUrl,
  validateBranding,
  validateMagicLinkUrlTemplate
} from "./branding.ts";

/*** RUNTIME ------------------------------------------ ***/

/*** validateBranding: appName ***/

Ende.test("validateBranding accepts undefined (opt-out)", () => {
  validateBranding(undefined);
});

Ende.test("validateBranding accepts empty object", () => {
  validateBranding({});
});

Ende.test("validateBranding accepts a typical appName", () => {
  validateBranding({ appName: "Acme Corp" });
});

Ende.test("validateBranding rejects empty-string appName", () => {
  assertThrows(() => validateBranding({ appName: "" }), Error, "non-empty string");
});

Ende.test("validateBranding rejects appName > 80 chars", () => {
  const tooLong = "x".repeat(81);
  assertThrows(() => validateBranding({ appName: tooLong }), Error, "exceeds 80 chars");
});

Ende.test("validateBranding rejects CR/LF in appName (header-splice attack)", () => {
  assertThrows(() => validateBranding({ appName: "Acme\r\nBcc: attacker@evil" }), Error, "control characters");
});

Ende.test("validateBranding rejects bare \\r in appName", () => {
  assertThrows(() => validateBranding({ appName: "Acme\rspliced" }), Error, "control characters");
});

Ende.test("validateBranding rejects bare \\n in appName", () => {
  assertThrows(() => validateBranding({ appName: "Acme\nspliced" }), Error, "control characters");
});

Ende.test("validateBranding rejects NUL in appName", () => {
  assertThrows(() => validateBranding({ appName: "Acme\x00null" }), Error, "control characters");
});

Ende.test("validateBranding allows tab in appName", () => {
  /*** Tab is whitespace, not a header-splice byte. ***/
  validateBranding({ appName: "Acme\tCorp" });
});

/*** validateBranding: logoUrl / darkLogoUrl ***/

Ende.test("validateBranding accepts https logoUrl", () => {
  validateBranding({ logoUrl: "https://cdn.example.com/logo.png" });
});

Ende.test("validateBranding accepts http://localhost logoUrl (dev)", () => {
  validateBranding({ logoUrl: "http://localhost:3000/logo.png" });
  validateBranding({ logoUrl: "http://127.0.0.1/logo.png" });
});

Ende.test("validateBranding rejects http://example.com logoUrl", () => {
  assertThrows(() => validateBranding({ logoUrl: "http://example.com/logo.png" }), Error, "https://");
});

Ende.test("validateBranding rejects javascript: logoUrl (XSS)", () => {
  assertThrows(() => validateBranding({ logoUrl: "javascript:alert(1)" }), Error, "https://");
});

Ende.test("validateBranding rejects data: logoUrl", () => {
  assertThrows(() => validateBranding({ logoUrl: "data:image/png;base64,abc" }), Error, "https://");
});

Ende.test("validateBranding rejects file: logoUrl", () => {
  assertThrows(() => validateBranding({ logoUrl: "file:///etc/passwd" }), Error, "https://");
});

Ende.test("validateBranding rejects unparseable logoUrl", () => {
  assertThrows(() => validateBranding({ logoUrl: "not a url" }), Error);
});

Ende.test("validateBranding applies same scheme rules to darkLogoUrl", () => {
  assertThrows(() => validateBranding({ darkLogoUrl: "javascript:void(0)" }), Error, "https://");
});

Ende.test("validateBranding rejects logoUrl > 2048 chars", () => {
  const huge = "https://x.example.com/" + "a".repeat(3000);
  assertThrows(() => validateBranding({ logoUrl: huge }), Error, "exceeds 2048 chars");
});

/*** validateBranding: brandColor ***/

Ende.test("validateBranding accepts 6-digit hex brandColor", () => {
  validateBranding({ brandColor: "#00aaff" });
});

Ende.test("validateBranding accepts 3-digit hex brandColor", () => {
  validateBranding({ brandColor: "#0af" });
});

Ende.test("validateBranding rejects rgb() brandColor", () => {
  assertThrows(() => validateBranding({ brandColor: "rgb(0, 170, 255)" }), Error, "hex color");
});

Ende.test("validateBranding rejects named brandColor", () => {
  assertThrows(() => validateBranding({ brandColor: "blue" }), Error, "hex color");
});

Ende.test("validateBranding rejects hex without leading #", () => {
  assertThrows(() => validateBranding({ brandColor: "00aaff" }), Error, "hex color");
});

Ende.test("validateBranding rejects 4-digit hex brandColor", () => {
  /*** 4-digit hex is HTML5 alpha-channel; we don’t support transparency for inline-CSS safety,
       so it’s refused. ***/
  assertThrows(() => validateBranding({ brandColor: "#abcd" }), Error, "hex color");
});

/*** validateBranding: brandColor (OKLCH) ***/

Ende.test("validateBranding accepts oklch with percentage L", () => {
  validateBranding({ brandColor: "oklch(70% 0.15 200)" });
});

Ende.test("validateBranding accepts oklch with unitless L", () => {
  validateBranding({ brandColor: "oklch(0.7 0.15 200)" });
});

Ende.test("validateBranding accepts oklch with alpha (number)", () => {
  validateBranding({ brandColor: "oklch(70% 0.15 200 / 0.5)" });
});

Ende.test("validateBranding accepts oklch with alpha (percentage)", () => {
  validateBranding({ brandColor: "oklch(70% 0.15 200 / 50%)" });
});

Ende.test("validateBranding accepts oklch with mixed whitespace", () => {
  validateBranding({ brandColor: "oklch(  70%   0.15  200  )" });
});

Ende.test("validateBranding accepts uppercase OKLCH", () => {
  validateBranding({ brandColor: "OKLCH(70% 0.15 200)" });
});

Ende.test("validateBranding accepts oklch at boundaries", () => {
  validateBranding({ brandColor: "oklch(0% 0 0)" });
  validateBranding({ brandColor: "oklch(100% 0.5 360)" });
  validateBranding({ brandColor: "oklch(50% 0.1 180 / 0)" });
  validateBranding({ brandColor: "oklch(50% 0.1 180 / 1)" });
});

Ende.test("validateBranding rejects oklch with comma-separated channels", () => {
  /*** Modern CSS L4 syntax is space-separated; the comma form is the legacy CSS syntax and
       is not accepted. ***/
  assertThrows(() => validateBranding({ brandColor: "oklch(70%, 0.15, 200)" }), Error, "oklch");
});

Ende.test("validateBranding rejects oklch with L > 100%", () => {
  assertThrows(() => validateBranding({ brandColor: "oklch(110% 0.15 200)" }), Error, "lightness");
});

Ende.test("validateBranding rejects oklch with unitless L > 1", () => {
  assertThrows(() => validateBranding({ brandColor: "oklch(1.5 0.15 200)" }), Error, "lightness");
});

Ende.test("validateBranding rejects oklch with chroma > 0.5", () => {
  /*** The CSS spec allows arbitrary positive chroma but values > 0.4 are out-of-gamut for any
       practical display. Cap at 0.5 for sanity. ***/
  assertThrows(() => validateBranding({ brandColor: "oklch(70% 1.5 200)" }), Error, "chroma");
});

Ende.test("validateBranding rejects oklch with hue > 360", () => {
  /*** CSS would mod-360 a value like 400, but rejecting surfaces typos faster than
       silently mod-ing them. ***/
  assertThrows(() => validateBranding({ brandColor: "oklch(70% 0.15 400)" }), Error, "hue");
});

Ende.test("validateBranding rejects oklch with negative chroma", () => {
  /*** Negative numbers can’t match the regex (no leading `-` allowed), so this falls through
       to the generic "must be hex or oklch" error. ***/
  assertThrows(() => validateBranding({ brandColor: "oklch(70% -0.1 200)" }), Error, "oklch");
});

Ende.test("validateBranding rejects oklch with alpha > 1", () => {
  assertThrows(() => validateBranding({ brandColor: "oklch(70% 0.15 200 / 1.5)" }), Error, "alpha");
});

Ende.test("validateBranding rejects malformed oklch shape", () => {
  assertThrows(() => validateBranding({ brandColor: "oklch(70% 0.15)" }), Error, "oklch");
});

/*** validateMagicLinkUrlTemplate ***/

Ende.test("validateMagicLinkUrlTemplate accepts undefined", () => {
  validateMagicLinkUrlTemplate(undefined);
});

Ende.test("validateMagicLinkUrlTemplate accepts query-style template", () => {
  validateMagicLinkUrlTemplate("https://app.example.com/auth/magic?token={token}");
});

Ende.test("validateMagicLinkUrlTemplate accepts path-style template", () => {
  validateMagicLinkUrlTemplate("https://app.example.com/login/{token}");
});

Ende.test("validateMagicLinkUrlTemplate accepts http://localhost template", () => {
  validateMagicLinkUrlTemplate("http://localhost:3000/login?t={token}");
});

Ende.test("validateMagicLinkUrlTemplate rejects template missing {token}", () => {
  assertThrows(() => validateMagicLinkUrlTemplate("https://app.example.com/login"), Error, "{token}");
});

Ende.test("validateMagicLinkUrlTemplate rejects template with two {token}", () => {
  assertThrows(() => validateMagicLinkUrlTemplate("https://app.example.com/{token}?also={token}"), Error, "exactly one");
});

Ende.test("validateMagicLinkUrlTemplate rejects http:// for non-localhost host", () => {
  assertThrows(() => validateMagicLinkUrlTemplate("http://example.com/auth/magic?t={token}"), Error, "https://");
});

Ende.test("validateMagicLinkUrlTemplate rejects javascript: scheme", () => {
  assertThrows(() => validateMagicLinkUrlTemplate("javascript:alert({token})"), Error);
});

Ende.test("validateMagicLinkUrlTemplate rejects empty string", () => {
  assertThrows(() => validateMagicLinkUrlTemplate(""), Error, "non-empty");
});

Ende.test("validateMagicLinkUrlTemplate rejects CRLF in template", () => {
  assertThrows(() => validateMagicLinkUrlTemplate("https://example.com/?t={token}\r\nX-Bcc: x"), Error, "control characters");
});

/*** buildMagicLinkUrl ***/

Ende.test("buildMagicLinkUrl falls back to ${baseUrl}/auth/magic when no template", () => {
  const url = buildMagicLinkUrl("abc123", { baseUrl: "https://app.example.com" });
  assertEquals(url, "https://app.example.com/auth/magic?token=abc123");
});

Ende.test("buildMagicLinkUrl strips trailing slash from baseUrl", () => {
  const url = buildMagicLinkUrl("abc", { baseUrl: "https://app.example.com/" });
  assertEquals(url, "https://app.example.com/auth/magic?token=abc");
});

Ende.test("buildMagicLinkUrl substitutes {token} in template", () => {
  const url = buildMagicLinkUrl("abc123", {
    baseUrl: "https://app.example.com",
    template: "https://other.example.com/login/{token}"
  });

  assertEquals(url, "https://other.example.com/login/abc123");
});

Ende.test("buildMagicLinkUrl URL-encodes tokens with special chars", () => {
  const url = buildMagicLinkUrl("a/b+c=d", {
    baseUrl: "https://app.example.com",
    template: "https://other.example.com/login?t={token}"
  });

  assertEquals(url, "https://other.example.com/login?t=a%2Fb%2Bc%3Dd");
});

Ende.test("buildMagicLinkUrl URL-encodes tokens in fallback shape too", () => {
  const url = buildMagicLinkUrl("a b/c", { baseUrl: "https://x.example.com" });
  assertEquals(url, "https://x.example.com/auth/magic?token=a%20b%2Fc");
});

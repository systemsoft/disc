/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * Tests for the admin UI's `typescript` pin: `ui/update-dependencies.ts`
 * (keeps `bun run test:dependencies` from bumping it to 7) and
 * `ui/check-typescript-pin.ts` (fails `bun run check` with an explanation if
 * it gets bumped anyway). Both are Bun scripts on `node:` built-ins, so the
 * logic under test lives in the import-free `ui/dependency-pins.ts`.
 */

import { assertEquals, assertStringIncludes } from "@ende/assert";

import { packagesToUpdate, typescriptPinProblem } from "../ui/dependency-pins.ts";

const UI_PACKAGE_JSON = new URL("../ui/package.json", import.meta.url);
const SVELTE_CHECK_PACKAGE_JSON = new URL("../ui/node_modules/svelte-check/package.json", import.meta.url);
const SVELTE_CHECK_INSTALLED = await (async () => {
  try {
    await Ende.stat(SVELTE_CHECK_PACKAGE_JSON);
    return true;
  } catch {
    return false;
  }
})();

Ende.test("packagesToUpdate holds typescript back", () => {
  const names = packagesToUpdate({ devDependencies: { "svelte-check": "^4.7.6", typescript: "~6.0.3" } });

  assertEquals(names, ["svelte-check"]);
});

Ende.test("packagesToUpdate skips npm: aliases bun can't look up by name", () => {
  const names = packagesToUpdate({ devDependencies: { "@typescript/native": "npm:typescript@^7.0.2", vite: "^8.3.0" } });

  assertEquals(names, ["vite"]);
});

Ende.test("packagesToUpdate covers dependencies and devDependencies", () => {
  const names = packagesToUpdate({ dependencies: { codemirror: "^6.0.2" }, devDependencies: { sass: "^1.104.1" } });

  assertEquals(names, ["codemirror", "sass"]);
});

Ende.test("ui/package.json routes test:dependencies and check through the pin scripts", async () => {
  const pkg = JSON.parse(await Ende.readTextFile(UI_PACKAGE_JSON));

  assertEquals(pkg.scripts["test:dependencies"], "bun update-dependencies.ts");
  assertStringIncludes(pkg.scripts.check, "bun check-typescript-pin.ts && ");
});

// Skips when `ui/node_modules` is absent (fresh checkout); CI installs the UI
// dependencies before `deno test`.
Ende.test({
  fn: async () => {
    const svelteCheck = JSON.parse(await Ende.readTextFile(SVELTE_CHECK_PACKAGE_JSON));
    const pkg = JSON.parse(await Ende.readTextFile(UI_PACKAGE_JSON));
    const pinned = pkg.devDependencies.typescript.replace(/^[~^]/, "");

    assertEquals(typescriptPinProblem(pinned, svelteCheck.version, svelteCheck.peerDependencies.typescript), null);
  },
  ignore: !SVELTE_CHECK_INSTALLED,
  name: "ui/package.json's typescript pin satisfies the installed svelte-check"
});

Ende.test("typescriptPinProblem accepts a major inside svelte-check's peer range", () => {
  assertEquals(typescriptPinProblem("6.0.3", "4.7.6", "^5.0.0 || ^6.0.0"), null);
});

Ende.test("typescriptPinProblem explains a major outside svelte-check's peer range", () => {
  const problem = typescriptPinProblem("7.0.2", "4.7.6", "^5.0.0 || ^6.0.0");

  assertStringIncludes(problem ?? "", "svelte-check 4.7.6 only accepts typescript \"^5.0.0 || ^6.0.0\"");
  assertStringIncludes(problem ?? "", "drop the pin");
});

Ende.test("typescriptPinProblem passes TS 7 once svelte-check accepts it", () => {
  assertEquals(typescriptPinProblem("7.0.2", "5.0.0", "^6.0.0 || ^7.0.0"), null);
});

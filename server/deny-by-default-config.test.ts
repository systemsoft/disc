/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/*** `DISC_DENY_BY_DEFAULT`: read from the environment, off unless asked for, and never on without
     the access policies it relies on. What it denies is in `administer-pg.test.ts`. ***/

import { assertEquals, assertRejects, assertThrows } from "@ende/assert";
import { buildEnvOptions, checkDenyByDefault, DiscServer } from "./server.ts";

function fromEnv(value: string | undefined): boolean | undefined {
  const previous = Ende.env.get("DISC_DENY_BY_DEFAULT");

  if (value === undefined)
    Ende.env.delete("DISC_DENY_BY_DEFAULT");
  else
    Ende.env.set("DISC_DENY_BY_DEFAULT", value);

  try {
    return buildEnvOptions().denyByDefault;
  } finally {
    if (previous === undefined)
      Ende.env.delete("DISC_DENY_BY_DEFAULT");
    else
      Ende.env.set("DISC_DENY_BY_DEFAULT", previous);
  }
}

Ende.test("deny by default: DISC_DENY_BY_DEFAULT turns it on, and it is off otherwise", () => {
  assertEquals([fromEnv("true"), fromEnv("1"), fromEnv("false"), fromEnv(undefined)], [true, true, false, false]);
});

Ende.test("deny by default: the option lands on the server config", () => {
  assertEquals(new DiscServer({ denyByDefault: true, enableAccessPolicies: true }).get_config().denyByDefault, true);
});

Ende.test("deny by default: refused without access policies", async () => {
  assertThrows(() => checkDenyByDefault({ denyByDefault: true }), Error, "DISC_ENABLE_ACCESS_POLICIES");
  checkDenyByDefault({ denyByDefault: true, enableAccessPolicies: true });
  checkDenyByDefault({});
  await assertRejects(() => new DiscServer({ denyByDefault: true }).start(), Error, "DISC_ENABLE_ACCESS_POLICIES");
});

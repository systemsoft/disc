/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * The generated TypeScript client must pass `deno check` against the SDK it
 * ships with. Pins two defects a downstream schema hit:
 *
 * - Enums declared in a non-default module were emitted twice (TS2300), because
 *   `modulesToSchema` registers them under both the bare and the qualified name.
 * - Every `filter()` passed `FilterArg<XFilter>` to a `compileFilter` constrained
 *   to `Record<string, unknown>`, which an index-signature-free interface can't
 *   satisfy (TS2345, one per object type).
 * - An enum used from another module was emitted bare inside the using module's
 *   namespace (TS2304) instead of qualified like a cross-module link target,
 *   including inside tuples, named tuples, and arrays of tuples.
 * - A property of a user scalar was typed by the scalar's name, which no
 *   generated type declares (TS2304); it is its base type, resolved in the
 *   property's own module when two modules declare the name.
 *
 * Also pins that `writeGeneratedFiles` formats its output when the project's
 * `deno.json` excludes the output directory from `deno fmt`.
 */

/*** NATIVE ------------------------------------------- ***/

import { assert, assertEquals } from "@ende/assert";
import { join } from "@ende/path";

/*** UTILITY ------------------------------------------ ***/

import type { Schema } from "../compiler/context.ts";
import { SchemaManager } from "../migration/schema-manager.ts";
import { cleanupTempDir, createTempDir } from "../tests/test-utils.ts";

/*** RUNTIME ------------------------------------------ ***/

import { generateTypeScript, writeGeneratedFiles } from "./mod.ts";
import { schemaToIR } from "./schema-to-ir.ts";

const SDL = `
module default {
  scalar type Priority extending enum<Low, High>;
  scalar type Money extending decimal;

  type Note {
    required body: str;
    amount: Money;
    fees: array<ops::Money>;
    priority: Priority;
    required status: agents::AgentStatus;
    multi capabilities: agents::AgentCapability;
    checkpoint: tuple<status: agents::AgentStatus, priority: Priority>;
  }
}

module agents {
  scalar type AgentCapability extending enum<Read, Write, Admin>;
  scalar type AgentStatus extending enum<Idle, Busy, Offline>;

  type Agent {
    required name: str;
    required status: AgentStatus;
    multi capabilities: AgentCapability;
    created: datetime {
      default := datetime_current();
    };
  }

  type Task {
    required title: str;
    status: AgentStatus;
    agent: Agent;
  }

  type Team {
    required name: str;
    multi members: Agent;
  }
}

module ops {
  scalar type Money extending int64;

  type Run {
    required priority: default::Priority;
    cost: Money;
    multi costs: Money;
    budget: tuple<spent: Money, cap: default::Money>;
    status: agents::AgentStatus;
    multi capabilities: agents::AgentCapability;
    multi priorities: default::Priority;
    history: array<agents::AgentStatus>;
    state: tuple<agents::AgentStatus, str>;
    labeled: tuple<status: agents::AgentStatus, note: str>;
    log: array<tuple<agents::AgentStatus, int64>>;
    nested: tuple<str, tuple<level: default::Priority, status: agents::AgentStatus>>;
    multi agents: agents::Agent {
      priority: default::Priority;
      fee: Money;
    };
  }
}
`;

function schema(): Schema {
  const mgr = new SchemaManager({ dryRun: true });
  const parsed = mgr.parseSDL(SDL, { validate: false });

  if (!parsed.ok)
    throw parsed.error;

  return mgr.modulesToSchema(parsed.value);
}

async function run(args: string[], cwd?: string): Promise<{ ok: boolean; output: string; }> {
  const result = await new Ende.Command(Ende.execPath(), { args, cwd, stderr: "piped", stdout: "piped" }).output();
  const output = new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr);
  return { ok: result.success, output };
}

/** Copy the source SDK (what `disc codegen` materializes next to the client) into `targetDir`. */
async function copySdk(targetDir: string): Promise<void> {
  const sdkDir = new URL("../sdk/", import.meta.url);
  await Ende.mkdir(targetDir, { recursive: true });

  for await (const entry of Ende.readDir(sdkDir)) {
    if (entry.isFile && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts"))
      await Ende.copyFile(new URL(entry.name, sdkDir), join(targetDir, entry.name));
  }
}

Ende.test("codegen typecheck - an enum in a non-default module is emitted once", () => {
  const agents = schemaToIR(schema()).modules.find(m => m.name === "agents");
  assert(agents, "expected an agents module");
  assertEquals(agents.enums.map(e => e.name.name), ["AgentCapability", "AgentStatus"]);
});

Ende.test("codegen typecheck - the generated client passes deno check", async () => {
  const tempDir = await createTempDir();

  try {
    const result = generateTypeScript(schema(), { outputDir: "disc-client" });
    assertEquals(result.errors, []);
    await writeGeneratedFiles(result, tempDir, { runFmt: false });
    await copySdk(join(tempDir, "disc-client", "sdk"));

    const { ok, output } = await run(["check", "--no-config", "disc-client/index.ts"], tempDir);
    assert(ok, `generated client should pass deno check; output:\n${output}`);
  } finally {
    await cleanupTempDir(tempDir);
  }
});

Ende.test("codegen typecheck - output is formatted even when deno.json excludes it from fmt", async () => {
  const tempDir = await createTempDir();

  try {
    await Ende.writeTextFile(join(tempDir, "deno.json"), JSON.stringify({ fmt: { exclude: ["dbschema/"] } }));
    const result = generateTypeScript(schema(), { outputDir: "dbschema/disc-client" });
    await writeGeneratedFiles(result, tempDir);

    const { ok, output } = await run(["fmt", "--check", "--no-config", "dbschema/disc-client/"], tempDir);
    assert(ok, `generated files should already be formatted; output:\n${output}`);
  } finally {
    await cleanupTempDir(tempDir);
  }
});

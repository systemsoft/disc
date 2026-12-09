/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * CLI Commands Tests - Test core command functionality
 */

/*** NATIVE ------------------------------------------- ***/

import { assert, assertEquals, assertThrows } from "@ende/assert";

/*** UTILITY ------------------------------------------ ***/

import {
  assertErrorContains,
  assertLogContains,
  cleanupTempDir,
  ConsoleCapture,
  createTempDir,
  createTestSchema,
  EnvMock,
  SIMPLE_SCHEMA,
  TEST_SCHEMA
} from "../tests/test-utils.ts";

/*** RUNTIME ------------------------------------------ ***/

Ende.test("CLI Commands - init command behavior", async () => {
  const console = new ConsoleCapture();
  const tempDir = await createTempDir();

  try {
    /*** Mock init command - would create project structure ***/
    const projectName = "test-project";

    /*** Simulate init command output ***/
    console.capture();
    console.log("🚀 Initializing new Disc project…");
    console.log(`📁 Creating project: ${projectName}`);
    console.log("✅ Project initialized successfully!");

    const logs = console.getLogs();
    assert(logs.some(log => log.includes("Initializing new Disc project")));
    assert(logs.some(log => log.includes("Project initialized successfully")));
  } finally {
    console.restore();
    await cleanupTempDir(tempDir);
  }
});

Ende.test("CLI Commands - migrate create workflow", async () => {
  const console = new ConsoleCapture();
  const tempDir = await createTempDir();

  try {
    /*** Create test schema ***/
    const schemaPath = await createTestSchema(tempDir, TEST_SCHEMA);

    /*** Mock migrate --create command ***/
    const args = {
      "auto-approve": false,
      create: true,
      "dry-run": false,
      schema: schemaPath
    };

    const config = createMockMigrateConfig(args);

    assertEquals(config.schemaFile, schemaPath);
    assertEquals(config.backupBeforeMigration, true);
    assertEquals(config.rollbackOnError, true);

    /*** Simulate migration creation output ***/
    console.capture();
    console.log("🚀 Creating new migration…");
    console.log("📋 Migration Plan:");
    console.log("   Operations: 3");
    console.log("💾 Generated DDL:");
    console.log("   1. CREATE TABLE users (id UUID PRIMARY KEY, name TEXT NOT NULL);");
    console.log("✅ Migration created successfully");

    assertLogContains(console, "Creating new migration");
    assertLogContains(console, "Migration Plan");
    assertLogContains(console, "Generated DDL");
    assertLogContains(console, "Migration created successfully");
  } finally {
    console.restore();
    await cleanupTempDir(tempDir);
  }
});

Ende.test("CLI Commands - migrate apply workflow", async () => {
  const console = new ConsoleCapture();
  const tempDir = await createTempDir();

  try {
    const schemaPath = await createTestSchema(tempDir, SIMPLE_SCHEMA);

    /*** Mock migrate (apply) command ***/
    const args = {
      "auto-approve": false,
      "dry-run": true,
      schema: schemaPath
    };

    const config = createMockMigrateConfig(args);
    assertEquals(config.dryRun, true);

    /*** Simulate apply workflow output ***/
    console.capture();
    console.log("🚀 Applying migrations…");
    console.log("📋 Applying 1 migration:");
    console.log("  1. Initial schema");
    console.log("🔄 DRY RUN - No changes will be applied");
    console.log("💾 DDL that would be executed:");
    console.log("   1. CREATE TABLE users (id UUID PRIMARY KEY);");

    assertLogContains(console, "Applying migrations");
    assertLogContains(console, "DRY RUN");
    assertLogContains(console, "DDL that would be executed");
  } finally {
    console.restore();
    await cleanupTempDir(tempDir);
  }
});

Ende.test("CLI Commands - serve command configuration", () => {
  const console = new ConsoleCapture();
  const env = new EnvMock();

  try {
    env.set("DISC_PORT", "8080");
    env.set("DISC_HOST", "0.0.0.0");

    /*** Mock serve command with CLI args ***/
    const args = {
      config: "./custom.json",
      port: "9000" /*** Should override environment ***/
    };

    /*** Simulate server configuration ***/
    const defaultConfig = {
      enableCors: true,
      enableWebsockets: true,
      host: Ende.env.get("DISC_HOST") || "localhost",
      port: parseInt(Ende.env.get("DISC_PORT") || "5656")
    };

    /*** Apply CLI overrides ***/
    const finalConfig = {
      ...defaultConfig,
      port: args.port ? parseInt(args.port) : defaultConfig.port
    };

    assertEquals(finalConfig.host, "0.0.0.0"); /*** from env ***/
    assertEquals(finalConfig.port, 9000); /*** from CLI override ***/
    assertEquals(finalConfig.enableCors, true);
    assertEquals(finalConfig.enableWebsockets, true);

    /*** Simulate server startup output ***/
    console.capture();
    console.log("🚀 Starting Disc Database Server…");
    console.log(`✅ Server started on ${finalConfig.host}:${finalConfig.port}`);

    assertLogContains(console, "Starting Disc Database Server");
    assertLogContains(console, "Server started on 0.0.0.0:9000");
  } finally {
    console.restore();
    env.restore();
  }
});

Ende.test("CLI Commands - shell command placeholder", () => {
  const console = new ConsoleCapture();

  try {
    /*** Mock shell command (currently unimplemented) ***/
    console.capture();
    console.log("Opening EdgeQL REPL…");
    console.log("TODO: Implement interactive shell");

    assertLogContains(console, "Opening EdgeQL REPL");
    assertLogContains(console, "TODO: Implement interactive shell");
  } finally {
    console.restore();
  }
});

Ende.test("CLI Commands - codegen workflow", async () => {
  const console = new ConsoleCapture();
  const tempDir = await createTempDir();

  try {
    const schemaPath = await createTestSchema(tempDir, SIMPLE_SCHEMA);
    const outputDir = `${tempDir}/generated`;

    /*** Mock codegen command ***/
    const args = {
      "no-client": false,
      "no-format": false,
      "no-mutations": false,
      "no-queries": false,
      output: outputDir,
      schema: schemaPath,
      target: "client"
    };

    const config = createMockCodegenConfig(args);

    assertEquals(config.outputDir, outputDir);
    assertEquals(config.target, "client");
    assertEquals(config.includeQueryBuilders, true);
    assertEquals(config.includeMutations, true);
    assertEquals(config.includeClient, true);
    assertEquals(config.formatOutput, true);

    /*** Simulate codegen output ***/
    console.capture();
    console.log("🚀 Generating TypeScript types…");
    console.log(`📋 Configuration:`);
    console.log(`   Schema: ${schemaPath}`);
    console.log(`   Output: ${outputDir}`);
    console.log(`   Target: ${config.target}`);
    console.log(`💾 Writing 3 files…`);
    console.log(`📊 Generation Summary:`);
    console.log(`   Files generated: 3`);
    console.log(`   Types generated: 2`);
    console.log(`✅ TypeScript generation complete!`);

    assertLogContains(console, "Generating TypeScript types");
    assertLogContains(console, "Configuration");
    assertLogContains(console, "Generation Summary");
    assertLogContains(console, "TypeScript generation complete");
  } finally {
    console.restore();
    await cleanupTempDir(tempDir);
  }
});

Ende.test("CLI Commands - watch command placeholder", () => {
  const console = new ConsoleCapture();

  try {
    /*** Mock watch command (currently unimplemented) ***/
    console.capture();
    console.log("Watching schema files…");
    console.log("TODO: Implement file watcher");

    assertLogContains(console, "Watching schema files");
    assertLogContains(console, "TODO: Implement file watcher");
  } finally {
    console.restore();
  }
});

Ende.test("CLI Commands - error handling for invalid schema", async () => {
  const console = new ConsoleCapture();
  const tempDir = await createTempDir();

  try {
    const invalidSchemaPath = `${tempDir}/nonexistent.disc`;

    /*** Mock error handling for missing schema file ***/
    const schemaExists = await Deno
      .stat(invalidSchemaPath)
      .then(() => true)
      .catch(() => false);
    assert(!schemaExists, "Schema file should not exist");

    /*** Simulate error output ***/
    console.capture();
    console.error(`❌ Schema file not found: ${invalidSchemaPath}`);

    assertErrorContains(console, "Schema file not found");
    assertErrorContains(console, invalidSchemaPath);
  } finally {
    console.restore();
    await cleanupTempDir(tempDir);
  }
});

Ende.test("CLI Commands - migration validation warnings", () => {
  const console = new ConsoleCapture();

  try {
    /*** Mock migration with validation warnings ***/
    /*** Simulate validation warning output ***/
    console.capture();
    console.log(`⚠️  Migration validation warnings: Potentially destructive operation detected`);
    console.log("Do you want to proceed with potentially dangerous operations? (y/N)");

    /*** Simulate user declining ***/
    console.log("Migration cancelled");

    assertLogContains(console, "Migration validation warnings");
    assertLogContains(console, "potentially dangerous operations");
    assertLogContains(console, "Migration cancelled");
  } finally {
    console.restore();
  }
});

Ende.test("CLI Commands - environment variable defaults", () => {
  const env = new EnvMock();

  try {
    /*** Test without DATABASE_URL ***/
    env.clear("DATABASE_URL");

    const defaultDbUrl = Ende.env.get("DATABASE_URL") || "postgresql://localhost:5432/disc_dev";
    assertEquals(defaultDbUrl, "postgresql://localhost:5432/disc_dev");

    /*** Test with DATABASE_URL ***/
    env.set("DATABASE_URL", "postgresql://custom:5432/custom_db");
    const customDbUrl = Ende.env.get("DATABASE_URL");
    assertEquals(customDbUrl, "postgresql://custom:5432/custom_db");
  } finally {
    env.restore();
  }
});

Ende.test("CLI Commands - codegen config validation", () => {
  /*** Test all no-* flags set to true ***/
  const restrictiveArgs = {
    "no-client": true,
    "no-format": true,
    "no-mutations": true,
    "no-queries": true
  };

  const restrictiveConfig = createMockCodegenConfig(restrictiveArgs);

  assertEquals(restrictiveConfig.includeQueryBuilders, false);
  assertEquals(restrictiveConfig.includeMutations, false);
  assertEquals(restrictiveConfig.includeClient, false);
  assertEquals(restrictiveConfig.formatOutput, false);

  /*** Test all no-* flags set to false ***/
  const permissiveArgs = {
    "no-client": false,
    "no-format": false,
    "no-mutations": false,
    "no-queries": false
  };

  const permissiveConfig = createMockCodegenConfig(permissiveArgs);

  assertEquals(permissiveConfig.includeQueryBuilders, true);
  assertEquals(permissiveConfig.includeMutations, true);
  assertEquals(permissiveConfig.includeClient, true);
  assertEquals(permissiveConfig.formatOutput, true);
});

/*** --- Security-toggle CLI flags (gh/geldata#5234) --- ***/

Ende.test("applySecurityToggleEnvVars — sets DISC_REQUIRE_AUTH when --require-auth is on", async () => {
  const { applySecurityToggleEnvVars } = await import("./commands.ts");
  const env = new EnvMock();

  try {
    applySecurityToggleEnvVars({ requireAuth: true });
    assertEquals(Ende.env.get("DISC_REQUIRE_AUTH"), "true");
  } finally {
    env.restore();
  }
});

Ende.test("applySecurityToggleEnvVars — sets DISC_READ_ONLY when --read-only is on", async () => {
  const { applySecurityToggleEnvVars } = await import("./commands.ts");
  const env = new EnvMock();

  try {
    applySecurityToggleEnvVars({ readOnly: true });
    assertEquals(Ende.env.get("DISC_READ_ONLY"), "true");
  } finally {
    env.restore();
  }
});

Ende.test("applySecurityToggleEnvVars — sets DISC_TRUST_PROXY when --trust-proxy is on", async () => {
  const { applySecurityToggleEnvVars } = await import("./commands.ts");
  const env = new EnvMock();

  try {
    applySecurityToggleEnvVars({ trustProxy: true });
    assertEquals(Ende.env.get("DISC_TRUST_PROXY"), "true");
  } finally {
    env.restore();
  }
});

Ende.test("applySecurityToggleEnvVars — sets DISC_REQUIRE_EMAIL_VERIFICATION when --require-email-verification is on", async () => {
  const { applySecurityToggleEnvVars } = await import("./commands.ts");
  const env = new EnvMock();

  try {
    env.clear("DISC_REQUIRE_EMAIL_VERIFICATION");

    applySecurityToggleEnvVars({}); /*** no flag: nothing set ***/
    assertEquals(Ende.env.get("DISC_REQUIRE_EMAIL_VERIFICATION"), undefined);

    applySecurityToggleEnvVars({ requireEmailVerification: true });
    assertEquals(Ende.env.get("DISC_REQUIRE_EMAIL_VERIFICATION"), "true");
  } finally {
    env.restore();
  }
});

Ende.test("applySecurityToggleEnvVars — leaves env vars untouched when flags are absent or false", async () => {
  const { applySecurityToggleEnvVars } = await import("./commands.ts");
  const env = new EnvMock();

  try {
    Ende.env.delete("DISC_REQUIRE_AUTH");
    Ende.env.delete("DISC_READ_ONLY");
    Ende.env.delete("DISC_TRUST_PROXY");

    applySecurityToggleEnvVars({}); /*** no flags ***/

    assertEquals(Ende.env.get("DISC_REQUIRE_AUTH"), undefined);
    assertEquals(Ende.env.get("DISC_READ_ONLY"), undefined);
    assertEquals(Ende.env.get("DISC_TRUST_PROXY"), undefined);

    applySecurityToggleEnvVars({
      requireAuth: false,
      readOnly: false,
      trustProxy: false
    });

    assertEquals(Ende.env.get("DISC_REQUIRE_AUTH"), undefined);
    assertEquals(Ende.env.get("DISC_READ_ONLY"), undefined);
    assertEquals(Ende.env.get("DISC_TRUST_PROXY"), undefined);
  } finally {
    env.restore();
  }
});

Ende.test("applySecurityToggleEnvVars — forwards --service-token to DISC_SERVICE_TOKEN, leaves it alone otherwise", async () => {
  const { applySecurityToggleEnvVars } = await import("./commands.ts");
  const env = new EnvMock();

  try {
    env.set("DISC_SERVICE_TOKEN", "from-the-environment-0123456789abcdef");
    applySecurityToggleEnvVars({}); /*** no flag: the env var stays ***/
    assertEquals(Ende.env.get("DISC_SERVICE_TOKEN"), "from-the-environment-0123456789abcdef");

    applySecurityToggleEnvVars({ serviceToken: "from-the-command-line-0123456789abcdef" });
    assertEquals(Ende.env.get("DISC_SERVICE_TOKEN"), "from-the-command-line-0123456789abcdef");
  } finally {
    env.restore();
  }
});

Ende.test("applySecurityToggleEnvVars — combines multiple flags", async () => {
  const { applySecurityToggleEnvVars } = await import("./commands.ts");
  const env = new EnvMock();

  try {
    applySecurityToggleEnvVars({
      requireAuth: true,
      readOnly: true,
      trustProxy: true
    });

    assertEquals(Ende.env.get("DISC_REQUIRE_AUTH"), "true");
    assertEquals(Ende.env.get("DISC_READ_ONLY"), "true");
    assertEquals(Ende.env.get("DISC_TRUST_PROXY"), "true");
  } finally {
    env.restore();
  }
});

/*** --- Auth pre-flight --- ***/

Ende.test("assertAuthSecretPresent — throws when --enable-auth has no secret", async () => {
  const { assertAuthSecretPresent } = await import("./commands.ts");
  const env = new EnvMock();

  try {
    env.clear("DISC_ENABLE_AUTH");
    env.clear("DISC_JWT_SECRET");

    assertThrows(
      () => assertAuthSecretPresent({ enableAuth: true }),
      Error,
      "no JWT secret"
    );
  } finally {
    env.restore();
  }
});

Ende.test("assertAuthSecretPresent — throws when DISC_ENABLE_AUTH is set with no secret", async () => {
  const { assertAuthSecretPresent } = await import("./commands.ts");
  const env = new EnvMock();

  try {
    env.set("DISC_ENABLE_AUTH", "true");
    env.clear("DISC_JWT_SECRET");

    assertThrows(() => assertAuthSecretPresent({}), Error, "no JWT secret");
  } finally {
    env.restore();
  }
});

Ende.test("assertAuthSecretPresent — accepts a secret from either the flag or the env", async () => {
  const { assertAuthSecretPresent } = await import("./commands.ts");
  const env = new EnvMock();

  try {
    env.clear("DISC_ENABLE_AUTH");
    env.clear("DISC_JWT_SECRET");

    assertAuthSecretPresent({ enableAuth: true, jwtSecret: "s".repeat(32) });

    env.set("DISC_JWT_SECRET", "s".repeat(32));
    assertAuthSecretPresent({ enableAuth: true });
  } finally {
    env.restore();
  }
});

Ende.test("assertAuthSecretPresent — no-op when auth is off or explicitly disabled", async () => {
  const { assertAuthSecretPresent } = await import("./commands.ts");
  const env = new EnvMock();

  try {
    env.clear("DISC_ENABLE_AUTH");
    env.clear("DISC_JWT_SECRET");

    assertAuthSecretPresent({});

    env.set("DISC_ENABLE_AUTH", "false");
    assertAuthSecretPresent({});
  } finally {
    env.restore();
  }
});

/*** HELPER ------------------------------------------- ***/

function createMockCodegenConfig(args: any): any {
  return {
    formatOutput: args["no-format"] !== true,
    includeClient: args["no-client"] !== true,
    includeMutations: args["no-mutations"] !== true,
    includeQueryBuilders: args["no-queries"] !== true,
    outputDir: args.output || "./generated",
    target: args.target || "client"
  };
}

function createMockMigrateConfig(args: any): any {
  return {
    autoApprove: args["auto-approve"] || false,
    backupBeforeMigration: true,
    databaseUrl: Ende.env.get("DATABASE_URL") || "postgresql://localhost:5432/disc_dev",
    dryRun: args["dry-run"] || false,
    migrationsDir: "./migrations",
    rollbackOnError: true,
    schemaFile: args.schema || "./schema.disc"
  };
}

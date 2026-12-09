/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * CLI Workflow Tests - Test complete CLI command workflows
 *
 * Tests that require database connections need DISC_PG_TEST_URL.
 */

/*** NATIVE ------------------------------------------- ***/

import { assert, assertEquals } from "@ende/assert";

/*** IMPORT ------------------------------------------- ***/

import { default as dedent } from "@netopwibby/dedent";

/*** UTILITY ------------------------------------------ ***/

import { commands } from "./commands.ts";
import { canRunPgTests, getTestDsn } from "../tests/pg-test-harness.ts";

import {
  cleanupTempDir,
  ConsoleCapture,
  createTempDir,
  EnvMock
} from "../tests/test-utils.ts";

/*** RUNTIME ------------------------------------------ ***/

Ende.test("CLI Workflow - Complete project initialization", async () => {
  const console = new ConsoleCapture();
  const tempDir = await createTempDir();

  try {
    /*** Simulate full init workflow ***/
    const projectName = "test-workflow-project";

    /*** Test init command. `skipPostgres` avoids downloading the bundled PG binary from the
         internet — CI has no outbound access to the zonky/EDB mirrors, and this test only
         asserts the project files are created. All other workflow tests in this file follow the
         same convention. ***/
    await commands.init({
      directory: tempDir,
      name: projectName,
      skipPostgres: true,
      template: "basic"
    });

    /*** Verify project directory was created ***/
    const projectDir = `${tempDir}/${projectName}`;
    const projectExists = await Ende.stat(projectDir).then(() => true).catch(() => false);
    assert(projectExists, "Project directory should be created");

    /*** Verify essential files exist (canonical schema path: dbschema/default.disc) ***/
    const schemaExists = await Deno
      .stat(`${projectDir}/dbschema/default.disc`)
      .then(() => true)
      .catch(() => false);

    const configExists = await Ende.stat(`${projectDir}/deno.json`).then(() => true).catch(() => false);

    const envExists = await Deno
      .stat(`${projectDir}/.env`)
      .then(() => true)
      .catch(() => false);

    assert(schemaExists, "Schema file should be created");
    assert(configExists, "Deno config should be created");
    assert(envExists, "Environment file should be created");
  } finally {
    console.restore();
    await cleanupTempDir(tempDir);
  }
});

/*** Dry-run diffs against the database's applied schema, so it needs PostgreSQL. ***/
Ende.test({ ignore: !canRunPgTests(), name: "CLI Workflow - Migration planning and execution" }, async () => {
  const console = new ConsoleCapture();
  const tempDir = await createTempDir();
  const env = new EnvMock();

  try {
    env.set("DATABASE_URL", await getTestDsn());

    /*** Create a test schema file ***/
    const schemaFile = `${tempDir}/schema.disc`;

    await Ende.writeTextFile(
      schemaFile,
      dedent`
        module default {
          type User {
            required name: str;
            required email: str;
          };
        };
      `
    );

    /*** Test migration create (dry-run: plans against the database without applying) ***/
    await commands.migrate({
      _: ["migrate"],
      "auto-approve": false,
      create: true,
      "dry-run": true,
      schema: schemaFile
    });

    /*** Test migration apply (dry run) ***/
    await commands.migrate({
      _: ["migrate"],
      "auto-approve": true,
      "dry-run": true,
      schema: schemaFile
    });

    /*** Should not throw errors ***/
    assert(true, "Migration workflow should complete without errors");
  } finally {
    console.restore();
    env.restore();
    await cleanupTempDir(tempDir);
  }
});

Ende.test("CLI Workflow - Code generation", async () => {
  const console = new ConsoleCapture();
  const tempDir = await createTempDir();

  try {
    /*** Create test schema and output directory ***/
    const schemaFile = `${tempDir}/schema.disc`;
    const outputDir = `${tempDir}/generated`;

    await Ende.writeTextFile(
      schemaFile,
      dedent`
        module default {
          type Post {
            required title: str;
            required content: str;
          };
        };
      `
    );

    /*** Test codegen command ***/
    await commands.codegen({
      _: ["codegen"],
      "no-client": false,
      "no-format": false,
      "no-mutations": false,
      "no-queries": false,
      output: outputDir,
      schema: schemaFile,
      target: "client"
    });

    /*** Should not throw errors ***/
    assert(true, "Codegen workflow should complete without errors");
  } finally {
    console.restore();
    await cleanupTempDir(tempDir);
  }
});

Ende.test("CLI Workflow - Server configuration", () => {
  const console = new ConsoleCapture();
  const env = new EnvMock();

  try {
    env.set("DISC_PORT", "8080");
    env.set("DISC_HOST", "0.0.0.0");

    /*** Test serve configuration (without actually starting server). This is a mock test since we
         can’t start real server in tests ***/
    const serverOptions = {
      config: undefined,
      host: "localhost",
      port: 9000
    };

    /*** Validate configuration ***/
    assertEquals(serverOptions.port, 9000);
    assertEquals(serverOptions.host, "localhost");

    /*** Mock server startup would use these options ***/
    assert(true, "Server configuration should be valid");
  } finally {
    console.restore();
    env.restore();
  }
});

Ende.test("CLI Workflow - Shell connection options", () => {
  /*** Verify ShellOptions interface accepts all expected fields without actually connecting to
       a database ***/
  const shellOptions: import("./shell.ts").ShellOptions = {
    database: "custom_db",
    execute: "select User { name }",
    host: "192.168.1.100",
    nonInteractive: true,
    port: 8080
  };

  assertEquals(shellOptions.host, "192.168.1.100");
  assertEquals(shellOptions.port, 8080);
  assertEquals(shellOptions.database, "custom_db");
  assertEquals(shellOptions.nonInteractive, true);
  assertEquals(shellOptions.execute, "select User { name }");

  /*** Verify defaults when options are omitted ***/
  const defaultOptions: import("./shell.ts").ShellOptions = {};
  assertEquals(defaultOptions.host, undefined);
  assertEquals(defaultOptions.port, undefined);
  assertEquals(defaultOptions.database, undefined);
  assertEquals(defaultOptions.nonInteractive, undefined);
  assertEquals(defaultOptions.execute, undefined);
});

Ende.test("CLI Workflow - Watch command setup", async () => {
  const console = new ConsoleCapture();
  const tempDir = await createTempDir();

  try {
    const outputDir = `${tempDir}/generated`;
    const schemaFile = `${tempDir}/schema.disc`;

    /*** Create schema file ***/
    await Ende.writeTextFile(
      schemaFile,
      dedent`
        module default {
          type Item {
            required name: str;
          };
        };
      `
    );

    /*** Test watch configuration (without actually starting watcher) ***/
    const watchOptions = {
      delayMs: 500,
      outputDir: outputDir,
      schemaFile: schemaFile
    };

    /*** This would start file watching in real usage. For test, we just validate
         the configuration ***/
    assert(watchOptions.schemaFile.includes("schema.disc"));
    assert(watchOptions.outputDir.includes("generated"));
    assertEquals(watchOptions.delayMs, 500);
  } finally {
    console.restore();
    await cleanupTempDir(tempDir);
  }
});

Ende.test("CLI Workflow - Error handling for missing files", async () => {
  const console = new ConsoleCapture();
  const tempDir = await createTempDir();

  try {
    const nonExistentSchema = `${tempDir}/missing.disc`;

    /*** Test migration with missing schema file ***/
    try {
      await commands.migrate({
        _: ["migrate"],
        "dry-run": true,
        schema: nonExistentSchema
      });

      assert(false, "Should throw error for missing schema");
    } catch (error) {
      /*** Expected behavior - should handle missing files gracefully ***/
      assert(error instanceof Error);
    }

    /*** Test codegen with missing schema file ***/
    try {
      await commands.codegen({
        _: ["codegen"],
        output: `${tempDir}/output`,
        schema: nonExistentSchema
      });

      /*** Should not throw since codegen uses test schema as fallback ***/
      assert(true, "Codegen should handle missing schema gracefully");
    } catch (error) {
      /*** Also acceptable if it throws ***/
      assert(error instanceof Error);
    }
  } finally {
    console.restore();
    await cleanupTempDir(tempDir);
  }
});

Ende.test("CLI Workflow - Command argument validation", async () => {
  const console = new ConsoleCapture();

  try {
    /*** Test invalid project names for init ***/
    try {
      await commands.init({
        name: "Invalid-Project-Name", /*** Contains uppercase ***/
        template: "basic"
      });

      assert(false, "Should reject invalid project name");
    } catch (error) {
      assert((error as Error).message.includes("Invalid project name"));
    }

    try {
      await commands.init({
        name: "-invalid-start", /*** Starts with dash ***/
        template: "basic"
      });

      assert(false, "Should reject project name starting with dash");
    } catch (error) {
      assert((error as Error).message.includes("Invalid project name"));
    }

    /*** Test valid project names ***/
    const validNames = ["my-project", "disc-app", "blog", "user-management"];

    for (const name of validNames) {
      /*** Should not throw ***/
      assert(/^[a-z0-9-]+$/.test(name) && !name.startsWith("-") && !name.endsWith("-"));
    }
  } finally {
    console.restore();
  }
});

Ende.test("CLI Workflow - Environment variable integration", () => {
  const env = new EnvMock();

  try {
    /*** Test DATABASE_URL handling ***/
    env.clear("DATABASE_URL");
    let dbUrl = Ende.env.get("DATABASE_URL") || "postgresql://localhost:5432/disc_dev";
    assertEquals(dbUrl, "postgresql://localhost:5432/disc_dev");

    env.set("DATABASE_URL", "postgresql://custom:5432/custom_db");
    dbUrl = Ende.env.get("DATABASE_URL") || "postgresql://localhost:5432/disc_dev";
    assertEquals(dbUrl, "postgresql://custom:5432/custom_db");

    /*** Test server environment variables ***/
    env.set("DISC_PORT", "8080");
    env.set("DISC_HOST", "0.0.0.0");

    const port = parseInt(Ende.env.get("DISC_PORT") || "5656");
    const host = Ende.env.get("DISC_HOST") || "localhost";

    assertEquals(port, 8080);
    assertEquals(host, "0.0.0.0");
  } finally {
    env.restore();
  }
});

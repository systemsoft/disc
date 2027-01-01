/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

// ende-lint-ignore-file no-console

/**
 * Setting a database up from several places at once. `disc serve` starts more
 * than one migration tracker, and each created the same functions at the same
 * time, so PostgreSQL refused about 120 of the statements ("tuple concurrently
 * updated").
 *
 * Requires PostgreSQL — set DISC_PG_AUTO=1 or DISC_PG_TEST_URL.
 */

import { assertEquals } from "@ende/assert";
import { ConnectionPool } from "../lib/connection-pool.ts";
import { canRunPgTests, getTestDsn, resetTestDatabase } from "../tests/pg-test-harness.ts";
import { MigrationTracker } from "./tracker.ts";

Ende.test({
  name: "PG tracker: several starting at once, on two pools, fail no statement",
  ignore: !canRunPgTests(),
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const connectionString = await getTestDsn();
    const pools = [1, 2].map(() => new ConnectionPool({ cleanupInterval: 0, connectionString, maxConnections: 4, minConnections: 1 }));
    await resetTestDatabase(pools[0]);
    await pools[0].execute("DROP TABLE IF EXISTS disc_migrations, disc_migration_checkpoints");
    const warnings: string[] = [];
    const original = console.warn;
    const originalError = console.error;
    const originalLog = console.log;
    const record = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));
    console.warn = record;
    console.error = record;
    console.log = record;

    try {
      const started = await Promise.all([0, 1, 0, 1, 0].map(i => new MigrationTracker(pools[i]).initialize()));
      assertEquals(started.filter(result => !result.ok), []);
    } finally {
      console.warn = original;
      console.error = originalError;
      console.log = originalLog;
      await Promise.all(pools.map(pool => pool.close()));
    }

    assertEquals(warnings.filter(line => line.includes("bootstrap statement failed")), []);
  }
});

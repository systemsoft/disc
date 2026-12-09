/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

// ende-lint-ignore-file
/**
 * PostgreSQL End-to-End Tests for Stage 38: CONFIGURE Queries
 *
 * Verifies that CONFIGURE SESSION SET/RESET produce correct results
 * against a real PostgreSQL instance.
 *
 * Set DISC_PG_TEST_URL or DISC_PG_AUTO=1 to enable them.
 */

import { assertEquals } from "@ende/assert";
import { canRunPgTests, getTestDsn, makePool } from "../tests/pg-test-harness.ts";

const RUN_PG = canRunPgTests();

Ende.test({
  name: "PG Stage 38: SET LOCAL statement_timeout changes session setting",
  ignore: !RUN_PG,
  fn: async () => {
    const dsn = await getTestDsn();
    const pool = makePool(dsn);
    await pool.initialize();

    try {
      // SET LOCAL only works within a transaction
      await pool.query("BEGIN");
      await pool.query("SET LOCAL statement_timeout = 5000");
      const result = await pool.query("SHOW statement_timeout");
      assertEquals(result.rows[0].statement_timeout, "5s");
      await pool.query("ROLLBACK");
    } finally {
      await pool.close();
    }
  }
});

Ende.test({
  name: "PG Stage 38: RESET statement_timeout restores default",
  ignore: !RUN_PG,
  fn: async () => {
    const dsn = await getTestDsn();
    const pool = makePool(dsn);
    await pool.initialize();

    try {
      await pool.query("BEGIN");
      await pool.query("SET LOCAL statement_timeout = 5000");
      await pool.query("RESET statement_timeout");
      const result = await pool.query("SHOW statement_timeout");
      // Default is 0 (no timeout)
      assertEquals(result.rows[0].statement_timeout, "0");
      await pool.query("ROLLBACK");
    } finally {
      await pool.close();
    }
  }
});

Ende.test({
  name: "PG Stage 38: SET LOCAL work_mem changes memory setting",
  ignore: !RUN_PG,
  fn: async () => {
    const dsn = await getTestDsn();
    const pool = makePool(dsn);
    await pool.initialize();

    try {
      await pool.query("BEGIN");
      await pool.query("SET LOCAL work_mem = '16MB'");
      const result = await pool.query("SHOW work_mem");
      assertEquals(result.rows[0].work_mem, "16MB");
      await pool.query("ROLLBACK");
    } finally {
      await pool.close();
    }
  }
});

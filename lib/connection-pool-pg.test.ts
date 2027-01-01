/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * S15: `maxConnections` holds against a live PostgreSQL under concurrent load.
 *
 * The bug: acquire() compared `connections.size` with the cap and then awaited
 * the creation that registers the connection, so every concurrent caller passed
 * the check. A pool capped at 8 opened 20 server connections for 20 queries.
 *
 * Every query reports how many backends carry this pool's `application_name`
 * while it runs, so the count is taken by the server at the moment of load.
 *
 * Requires a real PostgreSQL (see pg-test-harness); skipped otherwise.
 */

import { assertEquals } from "@ende/assert";
import { canRunPgTests, getTestDsn, queryRows } from "../tests/pg-test-harness.ts";
import { ConnectionPool } from "./connection-pool.ts";

const APPLICATION_NAME = "disc-pool-cap-test";
const CALLERS = 20;
const MAX_CONNECTIONS = 8;
const BACKENDS = "(select count(*)::int from pg_stat_activity where application_name = $1)";

Ende.test({
  name: "ConnectionPool (PG) - 20 concurrent queries on a pool capped at 8 never hold more than 8 server connections",
  ignore: !canRunPgTests(),
  fn: async () => {
    const dsn = await getTestDsn();
    const pool = new ConnectionPool({
      applicationName: APPLICATION_NAME,
      cleanupInterval: 0,
      connectionString: dsn,
      maxConnections: MAX_CONNECTIONS,
      minConnections: 0
    });

    try {
      await pool.initialize();

      const results = await Promise.all(
        Array.from({ length: CALLERS }, () => pool.query(`select ${BACKENDS} as backends, pg_sleep(0.1)`, [APPLICATION_NAME]))
      );

      const seen = results.map(result => result.rows[0].backends as number);
      assertEquals(results.length, CALLERS);
      assertEquals(Math.max(...seen) <= MAX_CONNECTIONS, true, `a query saw ${Math.max(...seen)} backends: ${seen}`);

      const [after] = await queryRows<{ backends: number; }>(dsn, `select ${BACKENDS} as backends`, [APPLICATION_NAME]);
      assertEquals(after.backends <= MAX_CONNECTIONS, true, `${after.backends} backends after the burst`);

      const stats = pool.getStatistics();
      assertEquals(stats.totalCreated, MAX_CONNECTIONS);
      assertEquals(stats.totalAcquired, CALLERS);
      assertEquals(stats.totalReleased, CALLERS);
      assertEquals(stats.waitQueueSize, 0);
      assertEquals(pool.getIdleConnections(), MAX_CONNECTIONS);
    } finally {
      await pool.close();
    }
  }
});

/*** The bug: idle connections were handed out oldest first, so after a burst even light traffic
     kept every one of them in use within idleTimeout, and the server held them all for good. ***/
Ende.test({
  name: "ConnectionPool (PG) - after a burst, light traffic leaves the server holding the minimum",
  ignore: !canRunPgTests(),
  fn: async () => {
    const applicationName = "disc-pool-shrink-test";
    const dsn = await getTestDsn();
    const pool = new ConnectionPool({
      applicationName,
      cleanupInterval: 50,
      connectionString: dsn,
      idleTimeout: 300,
      maxConnections: MAX_CONNECTIONS,
      minConnections: 2
    });

    try {
      await pool.initialize();
      await Promise.all(Array.from({ length: CALLERS }, () => pool.query("select pg_sleep(0.05)")));
      assertEquals(pool.getPoolSize(), MAX_CONNECTIONS);

      const until = Date.now() + 1500;
      while (Date.now() < until) {
        await pool.query("select 1");
        await new Promise(resolve => setTimeout(resolve, 10));
      }

      const [after] = await queryRows<{ backends: number; }>(dsn, `select ${BACKENDS} as backends`, [applicationName]);
      assertEquals(after.backends, 2);
    } finally {
      await pool.close();
    }
  }
});

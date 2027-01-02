/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * `date`, `timestamp` and `timestamptz` values come back as stored, whatever
 * the time zone of the host and of the PostgreSQL session.
 *
 * The bug: the driver reads a `date` as midnight UTC since 0.19.5, the day
 * before in a zone west of it. It also sets a timestamp's year as the UTC year,
 * so one near New Year, where the two differ, came back a year off.
 */

import { assertEquals } from "@ende/assert";
import { normalizeRows } from "../server/row-normalizer.ts";
import { canRunPgTests, getTestDsn } from "../tests/pg-test-harness.ts";
import { ConnectionPool } from "./connection-pool.ts";
import { decodeTimestamp } from "./pg-timestamp.ts";

const ZONES = ["UTC", "America/Los_Angeles", "Asia/Tokyo"];

async function inEachZone(fn: (zone: string) => void | Promise<void>): Promise<void> {
  const previous = Ende.env.get("TZ");

  try {
    for (const zone of ZONES) {
      Ende.env.set("TZ", zone);
      await fn(zone);
    }
  } finally {
    if (previous === undefined)
      Ende.env.delete("TZ");
    else
      Ende.env.set("TZ", previous);
  }
}

Ende.test("decodeTimestamp - a timestamp is that wall-clock time in UTC, in any zone", async () => {
  await inEachZone(zone => {
    assertEquals(decodeTimestamp("2024-12-31 20:00:00"), new Date("2024-12-31T20:00:00Z"), zone);
    assertEquals(decodeTimestamp("2025-01-01 03:00:00.57"), new Date("2025-01-01T03:00:00.570Z"), zone);
    assertEquals(decodeTimestamp("0001-01-01 00:00:00"), new Date("0001-01-01T00:00:00Z"), zone);
  });
});

Ende.test("decodeTimestamp - a timestamptz is its instant, whatever the offset it is written with", async () => {
  await inEachZone(zone => {
    for (const text of ["2025-01-01 04:00:00+00", "2024-12-31 20:00:00-08", "2025-01-01 09:30:00+05:30", "2024-12-31 20:07:02-07:52:58"])
      assertEquals(decodeTimestamp(text), new Date("2025-01-01T04:00:00Z"), `${text} in ${zone}`);

    assertEquals(decodeTimestamp("2026-01-15 10:20:30.123456+00"), new Date("2026-01-15T10:20:30.123Z"), zone);
  });
});

Ende.test("decodeTimestamp - infinity is a number, as the driver has it", () => {
  assertEquals([decodeTimestamp("infinity"), decodeTimestamp("-infinity")], [Infinity, -Infinity]);
});

Ende.test({
  name: "PG dates and timestamps: as stored, in any zone of the host and the session",
  ignore: !canRunPgTests(),
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const connectionString = await getTestDsn();

    await inEachZone(async host => {
      const pool = new ConnectionPool({ cleanupInterval: 0, connectionString, maxConnections: 1, minConnections: 1 });
      await pool.initialize();

      try {
        for (const session of ZONES) {
          await pool.query(`SET timezone = '${session}'`);
          const { columnTypes, rows } = await pool.query(`SELECT
            '2024-01-02'::date AS day,
            ARRAY['2024-02-29', NULL]::date[] AS days,
            'infinity'::date AS never,
            '2024-12-31T20:00'::timestamp AS eve,
            '2024-03-10T02:30'::timestamp AS gap,
            ARRAY['2025-01-01T03:00', NULL]::timestamp[] AS mornings,
            '2025-01-01T04:00Z'::timestamptz AS instant,
            ARRAY['2024-12-31T18:00Z', NULL]::timestamptz[] AS instants`);

          assertEquals(JSON.parse(JSON.stringify(normalizeRows(rows, columnTypes))), [{
            day: "2024-01-02",
            days: ["2024-02-29", null],
            eve: "2024-12-31T20:00:00",
            gap: "2024-03-10T02:30:00", /*** skipped by daylight saving time in Los Angeles ***/
            instant: "2025-01-01T04:00:00.000Z",
            instants: ["2024-12-31T18:00:00.000Z", null],
            mornings: ["2025-01-01T03:00:00", null],
            never: "infinity"
          }], `host ${host}, session ${session}`);
        }
      } finally {
        await pool.close();
      }
    });
  }
});

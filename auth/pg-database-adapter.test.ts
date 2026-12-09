/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * Tests for PgDatabaseAdapter
 */

/*** NATIVE ------------------------------------------- ***/

import { assertEquals, assertStrictEquals } from "@ende/assert";

/*** UTILITY ------------------------------------------ ***/

import { convertPlaceholders, PgDatabaseAdapter, PgPoolDatabaseAdapter } from "./pg-database-adapter.ts";
import { DatabaseInterface, QueryResult } from "./database-interface.ts";

/** Fake DatabaseConnection for testing delegation */
class FakeDatabaseConnection {
  calls: { args: any[]; method: string; }[] = [];
  private _connected = false;
  queryResult: QueryResult = { rowCount: 0, rows: [] };

  close(): Promise<void> {
    this.calls.push({ args: [], method: "close" });
    this._connected = false;

    return Promise.resolve();
  }

  connect(): Promise<void> {
    this.calls.push({ args: [], method: "connect" });
    this._connected = true;

    return Promise.resolve();
  }

  execute(sql: string, params?: any[]): Promise<void> {
    this.calls.push({ args: [sql, params], method: "execute" });
    return Promise.resolve();
  }

  isConnected(): boolean {
    return this._connected;
  }

  query(sql: string, params?: any[]): Promise<QueryResult> {
    this.calls.push({ args: [sql, params], method: "query" });
    return Promise.resolve(this.queryResult);
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    this.calls.push({ method: "transaction", args: [] });
    await this.execute("BEGIN");

    try {
      const result = await fn();
      await this.execute("COMMIT");

      return result;
    } catch (error) {
      await this.execute("ROLLBACK");
      throw error;
    }
  }
}

/*** RUNTIME ------------------------------------------ ***/

/*** convertPlaceholders tests ***/

Ende.test("convertPlaceholders - single placeholder", () => {
  assertEquals(convertPlaceholders("SELECT * FROM users WHERE id = ?"), "SELECT * FROM users WHERE id = $1");
});

Ende.test("convertPlaceholders - multiple placeholders", () => {
  assertEquals(
    convertPlaceholders("INSERT INTO users (id, email, name) VALUES (?, ?, ?)"),
    "INSERT INTO users (id, email, name) VALUES ($1, $2, $3)"
  );
});

Ende.test("convertPlaceholders - no placeholders", () => {
  const sql = "SELECT * FROM users";
  assertEquals(convertPlaceholders(sql), sql);
});

Ende.test("convertPlaceholders - skips ? inside single-quoted strings", () => {
  assertEquals(
    convertPlaceholders("SELECT * FROM users WHERE name = '?' AND id = ?"),
    "SELECT * FROM users WHERE name = '?' AND id = $1"
  );
});

Ende.test("convertPlaceholders - handles escaped single quotes", () => {
  assertEquals(
    convertPlaceholders("SELECT * FROM users WHERE name = 'it''s?' AND id = ?"),
    "SELECT * FROM users WHERE name = 'it''s?' AND id = $1"
  );
});

Ende.test("convertPlaceholders - mixed string and param placeholders", () => {
  assertEquals(
    convertPlaceholders("UPDATE users SET name = ? WHERE email = '?' AND id = ?"),
    "UPDATE users SET name = $1 WHERE email = '?' AND id = $2"
  );
});

Ende.test("convertPlaceholders - complex INSERT with many params", () => {
  assertEquals(
    convertPlaceholders(
      "INSERT INTO users (id, email, username, passwordHash, emailVerified, metadata, verification_token) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ),
    "INSERT INTO users (id, email, username, passwordHash, emailVerified, metadata, verification_token) VALUES ($1, $2, $3, $4, $5, $6, $7)"
  );
});

/*** PgDatabaseAdapter delegation tests ***/

Ende.test("PgDatabaseAdapter - delegates connect", async () => {
  const fake = new FakeDatabaseConnection();
  const adapter = new PgDatabaseAdapter(fake as any);

  await adapter.connect();

  assertEquals(fake.calls.length, 1);
  assertEquals(fake.calls[0].method, "connect");
});

Ende.test("PgDatabaseAdapter - delegates close", async () => {
  const fake = new FakeDatabaseConnection();
  const adapter = new PgDatabaseAdapter(fake as any);

  await adapter.close();

  assertEquals(fake.calls.length, 1);
  assertEquals(fake.calls[0].method, "close");
});

Ende.test("PgDatabaseAdapter - delegates isConnected", async () => {
  const fake = new FakeDatabaseConnection();
  const adapter = new PgDatabaseAdapter(fake as any);

  assertEquals(adapter.isConnected(), false);
  await adapter.connect();
  assertEquals(adapter.isConnected(), true);
});

Ende.test("PgDatabaseAdapter - execute converts placeholders", async () => {
  const fake = new FakeDatabaseConnection();
  const adapter = new PgDatabaseAdapter(fake as any);

  await adapter.execute("UPDATE users SET name = ? WHERE id = ?", ["Ada", "123"]);

  const executeCall = fake.calls.find(c => c.method === "execute");
  assertEquals(executeCall?.args[0], "UPDATE users SET name = $1 WHERE id = $2");
  assertEquals(executeCall?.args[1], ["Ada", "123"]);
});

Ende.test("PgDatabaseAdapter - query converts placeholders", async () => {
  const fake = new FakeDatabaseConnection();
  fake.queryResult = { rows: [{ id: "1" }], rowCount: 1 };

  const adapter = new PgDatabaseAdapter(fake as any);
  const result = await adapter.query("SELECT * FROM users WHERE email = ?", ["test@test.com"]);
  const queryCall = fake.calls.find(c => c.method === "query");

  assertEquals(queryCall?.args[0], "SELECT * FROM users WHERE email = $1");
  assertEquals(queryCall?.args[1], ["test@test.com"]);
  assertEquals(result.rows.length, 1);
  assertEquals(result.rowCount, 1);
});

Ende.test("PgDatabaseAdapter - transaction passes adapter to callback", async () => {
  const fake = new FakeDatabaseConnection();
  const adapter = new PgDatabaseAdapter(fake as any);

  let receivedDb: DatabaseInterface | null = null;

  await adapter.transaction(db => {
    receivedDb = db;
    return Promise.resolve();
  });

  /*** The callback should receive the adapter itself (for correct placeholder conversion) ***/
  assertStrictEquals(receivedDb, adapter);
});

/*** PgPoolDatabaseAdapter tests ***/

/** Fake ConnectionPool: runs transactions on one dedicated connection, as the real pool does */
class FakeConnectionPool {
  calls: { args: any[]; method: string; }[] = [];
  private closed = false;
  transactionConnection = new FakeDatabaseConnection();

  close(): Promise<void> {
    this.calls.push({ args: [], method: "close" });
    this.closed = true;

    return Promise.resolve();
  }

  execute(sql: string, params?: any[]): Promise<void> {
    this.calls.push({ args: [sql, params], method: "execute" });
    return Promise.resolve();
  }

  initialize(): Promise<void> {
    this.calls.push({ args: [], method: "initialize" });
    return Promise.resolve();
  }

  isClosed(): boolean {
    return this.closed;
  }

  query(sql: string, params?: any[]): Promise<QueryResult> {
    this.calls.push({ args: [sql, params], method: "query" });
    return Promise.resolve({ rowCount: 0, rows: [] });
  }

  transaction<T>(fn: (conn: FakeDatabaseConnection) => Promise<T>): Promise<T> {
    this.calls.push({ args: [], method: "transaction" });
    return this.transactionConnection.transaction(() => fn(this.transactionConnection));
  }
}

Ende.test("PgPoolDatabaseAdapter - connect initializes the pool", async () => {
  const pool = new FakeConnectionPool();
  await new PgPoolDatabaseAdapter(pool as any).connect();

  assertEquals(pool.calls.map(c => c.method), ["initialize"]);
});

Ende.test("PgPoolDatabaseAdapter - isConnected is false once the pool is closed", async () => {
  const pool = new FakeConnectionPool();
  const adapter = new PgPoolDatabaseAdapter(pool as any);

  assertEquals(adapter.isConnected(), true);
  await adapter.close();
  assertEquals(adapter.isConnected(), false);
});

Ende.test("PgPoolDatabaseAdapter - query converts placeholders", async () => {
  const pool = new FakeConnectionPool();
  await new PgPoolDatabaseAdapter(pool as any).query("SELECT * FROM users WHERE email = ?", ["a@b.co"]);

  assertEquals(pool.calls[0].args, ["SELECT * FROM users WHERE email = $1", ["a@b.co"]]);
});

Ende.test("PgPoolDatabaseAdapter - execute converts placeholders", async () => {
  const pool = new FakeConnectionPool();
  await new PgPoolDatabaseAdapter(pool as any).execute("DELETE FROM users WHERE id = ?", ["1"]);

  assertEquals(pool.calls[0].args, ["DELETE FROM users WHERE id = $1", ["1"]]);
});

Ende.test("PgPoolDatabaseAdapter - transaction statements run on the transaction's own connection", async () => {
  const pool = new FakeConnectionPool();
  const adapter = new PgPoolDatabaseAdapter(pool as any);

  await adapter.transaction(db => db.execute("UPDATE users SET name = ? WHERE id = ?", ["Ada", "1"]));

  assertEquals(pool.transactionConnection.calls.filter(c => c.method === "execute").map(c => c.args[0]), [
    "BEGIN",
    "UPDATE users SET name = $1 WHERE id = $2",
    "COMMIT"
  ]);
});

/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * Data Migration System
 *
 * Provides a framework for running custom TypeScript data migrations
 * alongside schema (DDL) migrations. Data migration files are named
 * `m<timestamp>_<name>.data.ts` and live in `dbschema/migrations/`. Each runs
 * once per database, in timestamp order, with the first `disc migrate` that
 * finds it: after the DDL, in the same transaction.
 */

import { ConnectionPool } from "../lib/connection-pool.ts";
import type { DatabaseConnection } from "../lib/database.ts";
import { MigrationError } from "../lib/errors.ts";
import { logger } from "../postgres/logger.ts";

/**
 * Context passed to data migration up/down functions.
 * Provides helpers for executing SQL and EdgeQL queries
 * within the migration transaction.
 */
export interface DataMigrationContext {
  sql(query: string, params?: unknown[]): Promise<unknown[]>;
  edgeql(query: string, params?: unknown[]): Promise<unknown>;
  pool: ConnectionPool;
  log(message: string): void;
}

/**
 * Shape of a data migration module.
 * Each `.data.ts` file must export a default object matching this interface.
 */
export interface DataMigration {
  /** The file's name without `.data.ts`, which a database remembers it by. Set when it is loaded. */
  file?: string;
  name: string;
  /** Informational: the order comes from the file's name. */
  timestamp?: string;
  up(context: DataMigrationContext): Promise<void>;
  down?(context: DataMigrationContext): Promise<void>;
}

/**
 * Discovers and executes data migration files.
 */
export class DataMigrationRunner {
  /**
   * Load the `*.data.ts` files of a directory, in timestamp order. One that
   * can't be loaded is an error: skipped, it would never run and nobody would
   * know.
   */
  async discoverMigrations(dir: string): Promise<DataMigration[]> {
    const files: string[] = [];

    try {
      for await (const entry of Ende.readDir(dir)) {
        if (entry.isFile && entry.name.endsWith(".data.ts"))
          files.push(entry.name.slice(0, -".data.ts".length));
      }
    } catch (error) {
      // No directory — no data migrations
      if (error instanceof Ende.errors.NotFound)
        return [];

      throw error;
    }

    const migrations: DataMigration[] = [];

    for (const file of files.sort()) {
      const timestamp = file.match(/^m(\d{8,}T?\d*)_/)?.[1];

      if (!timestamp)
        throw new MigrationError(
          `Data migration ${file}.data.ts: the name must be m<timestamp>_<name>.data.ts, such as m20260131T120000_backfill_roles.data.ts`
        );

      let migration: DataMigration | undefined;

      try {
        migration = (await import(new URL(`file://${Ende.realPathSync(`${dir}/${file}.data.ts`)}`).href)).default;
      } catch (error) {
        throw new MigrationError(`Data migration ${file}.data.ts can't be loaded: ${error instanceof Error ? error.message : String(error)}`);
      }

      if (typeof migration?.up !== "function")
        throw new MigrationError(`Data migration ${file}.data.ts has no default export with an up() function`);

      migrations.push({ ...migration, file, name: migration.name ?? file, timestamp: migration.timestamp ?? timestamp });
    }

    return migrations;
  }

  /**
   * Run a data migration's up() on `conn`, in the caller's transaction.
   */
  async runMigration(migration: DataMigration, conn: DatabaseConnection, pool: ConnectionPool): Promise<void> {
    logger.info(`Running data migration: ${migration.name}`);

    try {
      await migration.up(this.createContext(conn, pool));
    } catch (error) {
      throw new MigrationError(
        `Data migration "${migration.file ?? migration.name}" failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * Undo a data migration with its down() on `conn`, in the caller's
   * transaction. Throws if down() is not defined on the migration.
   */
  async rollbackMigration(migration: DataMigration, conn: DatabaseConnection, pool: ConnectionPool): Promise<void> {
    if (!migration.down) {
      throw new MigrationError(
        `Data migration "${migration.file ?? migration.name}" does not define a down() function and cannot be rolled back`
      );
    }

    logger.info(`Rolling back data migration: ${migration.name}`);

    try {
      await migration.down(this.createContext(conn, pool));
    } catch (error) {
      throw new MigrationError(
        `Data migration "${migration.file ?? migration.name}" rollback failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * The context of a migration running on `conn`.
   */
  private createContext(conn: DatabaseConnection, pool: ConnectionPool): DataMigrationContext {
    return {
      sql: async (query: string, params?: unknown[]): Promise<unknown[]> => {
        const result = await conn.query(query, params);
        return result.rows;
      },
      edgeql: (
        _query: string,
        _params?: unknown[]
      ): Promise<unknown> => {
        // EdgeQL execution is a placeholder — requires EdgeQL compiler integration
        return Promise.reject(
          new MigrationError(
            "EdgeQL execution in data migrations is not yet supported. Use sql() instead."
          )
        );
      },
      pool,
      log: (message: string): void => {
        logger.info(`[data-migration] ${message}`);
      }
    };
  }
}

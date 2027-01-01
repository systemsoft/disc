/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * Migration Engine - orchestrates schema diffing, DDL generation, and migration execution
 */

import { ConnectionPool } from "../lib/connection-pool.ts";
import { DatabaseConnection } from "../lib/database.ts";
import { MigrationError } from "../lib/errors.ts";
import { Err, Ok, Result } from "../lib/result.ts";
import { logger } from "../postgres/logger.ts";
import { Module, normalizeModules } from "../schema/converter.ts";
import { DataMigrationRunner, type DataMigration } from "./data-migration.ts";
import { DDLGenerator } from "./ddl.ts";
import { SchemaDiffer } from "./differ.ts";
import {
  reconcileAbstractMirrors,
  reconcileColumnTypes,
  reconcileConstraintChecks,
  reconcileCreateTables,
  reconcileDeclaredIndexes,
  reconcileDeclaredLinkProperties,
  reconcileFiniteChecks,
  reconcileLinkDeleteRules,
  reconcileRewrites,
  reconcileTextColumns,
  withoutDropsOf,
  type ExistingColumn,
  type ExistingDeleteRules,
  type ExistingFiniteChecks,
  type ExistingTriggers
} from "./reconcile.ts";
import { legacySchemaHash, schemaHash } from "./schema-hash.ts";
import { MigrationTracker } from "./tracker.ts";
import * as Types from "./types.ts";

/**
 * Prefix of the comment `DDLGenerator.generateRollbackDDL` emits for a step it
 * cannot generate (a dropped index, trigger, link or table of a migration
 * recorded without the schema before it has no definition to recreate).
 */
const MANUAL_ROLLBACK_MARKER = "-- MANUAL ROLLBACK REQUIRED";

/**
 * The steps of a stored rollback that have to be done by hand. Executing the
 * rest skips them silently (comments are stripped before execution), so a
 * rollback with any of these is refused.
 */
function manualRollbackSteps(rollbackSql: string[]): string[] {
  return rollbackSql
    .map(statement => statement.trim())
    .filter(statement => statement.startsWith(MANUAL_ROLLBACK_MARKER))
    .map(statement => statement.slice("-- ".length));
}

/**
 * Prefix of the comment `DDLGenerator.generateRollbackDDL` emits for each
 * dropped table, column or link it recreates: the data the migration deleted
 * with it does not come back.
 */
const RESTORED_EMPTY_MARKER = "-- RESTORED EMPTY: ";

/*** What a stored rollback recreates without its data (see `RESTORED_EMPTY_MARKER`). ***/
function restoredEmpty(rollbackSql: string[]): string[] {
  return rollbackSql
    .map(statement => statement.trim())
    .filter(statement => statement.startsWith(RESTORED_EMPTY_MARKER))
    .map(statement => statement.slice(RESTORED_EMPTY_MARKER.length));
}

/*** Where the database repairs read the catalog from: the pool, or a rollback's transaction, which sees what it has changed so far. ***/
type SqlReader = Pick<DatabaseConnection, "query">;

/*** Thrown to end a dry-run rollback's transaction, so nothing it ran is kept. ***/
const DRY_RUN_ABORT = new Error("dry-run rollback ends here");

function manualRollbackError(migrationId: string, steps: string[]): MigrationError {
  return new MigrationError(
    `Migration ${migrationId} cannot be rolled back automatically — its rollback needs manual steps:\n` +
      steps.map(step => `  - ${step}`).join("\n") +
      `\nNothing was run and the migration record was kept. Handle these steps by hand or restore from a backup.`
  );
}

export class MigrationEngine {
  private dataMigrationRunner = new DataMigrationRunner();
  private differ = new SchemaDiffer();
  private ddlGenerator = new DDLGenerator();
  private appliedMigrations = new Set<string>();
  private db?: DatabaseConnection;
  private pool?: ConnectionPool;
  private tracker?: MigrationTracker;
  /**
   * Cached post-state modules from the latest applied migration. Populated
   * during `initialize()` from `disc_migrations.schema_modules`. SchemaManager
   * reads this via `getLatestAppliedModules()` to prime `currentModules` so
   * a fresh CLI `disc migrate` diffs against the actual applied schema
   * rather than null.
   */
  private latestAppliedModules: Module[] | null = null;
  /**
   * Cached schema_hash from the latest applied migration. Used as the
   * fallback "is this a no-op?" check when `latestAppliedModules` is null
   * (migrations recorded before the schema_modules column existed).
   */
  private latestAppliedSchemaHash: string | null = null;

  constructor(private config: Types.MigrationConfig) {
    if (config.connectionPool)
      this.pool = config.connectionPool;
  }

  /**
   * Emit a progress event to the configured listener. Listener errors are
   * swallowed and logged at warn level so listener bugs never break a
   * migration. (gh/geldata#7490)
   */
  private emit(event: Types.MigrationProgressEvent): void {
    if (!this.config.onProgress)
      return;

    try {
      this.config.onProgress(event);
    } catch (err) {
      logger.warn("migration progress listener threw", {
        error: err instanceof Error ? err.message : String(err),
        kind: event.kind
      });
    }
  }

  /**
   * Initialize the migration engine (set up tracker if pool is available)
   */
  async initialize(): Promise<void> {
    if (this.pool) {
      this.tracker = new MigrationTracker(this.pool);
      await this.tracker.initialize();
      // Load previously applied migrations from DB
      const applied = await this.tracker.getAppliedMigrations();

      if (applied.ok) {
        for (const id of applied.value) {
          this.appliedMigrations.add(id);
        }
      }

      await this.loadLatestApplied();
    }
  }

  /**
   * Cache the post-state schema and schema_hash of the latest applied migration.
   * Called on initialize and again after a rollback removes the latest record, so the
   * next plan diffs against the rolled-back-to snapshot.
   */
  private async loadLatestApplied(): Promise<void> {
    if (!this.tracker)
      return;

    // Load the post-state schema of the latest applied migration so
    // SchemaManager can prime its `currentModules` baseline. Without
    // this, a fresh `disc migrate` against a previously-migrated DB
    // diffs against null and emits "create everything" ops that
    // collide with existing types/tables.
    const modules = await this.tracker.getLatestSchemaModules();
    this.latestAppliedModules = modules.ok ? modules.value : null;

    // Also cache the latest schema_hash as a fallback baseline
    // detector for rows that pre-date the schema_modules column.
    const hash = await this.tracker.getLatestSchemaHash();
    this.latestAppliedSchemaHash = hash.ok ? hash.value : null;
  }

  /**
   * Return the post-state schema modules of the latest applied migration
   * (null when no migrations are recorded or the latest row pre-dates the
   * schema_modules column). SchemaManager calls this in `initialize()` to
   * prime its `currentModules` baseline.
   */
  getLatestAppliedModules(): Module[] | null {
    return this.latestAppliedModules;
  }

  /**
   * Return the schema_hash of the latest applied migration, or null if no
   * migrations have been recorded. Used as the fallback "is this a no-op?"
   * detector when `getLatestAppliedModules()` returns null.
   */
  getLatestAppliedSchemaHash(): string | null {
    return this.latestAppliedSchemaHash;
  }

  /**
   * Compute the stable hash of the given schema in the same format used
   * for `disc_migrations.schema_hash`. Exposed so SchemaManager can detect
   * the no-op case when only `latestAppliedSchemaHash` is available
   * (legacy rows without stored schema_modules): if the on-disk schema
   * hashes to the stored value, the new migrate is a no-op.
   */
  hashSchemaForBaseline(schema: Module[]): string {
    return schemaHash(schema);
  }

  /**
   * Whether `schema` is the one the latest applied migration recorded, going
   * by its hash: the only baseline of a row without stored schema_modules.
   * Such a row's hash predates hashes that tell schemas apart, so an edit
   * since then can't be seen; it is logged, and the schema taken as applied.
   */
  matchesLatestAppliedHash(schema: Module[]): boolean {
    if (this.latestAppliedSchemaHash === legacySchemaHash(schema.length)) {
      logger.warn(
        "the latest migration was recorded without its schema, so changes made to the schema since then can't be detected; " +
          "it is taken to be unchanged"
      );
      return true;
    }
    return this.latestAppliedSchemaHash === schemaHash(schema);
  }

  /**
   * Number of migrations recorded in `disc_migrations`. Used by
   * SchemaManager to distinguish "fresh DB" from "DB has migrations but
   * we couldn't recover the baseline".
   */
  appliedMigrationCount(): number {
    return this.appliedMigrations.size;
  }

  /**
   * Backfill the post-state modules onto the latest applied migration
   * row. Called by SchemaManager when the schema-hash fallback detects
   * a no-op against a legacy row — persisting the modules means future
   * runs prime currentModules directly and skip the fallback.
   */
  async updateLatestAppliedModules(modules: Module[]): Promise<void> {
    if (!this.tracker)
      return;

    const hash = schemaHash(modules);
    const result = await this.tracker.updateLatestSchemaModules(modules, hash);

    if (result.ok) {
      this.latestAppliedModules = modules;
      this.latestAppliedSchemaHash = hash;
    } else
      logger.warn("failed to update schema_modules on latest row", { error: result.error.message });
  }

  /**
   * Tell the DDL generator the column type of each scalar `schema` declares:
   * an enum's PG enum type, and for a non-enum scalar (`scalar type Count
   * extending int64`) the type it extends — either would otherwise be TEXT.
   * A sequence scalar's properties also default to its sequence's next value.
   */
  private primeScalarTypes(schema: Module[]): void {
    this.ddlGenerator.setEnumScalars(this.differ.enumScalarNames(schema));
    this.ddlGenerator.setScalarBaseTypes(this.differ.scalarBaseTypes(schema));
    this.ddlGenerator.setSequenceScalars(this.differ.sequenceScalarNames(schema));
  }

  /**
   * Generate a migration plan from schema changes
   */
  planMigration(oldSchema: Module[] | null, newSchema: Module[]): Result<Types.MigrationPlan, MigrationError> {
    try {
      // Prime the DDL generator's enum scalar registry from the
      // post-state schema. (gh/geldata#8517) Without this, properties
      // typed as a user-declared enum scalar (`status: Status`) would
      // emit columns of type TEXT instead of `disc_enum_status`. The
      // cascade reorder pass in the differ guarantees scalar
      // `CREATE TYPE`s fire before any column referencing them, so
      // setting the registry from `newSchema` is safe even mid-batch.
      this.primeScalarTypes(newSchema);

      // Route the no-baseline case through the differ with an empty old
      // schema rather than a separate `generateInitialMigration` path. The
      // differ creates tables for abstract types (so FKs to a polymorphic
      // link target like `Reaction.target -> Content` resolve), whereas the
      // initial-only path skipped abstract types while still emitting those
      // FKs — producing "relation <abstract> does not exist" on apply.
      const operations = this.differ.diff(oldSchema ?? [], newSchema);

      const migration: Types.Migration = {
        createdAt: new Date(),
        description: this.generateMigrationDescription(operations),
        id: this.generateMigrationId(),
        name: this.generateMigrationName(operations),
        operations,
        schemaHash: schemaHash(newSchema)
      };

      const plan: Types.MigrationPlan = {
        estimatedDuration: this.estimateDuration(operations),
        fromSchema: oldSchema ?? [],
        migrations: [migration],
        operationsCount: operations.length,
        targetSchemaHash: migration.schemaHash,
        toSchema: newSchema
      };

      return Ok(plan);
    } catch (error) {
      return Err(new MigrationError(`Failed to plan migration: ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  /**
   * Add the index backfill to a plan: `CREATE … INDEX IF NOT EXISTS` for every
   * index `newSchema` declares that the database lacks and the plan does not
   * already create (see `reconcileDeclaredIndexes`), plus the junction columns
   * of declared link properties the database lacks (see
   * `reconcileDeclaredLinkProperties`), plus the conversion of columns created
   * as TEXT before Disc mapped their type (see `reconcileTextColumns`), plus
   * the repair of link delete rules migrated before Disc applied them (see
   * `reconcileLinkDeleteRules`). The backfill travels as
   * ordinary operations of the plan, so preview, unsafe-op gating, execution,
   * history and rollback treat it like any other change — and a plan whose
   * diff is empty stops being a no-op exactly when there is something to fix.
   *
   * Only reads the database, so a dry-run engine with a pool previews it too.
   * Returns the plan unchanged when there is no database to look at
   * or nothing is missing, which is what makes a second `disc migrate` a no-op.
   */
  async withIndexBackfill(plan: Types.MigrationPlan, newSchema: Module[]): Promise<Types.MigrationPlan> {
    if (!this.pool || plan.migrations.length === 0)
      return plan;

    const backfill = await this.repairOperations(newSchema, plan.migrations.flatMap(m => m.operations), this.pool);

    if (backfill.length === 0)
      return plan;

    /*** `planMigration` always yields one migration; the backfill joins the last one so it runs
         after every table and column the plan creates. ***/
    const migrations = [...plan.migrations];
    const last = migrations[migrations.length - 1];
    const operations = [...last.operations, ...backfill];

    migrations[migrations.length - 1] = {
      ...last,
      description: this.generateMigrationDescription(operations),
      name: this.generateMigrationName(operations),
      operations
    };

    const allOperations = migrations.flatMap(m => m.operations);

    return {
      ...plan,
      estimatedDuration: this.estimateDuration(allOperations),
      migrations,
      operationsCount: allOperations.length
    };
  }

  /**
   * The operations that bring the database `db` reads in line with `schema`
   * beyond what the `planned` operations do: the backfill `withIndexBackfill`
   * adds to a plan, and the repair a rollback runs against the rolled-back-to
   * snapshot (see `rollBackOn`).
   */
  private async repairOperations(
    schema: Module[],
    planned: Types.MigrationOperation[],
    db: SqlReader
  ): Promise<Types.MigrationOperation[]> {
    this.primeScalarTypes(schema);
    const deleteRules = await reconcileLinkDeleteRules(
      this.differ.declaredLinks(schema),
      planned,
      this.ddlGenerator,
      tableNames => this.readExistingDeleteRules(db, tableNames)
    );

    for (const missing of deleteRules.missingForeignKeys)
      logger.warn(`Delete-rule check: ${missing}`);

    const declaredColumns = this.differ.declaredColumns(schema, property => this.ddlGenerator.propertyColumnType(property));

    return [
      // Junction columns of link properties declared before Disc stored them
      // (see `reconcileDeclaredLinkProperties`) — same reasoning as indexes.
      ...await reconcileDeclaredLinkProperties(
        this.differ.declaredLinkProperties(schema),
        planned,
        tableName => this.readExistingColumns(db, tableName)
      ),
      // FK actions and delete-target triggers the snapshot declares but the
      // database lacks (see `reconcileLinkDeleteRules`).
      ...deleteRules.operations,
      ...await reconcileDeclaredIndexes(
        await this.onExistingTables(db, this.differ.declaredIndexes(schema)),
        planned,
        names => this.readExistingIndexNames(db, names)
      ),
      // Columns created as TEXT before Disc mapped their type (`bigint`,
      // `array<Enum>`, … — see `reconcileTextColumns`). Last, so any enum the
      // plan creates or renames already has its final name.
      ...await reconcileTextColumns(
        declaredColumns,
        planned,
        tableName => this.readExistingColumns(db, tableName)
      ),
      // Columns of user scalars created with another module's same-named
      // scalar's type, before a bare scalar name resolved in the property's
      // own module (see `reconcileColumnTypes`).
      ...await reconcileColumnTypes(
        declaredColumns.filter(column => this.ddlGenerator.namesUserScalar(column.propertyType)),
        planned,
        tableName => this.readExistingColumns(db, tableName)
      ),
      // The CHECKs keeping NaN, ±Infinity and fractional bigints out of
      // decimal and bigint columns created before Disc emitted them (see
      // `reconcileFiniteChecks`). After the conversions, so a column that
      // was TEXT is numeric by then.
      ...await reconcileFiniteChecks(
        declaredColumns,
        planned,
        column => this.ddlGenerator.finiteCheck(column.tableName, column.columnName, column.propertyType, column.multi === true)?.name,
        tableNames => this.readExistingFiniteChecks(db, tableNames)
      ),
      // The copies of concrete types' rows in their abstract ancestors'
      // tables, which links to an abstract type reference (see
      // `reconcileAbstractMirrors`). After the conversions, so the rows are
      // copied with their final column types.
      ...await reconcileAbstractMirrors(this.differ.declaredAbstractMirrors(schema), () => this.readAbstractMirrors(db)),
      // Rewrite triggers added, dropped or changed before Disc migrated them
      // (see `reconcileRewrites`).
      ...await reconcileRewrites(
        this.differ.declaredRewrites(schema),
        planned,
        this.ddlGenerator,
        tableNames => this.readExistingTriggers(db, tableNames)
      ),
      // The CHECKs of expression and scalar-type constraints declared before
      // Disc compiled them (see `reconcileConstraintChecks`). Last, so every
      // column they read has its final type.
      ...await reconcileConstraintChecks(
        this.differ.declaredChecks(schema, false),
        planned,
        tableNames => this.readExistingFiniteChecks(db, tableNames)
      )
    ];
  }

  /**
   * Generate DDL statements from a migration plan
   */
  generateDDL(plan: Types.MigrationPlan): Result<string[], MigrationError> {
    try {
      const statements: string[] = [];

      for (const migration of plan.migrations) {
        statements.push(`-- Migration: ${migration.name}`);
        statements.push(`-- ID: ${migration.id}`);
        statements.push(`-- Created: ${migration.createdAt.toISOString()}`);
        statements.push("");

        const ddlStatements = this.ddlGenerator.generateDDL(migration.operations);
        statements.push(...ddlStatements);
        statements.push("");
      }

      return Ok(statements);
    } catch (error) {
      return Err(new MigrationError(`Failed to generate DDL: ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  /**
   * Execute a migration plan against the configured database.
   *
   * `skipHistory` (gh/geldata#3761): when true, DDL still executes
   * but the engine doesn't record the migration in `disc_migrations`.
   * This is the path `disc db push` takes — push compacts a series
   * of dev iterations into the live schema without leaving migration
   * artifacts; a real `disc migrate` later sees the diff from the
   * recorded baseline to current and produces a single clean
   * migration.
   */
  async executeMigration(
    plan: Types.MigrationPlan,
    options?: { postStateModules?: Module[]; skipHistory?: boolean; }
  ): Promise<Result<Types.MigrationResult[], MigrationError>> {
    const planStartTime = Date.now();
    const results: Types.MigrationResult[] = [];

    this.emit({
      kind: "plan-started",
      totalMigrations: plan.migrations.length,
      totalOperations: plan.migrations.reduce((sum, m) => sum + m.operations.length, 0)
    });

    let migrationIndex = 0;

    for (const migration of plan.migrations) {
      migrationIndex += 1;
      const startTime = Date.now();

      this.emit({
        index: migrationIndex,
        kind: "migration-started",
        migrationId: migration.id,
        name: migration.name,
        total: plan.migrations.length
      });

      try {
        /*** Stored with the record so `disc migrate --rollback` can undo this migration. Built
             before the forward DDL, which resets the generator's per-batch state. ***/
        let rollbackSql = this.rollbackSqlFor(migration, plan);

        const generatedDDL = this.ddlGenerator.generateDDL(migration.operations);

        // Drift reconciliation: when the DB has diverged from migration
        // history (e.g. disc_migrations was dropped but tables remain), a
        // from-scratch plan re-emits CREATE TABLE for tables that already
        // exist. Skip CREATEs whose target already matches the intended
        // shape; fail loudly on a genuinely diverged table. (Never a blanket
        // CREATE TABLE IF NOT EXISTS, which would mask drift.)
        const reconciled = this.pool ?
          await reconcileCreateTables(
            generatedDDL,
            tableName => this.readExistingColumns(this.pool!, tableName)
          ) :
          { skippedTables: new Set<string>(), statements: generatedDDL };
        const ddlStatements = reconciled.statements;

        /*** A table whose CREATE was skipped existed before this migration; rolling it back
             must not drop it. ***/
        if (rollbackSql)
          rollbackSql = withoutDropsOf(rollbackSql, reconciled.skippedTables);

        if (ddlStatements.length > 0) {
          this.emit({
            kind: "ddl-executing",
            migrationId: migration.id,
            statementCount: ddlStatements.length
          });
        }

        /*** Data migrations are recorded in the transaction they run in: one that committed
             without its record would run again ***/
        const recordsInside = !!migration.dataMigrations && !!this.tracker && !options?.skipHistory;

        // Execute DDL statements
        await this.executeStatements(ddlStatements, migration.operations, async connection => {
          await this.runDataMigrations(migration, connection);

          if (!recordsInside)
            return;

          const recorded = await this.tracker!.recordMigration(
            migration,
            { appliedAt: new Date(), durationMs: Date.now() - startTime, migrationId: migration.id, rollbackSql, success: true },
            options?.postStateModules ?? null,
            connection
          );

          if (!recorded.ok)
            throw recorded.error;
        });

        const endTime = Date.now();

        results.push({
          appliedAt: new Date(),
          durationMs: endTime - startTime,
          migrationId: migration.id,
          rollbackSql,
          success: true
        });

        this.appliedMigrations.add(migration.id);

        // Record in tracker unless caller asked to skip history
        // (gh/geldata#3761 — `disc db push` path).
        if (this.tracker && !options?.skipHistory) {
          if (!recordsInside) {
            await this.tracker.recordMigration(
              migration,
              results[results.length - 1],
              options?.postStateModules ?? null
            );
          }

          // Refresh the cached baseline so subsequent plan/apply calls
          // on this engine instance see the just-applied state.
          if (options?.postStateModules)
            this.latestAppliedModules = options.postStateModules;

          this.latestAppliedSchemaHash = migration.schemaHash;
        }

        this.emit({
          durationMs: endTime - startTime,
          kind: "migration-completed",
          migrationId: migration.id
        });
      } catch (error) {
        const errorMessage = error instanceof Error ?
          error.message :
          String(error);

        const failureDuration = Date.now() - startTime;

        this.emit({
          durationMs: failureDuration,
          error: errorMessage,
          kind: "migration-failed",
          migrationId: migration.id,
          rollbackAttempted: false
        });

        this.emit({
          durationMs: Date.now() - planStartTime,
          error: errorMessage,
          kind: "plan-failed"
        });

        return Err(new MigrationError(`Failed to execute migration: ${errorMessage}`));
      }
    }

    this.emit({
      durationMs: Date.now() - planStartTime,
      kind: "plan-completed",
      migrationCount: results.length
    });

    return Ok(results);
  }

  /**
   * Check if a migration has been applied
   */
  isMigrationApplied(migrationId: string): boolean {
    return this.appliedMigrations.has(migrationId);
  }

  /**
   * Get the current migration state
   */
  getMigrationState(): Types.MigrationState {
    const appliedMigrations = Array.from(this.appliedMigrations);

    return {
      appliedMigrations: appliedMigrations,
      currentSchemaHash: this.getCurrentSchemaHash(),
      lastAppliedAt: new Date(), // Would come from database in real implementation
      lastMigrationId: appliedMigrations[appliedMigrations.length - 1]
    };
  }

  /**
   * Generate rollback SQL for a migration. With the schemas of the `plan` it
   * belongs to, what the migration drops is recreated from its definition in
   * the schema before it (see `DDLGenerator.generateRollbackDDL`); without
   * them, those drops are manual steps.
   */
  generateRollbackSQL(
    migration: Types.Migration,
    plan?: Pick<Types.MigrationPlan, "fromSchema" | "toSchema">
  ): Result<string[], MigrationError> {
    try {
      if (!plan?.fromSchema || !plan.toSchema)
        return Ok(this.ddlGenerator.generateRollbackDDL(migration.operations));

      const reverse = this.reverseOperations(migration, plan.fromSchema, plan.toSchema);

      /*** The rollback returns to the schema before: its enums and scalars type the columns it recreates. ***/
      this.primeScalarTypes(plan.fromSchema);

      try {
        return Ok(this.ddlGenerator.generateRollbackDDL(migration.operations, reverse));
      } finally {
        this.primeScalarTypes(plan.toSchema);
      }
    } catch (error) {
      return Err(new MigrationError(`Failed to generate rollback SQL: ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  /**
   * The operations migrating `toSchema` back to `fromSchema`, where the
   * rollback of `migration` finds the definitions of what it drops. Empty
   * (logged) when that diff fails, and the drops stay manual steps.
   */
  private reverseOperations(migration: Types.Migration, fromSchema: Module[], toSchema: Module[]): Types.MigrationOperation[] {
    try {
      return this.differ.diff(toSchema, fromSchema);
    } catch (error) {
      logger.warn(
        `Migration ${migration.id}: rolling it back will need manual steps for what it drops — ` +
          `the schema before it can't be diffed back to (${error instanceof Error ? error.message : String(error)})`
      );
      return [];
    }
  }

  /**
   * The rollback SQL to store with `migration`, or undefined (logged) when it can't be generated —
   * the migration still applies; only a later rollback of it is refused.
   */
  private rollbackSqlFor(migration: Types.Migration, plan: Types.MigrationPlan): string[] | undefined {
    const result = this.generateRollbackSQL(migration, plan);

    /*** Without a statement, the rollback would be refused as one that was never stored ***/
    if (result.ok && result.value.length === 0 && migration.dataMigrations)
      return ["-- No schema change to undo"];

    if (result.ok)
      return result.value;

    logger.warn(`Migration ${migration.id} will be recorded without rollback SQL: ${result.error.message}`);
    return undefined;
  }

  /**
   * Execute migration with automatic rollback on error
   */
  async executeMigrationWithRollback(
    plan: Types.MigrationPlan,
    options?: { postStateModules?: Module[]; }
  ): Promise<Result<Types.MigrationResult[], MigrationError>> {
    const planStartTime = Date.now();
    const results: Types.MigrationResult[] = [];

    this.emit({
      kind: "plan-started",
      totalMigrations: plan.migrations.length,
      totalOperations: plan.migrations.reduce((sum, m) => sum + m.operations.length, 0)
    });

    let migrationIndex = 0;

    for (const migration of plan.migrations) {
      migrationIndex += 1;
      const startTime = Date.now();
      let rollbackSQL: string[] | null = null;

      this.emit({
        index: migrationIndex,
        kind: "migration-started",
        migrationId: migration.id,
        name: migration.name,
        total: plan.migrations.length
      });

      try {
        // Generate rollback SQL before executing
        const rollbackResult = this.generateRollbackSQL(migration, plan);

        if (rollbackResult.ok)
          rollbackSQL = rollbackResult.value;

        // Execute the migration
        const ddlStatements = this.ddlGenerator.generateDDL(migration.operations);

        if (ddlStatements.length > 0) {
          this.emit({
            kind: "ddl-executing",
            migrationId: migration.id,
            statementCount: ddlStatements.length
          });
        }

        await this.executeStatements(ddlStatements, migration.operations, connection => this.runDataMigrations(migration, connection));

        const endTime = Date.now();

        results.push({
          appliedAt: new Date(),
          durationMs: endTime - startTime,
          migrationId: migration.id,
          rollbackSql: rollbackSQL || undefined,
          success: true
        });

        this.appliedMigrations.add(migration.id);

        if (this.tracker) {
          await this.tracker.recordMigration(
            migration,
            results[results.length - 1],
            options?.postStateModules ?? null
          );

          if (options?.postStateModules)
            this.latestAppliedModules = options.postStateModules;

          this.latestAppliedSchemaHash = migration.schemaHash;
        }

        this.emit({
          durationMs: endTime - startTime,
          kind: "migration-completed",
          migrationId: migration.id
        });
      } catch (error) {
        const errorMessage = error instanceof Error ?
          error.message :
          String(error);

        const failureDuration = Date.now() - startTime;
        const rollbackAttempted = !!(this.config.rollbackOnError && rollbackSQL);

        this.emit({
          durationMs: failureDuration,
          error: errorMessage,
          kind: "migration-failed",
          migrationId: migration.id,
          rollbackAttempted
        });

        if (rollbackAttempted) {
          try {
            await this.executeStatements(rollbackSQL!);
          } catch (rollbackError) {
            const combined = `Migration failed and rollback failed: ${errorMessage}. Rollback error: ${
              rollbackError instanceof Error ?
                rollbackError.message :
                String(rollbackError)
            }`;

            this.emit({
              durationMs: Date.now() - planStartTime,
              error: combined,
              kind: "plan-failed"
            });

            return Err(new MigrationError(combined));
          }
        }

        const planFailureMessage = `Migration execution failed: ${errorMessage}`;

        this.emit({
          durationMs: Date.now() - planStartTime,
          error: planFailureMessage,
          kind: "plan-failed"
        });

        return Err(new MigrationError(planFailureMessage));
      }
    }

    this.emit({
      durationMs: Date.now() - planStartTime,
      kind: "plan-completed",
      migrationCount: results.length
    });

    return Ok(results);
  }

  /**
   * Rollback a specific migration by executing its stored rollback SQL
   */
  rollbackMigration(migrationId: string): Result<boolean, MigrationError> {
    if (!this.appliedMigrations.has(migrationId))
      return Err(new MigrationError(`Migration ${migrationId} is not applied`));

    try {
      // In a real implementation, we would load migration details from database
      // For now, we simulate successful rollback
      this.appliedMigrations.delete(migrationId);
      return Ok(true);
    } catch (error) {
      return Err(new MigrationError(`Failed to rollback migration ${migrationId}: ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  /**
   * Rollback a specific migration using stored rollback SQL from the tracker.
   * Executes rollback SQL in a transaction, then removes the migration record.
   * The same transaction repairs the database for the rolled-back-to snapshot
   * (see `rollBackOn`), so a failed repair undoes the whole rollback.
   */
  async executeRollback(migrationId: string): Promise<Result<void, MigrationError>> {
    if (!this.tracker)
      return Err(new MigrationError("Cannot execute rollback without a database connection (tracker not initialized)"));

    if (this.config.dryRun)
      return this.previewRollbacks([migrationId]);

    const rollbackSqlResult = await this.storedRollbackSql(migrationId);

    if (!rollbackSqlResult.ok)
      return rollbackSqlResult;

    const rollbackSql = rollbackSqlResult.value;
    const manualSteps = manualRollbackSteps(rollbackSql);

    /*** Running the rest and deleting the record would leave the schema out of step with the
         recorded history. ***/
    if (manualSteps.length > 0)
      return Err(manualRollbackError(migrationId, manualSteps));

    const undo = await this.dataMigrationsToUndo(migrationId);

    if (!undo.ok)
      return undo;

    const snapshot = await this.tracker.getSchemaModulesBefore(migrationId);

    if (!snapshot.ok)
      return snapshot;

    try {
      logger.info(`Rolling back migration ${migrationId}…`);

      const repairs = await this.pool!.transaction(async conn => {
        for (const stmt of this.transactionPragmas())
          await conn.execute(stmt);

        for (const data of undo.value)
          await this.dataMigrationRunner.rollbackMigration(data, conn, this.pool!);

        return await this.rollBackOn(conn, migrationId, rollbackSql, snapshot.value);
      });

      if (repairs.length > 0)
        logger.info(`Repaired the database for the rolled-back-to schema (${repairs.length} statement(s))`);

      // Remove the migration record from the tracker
      const removeResult = await this.tracker.removeMigration(migrationId);

      if (!removeResult.ok)
        return Err(removeResult.error);

      // Update in-memory state: the baseline is now the previous migration's snapshot.
      this.appliedMigrations.delete(migrationId);
      await this.loadLatestApplied();

      for (const restored of restoredEmpty(rollbackSql))
        logger.warn(`Rolled back migration ${migrationId}: ${restored}`);

      logger.info(`Successfully rolled back migration ${migrationId}`);
      return Ok(void 0);
    } catch (error) {
      return Err(
        new MigrationError(`Failed to execute rollback for migration ${migrationId}: ${error instanceof Error ? error.message : String(error)}`)
      );
    }
  }

  /*** The stored rollback SQL of `migrationId`, or an error when it was recorded without any. ***/
  private async storedRollbackSql(migrationId: string): Promise<Result<string[], MigrationError>> {
    const rollbackSqlResult = await this.tracker!.getRollbackSQL(migrationId);

    if (!rollbackSqlResult.ok)
      return rollbackSqlResult;

    if (rollbackSqlResult.value.length === 0) {
      return Err(
        new MigrationError(`No rollback SQL available for migration ${migrationId}. The migration was recorded without rollback instructions.`)
      );
    }

    return rollbackSqlResult;
  }

  /**
   * Run a migration's rollback SQL on `conn`, then repair the database for the
   * rolled-back-to snapshot (`snapshot`, the post-state of the migration
   * before it) — the backfill a forward `disc migrate` adds (see
   * `repairOperations`): delete rules (a subtype's `if orphan` trigger still
   * reading the table of a subtype the rollback dropped), indexes,
   * link-property columns, TEXT-column conversions and abstract mirrors. Reads
   * the catalog through `conn`, so it sees what the rollback changed. There is
   * nothing to repair against when no earlier migration recorded its
   * snapshot. Returns the repair statements.
   */
  private async rollBackOn(
    conn: DatabaseConnection,
    migrationId: string,
    rollbackSql: string[],
    snapshot: Module[] | null
  ): Promise<string[]> {
    for (const stmt of rollbackSql.filter(s => s.trim() && !s.trim().startsWith("--")))
      await conn.execute(stmt);

    if (snapshot === null)
      return [];

    const repairs = this
      .ddlGenerator
      .generateDDL(await this.repairOperations(normalizeModules(snapshot), [], conn))
      .filter(s => s.trim() && !s.trim().startsWith("--"));

    for (const stmt of repairs) {
      try {
        await conn.execute(stmt);
      } catch (error) {
        throw new MigrationError(
          `rolling back migration ${migrationId} succeeded, but repairing the database for the rolled-back-to schema failed ` +
            `(${error instanceof Error ? error.message : String(error)}) on: ${stmt} — nothing was changed`
        );
      }
    }

    return repairs;
  }

  /**
   * Dry run of rolling back `migrationIds`, most recent first: shows each one's
   * stored rollback SQL, then runs them with their repairs (see `rollBackOn`)
   * in a transaction it always rolls back, to show the repair statements a
   * real rollback would run. Keeps no change and removes no record. A
   * rollback needing manual steps is refused for real, so it has no repairs
   * to show.
   */
  private async previewRollbacks(migrationIds: string[]): Promise<Result<void, MigrationError>> {
    const steps: { id: string; rollbackSql: string[]; snapshot: Module[] | null; }[] = [];
    let refused = false;

    for (const id of migrationIds) {
      const rollbackSql = await this.storedRollbackSql(id);

      if (!rollbackSql.ok)
        return rollbackSql;

      logger.info(`DRY RUN - Rollback of migration ${id} would execute:`);
      rollbackSql.value.filter(s => s.trim()).forEach(stmt => logger.info(`  ${stmt}`));

      if (manualRollbackSteps(rollbackSql.value).length > 0) {
        logger.warn(`Migration ${id} needs manual rollback steps; a real rollback will be refused.`);
        refused = true;
      }

      const undo = await this.dataMigrationsToUndo(id);

      if (!undo.ok) {
        logger.warn(`${undo.error.message}; a real rollback will be refused.`);
        refused = true;
      } else if (undo.value.length > 0) {
        logger.info(`  after down() of ${undo.value.map(data => data.file).join(", ")} (not run in a dry run)`);
      }

      const snapshot = await this.tracker!.getSchemaModulesBefore(id);

      if (!snapshot.ok)
        return snapshot;

      steps.push({ id, rollbackSql: rollbackSql.value, snapshot: snapshot.value });
    }

    if (refused)
      return Ok(void 0);

    try {
      await this.pool!.transaction(async conn => {
        for (const stmt of this.transactionPragmas())
          await conn.execute(stmt);

        for (const step of steps) {
          const repairs = await this.rollBackOn(conn, step.id, step.rollbackSql, step.snapshot);

          if (repairs.length > 0) {
            logger.info(`DRY RUN - After rolling back migration ${step.id}, repairing the database for the rolled-back-to schema would execute:`);
            repairs.forEach(stmt => logger.info(`  ${stmt}`));
          }
        }

        throw DRY_RUN_ABORT;
      });
    } catch (error) {
      if (error !== DRY_RUN_ABORT)
        return Err(new MigrationError(`Dry run: the rollback would fail: ${error instanceof Error ? error.message : String(error)}`));
    }

    return Ok(void 0);
  }

  /**
   * Rollback all migrations applied after the specified migration ID.
   * Rolls back in reverse chronological order (most recent first).
   */
  async executeRollbackTo(migrationId: string): Promise<Result<void, MigrationError>> {
    if (!this.tracker)
      return Err(new MigrationError("Cannot execute rollback without a database connection (tracker not initialized)"));

    // Get all migrations after the target
    const migrationsResult = await this.tracker.getMigrationsAfter(migrationId);

    if (!migrationsResult.ok)
      return Err(migrationsResult.error);

    const migrationsToRollback = migrationsResult.value;

    if (migrationsToRollback.length === 0) {
      logger.info(`No migrations to rollback after ${migrationId} — already at target`);
      return Ok(void 0);
    }

    /*** A dry run previews them together: each rollback runs on top of the ones before it. ***/
    if (this.config.dryRun)
      return this.previewRollbacks(migrationsToRollback.map(migration => migration.id));

    /*** Refuse before running anything when any migration in range needs manual steps — stopping
         partway would leave some of them rolled back and the rest not. ***/
    for (const migration of migrationsToRollback) {
      const rollbackSqlResult = await this.tracker.getRollbackSQL(migration.id);

      if (!rollbackSqlResult.ok)
        return Err(rollbackSqlResult.error);

      const manualSteps = manualRollbackSteps(rollbackSqlResult.value);

      if (manualSteps.length > 0)
        return Err(manualRollbackError(migration.id, manualSteps));

      const undo = await this.dataMigrationsToUndo(migration.id);

      if (!undo.ok)
        return undo;
    }

    // Migrations are already in DESC order (most recent first) from getMigrationsAfter
    logger.info(`Rolling back ${migrationsToRollback.length} migration(s) to reach ${migrationId}…`);

    for (const migration of migrationsToRollback) {
      const rollbackResult = await this.executeRollback(migration.id);
      if (!rollbackResult.ok) {
        return Err(
          new MigrationError(
            `Rollback-to stopped at migration ${migration.id}: ${rollbackResult.error.message}`
          )
        );
      }
    }

    return Ok(void 0);
  }

  /**
   * Get migration status information from the tracker
   */
  async getMigrationStatus(): Promise<
    Result<
      {
        applied: number;
        currentSchemaHash: string | null;
        latestMigration: Types.MigrationHistoryEntry | null;
      },
      MigrationError
    >
  > {
    if (!this.tracker) {
      return Err(
        new MigrationError(
          "Cannot get migration status without a database connection (tracker not initialized)"
        )
      );
    }

    const appliedResult = await this.tracker.getAppliedMigrations();
    if (!appliedResult.ok) {
      return Err(appliedResult.error);
    }

    const latestResult = await this.tracker.getLatestMigration();
    if (!latestResult.ok) {
      return Err(latestResult.error);
    }

    return Ok({
      applied: appliedResult.value.length,
      currentSchemaHash: latestResult.value?.schemaHash ?? null,
      latestMigration: latestResult.value
    });
  }

  /**
   * Get full migration history from the tracker
   */
  async getMigrationHistory(): Promise<
    Result<Types.MigrationHistoryEntry[], MigrationError>
  > {
    if (!this.tracker) {
      return Err(
        new MigrationError(
          "Cannot get migration history without a database connection (tracker not initialized)"
        )
      );
    }

    return await this.tracker.getMigrationHistory();
  }

  /**
   * Rollback to a specific migration (rollback all migrations applied after it)
   * Note: This is the in-memory-only version. For database-backed rollback,
   * use executeRollbackTo() instead.
   */
  async rollbackToMigration(
    migrationId: string
  ): Promise<Result<boolean, MigrationError>> {
    const appliedMigrations = Array.from(this.appliedMigrations);
    const targetIndex = appliedMigrations.indexOf(migrationId);

    if (targetIndex === -1) {
      return Err(
        new MigrationError(
          `Migration ${migrationId} not found in applied migrations`
        )
      );
    }

    // Rollback all migrations after the target migration
    const migrationsToRollback = appliedMigrations.slice(targetIndex + 1);

    for (const migId of migrationsToRollback.reverse()) {
      const rollbackResult = await this.rollbackMigration(migId);
      if (!rollbackResult.ok) {
        return rollbackResult;
      }
    }

    return Ok(true);
  }

  /**
   * Validate rollback safety for a migration plan
   */
  validateRollbackSafety(
    plan: Types.MigrationPlan
  ): Result<boolean, MigrationError> {
    const issues: string[] = [];

    for (const migration of plan.migrations) {
      for (const operation of migration.operations) {
        const rollbackIssues = this.validateRollbackOperation(operation);
        issues.push(...rollbackIssues);
      }
    }

    if (issues.length > 0) {
      return Err(
        new MigrationError(`Rollback safety concerns: ${issues.join(", ")}`)
      );
    }

    return Ok(true);
  }

  /**
   * Scan a forward-direction migration plan for operations that delete
   * data or schema definitions. The CLI uses this to refuse `disc migrate`
   * unless the operator passes `--unsafe`. Rollback already has its own
   * gate via `validateRollbackSafety`; this is the matching forward
   * gate. (gh/geldata#1838, gh/geldata#1840, gh/geldata#2564)
   *
   * Each entry carries a `classification` mirroring
   * `MigrationOperation.classification`:
   *
   *  - `"unsafe"`    — destructive (DropType, DropTable, DropProperty,
   *                    DropLink, RecreateScalar, DropScalar).
   *  - `"ambiguous"` — could be interpreted multiple ways
   *                    (`ChangeType`, whose cast may be lossy or fail,
   *                    `ChangeRequired` from optional → required without
   *                    a default, `ChangeMulti`/`ChangeCardinality` link
   *                    flips). The operator should clarify intent
   *                    before applying.
   *
   * Returns the list of unsafe + ambiguous operations. Empty list means
   * the plan is safe to apply unattended.
   *
   * The classifier also writes the verdict back onto each op via
   * `op.classification`, so non-CLI callers can render their own UX
   * (e.g. the admin UI) without re-running the gate.
   */
  classifyUnsafeOperations(
    plan: Types.MigrationPlan
  ): ReadonlyArray<
    {
      operation: string;
      reason: string;
      classification: "unsafe" | "ambiguous";
    }
  > {
    const flagged: {
      operation: string;
      reason: string;
      classification: "unsafe" | "ambiguous";
    }[] = [];

    const flagUnsafe = (
      op: Types.MigrationOperation,
      label: string,
      reason: string
    ) => {
      op.classification = "unsafe";
      flagged.push({ operation: label, reason, classification: "unsafe" });
    };
    const flagSafe = (op: Types.MigrationOperation) => {
      if (!op.classification) {
        op.classification = "safe";
      }
    };

    for (const migration of plan.migrations) {
      for (const op of migration.operations) {
        switch (op.kind) {
          case "DropType": {
            const drop = op as Types.DropTypeOperation;
            flagUnsafe(
              op,
              `DropType ${drop.typeName}`,
              "drops the table and all rows; data is unrecoverable from migration history alone"
            );
            break;
          }
          case "DropTable": {
            const drop = op as Types.DropTableOperation;
            flagUnsafe(
              op,
              `DropTable ${drop.tableName}`,
              "drops the table and all rows"
            );
            break;
          }
          case "DropScalar": {
            const drop = op as Types.DropScalarOperation;
            flagUnsafe(
              op,
              `DropScalar ${drop.module}::${drop.scalarName}`,
              "drops an enum/scalar type; any column referencing it must already be migrated"
            );
            break;
          }
          case "RecreateScalar": {
            const recreate = op as Types.RecreateScalarOperation;
            flagUnsafe(
              op,
              `RecreateScalar ${recreate.module}::${recreate.scalarName}`,
              recreate.reason === "removed-values" ?
                "removing enum values requires recreating the type — dependent columns must be migrated first" :
                "reordering enum values requires recreating the type (PG enum order is positional)"
            );
            break;
          }
          case "AlterType": {
            const alter = op as Types.AlterTypeOperation;
            // Track whether anything in this alter was flagged so we can
            // mark the parent op accordingly.
            let parentFlagged: "unsafe" | "ambiguous" | undefined;
            const upgradeParent = (level: "unsafe" | "ambiguous") => {
              if (level === "unsafe" || parentFlagged !== "unsafe") {
                parentFlagged = level;
              }
            };

            for (const sub of alter.operations) {
              if (sub.kind === "DropProperty") {
                const drop = sub as Types.DropPropertyOperation;
                flagged.push({
                  operation: `AlterType ${alter.typeName} → DropProperty ${drop.propertyName}`,
                  reason: "drops a column and all values stored in it",
                  classification: "unsafe"
                });
                upgradeParent("unsafe");
              } else if (sub.kind === "DropLink") {
                const dropLink = sub as Types.DropLinkOperation;
                flagged.push({
                  operation: `AlterType ${alter.typeName} → DropLink ${dropLink.linkName}`,
                  reason: "drops a relationship and all foreign-key data",
                  classification: "unsafe"
                });
                upgradeParent("unsafe");
              } else if (sub.kind === "AlterProperty") {
                const altProp = sub as Types.AlterPropertyOperation;
                for (const change of altProp.changes) {
                  if (change.kind === "ChangeType") {
                    flagged.push({
                      operation: `AlterType ${alter.typeName} → ChangeType ${altProp.propertyName}`,
                      reason:
                        `type changed from '${change.oldValue}' to '${change.newValue}' — stored values are cast to the new type, which may round or truncate them, and the migration fails on a value that does not convert`,
                      classification: "ambiguous"
                    });
                    upgradeParent("ambiguous");
                  } else if (
                    change.kind === "ChangeRequired" && change.newValue === true
                  ) {
                    flagged.push({
                      operation: `AlterType ${alter.typeName} → ChangeRequired ${altProp.propertyName}`,
                      reason: "optional → required without a default — existing NULL rows will fail the SET NOT NULL",
                      classification: "ambiguous"
                    });
                    upgradeParent("ambiguous");
                  } else if (change.kind === "ChangeMulti" && change.newValue === false) {
                    // single → multi is lossless (each value becomes a
                    // one-element set, see DDLGenerator.generateAlterMultiProperty);
                    // only the reverse needs a decision.
                    flagged.push({
                      operation: `AlterType ${alter.typeName} → ChangeMulti ${altProp.propertyName}`,
                      reason: "multi → single cardinality change — disc cannot infer how to fan in existing values",
                      classification: "ambiguous"
                    });
                    upgradeParent("ambiguous");
                  }
                }
              } else if (sub.kind === "AlterLink") {
                const altLink = sub as Types.AlterLinkOperation;
                // Link properties are junction-table columns: dropping one
                // loses its values, like dropping a property's column.
                for (const propOp of altLink.propertyOperations ?? []) {
                  if (propOp.kind === "DropProperty") {
                    flagged.push({
                      operation: `AlterType ${alter.typeName} → AlterLink ${altLink.linkName} → DropProperty ${
                        (propOp as Types.DropPropertyOperation).propertyName
                      }`,
                      reason: "drops a link-property column and all values stored in it",
                      classification: "unsafe"
                    });
                    upgradeParent("unsafe");
                  } else if (
                    propOp.kind === "AlterProperty" &&
                    (propOp as Types.AlterPropertyOperation).changes.some(change =>
                      change.kind === "ChangeType" || (change.kind === "ChangeRequired" && change.newValue === true)
                    )
                  ) {
                    flagged.push({
                      operation: `AlterType ${alter.typeName} → AlterLink ${altLink.linkName} → AlterProperty ${
                        (propOp as Types.AlterPropertyOperation).propertyName
                      }`,
                      reason: "link-property type or required change — existing junction rows may fail the conversion or the SET NOT NULL",
                      classification: "ambiguous"
                    });
                    upgradeParent("ambiguous");
                  }
                }
                for (const change of altLink.changes) {
                  if (
                    change.kind === "ChangeCardinality" ||
                    change.kind === "ChangeMulti"
                  ) {
                    flagged.push({
                      operation: `AlterType ${alter.typeName} → AlterLink ${altLink.linkName} (${change.kind})`,
                      reason: "link cardinality changed — junction-table vs FK column conversion needs explicit data-migration steps",
                      classification: "ambiguous"
                    });
                    upgradeParent("ambiguous");
                  } else if (change.kind === "ChangeTarget") {
                    flagged.push({
                      operation: `AlterType ${alter.typeName} → AlterLink ${altLink.linkName} (ChangeTarget)`,
                      reason:
                        `link target changed from '${change.oldValue}' to '${change.newValue}' — existing FK values almost certainly point to the wrong table`,
                      classification: "ambiguous"
                    });
                    upgradeParent("ambiguous");
                  }
                }
              }
            }

            if (parentFlagged === "unsafe") {
              op.classification = "unsafe";
            } else if (parentFlagged === "ambiguous") {
              op.classification = "ambiguous";
            } else {
              flagSafe(op);
            }
            break;
          }
          default:
            flagSafe(op);
        }
      }
    }

    return flagged;
  }

  /**
   * Classify how `currentModules` has drifted from `oldModules` — the
   * schema a client was generated against (its epoch). The diff runs
   * old→current, so a removed field surfaces as a Drop* op (a field the
   * old client may still reference). Reuses `classifyUnsafeOperations` so
   * the breaking-vs-safe verdict matches the migration gate exactly.
   *
   *  - `"none"`        — no operations; schemas are identical.
   *  - `"compatible"`  — every op is additive/safe; old clients keep working.
   *  - `"breaking"`    — at least one unsafe or ambiguous op; old clients
   *                      may break.
   */
  classifyDrift(
    oldModules: Module[],
    currentModules: Module[]
  ): "none" | "compatible" | "breaking" {
    const operations = this.differ.diff(oldModules, currentModules);
    if (operations.length === 0) {
      return "none";
    }

    const plan: Types.MigrationPlan = {
      estimatedDuration: 0,
      migrations: [
        {
          createdAt: new Date(),
          description: "",
          id: "drift-check",
          name: "drift-check",
          operations,
          schemaHash: ""
        }
      ],
      operationsCount: operations.length,
      targetSchemaHash: ""
    };

    const flagged = this.classifyUnsafeOperations(plan);
    return flagged.length === 0 ? "compatible" : "breaking";
  }

  /**
   * Create a checkpoint before migration
   */
  createMigrationCheckpoint(
    name: string
  ): Result<Types.MigrationCheckpoint, MigrationError> {
    try {
      const checkpoint: Types.MigrationCheckpoint = {
        id: this.generateCheckpointId(),
        name,
        createdAt: new Date(),
        schemaState: this.getCurrentSchemaSnapshot(),
        migrationState: this.getMigrationState()
      };

      // In a real implementation, this would save the checkpoint to storage
      return Ok(checkpoint);
    } catch (error) {
      return Err(
        new MigrationError(
          `Failed to create checkpoint: ${error instanceof Error ? error.message : String(error)}`
        )
      );
    }
  }

  /**
   * Restore from a migration checkpoint
   */
  restoreFromCheckpoint(
    checkpointId: string
  ): Result<boolean, MigrationError> {
    try {
      // In a real implementation, this would restore database state from checkpoint
      // For now, we simulate successful restore
      this.appliedMigrations.clear();
      return Ok(true);
    } catch (error) {
      return Err(
        new MigrationError(
          `Failed to restore from checkpoint ${checkpointId}: ${error instanceof Error ? error.message : String(error)}`
        )
      );
    }
  }

  /**
   * Generate data migration hints for complex changes
   */
  generateDataMigrationHints(
    plan: Types.MigrationPlan
  ): Result<string[], MigrationError> {
    try {
      const hints: string[] = [];

      for (const migration of plan.migrations) {
        for (const operation of migration.operations) {
          hints.push(...this.generateOperationHints(operation));
        }
      }

      return Ok(hints);
    } catch (error) {
      return Err(
        new MigrationError(
          `Failed to generate data migration hints: ${error instanceof Error ? error.message : String(error)}`
        )
      );
    }
  }

  /**
   * Validate a migration plan for safety
   */
  validateMigration(
    plan: Types.MigrationPlan
  ): Result<boolean, MigrationError> {
    const issues: string[] = [];

    for (const migration of plan.migrations) {
      for (const operation of migration.operations) {
        const operationIssues = this.validateOperation(operation);
        issues.push(...operationIssues);
      }
    }

    if (issues.length > 0) {
      return Err(
        new MigrationError(`Migration validation failed: ${issues.join(", ")}`)
      );
    }

    return Ok(true);
  }

  /**
   * Add the data migrations this database hasn't recorded to a plan: they run
   * with its last migration, and with an otherwise empty one when the schema
   * is unchanged. A database without any migration is new, and its tables are
   * empty: its files are recorded without running, since an old one may name
   * columns the schema no longer has.
   */
  async withDataMigrations(plan: Types.MigrationPlan): Promise<Types.MigrationPlan> {
    if (!this.tracker || !this.config.migrationsDir || plan.migrations.length === 0)
      return plan;

    const isNew = this.appliedMigrations.size === 0;

    if (isNew && plan.operationsCount === 0)
      return plan;

    const files = await this.dataMigrationRunner.discoverMigrations(this.config.migrationsDir);

    if (files.length === 0)
      return plan;

    const recorded = await this.tracker.getRecordedDataMigrations();
    const dataMigrations = files.filter(data => !recorded.has(data.file!));

    if (dataMigrations.length === 0)
      return plan;

    const last = plan.migrations[plan.migrations.length - 1];
    const only = last.operations.length === 0;

    return {
      ...plan,
      migrations: [
        ...plan.migrations.slice(0, -1),
        {
          ...last,
          dataMigrations,
          description: only ? `Run ${dataMigrations.map(data => data.name).join(", ")}` : last.description,
          name: only ? "data_migration" : last.name,
          skipDataMigrations: isNew
        }
      ]
    };
  }

  /*** Runs the data migrations of `migration` on `connection`, in the transaction of its DDL. ***/
  private async runDataMigrations(migration: Types.Migration, connection: DatabaseConnection): Promise<void> {
    const dataMigrations = migration.dataMigrations ?? [];

    if (migration.skipDataMigrations) {
      logger.info(`New database: ${dataMigrations.length} data migration(s) recorded without running`);
      return;
    }

    for (const data of dataMigrations) {
      this.emit({ kind: "data-migration-running", migrationId: migration.id, name: data.name });
      await this.dataMigrationRunner.runMigration(data, connection, this.pool!);
    }
  }

  /*** The data migrations to undo when rolling back `migrationId`, last one first; an error when one
       can't be. ***/
  private async dataMigrationsToUndo(migrationId: string): Promise<Result<DataMigration[], MigrationError>> {
    const ran = await this.tracker!.getDataMigrationsOf(migrationId);

    if (ran.length === 0)
      return Ok([]);

    try {
      const files = new Map((await this.dataMigrationRunner.discoverMigrations(this.config.migrationsDir)).map(data => [data.file!, data]));
      const missing = ran.filter(file => !files.get(file)?.down);

      if (missing.length > 0) {
        return Err(
          new MigrationError(
            `Migration ${migrationId} cannot be rolled back: undoing its data migration(s) needs a down() function in ` +
              missing.map(file => `${this.config.migrationsDir || "the migrations directory"}/${file}.data.ts`).join(", ")
          )
        );
      }

      return Ok(ran.map(file => files.get(file)!).reverse());
    } catch (error) {
      return Err(error instanceof MigrationError ? error : new MigrationError(`Failed to load the data migrations of ${migrationId}: ${String(error)}`));
    }
  }

  private generateMigrationId(): string {
    const timestamp = new Date().toISOString().replace(/[-:]/g, "").replace(
      /\.\d+Z$/,
      ""
    );
    const randomSuffix = Math.random().toString(36).substring(2, 8);
    return `m${timestamp}_${randomSuffix}`;
  }

  private generateMigrationName(
    operations: Types.MigrationOperation[]
  ): string {
    if (operations.length === 0) {
      return "empty_migration";
    }

    /*** Indexes follow the type they belong to (a new type's `index on` is its own CreateIndex), so
         they only name a migration that consists of nothing else. ***/
    const nonIndex = operations.filter(op => op.kind !== "CreateIndex" && op.kind !== "DropIndex");
    const basis = nonIndex.length > 0 ? nonIndex : operations;

    if (basis.length === 1) {
      return this.getOperationName(basis[0]);
    }

    const typeCount = basis.filter(op => op.kind.includes("Type")).length;
    const tableCount = basis.filter(op => op.kind.includes("Table")).length;

    if (typeCount > 0) {
      return `schema_changes_${typeCount}_types`;
    } else if (tableCount > 0) {
      return `table_changes_${tableCount}_tables`;
    }

    return `migration_${basis.length}_operations`;
  }

  private generateMigrationDescription(operations: Types.MigrationOperation[]): string {
    const descriptions = operations.slice(0, 3).map(op => this.getOperationDescription(op));

    if (operations.length > 3)
      descriptions.push(`…and ${operations.length - 3} more operations`);

    return descriptions.join(", ");
  }

  private getOperationName(operation: Types.MigrationOperation): string {
    switch (operation.kind) {
      case "CreateType":
        return `create_${(operation as Types.CreateTypeOperation).typeName.toLowerCase()}`;
      case "DropType":
        return `drop_${(operation as Types.DropTypeOperation).typeName.toLowerCase()}`;
      case "AlterType":
        return `alter_${(operation as Types.AlterTypeOperation).typeName.toLowerCase()}`;
      default:
        return operation.kind.toLowerCase();
    }
  }

  private getOperationDescription(operation: Types.MigrationOperation): string {
    switch (operation.kind) {
      case "CreateType":
        return `Create type ${(operation as Types.CreateTypeOperation).typeName}`;
      case "DropType":
        return `Drop type ${(operation as Types.DropTypeOperation).typeName}`;
      case "AlterType":
        return `Alter type ${(operation as Types.AlterTypeOperation).typeName}`;
      default:
        return operation.kind;
    }
  }

  private getCurrentSchemaHash(): string {
    // Placeholder - would come from database or schema file
    return "current";
  }

  private estimateDuration(operations: Types.MigrationOperation[]): number {
    // Simple estimation based on operation types (in milliseconds)
    let duration = 0;

    for (const operation of operations) {
      switch (operation.kind) {
        case "CreateType":
          duration += 500; // Creating table with indexes
          break;
        case "DropType":
          duration += 200; // Dropping table
          break;
        case "AlterType":
          duration += 300; // Altering table structure
          break;
        default:
          duration += 100;
      }
    }

    return duration;
  }

  /**
   * Read the columns of an existing public-schema table for drift
   * reconciliation, through `db`. Returns `null` when the table does not exist.
   */
  private async readExistingColumns(
    db: SqlReader,
    tableName: string
  ): Promise<ExistingColumn[] | null> {
    const result = await db.query(
      `SELECT column_name, data_type, udt_name
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = $1
        ORDER BY ordinal_position`,
      [tableName]
    );
    if (result.rows.length === 0) {
      return null;
    }
    return result.rows.map(row => {
      const r = row as { column_name: string; data_type: string; udt_name: string; };
      return { dataType: r.data_type, name: r.column_name, udtName: r.udt_name };
    });
  }

  /**
   * Names of the `pg_indexes` rows, among `indexNames`, that exist in the
   * schema new tables are created in. Feeds the index backfill.
   */
  /**
   * The indexes whose table already exists. A table the plan creates — a new
   * type, or a junction for a new multi link — gets its indexes from CREATE,
   * and backfilling them would run before that (deferred) table exists.
   */
  private async onExistingTables(db: SqlReader, indexes: Types.IndexDefinition[]): Promise<Types.IndexDefinition[]> {
    if (indexes.length === 0) {
      return indexes;
    }

    const result = await db.query(
      `SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename = ANY($1::text[])`,
      [[...new Set(indexes.map(index => index.table))]]
    );
    const existing = new Set(result.rows.map(row => (row as { tablename: string; }).tablename));

    return indexes.filter(index => existing.has(index.table));
  }

  /*** The CHECK constraints and columns of the existing tables among `tableNames`. Feeds the finite-check repair. ***/
  private async readExistingFiniteChecks(db: SqlReader, tableNames: string[]): Promise<ExistingFiniteChecks> {
    const checks = await db.query(
      `SELECT t.relname AS table_name, c.conname AS constraint_name
         FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
        WHERE c.contype = 'c' AND t.relnamespace = current_schema()::regnamespace AND t.relname = ANY($1::text[])`,
      [tableNames]
    );
    const columns = await db.query(
      `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ANY($1::text[])`,
      [tableNames]
    );

    return {
      checks: new Set(checks.rows.map(row => `${(row as { table_name: string; }).table_name}.${(row as { constraint_name: string; }).constraint_name}`)),
      columns: new Set(columns.rows.map(row => `${(row as { table_name: string; }).table_name}.${(row as { column_name: string; }).column_name}`))
    };
  }

  /*** The tables with a `disc_abstract_mirror` trigger, each with the trigger's arguments: the abstract tables it copies rows to. ***/
  private async readAbstractMirrors(db: SqlReader): Promise<Map<string, string[]>> {
    const result = await db.query(
      `SELECT c.relname AS table_name, encode(t.tgargs, 'escape') AS args
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE t.tgname = 'disc_abstract_mirror' AND n.nspname = current_schema()`
    );

    // Each argument is followed by a NUL byte, which `escape` encoding writes as `\000`.
    return new Map(result.rows.map(row => {
      const { args, table_name } = row as { args: string; table_name: string; };
      return [table_name, args.split("\\000").slice(0, -1)];
    }));
  }

  private async readExistingIndexNames(db: SqlReader, indexNames: string[]): Promise<Set<string>> {
    const result = await db.query(
      `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname = ANY($1::text[])`,
      [indexNames]
    );

    return new Set(result.rows.map(row => (row as { indexname: string; }).indexname));
  }

  /**
   * The existing tables among `tableNames`, with their foreign keys' ON
   * DELETE actions (and which are deferred) and their triggers. Feeds the
   * delete-rule repair.
   */
  private async readExistingDeleteRules(db: SqlReader, tableNames: string[]): Promise<ExistingDeleteRules> {
    const onDeleteActions: Record<string, string> = { a: "NO ACTION", c: "CASCADE", d: "SET DEFAULT", n: "SET NULL", r: "RESTRICT" };
    const tables = await db.query(
      `SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename = ANY($1::text[])`,
      [tableNames]
    );
    const foreignKeys = await db.query(
      `SELECT t.relname AS table_name, c.conname AS constraint_name, c.confdeltype AS on_delete, c.condeferred AS deferred
         FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
        WHERE c.contype = 'f' AND t.relnamespace = current_schema()::regnamespace AND t.relname = ANY($1::text[])`,
      [tableNames]
    );
    /*** `tgtype` bit 1 marks a BEFORE trigger, bit 6 an INSTEAD OF one (PostgreSQL's TRIGGER_TYPE_BEFORE / TRIGGER_TYPE_INSTEAD). ***/
    const triggers = await db.query(
      `SELECT t.relname AS table_name, g.tgname AS trigger_name, p.prosrc AS body,
              CASE WHEN g.tgtype & 2 <> 0 THEN 'BEFORE' WHEN g.tgtype & 64 <> 0 THEN 'INSTEAD OF' ELSE 'AFTER' END AS timing
         FROM pg_trigger g JOIN pg_class t ON t.oid = g.tgrelid JOIN pg_proc p ON p.oid = g.tgfoid
        WHERE NOT g.tgisinternal AND t.relnamespace = current_schema()::regnamespace AND t.relname = ANY($1::text[])`,
      [tableNames]
    );

    return {
      deferredForeignKeys: new Set(foreignKeys.rows.flatMap(row => {
        const r = row as { constraint_name: string; deferred: boolean; table_name: string; };
        return r.deferred ? [`${r.table_name}.${r.constraint_name}`] : [];
      })),
      foreignKeys: new Map(foreignKeys.rows.map(row => {
        const r = row as { constraint_name: string; on_delete: string; table_name: string; };
        return [`${r.table_name}.${r.constraint_name}`, onDeleteActions[r.on_delete] ?? r.on_delete];
      })),
      tables: new Set(tables.rows.map(row => (row as { tablename: string; }).tablename)),
      triggerBodies: new Map(triggers.rows.map(row => {
        const r = row as { body: string; table_name: string; trigger_name: string; };
        return [`${r.table_name}.${r.trigger_name}`, r.body];
      })),
      triggers: new Map(triggers.rows.map(row => {
        const r = row as { table_name: string; timing: string; trigger_name: string; };
        return [`${r.table_name}.${r.trigger_name}`, r.timing];
      }))
    };
  }

  /**
   * The existing tables among `tableNames`, with their triggers: events,
   * timing, and the function each runs. Feeds the rewrite repair.
   */
  private async readExistingTriggers(db: SqlReader, tableNames: string[]): Promise<ExistingTriggers> {
    const tables = await db.query(
      `SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename = ANY($1::text[])`,
      [tableNames]
    );
    /*** `tgtype` bits (PostgreSQL's TRIGGER_TYPE_*): 1 ROW, 2 BEFORE, 4 INSERT, 8 DELETE, 16 UPDATE, 32 TRUNCATE. ***/
    const triggers = await db.query(
      `SELECT t.relname AS table_name, g.tgname AS trigger_name, p.proname AS function_name, p.prosrc AS body,
              g.tgtype & 3 = 3 AS before_row,
              array_remove(ARRAY[
                CASE WHEN g.tgtype & 8 <> 0 THEN 'delete' END,
                CASE WHEN g.tgtype & 4 <> 0 THEN 'insert' END,
                CASE WHEN g.tgtype & 32 <> 0 THEN 'truncate' END,
                CASE WHEN g.tgtype & 16 <> 0 THEN 'update' END
              ], NULL) AS events
         FROM pg_trigger g JOIN pg_class t ON t.oid = g.tgrelid JOIN pg_proc p ON p.oid = g.tgfoid
        WHERE NOT g.tgisinternal AND t.relnamespace = current_schema()::regnamespace AND t.relname = ANY($1::text[])`,
      [tableNames]
    );

    return {
      tables: new Set(tables.rows.map(row => (row as { tablename: string; }).tablename)),
      triggers: triggers.rows.map(row => {
        const r = row as { before_row: boolean; body: string; events: string[]; function_name: string; table_name: string; trigger_name: string; };
        return { beforeRow: r.before_row, body: r.body, events: r.events, function: r.function_name, name: r.trigger_name, table: r.table_name };
      })
    };
  }

  /**
   * Turn a failed statement into the error to report. `operations` are the
   * operations the statements were generated from; they let a failure be
   * explained in schema terms instead of as a raw PostgreSQL message.
   *
   * Handled today: SQLSTATE 23505 while creating a unique index that came from
   * a `CreateIndex` operation, and 23514 while adding the CHECK of an
   * `AddCheck` operation — existing rows violate the constraint — and 42P17
   * while creating an index whose expression calls a function PostgreSQL
   * doesn't mark immutable. Anything else is returned as it was thrown.
   */
  private describeStatementFailure(error: unknown, statement: string, operations: Types.MigrationOperation[]): unknown {
    const fields = (error as { fields?: { code?: string; detail?: string; }; })?.fields ??
      (error as { cause?: { fields?: { code?: string; detail?: string; }; }; })?.cause?.fields;

    if (fields?.code === "23514") {
      const addCheck = operations.find((op): op is Types.AddCheckOperation =>
        op.kind === "AddCheck" && this.ddlGenerator.generateDDL([op]).includes(statement)
      );

      if (!addCheck)
        return error;

      const { declaration, expression, message, subject, table } = addCheck.check;

      return new MigrationError(
        `Cannot add '${declaration}' to ${subject}: existing data violates it (${message}). Find it with:\n` +
          `  SELECT * FROM ${table} WHERE NOT (${expression});\n` +
          `Fix or delete those rows, then re-run the migration. Nothing was applied.`
      );
    }

    if (fields?.code !== "23505" && fields?.code !== "42P17")
      return error;

    const operation = operations.find((op): op is Types.CreateIndexOperation =>
      op.kind === "CreateIndex" && this.ddlGenerator.generateDDL([op]).includes(statement)
    );

    if (fields.code === "42P17" && operation) {
      const { declaration, name, table, typeName } = operation.index;

      return new MigrationError(
        `Cannot create index "${name}" on type '${typeName ?? table}': '${declaration ?? name}' — index expressions must be immutable ` +
          `(${error instanceof Error ? error.message : String(error)}).`
      );
    }

    if (!operation || !operation.index.unique)
      return error;

    const { declaration, expressions, name, table, typeName } = operation.index;
    const columns = operation.index.columns.map((column, i) => expressions?.[i] ?? column);
    const columnList = columns.join(", ");
    const present = columns.map((column, i) => expressions?.[i] ? `(${column}) IS NOT NULL` : `${column} IS NOT NULL`).join(" AND ");

    return new MigrationError(
      `Cannot create unique index "${name}": existing rows of type '${typeName ?? table}' violate ` +
        `'${declaration ?? `unique (${columnList})`}'${fields.detail ? ` (${fields.detail})` : ""}. Find the duplicates with:\n` +
        `  SELECT ${columnList}, count(*) FROM ${table} WHERE ${present} ` +
        `GROUP BY ${columnList} HAVING count(*) > 1;\n` +
        `Remove or merge them, then re-run the migration. Nothing was applied.`
    );
  }

  /*** The statements every migration transaction starts with. ***/
  private transactionPragmas(): string[] {
    // gh/geldata#6304: prefix the migration transaction with safety
    // pragmas so a long-running concurrent query can't deadlock the
    // schema apply.
    //
    //  - `lock_timeout` bounds how long any single DDL statement waits
    //    for an exclusive lock; on timeout PG raises a clear error
    //    instead of hanging the migration.
    //  - A session-scoped advisory lock (`pg_advisory_xact_lock`)
    //    serializes concurrent `disc migrate` runs on the same DB so
    //    two operators can't race. The lock is automatically released
    //    when the transaction ends.
    const lockTimeoutMs = this.config.lockTimeoutMs ?? 60_000;
    const useAdvisoryLock = this.config.useAdvisoryLock ?? true;

    const pragmaPrefix: string[] = [];
    if (lockTimeoutMs > 0) {
      pragmaPrefix.push(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms';`);
    }
    if (useAdvisoryLock) {
      // pg_advisory_xact_lock takes a bigint and is auto-released on
      // commit/rollback. The key is a constant derived from
      // "disc_migrations" (see migration/types.ts) so concurrent
      // migrators contend on the same lock.
      pragmaPrefix.push(
        `SELECT pg_advisory_xact_lock(${Types.MIGRATION_ADVISORY_LOCK_KEY}::bigint);`
      );
    }

    return pragmaPrefix;
  }

  private async executeStatements(
    statements: string[],
    operations: Types.MigrationOperation[] = [],
    afterwards?: (connection: DatabaseConnection) => Promise<void>
  ): Promise<void> {
    // Filter out comment-only lines and empty lines
    const executableStatements = statements.filter(s => s.trim() && !s.trim().startsWith("--"));

    if (this.config.dryRun) {
      logger.info("DRY RUN - Would execute:");
      executableStatements.forEach(stmt => logger.info(`  ${stmt}`));
      return;
    }

    const pragmaPrefix = this.transactionPragmas();

    // Pool-based execution path (preferred)
    if (this.pool) {
      await this.pool.transaction(async conn => {
        for (const stmt of pragmaPrefix) {
          await conn.execute(stmt);
        }
        for (const stmt of executableStatements) {
          logger.debug(`Executing: ${stmt.split("\n")[0].substring(0, 100)}…`);

          try {
            await conn.execute(stmt);
          } catch (error) {
            throw this.describeStatementFailure(error, stmt, operations);
          }
        }

        await afterwards?.(conn);
      });
      return;
    }

    // Fallback: direct DatabaseConnection
    if (!this.db) {
      if (!this.config.databaseUrl) {
        throw new Error("Database URL not configured");
      }
      this.db = new DatabaseConnection(this.config.databaseUrl);
      await this.db.connect();
    }

    // Execute statements in a transaction
    await this.db.transaction(async () => {
      for (const stmt of pragmaPrefix) {
        await this.db!.execute(stmt);
      }
      for (const statement of executableStatements) {
        logger.debug(`Executing: ${statement.split("\n")[0].substring(0, 100)}…`);

        try {
          await this.db!.execute(statement);
        } catch (error) {
          throw this.describeStatementFailure(error, statement, operations);
        }
      }
    });
  }

  private validateOperation(operation: Types.MigrationOperation): string[] {
    const issues: string[] = [];

    switch (operation.kind) {
      case "DropType":
        // Check if type has dependencies
        issues.push(...this.validateDropType(operation as Types.DropTypeOperation));
        break;
      case "AlterType":
        // Check for breaking changes
        issues.push(...this.validateAlterType(operation as Types.AlterTypeOperation));
        break;
    }

    return issues;
  }

  private validateDropType(operation: Types.DropTypeOperation): string[] {
    const issues: string[] = [];

    // In a real implementation, would check database for foreign key references
    // For now, just warn about potential data loss
    issues.push(`Dropping type ${operation.typeName} may result in data loss`);

    return issues;
  }

  private validateAlterType(operation: Types.AlterTypeOperation): string[] {
    const issues: string[] = [];

    for (const typeOp of operation.operations) {
      if (typeOp.kind === "DropProperty") {
        const dropOp = typeOp as Types.DropPropertyOperation;
        issues.push(
          `Dropping property ${dropOp.propertyName} from ${operation.typeName} may result in data loss`
        );
      }

      if (typeOp.kind === "AlterProperty") {
        const alterOp = typeOp as Types.AlterPropertyOperation;
        for (const change of alterOp.changes) {
          if (change.kind === "ChangeType") {
            issues.push(
              `Changing type of ${alterOp.propertyName} may require data migration`
            );
          }
          if (change.kind === "ChangeRequired" && change.newValue) {
            issues.push(
              `Making ${alterOp.propertyName} required may fail if existing NULL values exist`
            );
          }
        }
      }
    }

    return issues;
  }

  private validateRollbackOperation(
    operation: Types.MigrationOperation
  ): string[] {
    const issues: string[] = [];

    switch (operation.kind) {
      case "DropType": {
        const dropOp = operation as Types.DropTypeOperation;
        issues.push(
          `Rollback of DropType ${dropOp.typeName} requires manual intervention - original schema lost`
        );
        break;
      }
      case "AlterType": {
        const alterOp = operation as Types.AlterTypeOperation;
        for (const typeOp of alterOp.operations) {
          if (typeOp.kind === "DropProperty") {
            const dropPropOp = typeOp as Types.DropPropertyOperation;
            issues.push(
              `Rollback of DropProperty ${dropPropOp.propertyName} may result in data loss or require manual intervention`
            );
          }
        }
        break;
      }
      case "DropTable": {
        const dropTableOp = operation as Types.DropTableOperation;
        issues.push(
          `Rollback of DropTable ${dropTableOp.tableName} requires manual intervention - original structure lost`
        );
        break;
      }
    }

    return issues;
  }

  private generateOperationHints(
    operation: Types.MigrationOperation
  ): string[] {
    const hints: string[] = [];

    switch (operation.kind) {
      case "CreateType": {
        const createTypeOp = operation as Types.CreateTypeOperation;
        // Hint for new types with required properties that need default values
        for (const prop of createTypeOp.properties) {
          if (prop.required && !prop.default) {
            hints.push(
              `Data migration hint: New required property ${createTypeOp.typeName}.${prop.name} has no default value`
            );
          }
        }
        // Hint for new types with required links
        for (const link of createTypeOp.links) {
          if (link.required) {
            hints.push(
              `Data migration hint: New required link ${createTypeOp.typeName}.${link.name} must reference existing ${link.target} objects`
            );
          }
        }
        break;
      }
      case "AlterType": {
        const alterTypeOp = operation as Types.AlterTypeOperation;
        for (const typeOp of alterTypeOp.operations) {
          if (typeOp.kind === "DropProperty") {
            const dropPropOp = typeOp as Types.DropPropertyOperation;
            hints.push(
              `Data migration hint: Consider backing up data from ${alterTypeOp.typeName}.${dropPropOp.propertyName} before dropping`
            );
          }
          if (typeOp.kind === "AddProperty") {
            const addPropOp = typeOp as Types.AddPropertyOperation;
            if (addPropOp.property.required) {
              hints.push(
                `Data migration hint: Consider setting a default value for required property ${alterTypeOp.typeName}.${addPropOp.property.name}`
              );
            }
          }
        }
        break;
      }
      case "DropType": {
        const dropTypeOp = operation as Types.DropTypeOperation;
        hints.push(
          `Data migration hint: Consider backing up all data from type ${dropTypeOp.typeName} before dropping`
        );
        break;
      }
    }

    return hints;
  }

  private generateCheckpointId(): string {
    const timestamp = new Date().toISOString().replace(/[-:]/g, "").replace(
      /\.\d+Z$/,
      ""
    );
    const randomSuffix = Math.random().toString(36).substring(2, 8);
    return `cp${timestamp}_${randomSuffix}`;
  }

  private getCurrentSchemaSnapshot(): any {
    // In a real implementation, this would capture the current schema state
    // For now, return a placeholder
    return {
      timestamp: new Date().toISOString(),
      schema_version: "current"
    };
  }

  /**
   * Close database connection
   */
  async close(): Promise<void> {
    this.tracker = undefined;
    if (this.db) {
      await this.db.close();
      this.db = undefined;
    }
  }
}

/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

// ende-lint-ignore-file no-console
/**
 * CLI Commands Implementation - Core command functionality
 */

/*** UTILITY ------------------------------------------ ***/

import * as Codegen from "../codegen/mod.ts";
import { dirname, join } from "@ende/path";

import { buildCommand, BuildOptions } from "./build.ts";
import { buildSchemaFromIntrospection } from "../compiler/pg-introspect.ts";
import { ConnectionPool } from "../lib/connection-pool.ts";
import { createServerFromEnv, readAuthEmailEnv } from "../server/server.ts";
import { DbImport } from "./db-import.ts";
import { DatabaseConnection } from "../lib/database.ts";
import { dbCommand } from "./db.ts";
import { deployCommand, DeployOptions } from "./deploy.ts";
import { ensurePgRunning } from "../postgres/ensure-running.ts";
import { extractEmbeddedSdk } from "../codegen/sdk-extractor.ts";
import { getLogger } from "../lib/logger.ts";
import { initCommand, InitOptions } from "./init.ts";
import { introspectDatabase } from "../compiler/pg-introspect-queries.ts";
import { MigrationEngine } from "../migration/engine.ts";
import { MigrationSquasher, SquashableMigration } from "../migration/squash.ts";
import { pgLogCommand, PgLogOptions } from "./pg-log.ts";
import { pgUpgradeCommand, PgUpgradeOptions } from "./pg-upgrade.ts";
import { PostgresManager } from "../postgres/mod.ts";
import { resolveDsn, resolveProjectContext } from "../lib/project-context.ts";
import { serializeSchema } from "../compiler/sdl-serializer.ts";
import { isEmptyPlan } from "../migration/types.ts";
import { SchemaManager } from "../migration/schema-manager.ts";
import { shellCommand, ShellOptions } from "./shell.ts";
import { VERSION } from "../mod.ts";
import { watchCommand, WatchOptions } from "./watch.ts";

import type { MigrationPlan, MigrationProgressEvent, MigrationProgressListener } from "../migration/types.ts";
import type { Module } from "../schema/converter.ts";
import type { Schema } from "../compiler/context.ts";

/**
 * Result of loading a project schema. Multi-file mode populates `sources`
 * with every discovered `.disc` file; single-file mode has a single entry.
 * `appliedSdl` is the concatenated SDL text — useful for the live-schema-diff
 * watcher when it stays in single-file mode (multi-file watch is a follow-up).
 */
interface ProjectSchemaLoad {
  appliedSdl: string;
  modules: Module[];
  schema: Schema;
  singleFile: string | null;
  sources: string[];
}

/*** Where the project's data migrations are: `migrations`, next to its schema files ***/
function dataMigrationsDir(schema: { schemaDir?: string; schemaFile?: string; }): string {
  return schema.schemaFile ? join(dirname(schema.schemaFile), "migrations") : join(schema.schemaDir ?? "./dbschema", "migrations");
}

/*** EXPORT ------------------------------------------- ***/

export interface CLIArgs {
  [key: string]: any;
  _: (string | number)[];
}

export interface ServeOptions {
  binaryPort?: number;
  config?: string;
  denyByDefault?: boolean;
  enableAccessPolicies?: boolean;
  enableAuth?: boolean;
  host?: string;
  jwtSecret?: string;
  port?: number;
  readOnly?: boolean;
  /**
   * Security-toggle CLI flags (gh/geldata#5234). Each maps to the
   * corresponding `DISC_*` env var so the rest of the server config
   * pipeline is unchanged. CLI > env var > `disc.toml` > default.
   */
  requireAuth?: boolean;
  /*** `--require-email-verification`, forwarded to `DISC_REQUIRE_EMAIL_VERIFICATION`. ***/
  requireEmailVerification?: boolean;
  schemaDir?: string;
  /**
   * Schema source overrides. When `schemaFile` is set, the server loads
   * a single SDL file (legacy single-file mode). Otherwise it discovers
   * `*.disc` files in `schemaDir` (default `./dbschema`) and merges them
   * into a single Module[]. Both flags map to `--schema` / `--schema-dir`
   * on the CLI.
   */
  schemaFile?: string;
  /**
   * Static service credential (`--service-token`, forwarded to
   * `DISC_SERVICE_TOKEN`). Env/CLI only — never `disc.toml`.
   */
  serviceToken?: string;
  tlsCert?: string;
  tlsKey?: string;
  trustProxy?: boolean;
}

/**
 * Forward security-toggle CLI flags to the matching `DISC_*` env vars
 * (gh/geldata#5234). The existing `buildEnvOptions` pipeline reads
 * these and threads them into `ServerConfig` — by setting the env var
 * here, the CLI flag rides the same path as the env-var-only and
 * `disc.toml`-only knobs added in Bundle H. Exported so the wiring is
 * testable without spinning up the full `serve` command.
 */
export function applySecurityToggleEnvVars(
  options: Pick<ServeOptions, "readOnly" | "requireAuth" | "requireEmailVerification" | "serviceToken" | "trustProxy">
): void {
  if (options.requireAuth)
    Ende.env.set("DISC_REQUIRE_AUTH", "true");

  if (options.requireEmailVerification)
    Ende.env.set("DISC_REQUIRE_EMAIL_VERIFICATION", "true");

  if (options.readOnly)
    Ende.env.set("DISC_READ_ONLY", "true");

  if (options.trustProxy)
    Ende.env.set("DISC_TRUST_PROXY", "true");

  if (options.serviceToken)
    Ende.env.set("DISC_SERVICE_TOKEN", options.serviceToken);
}

/**
 * Reject `--enable-auth` / `DISC_ENABLE_AUTH` with no JWT secret.
 *
 * `server.start()` enforces the same rule, but only after PostgreSQL has been
 * started and the schema loaded — by which point the failure reads as a server
 * crash. Checking here fails in milliseconds with an actionable message.
 * Exported so the rule is testable without spinning up `serve`.
 *
 * Mirrors `buildEnvOptions`: any `DISC_ENABLE_AUTH` value other than `"false"`
 * counts as enabled.
 */
export function assertAuthSecretPresent(options: Pick<ServeOptions, "enableAuth" | "jwtSecret">): void {
  const envEnable = Ende.env.get("DISC_ENABLE_AUTH");
  const enabled = options.enableAuth === true ||
    (envEnable !== undefined && envEnable !== "false");

  if (!enabled)
    return;

  if (options.jwtSecret || Ende.env.get("DISC_JWT_SECRET"))
    return;

  throw new Error(
    "Authentication is enabled but no JWT secret was provided.\n" +
      "  Pass --jwt-secret <secret> or set DISC_JWT_SECRET (at least 32 bytes).\n" +
      "  A project .env / .env.local is read automatically; secrets containing \"!\"\n" +
      "  must be single-quoted in zsh, which expands \"!\" inside double quotes."
  );
}

export class CLICommands {
  private postgresManager: PostgresManager;

  constructor() {
    this.postgresManager = new PostgresManager();
  }

  /**
   * Build a self-contained binary via deno compile
   */
  async build(options: BuildOptions): Promise<void> {
    await buildCommand.execute(options);
  }

  async codegen(args: CLIArgs): Promise<void> {
    /*** --rust wins over --go when both are passed; --go wins over the default TS path. ***/
    const rust = args.rust === true;
    const go = args.go === true && !rust;
    getLogger("cli").info(`Generating ${rust ? "Rust" : go ? "Go" : "TypeScript"} client…`);
    const outputDir = (args.output as string | undefined) ||
      (rust ?
        "./dbschema/disc-client-rust" :
        go ?
        "./dbschema/disc-client-go" :
        "./dbschema/disc-client");
    const schemaDir = args["schema-dir"] || "./dbschema";
    const schemaFile = args.schema as string | undefined;
    const target = args.target || "client";

    try {
      let modules: Module[];

      if (schemaFile) {
        /*** Single-file mode (explicit --schema flag) ***/
        getLogger("cli").info(`Schema: ${schemaFile}`);

        try {
          await Ende.stat(schemaFile);
        } catch (err) {
          if (err instanceof Ende.errors.NotFound)
            throw new Error(`Schema file not found: ${schemaFile}`);

          throw err;
        }

        const loaded = await this.readSchemaFile(schemaFile);

        if (!loaded) {
          /*** readSchemaFile already printed the parse failure detail. Surface as a hard error
               rather than silently substituting a test schema — a successful exit code on a broken
               schema misleads CI and local users alike. ***/
          throw new Error(`Cannot generate types from ${schemaFile} — see errors above.`);
        }

        modules = loaded;
      } else {
        /*** Multi-file mode: discover schema files from directory ***/
        getLogger("cli").info(`Schema dir: ${schemaDir}`);
        const files = await Codegen.discoverSchemaFiles(schemaDir);

        if (files.length === 0) {
          throw new Error(
            `No schema files found in ${schemaDir} (looked for *.disc, *.gel, *.esdl). ` +
              `Pass --schema <file> or --schema-dir <dir> to point at your schema.`
          );
        }

        getLogger("cli").info(`Discovered ${files.length} schema file${files.length === 1 ? "" : "s"}: ${files.map(f => f.split("/").pop()).join(", ")}`);
        modules = await Codegen.loadMultiFileSchemaModules(files);
      }

      /*** Convert the parsed modules into a compiler Schema for the generator. Done once here (both
           modes produce Module[]) so the same parse feeds both the codegen and the schema-epoch
           hash below — no second parse. ***/
      const schema: Schema = new SchemaManager({}).modulesToSchema(modules);
      const typeNames = Array.from(schema.types.keys()).join(", ");
      getLogger("cli").info(`Loaded types: ${typeNames}`);

      /*** Compute the schema epoch identically to `disc migrate`. hashSchemaForBaseline is pure
           (JSON-stringify + hash) and needs no DB pool, so a minimal engine instance suffices. The
           value is baked into the generated client as SCHEMA_EPOCH so client and server agree on the
           schema version. ***/
      const schemaEpoch = new MigrationEngine({
        autoApprove: false,
        backupBeforeMigration: false,
        databaseUrl: "",
        dryRun: true,
        migrationsDir: schemaDir,
        rollbackOnError: false,
        schemaFile: schemaFile || schemaDir
      })
        .hashSchemaForBaseline(modules);

      getLogger("cli").info(`Output: ${outputDir}`);
      getLogger("cli").info(`Target: ${target}`);

      /*** Generate TypeScript code ***/
      const config: Partial<Codegen.CodegenConfig> = {
        outputDir: outputDir,
        schemaEpoch: schemaEpoch,
        schemaSource: schemaFile || schemaDir,
        schemaDir: schemaDir,
        target: target as "client" | "server" | "both",
        includeQueryBuilders: args["no-queries"] !== true,
        includeMutations: args["no-mutations"] !== true,
        includeClient: args["no-client"] !== true,
        formatOutput: args["no-format"] !== true
      };

      getLogger("cli").info(`Generating code…`);

      if (rust) {
        const rustResult = Codegen.generateRust(schema, config);

        if (rustResult.errors.length > 0) {
          getLogger("cli").error(`Generation failed with errors:`);
          rustResult.errors.forEach(error => getLogger("cli").error(`  ${error}`));
          throw new Error(`Generation failed with ${rustResult.errors.length} error(s)`);
        }

        /*** No SDK extraction or `deno fmt` for Rust — the emitted crate is self-contained. ***/
        getLogger("cli").info(`Writing ${rustResult.files.length} file${rustResult.files.length === 1 ? "" : "s"}…`);
        await Codegen.writeGeneratedFiles(rustResult, ".", { runFmt: false });

        getLogger("cli").info(`Generation Summary:`);
        getLogger("cli").info(`  Files generated: ${rustResult.files.length}`);
        getLogger("cli").info(`  Types generated: ${Array.from(schema.types.keys()).length}`);
        getLogger("cli").info(`Rust generation complete!`);
        getLogger("cli").info(`  Crate written to ${outputDir}/`);
        getLogger("cli").info(`  Build it with: cd ${outputDir} && cargo build`);
        return;
      }

      if (go) {
        const goResult = Codegen.generateGo(schema, config);

        if (goResult.errors.length > 0) {
          getLogger("cli").error(`Generation failed with errors:`);
          goResult.errors.forEach(error => getLogger("cli").error(`  ${error}`));
          throw new Error(`Generation failed with ${goResult.errors.length} error(s)`);
        }

        /*** No SDK extraction or `deno fmt` for Go — the emitted package is self-contained. ***/
        getLogger("cli").info(`Writing ${goResult.files.length} file${goResult.files.length === 1 ? "" : "s"}…`);
        await Codegen.writeGeneratedFiles(goResult, ".", { runFmt: false });

        getLogger("cli").info(`Generation Summary:`);
        getLogger("cli").info(`  Files generated: ${goResult.files.length}`);
        getLogger("cli").info(`  Types generated: ${Array.from(schema.types.keys()).length}`);
        getLogger("cli").info(`Go generation complete!`);
        getLogger("cli").info(`  Package written to ${outputDir}/`);
        getLogger("cli").info(`  Build it with: cd ${outputDir} && go build ./...`);
        return;
      }

      const result = Codegen.generateTypeScript(schema, config);

      if (result.errors.length > 0) {
        getLogger("cli").error(`Generation failed with errors:`);
        result.errors.forEach(error => getLogger("cli").error(`  ${error}`));
        throw new Error(`Generation failed with ${result.errors.length} error(s)`);
      }

      /*** Materialize the embedded SDK alongside the generated client so the
           `import { ... } from "./sdk/mod.ts"` line in client.ts resolves out of the box.
           Idempotent: re-extracts only when the marker file is missing OR pinned to a different
           binary version. ***/
      const sdkTargetDir = `${outputDir}/sdk`;
      const sdkResult = await extractEmbeddedSdk(sdkTargetDir, VERSION);

      if (!sdkResult.alreadyExtracted && sdkResult.extracted > 0)
        getLogger("cli").info(`Extracting SDK to ${sdkTargetDir}/ (${sdkResult.extracted} files)`);

      /*** Write files to disk ***/
      getLogger("cli").info(`Writing ${result.files.length} file${result.files.length === 1 ? "" : "s"}…`);
      await Codegen.writeGeneratedFiles(result, ".");

      /*** Show summary ***/
      getLogger("cli").info(`Generation Summary:`);
      getLogger("cli").info(`  Files generated: ${result.files.length}`);
      getLogger("cli").info(`  Types generated: ${Array.from(schema.types.keys()).length}`);
      getLogger("cli").info(`  Warnings: ${result.warnings.length}`);
      getLogger("cli").info(`  Errors: ${result.errors.length}`);

      if (result.warnings.length > 0)
        result.warnings.forEach(warning => getLogger("cli").warn(`${warning}`));

      getLogger("cli").info(`TypeScript generation complete!`);
      getLogger("cli").info(`  Usage example:`);
      getLogger("cli").info(`  import { DiscClient } from "${outputDir}/index.ts";`);
      getLogger("cli").info(`  const client = new DiscClient(); // baseUrl resolved from disc.toml`);
      getLogger("cli").info(`  const users = await client.user.select();`);
    } catch (error) {
      getLogger("cli").error(`Failed to generate types: ${(error as Error).message}`);
      throw error;
    }
  }

  /**
   * Create a new Disc-managed database
   */
  async dbCreate(name: string, args: CLIArgs): Promise<void> {
    const ctx = resolveProjectContext();

    const databaseUrl = args["database-url"] ||
      Ende.env.get("DATABASE_URL") ||
      (ctx ? resolveDsn(ctx) : "postgresql://localhost:5432/disc");

    await dbCommand.create({ name, databaseUrl });
  }

  /**
   * Drop a Disc-managed database
   */
  async dbDrop(name: string, args: CLIArgs): Promise<void> {
    const ctx = resolveProjectContext();

    const databaseUrl = args["database-url"] ||
      Ende.env.get("DATABASE_URL") ||
      (ctx ? resolveDsn(ctx) : "postgresql://localhost:5432/disc");

    await dbCommand.drop({
      databaseUrl,
      force: args.force || false,
      name
    });
  }

  /**
   * Dump a Disc-managed database to stdout or a file.
   */
  async dbDump(name: string, args: CLIArgs): Promise<void> {
    const ctx = resolveProjectContext();

    if (ctx?.managed)
      await ensurePgRunning(ctx);

    const databaseUrl = args["database-url"] ||
      Ende.env.get("DATABASE_URL") ||
      (ctx ? resolveDsn(ctx) : "postgresql://localhost:5432/disc");

    const fmtRaw = args.format ? String(args.format) : "plain";

    if (fmtRaw !== "plain" && fmtRaw !== "custom")
      throw new Error(`Invalid --format "${fmtRaw}". Valid values: plain, custom.`);

    await dbCommand.dump({
      databaseUrl,
      format: fmtRaw,
      name,
      output: args.output,
      pgBinDir: args["pg-bin-dir"],
      socketDir: args["socket-dir"]
    });
  }

  /**
   * Import a Gel CSV export into a Disc database.
   *
   * Stage 1: resolve the project, load the schema, and classify every CSV in
   * the export directory into a manifest (object files, junction files, skips,
   * errors). No data is written yet.
   */
  async dbImport(dir: string, args: CLIArgs): Promise<void> {
    const ctx = resolveProjectContext();

    if (ctx?.managed)
      await ensurePgRunning(ctx);

    const databaseUrl = args["backend-dsn"] ||
      args["database-url"] ||
      Ende.env.get("DATABASE_URL") ||
      (ctx ? resolveDsn(ctx) : "postgresql://localhost:5432/disc");

    const pool = new ConnectionPool({
      applicationName: "disc-cli-import",
      connectionString: databaseUrl
    });

    await pool.initialize();

    try {
      /*** Load the schema from the live database (the applied/tracked schema),
           not from SDL on disk. The DB schema preserves full EdgeQL type
           strings (e.g. `tuple<name: str, url: str>`); the SDL-parse path
           strips type parameters down to a bare `tuple`/`array`, which would
           break tuple/array coercion during import. ***/
      const manager = new SchemaManager({ pool });
      await manager.initialize();
      const schema = manager.getSchema();

      if (!schema || schema.types.size === 0) {
        console.error("No applied schema found in the target database. Run `disc migrate` before importing.");
        Ende.exit(1);
      }

      const importer = new DbImport(schema, pool, dir, args);
      await importer.run();
    } finally {
      await pool.close();
    }
  }

  /**
   * List all Disc-managed databases
   */
  async dbList(args: CLIArgs): Promise<void> {
    const ctx = resolveProjectContext();

    const databaseUrl = args["database-url"] ||
      Ende.env.get("DATABASE_URL") ||
      (ctx ? resolveDsn(ctx) : "postgresql://localhost:5432/disc");

    await dbCommand.list({ databaseUrl });
  }

  /**
   * Push the current schema directly to the live database without
   * recording a migration. (gh/geldata#3761 — Prisma-style db push.)
   *
   * Use case: rapid dev iteration. Edit `dbschema/default.disc`,
   * `disc db push`, test. No migration files are created. When the
   * design settles, run `disc migrate --create` and the differ
   * produces a single clean migration covering the cumulative shape
   * change since the last recorded baseline.
   *
   * Refuses without `--force` because skipping migration history is
   * a foot-gun in shared/production environments. Honors
   * `--allow-unsafe` for destructive ops the same way `migrate` does.
   */
  async dbPush(args: CLIArgs): Promise<void> {
    if (!args.force) {
      console.error(
        "Error: `disc db push` skips migration history (foot-gun in shared/production envs).\n" +
          "Pass --force to confirm intent. For production schema changes, use `disc migrate` instead."
      );

      Ende.exit(1);
    }

    const schemaFile = args.schema || "./dbschema/default.disc";
    const ctx = resolveProjectContext();

    if (ctx?.managed)
      await ensurePgRunning(ctx);

    const databaseUrl = args["backend-dsn"] ||
      Ende.env.get("DATABASE_URL") ||
      (ctx ? resolveDsn(ctx) : "postgresql://localhost:5432/disc_dev");

    const sdlSource = await Ende.readTextFile(schemaFile);

    const pool = new ConnectionPool({
      applicationName: "disc-cli-push",
      connectionString: databaseUrl
    });

    await pool.initialize();

    try {
      const manager = new SchemaManager({ pool, dryRun: false });
      await manager.initialize();

      const result = await manager.applySchema(sdlSource, {
        allowUnsafe: args["allow-unsafe"] === true,
        skipHistory: true
      });

      if (!result.ok) {
        console.error(`Error: ${result.error.message}`);
        Ende.exit(1);
      }

      console.log(`✓ Schema pushed (${result.value.length} ${result.value.length === 1 ? "migration" : "migrations"} applied, no history recorded).`);
    } finally {
      await pool.close();
    }
  }

  /**
   * Restore a Disc-managed database from stdin or a file.
   */
  async dbRestore(name: string, args: CLIArgs): Promise<void> {
    const ctx = resolveProjectContext();

    if (ctx?.managed)
      await ensurePgRunning(ctx);

    const databaseUrl = args["database-url"] ||
      Ende.env.get("DATABASE_URL") ||
      (ctx ? resolveDsn(ctx) : "postgresql://localhost:5432/disc");

    await dbCommand.restore({
      clean: args.clean || false,
      databaseUrl,
      input: args.input,
      name,
      pgBinDir: args["pg-bin-dir"],
      socketDir: args["socket-dir"]
    });
  }

  /**
   * Drop and recreate a Disc-managed database (wipe to known-empty state).
   */
  async dbWipe(name: string, args: CLIArgs): Promise<void> {
    const ctx = resolveProjectContext();

    if (ctx?.managed)
      await ensurePgRunning(ctx);

    const databaseUrl = args["database-url"] ||
      Ende.env.get("DATABASE_URL") ||
      (ctx ? resolveDsn(ctx) : "postgresql://localhost:5432/disc");

    await dbCommand.wipe({
      databaseUrl,
      force: args.force || false,
      name
    });
  }

  /**
   * Generate deployment artifacts
   */
  async deploy(options: DeployOptions): Promise<void> {
    await deployCommand.execute(options);
  }

  /**
   * Initialize a new Disc project
   */
  async init(options: InitOptions): Promise<void> {
    await initCommand.execute(options);
  }

  /**
   * Handle migration commands (create and apply)
   */
  async migrate(args: CLIArgs): Promise<void> {
    const dryRun = args["dry-run"] || false;
    /*** Resolve project context for DSN ***/
    const ctx = resolveProjectContext();

    /*** Auto-start PG for live (non-dry-run) migrations on managed instances ***/
    if (ctx?.managed && !dryRun)
      await ensurePgRunning(ctx);

    const databaseUrl = args["backend-dsn"] ||
      Ende.env.get("DATABASE_URL") ||
      (ctx ? resolveDsn(ctx) : "postgresql://localhost:5432/disc_dev");

    /*** Rollback and squash do not need a schema source. Other branches (apply / --create /
         --status) do — load it once up front so multi-file projects don’t require `--schema` to
         point at every module file. Default is multi-file discovery in `./dbschema`. ***/
    const needsSchema = !args.rollback && !args["rollback-to"] && !args.squash;
    let load: ProjectSchemaLoad | null = null;

    if (needsSchema) {
      load = await this.loadProjectSchema({
        schema: args.schema,
        "schema-dir": args["schema-dir"]
      });

      if (!load) {
        const where = args.schema ?? args["schema-dir"] ?? "./dbschema";
        throw new Error(`No schema files found at ${where}. Pass --schema <file> or --schema-dir <dir>.`);
      }
    }

    const migrationsDir = dataMigrationsDir({ schemaDir: args["schema-dir"], schemaFile: args.schema });
    let manager: SchemaManager | undefined;
    let pool: ConnectionPool | undefined;

    /*** gh/geldata#7490: wire a progress listener into the SchemaManager so migrate runs surface
         per-step progress on stdout. Suppressed via `--quiet` and never emitted in dry-run (the
         dry-run path doesn’t execute migrations anyway). ***/
    const quiet = args.quiet === true;

    const onProgress = (!quiet && !dryRun) ?
      this.makeMigrateProgressListener() :
      undefined;

    /*** Failures throw: `main()` prints the message once and exits non-zero. ***/
    try {
      if (dryRun && args.squash) {
        /*** Squash dry-runs stay offline. A rollback dry-run connects so it can show the stored
             rollback SQL and the repairs after it; the engine’s dry-run mode runs them only in a
             transaction it rolls back, and never touches the history rows. ***/
        manager = new SchemaManager({ dryRun: true });
      } else {
        pool = new ConnectionPool({
          /*** gh/geldata#9034: tag CLI connections so the preflight can tell `disc-cli` apart from
               `disc-server` in `pg_stat_activity`. ***/
          applicationName: "disc-cli",
          connectionString: databaseUrl
        });

        if (dryRun) {
          /*** Dry-run still reads the migration history, so the preview diffs against the applied
               schema instead of an empty one (which would list a CREATE of every type). The
               manager’s dry-run flag keeps it from executing anything. ***/
          try {
            await pool.initialize();
          } catch (error) {
            throw new Error(
              `--dry-run needs the database to diff against the applied schema, but could not connect: ${(error as Error).message}` +
                (ctx?.managed ? ` (is PostgreSQL running? try "disc start")` : "")
            );
          }

          manager = new SchemaManager({ dryRun: true, migrationsDir, pool });
        } else {
          await pool.initialize();
          manager = new SchemaManager({ dryRun: false, migrationsDir, onProgress, pool });
        }
      }

      await manager.initialize();

      if (args.status) {
        await this.showMigrationStatus(manager, load?.modules);
      } else if (args.rollback || args["rollback-to"]) {
        await this.handleRollback(manager, args);
      } else if (args.squash) {
        await this.handleSquash(manager, args);
      } else if (args.create) {
        await this.createMigration(manager, load!.modules);
      } else {
        await this.applyMigrations(
          manager,
          load!.modules,
          load!.sources,
          dryRun,
          args.unsafe === true,
          quiet
        );
      }
    } finally {
      if (manager)
        await manager.close();

      if (pool)
        await pool.close();
    }
  }

  /**
   * View PostgreSQL logs
   */
  async pgLog(options: PgLogOptions): Promise<void> {
    await pgLogCommand.execute(options);
  }

  /**
   * Upgrade PostgreSQL version
   */
  async pgUpgrade(options: PgUpgradeOptions): Promise<void> {
    await pgUpgradeCommand.execute(options);
  }

  /**
   * Restart PostgreSQL instance
   */
  async restart(args: CLIArgs): Promise<void> {
    const ctx = resolveProjectContext();
    const projectName = ctx?.instanceName || Ende.cwd().split("/").pop() || "default";
    console.log(`🔄 Restarting PostgreSQL for project: ${projectName}`);

    try {
      /*** Discover instances so manager knows about on-disk instances ***/
      await this.postgresManager.discoverInstances();
      const instance = this.postgresManager.getInstance(projectName);

      if (!instance)
        throw new Error("No PostgreSQL instance found for this project");

      await instance.restart();
      console.log("✅ PostgreSQL restarted successfully");

      /*** Show new status ***/
      await this.status(args);
    } catch (error) {
      console.error(`❌ Failed to restart PostgreSQL: ${(error as Error).message}`);
      throw error;
    }
  }

  /**
   * Export the current applied schema as SDL text. Reads the same way
   * `codegen` does (single file via `--schema`, or directory discovery
   * via `--schema-dir`), serializes the resulting Schema, and writes
   * to the path given by `--output` (or stdout when absent).
   * (gh/geldata#702, #7469)
   */
  async schemaExport(args: { output?: string; schema?: string; "schema-dir"?: string; }): Promise<void> {
    const schemaFile = args.schema;
    const schemaDir = args["schema-dir"] ?? "./dbschema";
    const outputPath = args.output;
    let schema: Schema | null = null;

    if (schemaFile) {
      schema = await this.readSchemaAsCompilerSchema(schemaFile);

      if (!schema)
        throw new Error(`Schema not found or failed to parse: ${schemaFile}`);
    } else {
      const files = await Codegen.discoverSchemaFiles(schemaDir);

      if (files.length === 0)
        throw new Error(`No schema files found in ${schemaDir}. Pass --schema <file> or --schema-dir <dir>.`);

      schema = await Codegen.loadMultiFileSchema(files);
    }

    const sdl = serializeSchema(schema);

    if (outputPath)
      await Ende.writeTextFile(outputPath, sdl);
    else
      console.log(sdl);
  }

  /**
   * Introspect an existing PostgreSQL database and emit SDL describing
   * its schema. Useful for porting an existing PG-backed app to Disc.
   * (gh/geldata#3452)
   */
  async schemaIntrospect(
    args: {
      "database-url"?: string;
      output?: string;
      schemas?: string;
    }
  ): Promise<void> {
    const dsn = args["database-url"] ?? Ende.env.get("DATABASE_URL");

    if (!dsn)
      throw new Error("--database-url is required (or set DATABASE_URL env var)");

    const schemas = args.schemas ?
      args.schemas.split(",").map(s => s.trim()).filter(Boolean) :
      undefined;

    const outputPath = args.output;
    const db = new DatabaseConnection(dsn);
    let sdl: string;

    try {
      await db.connect();

      const data = await introspectDatabase(db, { schemas });
      const schema = buildSchemaFromIntrospection(data);
      sdl = serializeSchema(schema);
    } finally {
      await db.close();
    }

    if (outputPath)
      await Ende.writeTextFile(outputPath, sdl);
    else
      console.log(sdl);
  }

  /**
   * Start the Disc server
   */
  async serve(options: ServeOptions): Promise<void> {
    getLogger("cli").debug("Starting Disc Database Server…");

    /*** Pre-flight before any PostgreSQL work, and outside the try below so the
         "Try 'disc start'" hint doesn't attach to a config error. ***/
    assertAuthSecretPresent(options);

    /*** Forward the flags first so the check below sees `--require-email-verification`. ***/
    applySecurityToggleEnvVars(options);

    /*** Throws on half-configured SMTP (e.g. DISC_SMTP_HOST without DISC_SMTP_FROM), a
         non-http(s) DISC_EMAIL_BASE_URL, or verification required without a base URL. ***/
    readAuthEmailEnv();

    try {
      const ctx = resolveProjectContext();

      /*** Start PostgreSQL if managed. `disc serve` is a long-running process, so the health
           monitor is wanted here (restart PG on crash). ***/
      if (ctx?.managed) {
        getLogger("cli").debug(`Starting PostgreSQL for project: ${ctx.projectName}`);
        const { dsn, wasStarted } = await ensurePgRunning(ctx, { withMonitor: true });
        Ende.env.set("DATABASE_URL", dsn);

        getLogger("cli").debug(
          wasStarted ?
            "PostgreSQL started" :
            "PostgreSQL already running"
        );

        getLogger("cli").debug(`Connection: ${dsn}`);
      } else if (ctx?.backendDsn) {
        Ende.env.set("DATABASE_URL", ctx.backendDsn);
        getLogger("cli").debug(`External database: ${ctx.backendDsn}`);
      }

      const instanceName = ctx?.instanceName;

      /*** Set auth env vars from CLI flags ***/
      if (options.jwtSecret)
        Ende.env.set("DISC_JWT_SECRET", options.jwtSecret);

      if (options.enableAuth)
        Ende.env.set("DISC_ENABLE_AUTH", "true");

      if (options.enableAccessPolicies)
        Ende.env.set("DISC_ENABLE_ACCESS_POLICIES", "true");

      if (options.denyByDefault)
        Ende.env.set("DISC_DENY_BY_DEFAULT", "true");

      /*** Set TLS env vars from CLI flags ***/
      if (options.tlsCert)
        Ende.env.set("DISC_TLS_CERT", options.tlsCert);

      if (options.tlsKey)
        Ende.env.set("DISC_TLS_KEY", options.tlsKey);

      /*** Load the project schema. Default is multi-file discovery in `./dbschema` (every `*.disc`
           file), so cross-module references resolve. `--schema <file>` opts back into
           single-file mode. ***/
      const load = await this.loadProjectSchema({
        schema: options.schemaFile,
        "schema-dir": options.schemaDir
      });

      const schema = load?.schema;

      /*** Cache the (concatenated) SDL text so the live-schema-diff admin endpoint can compare it
           to whatever’s on disk when an editor saves changes. (Bundle K — Disc #3a). Both
           single-file and multi-file modes wire the watch; the empty-project case wires the
           default dir so the route emits a structured "directory not found" frame instead of
           404'ing — friendlier than a "connection lost" toast in the admin UI. ***/
      const appliedSdl = load?.appliedSdl ?? "";
      const schemaDir = options.schemaDir ?? "./dbschema";

      const watchSource: import("../server/admin/schema-watch.ts").SchemaWatchSource = load?.singleFile ?
        { kind: "file", path: load.singleFile } :
        { dir: schemaDir, kind: "dir" };

      if (load) {
        const objectTypeCount = Array
          .from(load.schema.types.values())
          .filter(t => t.kind === "object")
          .length;

        if (load.sources.length > 1) {
          getLogger("cli").info(
            `Loaded schema with ${objectTypeCount} object types from ${load.sources.length} ` +
              `files (${load.sources.map(f => f.split("/").pop()).join(", ")})`
          );
        } else {
          getLogger("cli").info(`Loaded schema with ${objectTypeCount} object types from ${load.sources[0]}`);
        }

        /*** Auto-migrate on dev (managed PG only). External DSN is treated as user-managed;
             auto-applying DDL there could surprise an operator, so we only do it for the bundled
             instance. The migrate engine is a no-op if the live schema already matches
             the SDL. ***/
        if (ctx?.managed)
          await this.autoMigrateOnServe(load.modules, dataMigrationsDir(options));
        else
          getLogger("cli").debug(`External DSN — run "disc migrate" to apply schema changes.`);
      } else {
        getLogger("cli").warn("No schema files found in ./dbschema (looked for *.disc).");
        getLogger("cli").warn("  Falling back to in-memory test schema. Queries against");
        getLogger("cli").warn("  User/Post/Status will fail because no tables exist in");
        getLogger("cli").warn(`  PostgreSQL. Run "disc init" or create a schema file and`);
        getLogger("cli").warn(`  "disc migrate" before issuing queries.`);
      }

      /*** Log auth status ***/
      if (options.jwtSecret || Ende.env.get("DISC_JWT_SECRET"))
        getLogger("cli").info("Authentication enabled");

      if (options.enableAccessPolicies || Ende.env.get("DISC_ENABLE_ACCESS_POLICIES"))
        getLogger("cli").info("Access policies enabled");

      if (Ende.env.get("DISC_SERVICE_TOKEN"))
        getLogger("cli").info("Service credential enabled (/query and /transaction/* accept DISC_SERVICE_TOKEN as a bearer)");

      /*** Create server from environment variables, passing schema if available ***/
      const server = schema ?
        createServerFromEnv(undefined, schema) :
        createServerFromEnv();

      /*** Wire the live-schema-diff admin endpoints. The watcher accepts either a single file (when
           the operator passed `--schema <path>`) or a directory of `*.disc` files (the default —
           concatenated alphabetically, same shape as `loadProjectSchema`). When the dir is missing
           or empty the SSE stream emits a structured error frame the admin UI renders as
           a banner. ***/
      server.setSchemaWatchSource(watchSource, appliedSdl);

      /*** Apply layered config overrides. Precedence (lowest → highest):
           1. env-derived defaults (already in `server.get_config()`)
           2. disc.toml `[server]` keys (project-level defaults)
           3. CLI flags (per-invocation overrides)

           Keep this order so per-invocation flags always win over file config, and file config wins
           over env defaults. (gh/geldata#1325) ***/
      const config = server.get_config();

      if (ctx?.serverOverrides)
        Object.assign(config, ctx.serverOverrides);

      if (ctx?.projectName)
        config.name = ctx.projectName;

      if (options.port)
        config.port = options.port;

      if (options.host)
        config.host = options.host;

      if (options.binaryPort)
        config.binaryPort = options.binaryPort;

      server.update_config(config);

      /*** Set up signal handlers for graceful shutdown ***/
      const signals: Ende.Signal[] = ["SIGINT", "SIGTERM"];

      for (const signal of signals) {
        Ende.addSignalListener(signal, async () => {
          getLogger("cli").debug(`Received ${signal}, shutting down gracefully…`);
          await server.stop();

          if (instanceName) {
            /*** ensurePgRunning constructed its own PostgresManager, so this CLI-scoped manager has
                 no entry for the instance. Recover from disk before stopping — same pattern
                 as `disc stop`. ***/
            await this.postgresManager.discoverInstances();
            await this.postgresManager.stopInstance(instanceName);
            getLogger("cli").debug("PostgreSQL stopped");
          }

          Ende.exit(0);
        });
      }

      /*** Start the server ***/
      await server.start();
    } catch (error) {
      getLogger("cli").error(`Failed to start server.`);
      getLogger("cli").info(`Try "disc start" and try again.`);
      throw error;
    }
  }

  /**
   * Open interactive EdgeQL shell
   */
  async shell(options: ShellOptions): Promise<void> {
    await shellCommand.execute(options);
  }

  /**
   * Start PostgreSQL instance
   */
  async start(args: CLIArgs): Promise<void> {
    const ctx = resolveProjectContext();
    const projectName = ctx?.projectName || Ende.cwd().split("/").pop() ||
      "default";
    /*** Default behavior matches `systemctl start` — PG is a pg_ctl-managed daemon, so `disc start`
         returns as soon as PG is up. The health monitor (which used to block the foreground via a
         setInterval) is only started when `--foreground` is passed. ***/
    const foreground = args.foreground === true;
    const useMonitor = foreground && !args["no-monitor"];

    getLogger("cli").debug(`Starting PostgreSQL for project: ${projectName}`);

    try {
      if (ctx?.managed) {
        const { instance, dsn, wasStarted } = await ensurePgRunning(ctx, { withMonitor: useMonitor });
        const status = await instance.status();

        getLogger("cli").debug(
          wasStarted ?
            "PostgreSQL started successfully" :
            "PostgreSQL already running"
        );

        getLogger("cli").debug(`Status:`);
        getLogger("cli").debug(`  PID: ${status.pid || "N/A"}`);
        getLogger("cli").debug(`  Port: ${status.port || "Unix socket"}`);
        getLogger("cli").debug(`  Data: ${status.dataDir}`);
        getLogger("cli").debug(`  DSN: ${dsn}`);
      } else {
        /*** Fallback to old behavior for non-context projects ***/
        let instance = this.postgresManager.getInstance(projectName);

        if (!instance) {
          getLogger("cli").debug("Creating new PostgreSQL instance…");
          instance = await this.postgresManager.createInstance(projectName, { port: args.port || 0 });
        }

        await this.postgresManager.startInstance(projectName, useMonitor);
        const status = await instance.status();
        getLogger("cli").debug("PostgreSQL started successfully");
        getLogger("cli").debug(`Status:`);
        getLogger("cli").debug(`  PID: ${status.pid || "N/A"}`);
        getLogger("cli").debug(`  Port: ${status.port || "Unix socket"}`);
        getLogger("cli").debug(`  Data: ${status.dataDir}`);
        getLogger("cli").debug(`  DSN: ${instance.dsn()}`);
      }

      if (foreground) {
        getLogger("cli").debug(
          `Running in foreground (--foreground). Press Ctrl-C to stop the health monitor; ` +
            `PostgreSQL itself will keep running until "disc stop".`
        );
      }
    } catch (error) {
      getLogger("cli").error(`Failed to start PostgreSQL: ${(error as Error).message}`);
      throw error;
    }
  }

  /**
   * Show PostgreSQL status
   */
  async status(_args: CLIArgs): Promise<void> {
    const ctx = resolveProjectContext();
    const projectName = ctx?.instanceName || Ende.cwd().split("/").pop() ||
      "default";
    console.log(`📊 PostgreSQL Status for project: ${projectName}\n`);

    try {
      /*** Discover instances so manager knows about on-disk instances ***/
      await this.postgresManager.discoverInstances();
      const status = await this.postgresManager.getInstanceStatus(projectName);

      if (!status) {
        console.log("❌ No PostgreSQL instance found for this project");
        console.log(`💡 Run ’disc init’ to create a new instance`);

        return;
      }

      const statusIcon = status.running ? "🟢" : "🔴";
      console.log(`${statusIcon} Status: ${status.running ? "Running" : "Stopped"}`);

      if (status.running) {
        console.log(`   PID: ${status.pid}`);
        console.log(`   Port: ${status.port || "Unix socket only"}`);
        console.log(`   Started: ${status.startedAt?.toLocaleString() || "Unknown"}`);

        if (status.health) {
          console.log(`\n🏥 Health Check:`);
          console.log(`   Healthy: ${status.health.healthy ? "Yes" : "No"}`);
          console.log(`   Connections: ${status.health.connections}`);
          console.log(`   Latency: ${status.health.latencyMs}ms`);
          console.log(`   Uptime: ${Math.floor((status.health.uptime || 0) / 60)} minutes`);
        }
      }

      console.log(`\n📁 Data Directory: ${status.dataDir}`);
      console.log(`🔗 Socket Path: ${status.socketPath}`);
      console.log(`📦 Version: PostgreSQL ${status.version}`);
    } catch (error) {
      console.error(`❌ Failed to get status: ${(error as Error).message}`);
      throw error;
    }
  }

  /**
   * Stop PostgreSQL instance
   */
  async stop(_args: CLIArgs): Promise<void> {
    const ctx = resolveProjectContext();
    const projectName = ctx?.instanceName || Ende.cwd().split("/").pop() || "default";
    console.log(`🛑 Stopping PostgreSQL for project: ${projectName}`);

    try {
      /*** Discover instances so manager knows about on-disk instances ***/
      await this.postgresManager.discoverInstances();
      await this.postgresManager.stopInstance(projectName);
      console.log("✅ PostgreSQL stopped successfully");
    } catch (error) {
      console.error(`❌ Failed to stop PostgreSQL: ${(error as Error).message}`);
      throw error;
    }
  }

  /**
   * Open the admin UI in browser
   */
  async ui(args: CLIArgs): Promise<void> {
    const port = args.port || 5656;
    console.log(`🌐 Opening Disc Admin UI…`);

    try {
      /*** Import the UI server module ***/
      const { uiServer } = await import("../ui/server-integration.ts");
      /*** Check if UI is built ***/
      const isBuilt = await uiServer.isBuilt();

      /*** UI tooling uses Bun, not npm. ***/
      if (!isBuilt)
        throw new Error("UI not built. Please run: cd ui && bun install && bun run build");

      /*** Open in browser ***/
      await uiServer.openInBrowser(port);
    } catch (error) {
      console.error(`❌ Failed to open UI: ${(error as Error).message}`);
      throw error;
    }
  }

  /**
   * Watch schema files for changes
   */
  async watch(options: WatchOptions): Promise<void> {
    await watchCommand.execute(options);
  }

  /*** PRIVATE ------------------------------------------ ***/

  private async applyMigrations(
    manager: SchemaManager,
    modules: Module[],
    sources: string[],
    dryRun: boolean,
    allowUnsafe = false,
    quiet = false
  ): Promise<void> {
    if (!quiet && dryRun)
      getLogger("cli").info("Applying migrations…");

    if (!quiet && sources.length > 1)
      getLogger("cli").info(`Loaded ${sources.length} schema files: ${sources.map(f => f.split("/").pop()).join(", ")}`);

    if (dryRun) {
      /*** Dry-run: plan and show DDL without executing — including the backfill and repairs
           `disc migrate` would add from reading the database (see `withIndexBackfill`). ***/
      const diffResult = manager.planModules(modules);
      const planResult = diffResult.ok ?
        await manager.withIndexBackfill(diffResult.value, modules) :
        diffResult;

      if (!planResult.ok)
        throw new Error(`Migration planning failed: ${planResult.error.message}`);

      const plan = planResult.value;

      if (isEmptyPlan(plan)) {
        getLogger("cli").info("No migrations to apply - schema is up to date");
        return;
      }

      getLogger("cli").info(`DRY RUN - ${plan.migrations.length} migration${plan.migrations.length === 1 ? "" : "s"} planned:`);

      plan.migrations.forEach((migration, i) => {
        getLogger("cli").info(`  ${i + 1}. ${migration.name}`);
        getLogger("cli").info(`    ${migration.description}`);
      });

      const ddlResult = manager.generateDDL(plan);

      /*** A change the migrator cannot make fails DDL generation, and `disc migrate` would fail
           the same way — say so (and exit non-zero) rather than preview nothing. Comment lines
           (warnings, per-migration headers) are shown with the statements. ***/
      if (!ddlResult.ok)
        throw new Error(`Migration would fail: ${ddlResult.error.message}`);

      getLogger("cli").info("DDL that would be executed:");

      ddlResult.value.forEach((stmt, i) => {
        if (stmt.trim())
          getLogger("cli").info(`  ${i + 1}. ${stmt}`);
      });

      this.listDataMigrations(plan);
      getLogger("cli").info("No changes applied (dry-run mode)");
    } else {
      /*** Pre-flight: detect a running Disc server attached to the same database (gh/geldata#9034).
           One started by `disc serve` reloads its schema when the migration is recorded (see
           `SchemaFollower`); said *before* mutating the schema, so the operator knows queries may
           fail until then. ***/
      try {
        const detected = await manager.detectRunningServers();

        if (detected.ok && detected.value.length > 0 && !quiet) {
          getLogger("cli").warn(`Detected ${detected.value.length} active Disc server connection${detected.value.length === 1 ? "" : "s"} on this database.`);
          getLogger("cli").warn("  It reloads its schema within seconds of the migration. A server of an older version, or one");
          getLogger("cli").warn("  given its schema in code, needs a restart.");
        }
      } catch {
        // Best-effort preflight: a probe failure is not a migration
        // blocker (operator may have stripped pg_stat_activity
        // permissions). Fall through to the apply.
      }

      /*** Live execution: applyModules handles diff + execute against the pre-merged Module[]
           (multi-file path). Pass through `allowUnsafe` so `--unsafe` callers aren’t blocked by the
           destructive-op gate (gh/geldata#1838).

           Per-migration progress is rendered by the progress listener wired in `migrate()`
           (gh/geldata#7490). The legacy "Migration Results" block was removed — the listener prints
           `[i/N] name … done in Xms` and a final `✓ Applied N migrations in Yms` summary. ***/
      const applyResult = await manager.applyModules(modules, { allowUnsafe });

      if (!applyResult.ok)
        throw new Error(`Migration execution failed: ${applyResult.error.message}`);

      const results = applyResult.value;

      if (results.length === 0 && !quiet) {
        getLogger("cli").info("No migrations to apply - schema is up to date");
        return;
      }
    }
  }

  /**
   * Auto-apply migrations during `disc serve` against a managed (bundled)
   * PostgreSQL instance — but only on a fresh database with no prior
   * migrations recorded. This is the "first-run convenience" path: it
   * makes a fresh `disc init` → `disc serve` pair produce a working
   * server with tables ready to query. Subsequent schema changes go
   * through `disc migrate` as normal — applying DDL to a database with
   * history is an explicit operator decision, not a side effect of boot.
   * Once history exists this only reports whether the SDL has drifted
   * (`hasPendingChanges`), and says nothing when it hasn’t.
   *
   * Logs a warning and continues — never blocks serve startup — because
   * a missing-table situation is recoverable but a server that refuses
   * to start is not.
   */
  private async autoMigrateOnServe(modules: Module[], migrationsDir: string): Promise<void> {
    const databaseUrl = Ende.env.get("DATABASE_URL");

    if (!databaseUrl)
      return;

    const pool = new ConnectionPool({ connectionString: databaseUrl });
    let manager: SchemaManager | undefined;

    try {
      await pool.initialize();
      manager = new SchemaManager({ dryRun: false, migrationsDir, pool });
      await manager.initialize();

      const status = await manager.getMigrationStatus();

      if (status.ok && status.value.applied > 0) {
        /*** A database with migration history is not serve's to migrate — that stays an explicit
             `disc migrate`. But only say so when the SDL has actually drifted from the applied
             baseline. This used to fire on every boot once the first migration landed, nagging
             about changes that didn't exist. ***/
        const pending = manager.hasPendingChanges(modules);

        if (!pending.ok) {
          getLogger("cli").warn(`Could not compare the schema to the applied baseline: ${pending.error.message}`);
          getLogger("cli").info(`Run "disc migrate" if your schema has changed.`);
        } else if (pending.value) {
          getLogger("cli").info(`Schema changes detected — run "disc migrate" to apply them.`);
        } else {
          getLogger("cli").debug("Schema up to date");
        }

        return;
      }

      const result = await manager.applyModules(modules);

      if (!result.ok) {
        getLogger("cli").warn(`Auto-migrate failed: ${result.error.message}. Run "disc migrate" manually.`);
        return;
      }

      const applied = result.value.length;

      if (applied === 0)
        getLogger("cli").info("Schema up to date");
      else
        getLogger("cli").info(`Auto-applied ${applied} migration${applied === 1 ? "" : "s"}`);
    } catch (error) {
      getLogger("cli").warn(`Auto-migrate error: ${(error as Error).message}. Run "disc migrate" manually.`);
    } finally {
      if (manager)
        await manager.close();

      await pool.close();
    }
  }

  /*** The data migrations `disc migrate` would run with `plan` ***/
  private listDataMigrations(plan: MigrationPlan): void {
    for (const migration of plan.migrations) {
      if (!migration.dataMigrations)
        continue;

      getLogger("cli").info(migration.skipDataMigrations ? "Data migrations recorded without running (new database):" : "Data migrations that would run:");
      migration.dataMigrations.forEach((data, i) => getLogger("cli").info(`  ${i + 1}. ${data.file}`));
    }
  }

  private async createMigration(manager: SchemaManager, modules: Module[]): Promise<void> {
    getLogger("cli").debug("Creating new migration…");
    const diffResult = manager.planModules(modules);

    /*** `disc migrate` also creates declared indexes the database lacks (the schema diff cannot see
         those), so the preview has to show them too. ***/
    const planResult = diffResult.ok ?
      await manager.withIndexBackfill(diffResult.value, modules) :
      diffResult;

    if (!planResult.ok)
      throw new Error(`Migration planning failed: ${planResult.error.message}`);

    const plan = planResult.value;

    if (isEmptyPlan(plan)) {
      getLogger("cli").debug("No changes detected - schema is up to date");
      return;
    }

    getLogger("cli").info(`Migration Plan:`);
    getLogger("cli").info(`  Operations: ${plan.operationsCount}`);
    getLogger("cli").info(`  Estimated Duration: ${plan.estimatedDuration || 0}ms\n`);

    plan.migrations.forEach((migration, i) => {
      getLogger("cli").info(`${i + 1}. ${migration.name} (${migration.id})`);
      getLogger("cli").info(`  ${migration.description}`);
      getLogger("cli").info(`  Operations: ${migration.operations.length}\n`);
    });

    /*** Generate DDL for preview ***/
    const ddlResult = manager.generateDDL(plan);

    if (!ddlResult.ok)
      throw new Error(`Migration would fail: ${ddlResult.error.message}`);

    getLogger("cli").info("Generated DDL:");

    ddlResult.value.forEach((stmt, i) => {
      if (stmt.trim())
        getLogger("cli").info(`  ${i + 1}. ${stmt}`);
    });

    this.listDataMigrations(plan);

    /*** Validate the migration ***/
    const validationResult = manager.validateMigration(plan);

    if (!validationResult.ok)
      getLogger("cli").warn(`Validation warning: ${validationResult.error.message}`);

    getLogger("cli").info("Migration created successfully");
    getLogger("cli").info(`Run "disc migrate" to apply the migration`);
  }

  private async handleRollback(manager: SchemaManager, args: CLIArgs): Promise<void> {
    /*** A dry run only shows the stored rollback SQL and its repairs (the manager is in dry-run
         mode), so it needs no confirmation. ***/
    const dryRun = args["dry-run"] === true;

    if (!args.force && !dryRun) {
      throw new Error(
        "Rollback is a destructive operation that may cause data loss. Rolling back DROP TABLE cannot restore lost data. " +
          "Use --force to confirm you understand the risks."
      );
    }

    if (args["rollback-to"]) {
      const targetId = args["rollback-to"];
      console.log(`Rolling back all migrations after ${targetId}…`);
      const result = await manager.rollbackToMigration(targetId);

      if (!result.ok)
        throw new Error(`Rollback failed: ${result.error.message}`);

      console.log(dryRun ? "No changes applied (dry-run mode)" : `Successfully rolled back to migration ${targetId}`);
    } else {
      console.log("Rolling back the most recent migration…");

      const result = await manager.rollbackLastMigration();

      if (!result.ok)
        throw new Error(`Rollback failed: ${result.error.message}`);

      console.log(dryRun ? "No changes applied (dry-run mode)" : "Successfully rolled back the last migration");
    }
  }

  private async handleSquash(manager: SchemaManager, args: CLIArgs): Promise<void> {
    console.log("Squashing migrations…");
    const fromId = args["squash-from"] as string | undefined;
    const toId = args["squash-to"] as string | undefined;
    /*** Get migration history to build squashable list ***/
    const statusResult = await manager.getMigrationStatus();

    if (!statusResult.ok)
      throw new Error(`Failed to get migration status: ${statusResult.error.message}`);

    if (statusResult.value.applied === 0) {
      console.log("No migrations to squash.");
      return;
    }

    /*** Build SquashableMigration list from history
         Note: In a full implementation, we’d load DDL statements from stored migration files.
         For now, we create entries from the history and rely on the squasher for validation. ***/
    const historyResult = await manager.getMigrationHistory();

    if (!historyResult.ok)
      throw new Error(`Failed to get migration history: ${historyResult.error.message}`);

    /*** History is DESC by default, reverse to ASC for squashing ***/
    const history = historyResult.value.reverse();

    const squashable: SquashableMigration[] = history.map(entry => ({
      hasDataMigration: entry.dataMigration,
      id: entry.id,
      name: entry.name,
      rollbackStatements: [],
      statements: [] /*** Would be loaded from migration files in production ***/
    }));

    const squasher = new MigrationSquasher();

    try {
      const result = squasher.squash(squashable, fromId, toId);

      if (result.squashedIds.length === 0) {
        console.log("No migrations in the specified range to squash.");
        return;
      }

      console.log(`\nSquash Result:`);
      console.log(`  Name: ${result.name}`);
      console.log(`  Migrations squashed: ${result.squashedIds.length}`);
      console.log(`  Combined statements: ${result.statements.length}`);
      console.log(`  Combined rollback statements: ${result.rollbackStatements.length}`);
      console.log(`\n  Squashed migration IDs:`);
      result.squashedIds.forEach(id => console.log(`    - ${id}`));

      console.log("\nSquash preview complete. In production, this would replace the individual migrations with the squashed result.");
    } catch (error) {
      throw new Error(`Squash failed: ${(error as Error).message}`);
    }
  }

  /**
   * Resolve the project schema from CLI args, with multi-file as the
   * default and an explicit `--schema <file>` flag opting into single-file
   * mode (for backward compatibility with older tooling that points at one
   * SDL file).
   *
   * Returns the merged Module[], a Schema for the server, the concatenated
   * SDL text, and the list of files that contributed. `singleFile` is non-null
   * only when the caller passed an explicit `--schema` flag — multi-file mode
   * surfaces all sources via `sources` instead.
   */
  private async loadProjectSchema(args: { schema?: string; "schema-dir"?: string; }): Promise<ProjectSchemaLoad | null> {
    const schemaDir = args["schema-dir"] ?? "./dbschema";
    const schemaFile = args.schema;
    let sources: string[];
    let singleFile: string | null = null;

    if (schemaFile) {
      try {
        await Ende.stat(schemaFile);
      } catch (err) {
        if (err instanceof Ende.errors.NotFound) {
          console.error(`❌ Schema file not found: ${schemaFile}`);
          return null;
        }

        throw err;
      }

      sources = [schemaFile];
      singleFile = schemaFile;
    } else {
      sources = await Codegen.discoverSchemaFiles(schemaDir);

      if (sources.length === 0)
        return null;
    }

    let modules: Module[];

    try {
      modules = await Codegen.loadMultiFileSchemaModules(sources);
    } catch (error) {
      console.error(`❌ ${(error as Error).message}`);
      return null;
    }

    const manager = new SchemaManager({});
    const schema = manager.modulesToSchema(modules);
    const sdlParts: string[] = [];

    for (const file of sources) {
      sdlParts.push(await Ende.readTextFile(file));
    }

    const appliedSdl = sdlParts.join("\n");

    return { appliedSdl, modules, schema, singleFile, sources };
  }

  /**
   * Build a stdout-printing progress listener for the migrate command.
   * Lines mirror the format documented in gh/geldata#7490 — one line per
   * step, with the migration index and a duration on completion.
   */
  private makeMigrateProgressListener(): MigrationProgressListener {
    const startedAt = new Map<string, number>();
    return (event: MigrationProgressEvent): void => {
      switch (event.kind) {
        case "data-migration-running": {
          console.log(`    running data migration ${event.name} …`);
          return;
        }

        case "ddl-executing": {
          console.log(`    applying ${event.statementCount} DDL statement${event.statementCount === 1 ? "" : "s"} …`);
          return;
        }

        case "migration-completed": {
          console.log(`    ✓ done in ${event.durationMs}ms`);
          return;
        }

        case "migration-failed": {
          console.error(`    ✗ failed: ${event.error} (after ${event.durationMs}ms${event.rollbackAttempted ? ", rollback attempted" : ""})`);
          return;
        }

        case "migration-started": {
          startedAt.set(event.migrationId, Date.now());
          console.log(`[${event.index}/${event.total}] ${event.name} …`);

          return;
        }

        case "plan-completed": {
          if (event.migrationCount === 0)
            return;

          console.log(`✓ Applied ${event.migrationCount} migration${event.migrationCount === 1 ? "" : "s"} in ${event.durationMs}ms`);
          return;
        }

        case "plan-failed": {
          console.error(`✗ Migration plan failed in ${event.durationMs}ms`);
          return;
        }

        case "plan-started": {
          if (event.totalMigrations === 0)
            return;

          console.log(
            `> Planning ${event.totalMigrations} migration${event.totalMigrations === 1 ? "" : "s"} (${event.totalOperations} operation${
              event.totalOperations === 1 ? "" : "s"
            })…`
          );

          return;
        }
      }
    };
  }

  /**
   * Read an SDL schema file and convert it to a compiler Schema.
   *
   * Calls readSchemaFile() to get Module[], then converts to a Schema
   * via SchemaManager.modulesToSchema(). Returns null if the file cannot
   * be read or parsing fails.
   */
  private async readSchemaAsCompilerSchema(filePath: string): Promise<Schema | null> {
    const modules = await this.readSchemaFile(filePath);

    if (!modules)
      return null;

    try {
      const manager = new SchemaManager({});
      return manager.modulesToSchema(modules);
    } catch (error) {
      console.error(`❌ Failed to convert schema: ${(error as Error).message}`);
      return null;
    }
  }

  /**
   * Read and parse an SDL schema file into Module[] representation.
   *
   * Reads the file from disk and parses the SDL source via SchemaManager.
   * Returns null if the file does not exist or parsing fails.
   */
  private async readSchemaFile(filePath: string): Promise<Module[] | null> {
    try {
      console.log(`📖 Reading schema from ${filePath}`);
      let sdlSource: string;

      try {
        sdlSource = await Ende.readTextFile(filePath);
      } catch (error) {
        if (error instanceof Ende.errors.NotFound)
          return null;

        throw error;
      }

      const manager = new SchemaManager({});
      const result = manager.parseSDL(sdlSource);

      if (!result.ok) {
        console.error(`❌ Failed to parse schema: ${result.error.message}`);
        return null;
      }

      return result.value;
    } catch (error) {
      console.error(`Failed to read schema file: ${(error as Error).message}`);
      return null;
    }
  }

  private async showMigrationStatus(manager: SchemaManager, modules?: Module[]): Promise<void> {
    console.log("Migration Status\n");
    const statusResult = await manager.getMigrationStatus();

    if (!statusResult.ok)
      throw new Error(`Failed to get migration status: ${statusResult.error.message}`);

    const status = statusResult.value;
    console.log(`  Applied migrations: ${status.applied}`);
    console.log(`  Current schema hash: ${status.currentSchemaHash || "(none)"}`);

    if (status.latestMigration) {
      console.log(`\n  Latest migration:`);
      console.log(`    ID: ${status.latestMigration.id}`);
      console.log(`    Name: ${status.latestMigration.name}`);
      console.log(`    Applied at: ${status.latestMigration.appliedAt.toISOString()}`);
    } else {
      console.log(`\n  No migrations have been applied yet.`);
    }

    /*** Drift detection (gh/geldata#8899). When the SDL has been loaded (single- or multi-file),
         diff it against the applied state so `migration --status` answers the question users
         actually ask: "is my schema in sync?". Renders one of three lines:
         - "Schema status: in sync" (no operations queued)
         - "Schema status: <N> pending operation(s)"
         - "Schema status: drift check failed — <reason>" ***/
    if (modules) {
      const planResult = manager.previewMigrationOpsFromModules(modules);

      if (!planResult.ok) {
        console.log(`\n  Schema status: drift check failed — ${planResult.error.message}`);
        return;
      }

      const ops = planResult.value;

      if (ops.length === 0) {
        console.log(`\n  Schema status: in sync`);
      } else {
        console.log(`\n  Schema status: ${ops.length} pending operation${ops.length === 1 ? "" : "s"}`);

        for (const op of ops.slice(0, 5)) {
          console.log(`    - [${op.classification ?? "safe"}] ${op.kind}`);
        }

        if (ops.length > 5)
          console.log(`    …and ${ops.length - 5} more`);

        console.log(`\n  Run \`disc migrate\` to apply.`);
      }
    }
  }
}

export const commands = new CLICommands();

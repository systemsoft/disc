/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * Main Disc Database Server
 */

// Side-effect import: installs `BigInt.prototype.toJSON` so query responses
// carrying int64 columns can be JSON-serialized. Must run before any
// HTTP/SSE/WebSocket handler tries to stringify a row.
import "../lib/bigint-json.ts";
import { AuthRoutes } from "../auth/integration.ts";
import { AuthMiddleware } from "../auth/middleware.ts";
import { PgPoolDatabaseAdapter } from "../auth/pg-database-adapter.ts";
import { AuthProvider } from "../auth/provider.ts";
import type { AuthConfig } from "../auth/types.ts";
import type { Schema } from "../compiler/context.ts";
import { mergeSchemaAdditions } from "../compiler/context.ts";
import { createExtensionContext } from "../extensions/context.ts";
import { ExtensionRegistry } from "../extensions/registry.ts";
import type { Extension } from "../extensions/types.ts";
import { configureLogging } from "../lib/logger.ts";
import { bootstrapStdlib } from "../lib/stdlib-sql.ts";
import { PostgresInstance } from "../postgres/instance.ts";
import { logger } from "../postgres/logger.ts";
import { BinaryProtocolServer } from "../protocol/binary-server.ts";
import type { SmtpConfig } from "../smtp/types.ts";
import { isLegacySchemaHash, schemaHash } from "../migration/schema-hash.ts";
import { SchemaManager } from "../migration/schema-manager.ts";
import { MigrationEngine } from "../migration/engine.ts";
import { SchemaDiffer } from "../migration/differ.ts";
import { MigrationTracker } from "../migration/tracker.ts";
import { ConnectionPool } from "../lib/connection-pool.ts";
import type { Module } from "../schema/converter.ts";
import { readOnDiskSdl } from "./admin/schema-watch.ts";
import type { SchemaDriftProvider } from "./http-base.ts";
import { DatabaseRegistry } from "./database-registry.ts";
import { EdgeQLProtocolHandler } from "./edgeql-protocol.ts";
import { HttpServer } from "./http.ts";
import { SchemaFollower } from "./schema-follower.ts";
import { SimpleEdgeQLProtocolHandler } from "./simple-edgeql-protocol.ts";
import * as Types from "./types.ts";

/*** The server's PostgreSQL pool when `DISC_MAX_CONNECTIONS` is unset. The bundled PostgreSQL takes
     100 connections, or 50 on a host under 1 GiB, a few of them reserved: this fits either, beside
     the auth pool and a migration's. ***/
const DEFAULT_MAX_CONNECTIONS = 40;

/**
 * Options for constructing a DiscServer.
 * Extends the standard ServerConfig with an optional bundled PostgresInstance.
 */
export interface DiscServerOptions extends Partial<Types.ServerConfig> {
  /**
   * An optional PostgresInstance for bundled PG mode.
   * When provided, the server derives its databaseUrl from the instance's DSN
   * and passes it through to the protocol handler's connection pool.
   */
  postgresInstance?: PostgresInstance;

  /**
   * Which protocol handler to use.
   * - "full" (default): EdgeQLProtocolHandler — real EdgeQL compiler integration,
   *   the only handler that enforces access policies
   * - "simple": SimpleEdgeQLProtocolHandler — simulated compilation for tests
   *   that assert against simulated SQL strings; explicit opt-in only
   */
  protocol?: "simple" | "full";

  /**
   * An optional parsed Schema to pass to the protocol handler.
   * When provided, the handler uses this schema instead of the default test schema.
   */
  schema?: Schema;

  /**
   * Enable authentication system. Requires jwtSecret to be set.
   * When true (and jwtSecret is present), initializes AuthProvider,
   * registers /auth/* routes, and populates AuthContext from JWT tokens.
   */
  enableAuth?: boolean;

  /**
   * Enable access policy enforcement. When true, access policies from SDL
   * are registered with the compiler and auth context is bridged per-request.
   * Requires protocol: "full" for actual enforcement.
   */
  enableAccessPolicies?: boolean;

  /**
   * TTL in milliseconds for cached EXPLAIN plan results.
   * Only relevant when enableExplain is true. Default: 300_000 (5 minutes).
   */
  explainCacheTtlMs?: number;

  /**
   * Optional list of extensions to register with the server.
   * Each extension is initialized during server start and shut down during stop.
   */
  extensions?: Extension[];

  /**
   * Enable multi-database support via DatabaseRegistry.
   * When true, the server creates a DatabaseRegistry and routes requests
   * to the correct pool based on the X-Database header or ?database= param.
   */
  enableMultiDatabase?: boolean;

  /**
   * Pre-configured named databases mapped to DSNs.
   * Only used when enableMultiDatabase is true.
   */
  databases?: Record<string, string>;

  /**
   * Port for the Gel binary wire protocol server.
   * When set, DiscServer starts a BinaryProtocolServer alongside HTTP.
   * The binary protocol shares the same schema as the HTTP handler.
   * Default: undefined (binary protocol not started).
   */
  binaryPort?: number;

  /**
   * Password for binary protocol SCRAM-SHA-256 authentication.
   * Only used when binaryPort is set. If undefined, no auth is required.
   */
  binaryPassword?: string;

  /**
   * Cert + key files for the binary protocol's TLS layer. Required for
   * upstream Gel client compatibility — the Python and JS clients refuse
   * plain TCP and require ALPN "edgedb-binary".
   */
  binaryTls?: { certFile: string; keyFile: string; };

  /**
   * Source of the SDL schema for the live-schema-diff admin endpoint
   * (Bundle K — Disc-original feature #3a). Single-file or directory
   * of `*.disc` files. When provided, the HTTP server mounts
   * `/admin/schema-watch` (SSE diff stream) and `/admin/schema-apply`
   * (gated migration apply). When omitted, both routes return 404.
   */
  schemaWatchSource?: import("./admin/schema-watch.ts").SchemaWatchSource;

  /**
   * SDL text the server believes is currently applied. Cached at boot
   * by the CLI from `schemaWatchSource`; re-read internally after each
   * successful schema apply via `/admin/schema-apply`. Diff-vs-on-disk
   * is computed against this string.
   */
  appliedSdl?: string;
}

/**
 * Schema-drift provider backing the `/query` drift headers (Stage 2).
 *
 * Caches the server's current epoch + modules and memoizes per-expected
 * classifications in memory, refreshed only on `invalidate()` (wired to
 * the schema-change path). PG (`getSchemaModulesByHash`) is hit lazily and
 * only on a memo miss for an expected epoch that differs from current — so
 * repeated queries from the same old client never re-query PG. Drift logic
 * never throws out of here in a way that blocks a query: the caller wraps
 * every call in try/catch, and lookups degrade to `unknown`.
 */
export class SchemaDriftProviderImpl implements SchemaDriftProvider {
  private readonly engine = new MigrationEngine({
    autoApprove: false,
    backupBeforeMigration: false,
    databaseUrl: "",
    dryRun: true,
    migrationsDir: "",
    rollbackOnError: false,
    schemaFile: ""
  });
  private tracker?: MigrationTracker;
  private trackerInitFailed = false;
  /** `undefined` = not loaded yet; `null` = loaded, nothing recorded. */
  private cachedEpoch?: string | null;
  private cachedModules?: Module[] | null;
  private trackerSetup?: Promise<MigrationTracker | null>;
  private readonly memo = new Map<
    string,
    "none" | "compatible" | "breaking" | "unknown"
  >();

  constructor(private readonly getPool: () => ConnectionPool | undefined) {}

  invalidate(): void {
    this.cachedEpoch = undefined;
    this.cachedModules = undefined;
    this.memo.clear();
  }

  async currentEpoch(): Promise<string | null> {
    return await this.loadCurrentEpoch();
  }

  async classify(
    expectedEpoch: string
  ): Promise<"none" | "compatible" | "breaking" | "unknown"> {
    const memoized = this.memo.get(expectedEpoch);
    if (memoized !== undefined) {
      return memoized;
    }

    const result = await this.computeClassification(expectedEpoch);
    this.memo.set(expectedEpoch, result);
    return result;
  }

  private async computeClassification(
    expectedEpoch: string
  ): Promise<"none" | "compatible" | "breaking" | "unknown"> {
    const currentEpoch = await this.loadCurrentEpoch();

    // No recorded epoch on this server — nothing meaningful to compare.
    if (currentEpoch === null) {
      return "unknown";
    }

    if (expectedEpoch === currentEpoch) {
      return "none";
    }

    /*** Many different schemas share one of these, so it doesn't say which the client has ***/
    if (isLegacySchemaHash(expectedEpoch)) {
      return "unknown";
    }

    const tracker = await this.ensureTracker();
    if (!tracker) {
      return "unknown";
    }

    const oldModulesResult = await tracker.getSchemaModulesByHash(expectedEpoch);
    if (!oldModulesResult.ok) {
      logger.warn("schema-drift: failed to load expected schema modules", {
        clientEpoch: expectedEpoch,
        currentEpoch,
        error: oldModulesResult.error.message
      });
      return "unknown";
    }

    if (oldModulesResult.value === null) {
      logger.warn("schema-drift: client schema epoch is unknown", {
        clientEpoch: expectedEpoch,
        currentEpoch
      });
      return "unknown";
    }

    const currentModules = await this.loadCurrentModules();
    if (currentModules === null) {
      return "unknown";
    }

    const verdict = this.engine.classifyDrift(
      oldModulesResult.value,
      currentModules
    );

    if (verdict !== "none") {
      logger.warn("schema-drift: client schema differs from current", {
        clientEpoch: expectedEpoch,
        currentEpoch,
        mismatch: verdict
      });
    }

    return verdict;
  }

  private async loadCurrentEpoch(): Promise<string | null> {
    if (this.cachedEpoch !== undefined) {
      return this.cachedEpoch;
    }

    /*** From the schema itself: a record from before hashes told schemas apart
         keeps its old one until the next migrate. ***/
    const modules = await this.loadCurrentModules();
    if (modules !== null) {
      this.cachedEpoch = schemaHash(modules);
      return this.cachedEpoch;
    }

    const tracker = await this.ensureTracker();
    if (!tracker) {
      return null;
    }

    const result = await tracker.getLatestSchemaHash();
    this.cachedEpoch = result.ok ? result.value : null;
    return this.cachedEpoch;
  }

  private async loadCurrentModules(): Promise<Module[] | null> {
    if (this.cachedModules !== undefined) {
      return this.cachedModules;
    }

    const tracker = await this.ensureTracker();
    if (!tracker) {
      return null;
    }

    const result = await tracker.getLatestSchemaModules();
    this.cachedModules = result.ok ? result.value : null;
    return this.cachedModules;
  }

  /**
   * The tracker of the server's database, or null without one. Callers that
   * ask while it is being set up share that one setup.
   */
  ensureTracker(): Promise<MigrationTracker | null> {
    this.trackerSetup ??= this.setUpTracker().finally(() => {
      this.trackerSetup = undefined;
    });
    return this.trackerSetup;
  }

  private async setUpTracker(): Promise<MigrationTracker | null> {
    if (this.tracker) {
      return this.tracker;
    }
    if (this.trackerInitFailed) {
      return null;
    }

    const pool = this.getPool();
    if (!pool) {
      // Pool not ready yet (e.g. dry-run). Don't mark as failed — a
      // later call can succeed once the handler's pool is available.
      return null;
    }

    const tracker = new MigrationTracker(pool);
    const init = await tracker.initialize();
    if (!init.ok) {
      this.trackerInitFailed = true;
      logger.warn("schema-drift: migration tracker init failed", {
        error: init.error.message
      });
      return null;
    }

    this.tracker = tracker;
    return tracker;
  }
}

export class DiscServer {
  private config: Types.ServerConfig;
  private httpServer?: HttpServer;
  private postgresInstance?: PostgresInstance;
  private protocolHandler: Types.ProtocolHandler;
  private authProvider?: AuthProvider;
  private authMiddleware?: AuthMiddleware;
  private authRoutes?: AuthRoutes;
  private auth_db?: ConnectionPool;
  private extensionRegistry: ExtensionRegistry;
  private databaseRegistry?: DatabaseRegistry;
  /**
   * Live data-subscription registry (Bundle L — Disc-original feature
   * #3c). Owns the change-log polling loop + per-subscriber debounce.
   * Initialized after the protocol handler's pool is ready, then
   * passed into HttpServer.
   */
  private dataWatchRegistry?: import("./admin/data-watch-registry.ts").DataWatchRegistry;
  private binaryServer?: BinaryProtocolServer;
  private schemaFollower?: SchemaFollower;
  private binaryPassword?: string;
  private binaryTls?: { certFile: string; keyFile: string; };
  private stopping = false;
  private signal_handler?: () => void;
  private sighup_handler?: () => void;
  private last_log_level?: "DEBUG" | "INFO" | "WARN" | "ERROR";
  private last_log_format?: "json" | "text";
  /**
   * Source + cached SDL text for the live-schema-diff admin endpoint.
   * Updated in-place after a successful `/admin/schema-apply`.
   */
  private schemaWatchSource?: import("./admin/schema-watch.ts").SchemaWatchSource;
  private appliedSdl?: string;
  /**
   * Schema-drift provider for `/query` (Stage 2). Built before the HTTP
   * server so `updateSchema()` can invalidate its caches on a live
   * schema change. Reads the protocol handler's pool lazily.
   */
  private schemaDriftProvider = new SchemaDriftProviderImpl(
    () => (this.protocolHandler as { pool?: ConnectionPool; }).pool
  );

  constructor(config: DiscServerOptions = {}) {
    // If a PostgresInstance is provided, derive databaseUrl from its DSN
    // unless the caller explicitly set a databaseUrl.
    const databaseUrl = config.databaseUrl ||
      (config.postgresInstance ?
        config.postgresInstance.dsn() :
        "postgresql://localhost:5432/disc");

    this.config = {
      host: config.host || "localhost",
      port: config.port || 5656,
      databaseUrl,
      maxConnections: config.maxConnections || DEFAULT_MAX_CONNECTIONS,
      requestTimeout: config.requestTimeout || 30000,
      maxRequestBodyBytes: config.maxRequestBodyBytes,
      enableCors: config.enableCors !== undefined ? config.enableCors : true,
      corsOrigins: config.corsOrigins,
      enableWebsockets: config.enableWebsockets !== undefined ?
        config.enableWebsockets :
        true,
      jwtSecret: config.jwtSecret,
      enableAuth: config.enableAuth,
      enableAccessPolicies: config.enableAccessPolicies,
      denyByDefault: config.denyByDefault,
      authConfig: config.authConfig,
      cacheMaxSize: config.cacheMaxSize,
      shutdownDrainTimeout: config.shutdownDrainTimeout,
      slowQueryThresholdMs: config.slowQueryThresholdMs,
      enableMetrics: config.enableMetrics,
      rateLimitRpm: config.rateLimitRpm,
      rateLimitBurst: config.rateLimitBurst,
      requireAuth: config.requireAuth,
      serviceToken: config.serviceToken,
      readOnly: config.readOnly,
      trustProxy: config.trustProxy,
      enableRest: config.enableRest,
      enableDataWatch: config.enableDataWatch,
      tls: config.tls,
      databases: config.databases,
      enableMultiDatabase: config.enableMultiDatabase,
      binaryPort: config.binaryPort
    };

    this.postgresInstance = config.postgresInstance;
    this.binaryPassword = config.binaryPassword;
    this.binaryTls = config.binaryTls;
    this.schemaWatchSource = config.schemaWatchSource;
    this.appliedSdl = config.appliedSdl;

    // Initialize extension registry and register extensions from options
    this.extensionRegistry = new ExtensionRegistry();
    if (config.extensions) {
      for (const ext of config.extensions) {
        this.extensionRegistry.register(ext);
      }
    }

    // Initialize the selected protocol handler
    const handlerOptions = {
      enableExplain: config.enableExplain || false,
      explainCacheTtlMs: config.explainCacheTtlMs,
      dryRun: config.dryRun || false,
      databaseUrl: this.config.databaseUrl,
      // The handler's PostgreSQL pool is the server's pool: `DISC_MAX_CONNECTIONS`
      // caps it (it was hard-coded to 10 before, whatever the config said).
      maxConnections: this.config.maxConnections,
      schema: config.schema,
      enableAccessPolicies: config.enableAccessPolicies,
      denyByDefault: config.denyByDefault,
      cacheMaxSize: config.cacheMaxSize,
      slowQueryThresholdMs: config.slowQueryThresholdMs,
      readOnly: config.readOnly ?? false
    };

    // Default to the full compiler, matching `createServerFromEnv()`. The
    // simple handler enforces no access policies, so it is an explicit opt-in.
    if (config.protocol === "simple") {
      this.protocolHandler = new SimpleEdgeQLProtocolHandler(handlerOptions);
    } else {
      this.protocolHandler = new EdgeQLProtocolHandler(handlerOptions);
    }
  }

  /**
   * Set or replace the live-schema-diff source (Bundle K — Disc #3a).
   * Called by the CLI between `createServerFromEnv()` and `start()`
   * with either a single `.disc` file path or a directory of them,
   * plus the SDL text the server is booting from. After start, the
   * server exposes `/admin/schema-watch` (SSE diff stream) and
   * `/admin/schema-apply` (gated apply). The cached SDL is updated
   * automatically on each successful apply.
   */
  setSchemaWatchSource(
    source: import("./admin/schema-watch.ts").SchemaWatchSource,
    appliedSdl: string
  ): void {
    this.schemaWatchSource = source;
    this.appliedSdl = appliedSdl;
  }

  async start(): Promise<void> {
    // Before anything is opened or bound: a bad service token is a
    // configuration error, not a runtime one.
    checkServiceToken(this.config);
    checkDenyByDefault(this.config);

    logger.debug("Starting Disc Database Server");

    const configuration = [
      "Configuration",
      `Host: ${this.config.host}`,
      `Port: ${this.config.port}`,
      `Database: ${this.config.databaseUrl}`,
      `Max Connections: ${this.config.maxConnections}`,
      `CORS: ${this.config.enableCors}`,
      `WebSockets: ${this.config.enableWebsockets}`,
      `Request Timeout: ${this.config.requestTimeout}ms`,
      `Bundled PostgreSQL: ${this.postgresInstance ? "yes" : "no"}`
    ];

    logger.debug(configuration.join(" :: "));

    try {
      // Initialize protocol handler (creates and warms up the connection pool)
      if (this.protocolHandler.initialize) {
        await this.protocolHandler.initialize();
        logger.debug("Protocol handler initialized (connection pool ready)");
      }

      // Bootstrap live data-subscription infrastructure (Bundle L).
      // The pool is owned by the protocol handler; we reuse it so we
      // don't open yet another connection. Failures here are
      // non-fatal — the live-watch endpoint just stays unavailable.
      if (this.config.enableDataWatch !== false)
        await this.initializeDataWatch();

      // Initialize database registry for multi-database support
      if (this.config.enableMultiDatabase) {
        this.databaseRegistry = new DatabaseRegistry();
        await this.databaseRegistry.initialize(this.config.databaseUrl);
        logger.debug("DatabaseRegistry initialized for multi-database support");
      }

      // Enabling auth without a secret used to be a silent no-op: the server
      // came up looking healthy, /auth/* 404'd, and nothing explained why.
      // Only an *explicit* opt-in is an error — leaving enableAuth undefined
      // keeps the "auth follows the secret" default below.
      if (this.config.enableAuth === true && !this.config.jwtSecret) {
        throw new Error(
          "Authentication is enabled but no JWT secret was provided. " +
            "Pass --jwt-secret <secret> or set DISC_JWT_SECRET (at least 32 bytes), " +
            "or drop --enable-auth / DISC_ENABLE_AUTH to start without auth."
        );
      }

      // Initialize auth if jwtSecret is set and enableAuth is not explicitly false
      if (this.config.jwtSecret && this.config.enableAuth !== false)
        await this.initializeAuth();

      // Initialize extensions
      if (this.extensionRegistry.size > 0) {
        // Extensions that ship setup DDL (e.g. ext-oauth's tables) need the
        // live connection pool — without it, ExtensionRegistry skips their
        // setupSql. Reuse the protocol handler's pool, and bootstrap the
        // stdlib functions (disc_uuidv7, etc.) those statements may reference
        // first. bootstrapStdlib is idempotent, so a later migration-tracker
        // init re-running it is a no-op.
        const extPool = (this.protocolHandler as unknown as {
          pool?: import("../lib/connection-pool.ts").ConnectionPool;
        })
          .pool;
        if (extPool)
          await bootstrapStdlib(extPool);

        const extCtx = createExtensionContext({
          pool: extPool,
          schema: this.config.extensions ?
            (this.protocolHandler as any).schema ||
            { types: new Map(), functions: new Map() } :
            { types: new Map(), functions: new Map() },
          config: this.config
        });

        await this.extensionRegistry.initializeAll(extCtx);

        // Merge extension functions and types into the protocol handler schema
        const extFunctions = this.extensionRegistry.getAllFunctions();
        const extTypes = this.extensionRegistry.getAllTypes();

        if ((extFunctions.length > 0 || extTypes.length > 0) && this.protocolHandler.updateSchema) {
          const handlerSchema: {
            types: Map<string, any>;
            functions: Map<string, any>;
          } = (this.protocolHandler as any).schema ||
            { types: new Map(), functions: new Map() };

          const merged = mergeSchemaAdditions(
            handlerSchema,
            extFunctions,
            extTypes
          );

          this.protocolHandler.updateSchema(merged);

          logger.debug(
            `Merged ${extFunctions.length} extension function${extFunctions.length === 1 ? "" : "s"} and ${extTypes.length} extension ` +
              `type${extTypes.length === 1 ? "" : "s"} into schema`
          );
        }
      }

      // Initialize binary protocol server if binaryPort is configured
      if (this.config.binaryPort !== undefined) {
        const handlerSchema = (this.protocolHandler as any).schema ||
          { types: new Map(), functions: new Map() };
        // Bind a stable executor that delegates to whatever protocol
        // handler is currently configured. Calling `.bind` here so the
        // closure captures the EdgeQL handler's `this`, since some
        // handlers (e.g. SimpleEdgeQLProtocolHandler) may not expose
        // executeBinaryQuery — see fallback below.
        const handler = this.protocolHandler as {
          executeBinaryQuery?: (
            commandText: string,
            args: Record<string, unknown>,
            caller: { admin: boolean; },
            options: { implicitIds: boolean; }
          ) => Promise<{
            rows: Record<string, unknown>[];
            status: string;
            values?: boolean;
          }>;
        };
        const executor = handler.executeBinaryQuery ?
          handler.executeBinaryQuery.bind(this.protocolHandler) :
          undefined;

        this.binaryServer = new BinaryProtocolServer({
          hostname: this.config.host === "localhost" ?
            "127.0.0.1" :
            this.config.host,
          port: this.config.binaryPort,
          schema: handlerSchema,
          password: this.binaryPassword,
          tls: this.binaryTls,
          executor
        });
        this.binaryServer.start();
        logger.info(`Binary protocol server listening on port ${this.binaryServer.port}`);
      }

      // Initialize HTTP server
      this.httpServer = new HttpServer({
        config: this.config,
        protocolHandler: this.protocolHandler,
        authProvider: this.authProvider,
        authMiddleware: this.authMiddleware,
        authRoutes: this.authRoutes,
        extensionRoutes: this.extensionRegistry.getAllRoutes(),
        extensionHealthGetter: this.extensionRegistry.size > 0 ?
          () => this.extensionRegistry.getHealthStatus() :
          undefined,
        databaseRegistry: this.databaseRegistry,
        schemaDriftProvider: this.schemaDriftProvider,
        /*** Explicit transactions hold a connection from the protocol handler’s pool for the
             life of the transaction, so `/transaction/*` and `/query` share one set of
             connections. Undefined for dry-run/mock handlers — then BEGIN/COMMIT/ROLLBACK stay
             in-memory bookkeeping and never reach PostgreSQL. ***/
        transactionPool: (this.protocolHandler as { pool?: ConnectionPool; }).pool,
        /*** Live-schema-diff. When the CLI passed a schema source, HttpServer mounts
             `/admin/schema-watch` and `/admin/schema-apply`; otherwise both 404. ***/
        adminSchemaWatch: this.schemaWatchSource ?
          {
            appliedSdlProvider: () => this.appliedSdl ?? "",
            onApplied: newSdl => {
              this.appliedSdl = newSdl;
              /*** Rebuild the protocol handler’s in-memory Schema so that `/schema`, `/data`, and
                   every other read path picks up the new types without requiring a server restart.
                   The SDL has already been validated and applied to PG by the schema-apply handler
                   — we just need to refresh the cached view the handler hands out. ***/
              const manager = new SchemaManager({});
              const baselineResult = manager.loadBaseline(newSdl);

              if (!baselineResult.ok)
                return;

              const schema = manager.getSchema();

              if (schema)
                this.updateSchema(schema);
            },
            source: this.schemaWatchSource
          } :
          undefined,
        dataWatchRegistry: this.dataWatchRegistry,
        schemaProvider: () => {
          /*** Access the handler’s current schema (may be updated at runtime) ***/
          const handler = this.protocolHandler as any;
          return handler.schema || { types: new Map(), functions: new Map() };
        },
        migrationsProvider: async () => {
          /*** Build a transient MigrationTracker against the protocol handler’s pool. Throws if no
               pool is available (e.g. dry-run). ***/
          const handler = this.protocolHandler as any;
          const pool = handler.pool;

          if (!pool)
            throw new Error("No connection pool available");

          const { MigrationTracker } = await import("../migration/tracker.ts");
          const tracker = new MigrationTracker(pool);
          await tracker.initialize();
          const result = await tracker.getMigrationHistory();

          if (!result.ok)
            throw new Error(result.error.message);

          return result.value;
        }
      });

      /*** A server whose schema comes from the project's files follows what is migrated from them ***/
      if (this.schemaWatchSource)
        await this.followSchema();

      // Register signal handlers for graceful shutdown
      this.signal_handler = () => {
        this.stop();
      };

      Ende.addSignalListener("SIGINT", this.signal_handler);
      Ende.addSignalListener("SIGTERM", this.signal_handler);

      // SIGHUP is POSIX-only — Deno's signal API throws on Windows for
      // unsupported signals. Skip registration there and log a hint.
      if (Ende.build.os !== "windows") {
        this.sighup_handler = () => {
          // Don't await — signal handlers must return quickly. The reload
          // runs as its own task; errors are caught + logged inside.
          // (gh/geldata#4278)
          void this.reloadConfig().catch(err => {
            logger.debug(`SIGHUP config reload failed: ${err instanceof Error ? err.message : String(err)}`);
          });
        };

        Ende.addSignalListener("SIGHUP", this.sighup_handler);
        logger.debug("SIGHUP handler registered; send SIGHUP to reload safe-to-change config without restart");
      } else {
        logger.debug("SIGHUP config reload is not available on Windows; restart required for config changes");
      }

      // Capture the logging config that was active when the server
      // started — used by reloadConfig() to detect changes.
      const initialLogging = readLoggingEnv();
      this.last_log_level = initialLogging.level;
      this.last_log_format = initialLogging.format;

      // Start the server (blocks until server.finished)
      await this.httpServer.start();
    } catch (error) {
      logger.debug(`Failed to start server.`);
      logger.info(`Try "disc start" and try again.`);
      throw error;
    }
  }

  async stop(): Promise<void> {
    // Make stop() idempotent -- safe to call multiple times
    if (this.stopping)
      return;

    this.stopping = true;

    logger.debug("Stopping Disc Database Server");

    // Remove signal handlers
    if (this.signal_handler) {
      try {
        Ende.removeSignalListener("SIGINT", this.signal_handler);
        Ende.removeSignalListener("SIGTERM", this.signal_handler);
      } catch {
        // Ignore errors from removing listeners (e.g. in test environments)
      }
      this.signal_handler = undefined;
    }

    if (this.sighup_handler) {
      try {
        Ende.removeSignalListener("SIGHUP", this.sighup_handler);
      } catch {
        // Ignore errors from removing listeners (e.g. in test environments)
      }
      this.sighup_handler = undefined;
    }

    this.schemaFollower?.stop();

    // Stop binary protocol server
    if (this.binaryServer) {
      await this.binaryServer.stop();
      logger.debug("Binary protocol server stopped");
    }

    if (this.httpServer) {
      // Drain in-flight requests before shutting down
      const drainTimeout = this.config.shutdownDrainTimeout ?? 30000;
      logger.debug(`Draining in-flight requests (timeout: ${drainTimeout}ms)`);
      await this.httpServer.drain(drainTimeout);

      await this.httpServer.stop();
    }

    // Stop data-watch registry (clears polling timer + subscribers).
    if (this.dataWatchRegistry) {
      this.dataWatchRegistry.stop();
      this.dataWatchRegistry = undefined;
      logger.debug("Data-watch registry stopped");
    }

    // Shut down extensions
    if (this.extensionRegistry.size > 0) {
      await this.extensionRegistry.shutdownAll();
      logger.debug("Extensions shut down");
    }

    // Close database registry pools
    if (this.databaseRegistry) {
      await this.databaseRegistry.close();
      logger.debug("DatabaseRegistry closed (all pools drained)");
    }

    // Close database connections in protocol handler (drain pool)
    if (this.protocolHandler.close) {
      await this.protocolHandler.close();
      logger.debug("Protocol handler closed (connection pool drained)");
    }

    // Close auth database connection
    if (this.auth_db) {
      await this.auth_db.close();
      logger.debug("Auth database connection pool closed");
    }

    // Reap any temp PEM files materialized from TLS env vars.
    cleanupTlsTempFiles();

    logger.debug("Server stopped successfully");
  }

  /**
   * Bootstrap the live data-subscription infrastructure.
   *
   * Steps:
   *   1. Pull the connection pool from the protocol handler.
   *   2. Run `bootstrapDataWatch()` to ensure the change-log table,
   *      function, and triggers exist on every Disc-managed table.
   *   3. Construct + start a `DataWatchRegistry` against the pool.
   *
   * Failures are non-fatal. If bootstrap throws (e.g. permissions
   * issue, extension blocking), we log and skip the live-watch
   * registry — the endpoint just won't be mounted on HttpServer.
   */
  private async initializeDataWatch(): Promise<void> {
    const handler = this.protocolHandler as unknown as {
      pool?: import("../lib/connection-pool.ts").ConnectionPool;
    };
    if (!handler.pool) {
      logger.debug("data-watch: skipped — protocol handler has no connection pool");
      return;
    }
    try {
      const { bootstrapDataWatch } = await import(
        "./admin/data-watch-ddl.ts"
      );
      const { DataWatchRegistry } = await import(
        "./admin/data-watch-registry.ts"
      );
      const result = await bootstrapDataWatch({ pool: handler.pool });
      this.dataWatchRegistry = new DataWatchRegistry({ pool: handler.pool });
      await this.dataWatchRegistry.start();
      logger.debug(`data-watch: ready (${result.wiredTables.length} table${result.wiredTables.length === 1 ? "" : "s"} wired)`);
    } catch (err) {
      this.dataWatchRegistry = undefined;
      logger.debug(`data-watch: bootstrap failed; live data subscriptions disabled — ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /*** Reloads the schema when a migration is recorded, by `disc migrate` or another server. Without
       a database to follow, the server keeps the schema it has. ***/
  private async followSchema(): Promise<void> {
    try {
      const tracker = await this.schemaDriftProvider.ensureTracker();

      if (!tracker)
        return;

      this.schemaFollower = new SchemaFollower(tracker, async modules => {
        this.updateSchema(new SchemaManager({}).modulesToSchema(modules));
        logger.info("Schema reloaded after a migration");

        /*** Files that say what was migrated are the text the live diff starts from ***/
        const files = await readOnDiskSdl(this.schemaWatchSource!);

        if (!files.ok)
          return;

        const manager = new SchemaManager({});

        if (manager.loadBaseline(files.sdl).ok && new SchemaDiffer().diff(modules, manager.getModules()!).length === 0)
          this.appliedSdl = files.sdl;
      });
      await this.schemaFollower.start();
    } catch (error) {
      logger.warn(`Not following migrations; restart after each one: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async initializeAuth(): Promise<void> {
    if (!this.config.jwtSecret)
      return;

    logger.debug("Initializing authentication system");

    // Create a dedicated connection pool for auth. A pool (not one long-lived
    // client) so auth recovers when PostgreSQL restarts: dead connections are
    // detected on acquire and replaced.
    this.auth_db = new ConnectionPool({
      applicationName: "disc-auth",
      connectionString: this.config.databaseUrl,
      maxConnections: 5,
      minConnections: 1
    });

    // Wrap in PgPoolDatabaseAdapter for ? -> $N placeholder conversion
    const adapter = new PgPoolDatabaseAdapter(this.auth_db);
    await adapter.connect();

    // Initialize provider (creates tables + crypto key)
    this.authProvider = new AuthProvider(buildAuthConfig(this.config), adapter);
    await this.authProvider.initialize();

    // Create middleware and routes
    this.authMiddleware = new AuthMiddleware(this.authProvider);
    this.authRoutes = new AuthRoutes(this.authProvider, this.authMiddleware, {
      trustProxy: this.config.trustProxy
    });

    logger.debug("Authentication system initialized");
  }

  /**
   * Re-read environment variables and apply hot-reloadable config
   * changes in place. Triggered by SIGHUP, but also callable directly
   * (for tests, admin endpoints, etc.). (gh/geldata#4278)
   *
   * Safe-to-reload fields are applied immediately and take effect on
   * the next request:
   *   - requestTimeout (DISC_REQUEST_TIMEOUT)
   *   - enableCors (DISC_ENABLE_CORS)
   *   - corsOrigins (DISC_CORS_ORIGINS)
   *   - slowQueryThresholdMs (DISC_SLOW_QUERY_MS)
   *   - explainCacheTtlMs (DISC_EXPLAIN_CACHE_TTL)
   *   - log level / format (DISC_LOG_LEVEL, DISC_LOG_FORMAT)
   *   - TLS cert/key (re-read from on-disk files via reloadTls())
   *
   * Unsafe fields (host, port, databaseUrl, jwtSecret, enableAuth,
   * enableAccessPolicies, enableWebsockets, enableMetrics,
   * maxConnections, cacheMaxSize) trigger a warn and are otherwise
   * ignored — restart required.
   */
  async reloadConfig(): Promise<void> {
    logger.debug("SIGHUP received: reloading config from environment");

    const next = buildEnvOptions(
      this.postgresInstance,
      undefined,
      undefined
    );
    const cur = this.config;

    let applied = 0;
    let ignored = 0;

    const noteApplied = (
      field: string,
      oldVal: unknown,
      newVal: unknown
    ): void => {
      logger.debug(`config reload: ${field}: ${String(oldVal)} -> ${String(newVal)}`);
      applied++;
    };
    const noteIgnored = (
      field: string,
      oldVal: unknown,
      newVal: unknown
    ): void => {
      logger.warn(`config reload: ${field} changed (${String(oldVal)} -> ${String(newVal)}) but cannot be hot-reloaded — restart required`);
      ignored++;
    };

    // ── Safe-to-reload fields ───────────────────────────────────────
    if (
      next.requestTimeout !== undefined &&
      next.requestTimeout !== cur.requestTimeout
    ) {
      noteApplied("requestTimeout", cur.requestTimeout, next.requestTimeout);
      cur.requestTimeout = next.requestTimeout;
      this.httpServer?.updateRequestTimeout(next.requestTimeout);
    }

    if (next.enableCors !== undefined && next.enableCors !== cur.enableCors) {
      noteApplied("enableCors", cur.enableCors, next.enableCors);
      cur.enableCors = next.enableCors;
      this.httpServer?.updateCorsEnabled(next.enableCors);
    }

    if (!arraysEqual(next.corsOrigins, cur.corsOrigins)) {
      noteApplied(
        "corsOrigins",
        cur.corsOrigins?.join(",") ?? "(none)",
        next.corsOrigins?.join(",") ?? "(none)"
      );
      cur.corsOrigins = next.corsOrigins;
      this.httpServer?.updateCorsAllowedOrigins(next.corsOrigins);
    }

    if (
      next.slowQueryThresholdMs !== undefined &&
      next.slowQueryThresholdMs !== cur.slowQueryThresholdMs
    ) {
      noteApplied(
        "slowQueryThresholdMs",
        cur.slowQueryThresholdMs,
        next.slowQueryThresholdMs
      );
      cur.slowQueryThresholdMs = next.slowQueryThresholdMs;
      this.httpServer?.updateSlowQueryThreshold(next.slowQueryThresholdMs);
    }

    const curExplain = (cur as Types.ServerConfig & { explainCacheTtlMs?: number; })
      .explainCacheTtlMs;
    if (
      next.explainCacheTtlMs !== undefined &&
      next.explainCacheTtlMs !== curExplain
    ) {
      noteApplied("explainCacheTtlMs", curExplain, next.explainCacheTtlMs);
      const ttl = next.explainCacheTtlMs;
      (cur as Types.ServerConfig & { explainCacheTtlMs?: number; })
        .explainCacheTtlMs = ttl;
      this.httpServer?.updateExplainCacheTtl(ttl);
    }

    // Logging — reconfigure the global logger if either knob changed.
    const nextLogging = readLoggingEnv();

    if (nextLogging.level !== this.last_log_level || nextLogging.format !== this.last_log_format) {
      noteApplied(
        "logLevel/format",
        `${this.last_log_level}/${this.last_log_format}`,
        `${nextLogging.level}/${nextLogging.format}`
      );

      configureLogging({
        format: nextLogging.format,
        level: nextLogging.level
      });

      this.last_log_level = nextLogging.level;
      this.last_log_format = nextLogging.format;
    }

    // ── Unsafe-to-reload fields ─────────────────────────────────────
    if (next.host !== undefined && next.host !== cur.host)
      noteIgnored("host", cur.host, next.host);

    if (next.port !== undefined && next.port !== cur.port)
      noteIgnored("port", cur.port, next.port);

    if (next.databaseUrl !== undefined && next.databaseUrl !== cur.databaseUrl)
      noteIgnored("databaseUrl", "(redacted)", "(redacted)");

    if (next.jwtSecret !== undefined && next.jwtSecret !== cur.jwtSecret)
      noteIgnored("jwtSecret", "(redacted)", "(redacted)");

    // An unset env var reads as `undefined` and is skipped, so a reload can
    // neither rotate nor drop the credential a running server was started with.
    if (next.serviceToken !== undefined && next.serviceToken !== cur.serviceToken)
      noteIgnored("serviceToken", "(redacted)", "(redacted)");

    if (next.enableAuth !== undefined && next.enableAuth !== cur.enableAuth)
      noteIgnored("enableAuth", cur.enableAuth, next.enableAuth);

    if (next.enableAccessPolicies !== undefined && next.enableAccessPolicies !== cur.enableAccessPolicies) {
      noteIgnored(
        "enableAccessPolicies",
        cur.enableAccessPolicies,
        next.enableAccessPolicies
      );
    }

    if (next.denyByDefault !== undefined && next.denyByDefault !== (cur.denyByDefault ?? false))
      noteIgnored("denyByDefault", cur.denyByDefault, next.denyByDefault);

    if (next.enableWebsockets !== undefined && next.enableWebsockets !== cur.enableWebsockets) {
      noteIgnored(
        "enableWebsockets",
        cur.enableWebsockets,
        next.enableWebsockets
      );
    }

    if (next.enableMetrics !== undefined && next.enableMetrics !== cur.enableMetrics)
      noteIgnored("enableMetrics", cur.enableMetrics, next.enableMetrics);

    if (next.maxConnections !== undefined && next.maxConnections !== cur.maxConnections)
      noteIgnored("maxConnections", cur.maxConnections, next.maxConnections);

    // cacheMaxSize: the LRU caches live on the protocol handler and were
    // sized at construction time. Resizing in place would require pruning
    // entries to fit a smaller cap and re-keying the eviction list — not
    // trivial. TODO: expose a `resize(n)` on the cache and wire here.
    if (
      next.cacheMaxSize !== undefined && next.cacheMaxSize !== cur.cacheMaxSize
    ) {
      noteIgnored("cacheMaxSize", cur.cacheMaxSize, next.cacheMaxSize);
    }

    // ── TLS cert/key on-disk reload ────────────────────────────────
    // Even when no config field changed, the cert files themselves may
    // have been rotated. reloadTls() re-reads from disk and swaps the
    // listener. Skip silently if TLS isn't configured or the HTTP
    // server isn't running yet.
    if (cur.tls && this.httpServer) {
      try {
        await this.httpServer.reloadTls();
        logger.debug("config reload: TLS listener reloaded from on-disk cert/key");
      } catch (err) {
        logger.debug(`config reload: TLS reload failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    logger.debug(`SIGHUP reload complete: ${applied} applied, ${ignored} ignored (unsafe)`);
  }

  get_config(): Types.ServerConfig {
    return { ...this.config };
  }

  getHttpServer(): HttpServer | undefined {
    return this.httpServer;
  }

  get_postgres_instance(): PostgresInstance | undefined {
    return this.postgresInstance;
  }

  update_config(updates: Partial<Types.ServerConfig>): void {
    this.config = { ...this.config, ...updates };
  }

  updateSchema(schema: Schema): void {
    // A reloaded schema is built from the SDL alone. Extension functions and
    // types are merged in again, as at startup, or a call to one becomes an
    // "function … does not exist" after a schema-watch reload.
    const merged = mergeSchemaAdditions(schema, this.extensionRegistry.getAllFunctions(), this.extensionRegistry.getAllTypes());
    this.protocolHandler.updateSchema?.(merged);
    this.binaryServer?.updateSchema(merged);
    // A live schema change invalidates the cached drift epoch/modules and
    // memoized classifications so `/query` drift headers reflect the new
    // schema on the next request (Stage 2).
    this.schemaDriftProvider.invalidate();
  }

  getProtocolHandler(): Types.ProtocolHandler {
    return this.protocolHandler;
  }

  getExtensionRegistry(): ExtensionRegistry {
    return this.extensionRegistry;
  }

  getDatabaseRegistry(): DatabaseRegistry | undefined {
    return this.databaseRegistry;
  }

  getBinaryServer(): BinaryProtocolServer | undefined {
    return this.binaryServer;
  }
}

/**
 * Validate the service credential before boot. Mirrors the JWT secret rule
 * (`auth/provider-helpers.ts` `importHmacKey`): at least 32 bytes, or the
 * server refuses to start. Also warns when a token is configured while
 * access policies are off, since the bypass it grants then means nothing —
 * nothing is enforced for anyone. The token's value never reaches a log
 * line or an error message; only its byte length does.
 */
export function checkServiceToken(
  config: Pick<Types.ServerConfig, "enableAccessPolicies" | "serviceToken">
): void {
  if (!config.serviceToken)
    return;

  const byteLength = new TextEncoder().encode(config.serviceToken).length;

  if (byteLength < 32) {
    throw new Error(
      `DISC_SERVICE_TOKEN (--service-token) must be at least 32 bytes; got ${byteLength}. ` +
        "Generate one with e.g. `openssl rand -base64 48`."
    );
  }

  if (config.enableAccessPolicies !== true) {
    logger.warn(
      "A service token is configured but access policies are off (DISC_ENABLE_ACCESS_POLICIES), " +
        "so the bypass it grants is meaningless: nothing is enforced for anyone"
    );
  }
}

/*** Without access policies, `denyByDefault` would deny nothing: refuse to start rather than look protected. ***/
export function checkDenyByDefault(config: Pick<Types.ServerConfig, "denyByDefault" | "enableAccessPolicies">): void {
  if (config.denyByDefault && config.enableAccessPolicies !== true) {
    throw new Error(
      "Deny by default (DISC_DENY_BY_DEFAULT, --deny-by-default) needs access policies: " +
        "set DISC_ENABLE_ACCESS_POLICIES=true or pass --enable-access-policies"
    );
  }
}

/**
 * Map the server config onto the `AuthProvider` config. Exported so the
 * hand-off (including the email settings from `readAuthEmailEnv`) is
 * testable without a database.
 */
export function buildAuthConfig(config: Pick<Types.ServerConfig, "authConfig" | "jwtSecret">): AuthConfig {
  return {
    jwtSecret: config.jwtSecret,
    jwtIssuer: config.authConfig?.jwtIssuer,
    jwtAudience: config.authConfig?.jwtAudience,
    tokenExpiry: config.authConfig?.tokenExpiry,
    bcryptRounds: config.authConfig?.bcryptRounds,
    sessionTimeout: config.authConfig?.sessionTimeout,
    allowRegistration: config.authConfig?.allowRegistration,
    requireEmailVerification: config.authConfig?.requireEmailVerification,
    passwordMinLength: config.authConfig?.passwordMinLength,
    smtp: config.authConfig?.smtp,
    emailBaseUrl: config.authConfig?.emailBaseUrl,
    branding: config.authConfig?.branding
  };
}

/**
 * Order-sensitive equality for two optional string arrays. `undefined`
 * and `[]` are treated as equal — both mean "no allowlist set".
 */
function arraysEqual(a?: string[], b?: string[]): boolean {
  const la = a?.length ?? 0;
  const lb = b?.length ?? 0;
  if (la !== lb) {
    return false;
  }
  if (la === 0) {
    return true;
  }
  for (let i = 0; i < la; i++) {
    if (a![i] !== b![i]) {
      return false;
    }
  }
  return true;
}

export function createDefaultConfig(): Types.ServerConfig {
  return {
    host: "localhost",
    port: 5656,
    databaseUrl: Ende.env.get("DATABASE_URL") ||
      "postgresql://localhost:5432/disc",
    maxConnections: DEFAULT_MAX_CONNECTIONS,
    requestTimeout: 30000,
    enableCors: true,
    enableWebsockets: true
  };
}

/**
 * Build a `DiscServerOptions` snapshot from environment variables.
 *
 * Factored out of `createServerFromEnv` so SIGHUP-triggered reloads can
 * re-derive the same shape without re-running the side effects (logging
 * config, server construction). Pure function — does not mutate global
 * state. (gh/geldata#4278)
 */
export function buildEnvOptions(
  postgresInstance?: PostgresInstance,
  schema?: Schema,
  extensions?: Extension[]
): DiscServerOptions {
  const enableAuth = Ende.env.get("DISC_ENABLE_AUTH");
  const enableAccessPolicies = Ende.env.get("DISC_ENABLE_ACCESS_POLICIES");
  const config: DiscServerOptions = {
    host: Ende.env.get("DISC_HOST") || "localhost",
    port: parseInt(Ende.env.get("DISC_PORT") || "5656"),
    databaseUrl: Ende.env.get("DATABASE_URL") || undefined,
    maxConnections: parseInt(Ende.env.get("DISC_MAX_CONNECTIONS") || String(DEFAULT_MAX_CONNECTIONS)),
    requestTimeout: parseInt(Ende.env.get("DISC_REQUEST_TIMEOUT") || "30000"),
    enableCors: Ende.env.get("DISC_ENABLE_CORS") !== "false",
    enableWebsockets: Ende.env.get("DISC_ENABLE_WEBSOCKETS") !== "false",
    jwtSecret: Ende.env.get("DISC_JWT_SECRET"),
    serviceToken: Ende.env.get("DISC_SERVICE_TOKEN"),
    enableAuth: enableAuth !== undefined ? enableAuth !== "false" : undefined,
    enableAccessPolicies: enableAccessPolicies !== undefined ?
      enableAccessPolicies !== "false" :
      undefined,
    denyByDefault: (Ende.env.get("DISC_DENY_BY_DEFAULT") ?? "false") !== "false",
    cacheMaxSize: parseInt(Ende.env.get("DISC_CACHE_MAX_SIZE") || "1000"),
    explainCacheTtlMs: parseInt(
      Ende.env.get("DISC_EXPLAIN_CACHE_TTL") || "300000"
    ),
    slowQueryThresholdMs: parseInt(
      Ende.env.get("DISC_SLOW_QUERY_MS") || "1000"
    ),
    enableMetrics: Ende.env.get("DISC_ENABLE_METRICS") === "true",
    rateLimitRpm: parseInt(Ende.env.get("DISC_RATE_LIMIT_RPM") || "0") ||
      undefined,
    rateLimitBurst: parseInt(Ende.env.get("DISC_RATE_LIMIT_BURST") || "0") ||
      undefined,
    postgresInstance,
    // Default to the full EdgeQL compiler. The "simple" path is a hand-rolled
    // stub that omits FROM/LIMIT/ORDER and bypasses the real compiler — kept
    // around for tests that assert against simulated SQL strings, but not
    // suitable for serving real queries. Set DISC_PROTOCOL=simple to opt in.
    protocol: Ende.env.get("DISC_PROTOCOL") === "simple" ? "simple" : "full",
    schema,
    extensions
  };

  // Parse CORS origins if provided
  const corsOriginsEnv = Ende.env.get("DISC_CORS_ORIGINS");
  if (corsOriginsEnv) {
    config.corsOrigins = corsOriginsEnv.split(",").map(origin => origin.trim());
  }

  // Shutdown drain timeout. Documented in the published guides
  // (disc.md: production-deployment, server); without this branch the env var was inert and
  // the only way to set the drain window was the programmatic surface
  // (`DiscServerOptions.shutdownDrainTimeout`). Closes Bundle G follow-up
  // (gh/geldata#5234, #7563).
  const drainTimeoutRaw = Ende.env.get("DISC_SHUTDOWN_DRAIN_TIMEOUT");
  if (drainTimeoutRaw !== undefined) {
    const parsed = parseInt(drainTimeoutRaw, 10);
    if (Number.isFinite(parsed) && parsed >= 0) {
      config.shutdownDrainTimeout = parsed;
    }
  }

  // Boolean knobs previously gated on disc.toml's `[server]` section.
  // Adding env-var equivalents completes the matrix documented in
  // disc.md: server#disc-toml-keys-vs-env-vars-vs-cli-flags.
  // (gh/geldata#5234, #7563).
  const requireAuth = parseBoolEnv("DISC_REQUIRE_AUTH");
  if (requireAuth !== undefined) {
    config.requireAuth = requireAuth;
  }

  const readOnly = parseBoolEnv("DISC_READ_ONLY");
  if (readOnly !== undefined) {
    config.readOnly = readOnly;
  }

  // `POST /query` body cap. disc.toml's `max_request_body_bytes` is applied
  // over this by the serve command, so the file still wins; the default (4 MiB)
  // lives where the limit is enforced (`handle_query`).
  const maxRequestBodyBytesRaw = Ende.env.get("DISC_MAX_REQUEST_BODY_BYTES");
  if (maxRequestBodyBytesRaw !== undefined) {
    const parsed = parseInt(maxRequestBodyBytesRaw, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      config.maxRequestBodyBytes = parsed;
    }
  }

  const trustProxy = parseBoolEnv("DISC_TRUST_PROXY");
  if (trustProxy !== undefined) {
    config.trustProxy = trustProxy;
  }

  // Schema-derived REST surface (Bundle J). Defaults to true; opt-out
  // via env or `disc.toml` `enable_rest = false` in the server section.
  const enableRest = parseBoolEnv("DISC_ENABLE_REST");
  if (enableRest !== undefined) {
    config.enableRest = enableRest;
  }

  // Live data subscriptions (Bundle L). Defaults to true; opt-out via
  // `DISC_ENABLE_DATA_WATCH=false` or `disc.toml` `enable_data_watch
  // = false`.
  const enableDataWatch = parseBoolEnv("DISC_ENABLE_DATA_WATCH");
  if (enableDataWatch !== undefined) {
    config.enableDataWatch = enableDataWatch;
  }

  // Parse TLS config if provided.
  // `DISC_TLS_CERT` / `DISC_TLS_KEY` accept on-disk paths.
  // `DISC_TLS_CERT_ENV` / `DISC_TLS_KEY_ENV` name *another* env var holding
  // the PEM-encoded contents — useful for platforms (Kubernetes secrets
  // mounted as env, Fly.io, Render, …) where dropping a file on disk is
  // awkward but injecting a string is easy. (gh/geldata#4547)
  const tlsCert = resolveTlsMaterial("DISC_TLS_CERT", "DISC_TLS_CERT_ENV");
  const tlsKey = resolveTlsMaterial("DISC_TLS_KEY", "DISC_TLS_KEY_ENV");
  if (tlsCert && tlsKey) {
    config.tls = {
      certFile: tlsCert,
      keyFile: tlsKey,
      redirect: Ende.env.get("DISC_TLS_REDIRECT") === "true",
      redirectPort: parseInt(Ende.env.get("DISC_TLS_REDIRECT_PORT") || "80")
    };
  }

  // Binary protocol TLS — required for upstream Gel client compatibility.
  const binaryTlsCert = resolveTlsMaterial(
    "DISC_BINARY_TLS_CERT",
    "DISC_BINARY_TLS_CERT_ENV"
  );
  const binaryTlsKey = resolveTlsMaterial(
    "DISC_BINARY_TLS_KEY",
    "DISC_BINARY_TLS_KEY_ENV"
  );
  if (binaryTlsCert && binaryTlsKey) {
    config.binaryTls = { certFile: binaryTlsCert, keyFile: binaryTlsKey };
  }

  // Binary protocol — port + SCRAM password.
  const binaryPortRaw = Ende.env.get("DISC_BINARY_PORT");
  if (binaryPortRaw !== undefined) {
    const parsed = parseInt(binaryPortRaw, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      config.binaryPort = parsed;
    }
  }
  const binaryPassword = Ende.env.get("DISC_BINARY_PASSWORD");
  if (binaryPassword !== undefined) {
    config.binaryPassword = binaryPassword;
  }

  /*** Auth email (SMTP transport, link base URL, app name). Throws on a half-configured
       transport; with nothing set, `authConfig` stays undefined exactly as before. ***/
  const authEmail = readAuthEmailEnv();
  if (Object.keys(authEmail).length > 0) {
    config.authConfig = authEmail;
  }

  return config;
}

/**
 * Parse a `DISC_*` boolean env var. Accepts `1`/`true`/`yes`
 * (case-insensitive) as true and `0`/`false`/`no` as false. Anything
 * else returns `undefined` so the underlying disc.toml or default
 * value wins.
 */
function parseBoolEnv(key: string): boolean | undefined {
  const raw = Ende.env.get(key);
  if (raw === undefined || raw === "") {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes") {
    return true;
  }
  if (normalized === "0" || normalized === "false" || normalized === "no") {
    return false;
  }
  return undefined;
}

/*** What `readAuthEmailEnv` reads into `authConfig`. ***/
type AuthEmailEnv = Pick<Types.AuthServerConfig, "branding" | "emailBaseUrl" | "requireEmailVerification" | "smtp">;

/**
 * Read the auth email settings `disc serve` hands to the `AuthProvider`:
 *
 *   - `DISC_SMTP_HOST` / `DISC_SMTP_PORT` / `DISC_SMTP_SECURE` — transport
 *   - `DISC_SMTP_USER` / `DISC_SMTP_PASSWORD` — AUTH credentials (both or neither)
 *   - `DISC_SMTP_FROM` — default From address (required with a host)
 *   - `DISC_EMAIL_BASE_URL` — base for reset/verification/magic links
 *   - `DISC_AUTH_APP_NAME` — `branding.appName` in subjects and bodies
 *   - `DISC_REQUIRE_EMAIL_VERIFICATION` — `requireEmailVerification` (needs a base URL)
 *
 * Empty values count as unset (the `disc deploy` env template ships them
 * blank). Throws a descriptive error on a half-configured transport, a
 * base URL that isn't absolute http(s), or verification required without
 * a base URL, so `serve` refuses to boot instead of silently never sending
 * mail. Error messages never include the password.
 */
export function readAuthEmailEnv(): AuthEmailEnv {
  const read = (key: string): string | undefined => {
    const value = Ende.env.get(key)?.trim();
    return value ? value : undefined;
  };

  const host = read("DISC_SMTP_HOST");
  const portRaw = read("DISC_SMTP_PORT");
  const secureRaw = read("DISC_SMTP_SECURE");
  const user = read("DISC_SMTP_USER");
  /*** Not trimmed: whitespace can be part of a password. ***/
  const pass = Ende.env.get("DISC_SMTP_PASSWORD") || undefined;
  const from = read("DISC_SMTP_FROM");
  const emailBaseUrl = read("DISC_EMAIL_BASE_URL");
  const appName = read("DISC_AUTH_APP_NAME");

  const result: AuthEmailEnv = {};

  if (emailBaseUrl !== undefined) {
    let protocol = "";
    try {
      protocol = new URL(emailBaseUrl).protocol;
    } catch {
      /*** not an absolute URL — reported below ***/
    }
    if (protocol !== "http:" && protocol !== "https:") {
      throw new Error(
        `DISC_EMAIL_BASE_URL must be an absolute http:// or https:// URL (e.g. https://app.example.com); got ${JSON.stringify(emailBaseUrl)}.`
      );
    }
    result.emailBaseUrl = emailBaseUrl;
  }

  if (appName !== undefined) {
    result.branding = { appName };
  }

  if (read("DISC_REQUIRE_EMAIL_VERIFICATION") !== undefined) {
    const requireVerification = parseBoolEnv("DISC_REQUIRE_EMAIL_VERIFICATION");

    if (requireVerification === undefined) {
      throw new Error(
        `DISC_REQUIRE_EMAIL_VERIFICATION must be true/false (or 1/0, yes/no); got ${JSON.stringify(Ende.env.get("DISC_REQUIRE_EMAIL_VERIFICATION"))}.`
      );
    }

    if (requireVerification) {
      if (emailBaseUrl === undefined) {
        throw new Error(
          "DISC_EMAIL_BASE_URL is required when DISC_REQUIRE_EMAIL_VERIFICATION is on: verification emails " +
            "link to <base>/auth/verify?token=…, and without it nobody could ever verify (e.g. https://app.example.com)."
        );
      }

      result.requireEmailVerification = true;
    }
  }

  const smtpKeysSet = [
    ["DISC_SMTP_PORT", portRaw],
    ["DISC_SMTP_SECURE", secureRaw],
    ["DISC_SMTP_USER", user],
    ["DISC_SMTP_PASSWORD", pass],
    ["DISC_SMTP_FROM", from]
  ]
    .filter(([, value]) => value !== undefined)
    .map(([key]) => key);

  if (host === undefined) {
    if (smtpKeysSet.length > 0) {
      throw new Error(
        `DISC_SMTP_HOST is required when other SMTP settings are set (found ${smtpKeysSet.join(", ")}). ` +
          "Set DISC_SMTP_HOST or unset the DISC_SMTP_* variables."
      );
    }
    return result;
  }

  if (from === undefined) {
    throw new Error(
      "DISC_SMTP_FROM is required when DISC_SMTP_HOST is set (the default From address, e.g. \"App <no-reply@example.com>\")."
    );
  }

  if (emailBaseUrl === undefined) {
    throw new Error(
      "DISC_EMAIL_BASE_URL is required when DISC_SMTP_HOST is set: password-reset, verification and " +
        "magic-link emails build their links from it (e.g. https://app.example.com)."
    );
  }

  if ((user === undefined) !== (pass === undefined)) {
    throw new Error(
      user === undefined ?
        "DISC_SMTP_USER is required when DISC_SMTP_PASSWORD is set." :
        "DISC_SMTP_PASSWORD is required when DISC_SMTP_USER is set."
    );
  }

  const smtp: SmtpConfig = { from, host };

  if (portRaw !== undefined) {
    const port = /^\d+$/.test(portRaw) ? parseInt(portRaw, 10) : NaN;
    if (!(port >= 1 && port <= 65535)) {
      throw new Error(`DISC_SMTP_PORT must be an integer between 1 and 65535; got ${JSON.stringify(portRaw)}.`);
    }
    smtp.port = port;
  }

  if (secureRaw !== undefined) {
    const secure = parseBoolEnv("DISC_SMTP_SECURE");
    if (secure === undefined) {
      throw new Error(
        `DISC_SMTP_SECURE must be true/false (or 1/0, yes/no); got ${JSON.stringify(secureRaw)}. ` +
          "true = implicit TLS on connect (port 465); false = STARTTLS when offered (port 587)."
      );
    }
    smtp.secure = secure;
  }

  if (user !== undefined && pass !== undefined) {
    smtp.auth = { pass, user };
  }

  result.smtp = smtp;
  return result;
}

/**
 * Resolve TLS material from one of two env-var forms:
 *   1. `<pathKey>` — env var pointing at an on-disk file path
 *   2. `<envKey>` — env var naming *another* env var that holds the
 *      PEM contents. The intermediate name lets operators rotate the
 *      secret-bearing variable without rebuilding the manifest.
 *
 * Returns the on-disk path when (1) is set; otherwise materializes the
 * PEM contents at (2) into a temp file and returns its path. Returns
 * `undefined` when neither is set.
 *
 * Temp files inherit OS permissions (mode 0600 on POSIX). They are tracked
 * in `tlsTempFiles` and reaped by `cleanupTlsTempFiles()` on server stop, so
 * repeated starts/reloads don't accumulate PEMs in the temp dir. (The data
 * was already in `process.env` and visible to anyone who can read
 * /proc/<pid>/environ. (gh/geldata#4547))
 */
function resolveTlsMaterial(
  pathKey: string,
  envKey: string
): string | undefined {
  const direct = Ende.env.get(pathKey);
  if (direct) {
    return direct;
  }
  const indirectName = Ende.env.get(envKey);
  if (!indirectName) {
    return undefined;
  }
  const pem = Ende.env.get(indirectName);
  if (!pem) {
    return undefined;
  }
  const tempFile = Ende.makeTempFileSync({
    prefix: "disc-tls-",
    suffix: ".pem"
  });
  Ende.writeTextFileSync(tempFile, pem);
  // Best-effort lock down the perms; failure is logged elsewhere.
  try {
    if (Ende.build.os !== "windows") {
      Ende.chmodSync(tempFile, 0o600);
    }
  } catch {
    // ignore
  }
  // Track temp-materialized PEMs so the server can reap them on shutdown.
  // Operator-provided paths (the `direct` branch above) are never tracked.
  tlsTempFiles.add(tempFile);
  return tempFile;
}

/** Paths to temp PEM files materialized from env vars, reaped on stop(). */
const tlsTempFiles = new Set<string>();

/** Remove any temp PEM files materialized by resolveTlsMaterial(). */
function cleanupTlsTempFiles(): void {
  for (const path of tlsTempFiles) {
    try {
      Ende.removeSync(path);
    } catch {
      // Best-effort: already gone, or never created. Ignore.
    }
  }
  tlsTempFiles.clear();
}

/**
 * Read logging-related env vars. Returned separately because logging is
 * configured globally at process scope, not per-server.
 */
function readLoggingEnv(): {
  format: "json" | "text";
  level: "DEBUG" | "INFO" | "WARN" | "ERROR";
} {
  const level = (Ende.env.get("DISC_LOG_LEVEL") || "INFO").toUpperCase() as
    | "DEBUG"
    | "INFO"
    | "WARN"
    | "ERROR";
  const format = (Ende.env.get("DISC_LOG_FORMAT") || "text") as "json" | "text";
  return { format, level };
}

/**
 * Create a DiscServer from environment variables.
 * Optionally accepts a PostgresInstance for bundled PG mode,
 * a parsed Schema, and a list of extensions to register.
 */
export function createServerFromEnv(
  postgresInstance?: PostgresInstance,
  schema?: Schema,
  extensions?: Extension[]
): DiscServer {
  // Configure structured logging from env vars
  const { format, level } = readLoggingEnv();
  configureLogging({ format, level });

  const config = buildEnvOptions(postgresInstance, schema, extensions);
  return new DiscServer(config);
}

// Export all types and classes for external use
export { BinaryProtocolServer } from "../protocol/binary-server.ts";
export {
  ConnectionManager,
  SessionManager,
  TransactionManager
} from "./connection.ts";
export { DatabaseRegistry } from "./database-registry.ts";
export { EdgeQLProtocolHandler } from "./edgeql-protocol.ts";
export { HttpServer } from "./http.ts";
export {
  EdgeQLProtocolHandler as MockEdgeQLProtocolHandler,
  GraphQLProtocolHandler
} from "./protocol.ts";
export { SimpleEdgeQLProtocolHandler } from "./simple-edgeql-protocol.ts";
export * from "./types.ts";

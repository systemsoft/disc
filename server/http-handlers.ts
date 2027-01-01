/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * HTTP server route-handler layer — the endpoint implementations
 * (`/`, `/query`, health, stats, metrics, WebSocket, extensions,
 * files, admin, REST, schema, migrations) dispatched by
 * `HttpServer.handleRequest()` in `server/http.ts`. State, lifecycle,
 * and low-level helpers live on `HttpServerBase`
 * (`server/http-base.ts`).
 */

/*** IMPORT ------------------------------------------- ***/

import { default as dedent } from "@netopwibby/dedent";

/*** UTILITY ------------------------------------------ ***/

import {
  DEFAULT_CORS_HEADERS,
  DEFAULT_CORS_MAX_AGE,
  DEFAULT_CORS_METHODS,
  HttpServerBase
} from "./http-base.ts";

import { CANCEL_GRACE_MS } from "../lib/connection-pool.ts";
import { DISC_VERSION } from "../lib/version.ts";
import { dispatchRest } from "./rest/router.ts";
import { getLogger } from "../lib/logger.ts";
import { sha256Equal, sha256Hex } from "../lib/crypto.ts";
import { parseExactJson } from "../lib/exact-json.ts";
import { postgresErrorFields, TransactionAbortedError } from "../lib/errors.ts";
import { handleGetMigrations } from "./migrations-endpoint.ts";

import {
  handleGetSchema,
  handleGetSchemaType,
  handleGetSchemaTypes
} from "./schema-endpoint.ts";

import { handleSchemaApply } from "./admin/schema-apply.ts";
import { handleSchemaWatch } from "./admin/schema-watch.ts";
import { renderMetrics } from "./metrics.ts";
import { renderOpenApiSpec } from "./rest/openapi.ts";

import type { MetricsSource } from "./metrics.ts";
import * as Types from "./types.ts";

const log = getLogger("http");

/**
 * Error codes a query can fail with before anything reaches PostgreSQL.
 * Inside a transaction, any other failure means a statement was sent and
 * failed (or its outcome is unknown), which aborts the transaction. An
 * unrecognized code counts as a failed statement — fail closed.
 */
const PRE_EXECUTION_ERROR_CODES: ReadonlySet<string> = new Set([
  "COMPILATION_ERROR",
  "CONFIGURATION_ERROR",
  "DISABLED_CAPABILITY",
  "PARSE_ERROR",
  "QUERY_TOO_LARGE",
  "READ_ONLY_MODE",
  "SYNTAX_ERROR",
  "VALIDATION_ERROR",
  "WARNING"
]);

/** Isolation levels `POST /transaction/begin` accepts, mirroring `Types.Transaction`. */
const ISOLATION_LEVELS: ReadonlyArray<Types.Transaction["isolationLevel"]> = [
  "read_committed",
  "repeatable_read",
  "serializable"
];

/**
 * Who a request is from, as far as `/query` and `/transaction/*` care.
 * Resolved once per request by `resolveCaller` (through `gateAuth`) so a
 * JWT is verified at most once.
 */
export interface ResolvedCaller {
  /** The request presented the configured service token. `auth` is then `null`. */
  service: boolean;
  /** The verified user, or `null` when anonymous or when no auth middleware is wired. */
  auth: import("../auth/middleware.ts").AuthContext | null;
}

/** Constant identity of the service credential; also the owner id of its transactions. */
export const SERVICE_USER_ID = "service";

/*** EXPORT ------------------------------------------- ***/

export abstract class HttpRouteHandlers extends HttpServerBase {
  /**
   * Resolve the caller of a request. The service credential is checked
   * first, and only for the routes that honor it (`/query`, `/config`,
   * `/transaction/*`): a matching `Authorization: Bearer <token>` is the
   * service and no JWT is looked at. Anything else — a mismatch, another
   * scheme, a cookie, another route — goes through the auth middleware
   * exactly as if no service token were configured, so a user's JWT keeps
   * working as a bearer token.
   */
  protected async resolveCaller(
    request: Request,
    pathname: string
  ): Promise<ResolvedCaller> {
    if (
      (pathname === "/query" || pathname === "/config" || pathname.startsWith("/transaction/")) &&
      await this.presentsServiceToken(request)
    ) {
      return { auth: null, service: true };
    }

    const auth = this.authMiddleware ?
      await this.authMiddleware.authenticate(request) :
      null;
    return { auth, service: false };
  }

  /**
   * Whether the request's `Authorization: Bearer` value is the configured
   * service token. Inert when no token is configured: an empty or missing
   * configuration never matches anything, not even an empty bearer. The
   * two values are compared as SHA-256 digests in constant time, so the
   * comparison runs over 32 bytes whatever either input's length.
   */
  protected async presentsServiceToken(request: Request): Promise<boolean> {
    const configured = this.config.serviceToken;
    if (!configured) {
      return false;
    }

    const header = request.headers.get("Authorization");
    if (!header?.startsWith("Bearer ")) {
      return false;
    }

    return await sha256Equal(configured, header.slice(7));
  }

  /**
   * Whether the caller administers the server: the service credential, or a
   * verified user with the `admin` role or the `superuser` role that
   * `disc admin create-superuser` grants.
   */
  protected isAdminCaller(caller: ResolvedCaller): boolean {
    const roles = caller.auth?.roles ?? [];
    return caller.service || roles.includes("admin") || roles.includes("superuser");
  }

  /** User id a caller's transactions are pinned to; the service uses a constant. */
  protected caller_user_id(caller: ResolvedCaller): string | undefined {
    return caller.service ? SERVICE_USER_ID : caller.auth?.userId;
  }

  protected handle_root(request?: Request): Response {
    const endpoints: Record<string, any> = {
      query: "/query",
      health: "/health",
      healthLive: "/health/live",
      healthReady: "/health/ready",
      stats: "/stats",
      websocket: this.config.enableWebsockets ? "ws://upgrade" : null
    };

    if (this.config.enableMetrics) {
      endpoints.metrics = "/metrics";
    }

    if (this.authRoutes) {
      endpoints.auth = {
        register: "/auth/register",
        login: "/auth/login",
        logout: "/auth/logout",
        refresh: "/auth/refresh",
        profile: "/auth/profile",
        password: "/auth/password",
        reset: "/auth/reset",
        reset_confirm: "/auth/reset/confirm",
        verify: "/auth/verify",
        verify_resend: "/auth/verify/resend",
        anonymous: "/auth/anonymous",
        upgrade: "/auth/upgrade",
        mfa_totp_enroll: "/auth/mfa/totp/enroll",
        mfa_totp_confirm: "/auth/mfa/totp/confirm",
        mfa_totp_disable: "/auth/mfa/totp/disable",
        mfa_totp_login: "/auth/mfa/totp/login",
        magic_link_request: "/auth/magic-link/request",
        magic_link_consume: "/auth/magic-link/consume",
        magic_code_request: "/auth/magic-code/request",
        magic_code_verify: "/auth/magic-code/verify",
        recovery_codes_generate: "/auth/mfa/recovery-codes/generate",
        recovery_codes_login: "/auth/mfa/recovery-codes/login",
        webauthn_register_begin: "/auth/webauthn/register/begin",
        webauthn_register_finish: "/auth/webauthn/register/finish",
        webauthn_login_begin: "/auth/webauthn/login/begin",
        webauthn_login_finish: "/auth/webauthn/login/finish",
        webauthn_credentials: "/auth/webauthn/credentials",
        webauthn_credentials_delete: "/auth/webauthn/credentials/delete",
        admin_users_delete: "/auth/admin/users/delete",
        admin_users_lookup: "/auth/admin/users/lookup"
      };
    }

    if (this.fileManager) {
      endpoints.files = {
        upload: "POST /files",
        list: "GET /files",
        get: "GET /files/:id",
        meta: "GET /files/:id/meta",
        delete: "DELETE /files/:id"
      };
    }

    if (this.schemaProvider) {
      endpoints.schema = {
        describe: "/schema",
        types: "/schema/types",
        type: "/schema/types/:name"
      };
    }

    endpoints.config = "/config";

    if (this.extensionRoutes.size > 0) {
      const extEndpoints: Record<string, string[]> = {};
      for (const [name, routes] of this.extensionRoutes) {
        extEndpoints[name] = routes.map(r => `${r.method} /ext/${name}${r.path}`);
      }
      endpoints.extensions = extEndpoints;
    }

    const title = this.config.name ?? "Disc Database";

    const info = {
      name: title,
      version: DISC_VERSION,
      protocol: "HTTP/JSON",
      endpoints
    };

    // Browsers send `Accept: text/html`; serve a titled landing page so the
    // tab shows the project name. API clients (json or wildcard) still get JSON.
    if (request?.headers.get("accept")?.includes("text/html")) {
      return new Response(renderRootHtml(title), {
        headers: this.get_default_headers("text/html; charset=utf-8", request)
      });
    }

    return new Response(JSON.stringify(info, null, 2), {
      headers: this.get_default_headers("application/json", request)
    });
  }

  protected async handle_query(
    request: Request,
    info: Ende.ServeHandlerInfo,
    requestId: string,
    caller: ResolvedCaller
  ): Promise<Response> {
    if (request.method !== "POST") {
      return this.create_error_response("Method Not Allowed", 405, request);
    }

    // P1-12: cap request body size BEFORE reading it into memory. Without
    // this a malicious client can stream multi-gigabyte payloads and OOM
    // the server.
    const MAX_QUERY_BODY_BYTES = this.config.maxRequestBodyBytes ??
      4 * 1024 * 1024; // 4 MiB default
    const contentLengthHeader = request.headers.get("content-length");
    if (contentLengthHeader !== null) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > MAX_QUERY_BODY_BYTES) {
        return this.create_error_response(
          `Request body exceeds maximum of ${MAX_QUERY_BODY_BYTES} bytes`,
          413,
          request
        );
      }
    }

    try {
      // Parse request body
      const body = await request.text();
      if (body.length > MAX_QUERY_BODY_BYTES) {
        return this.create_error_response(
          `Request body exceeds maximum of ${MAX_QUERY_BODY_BYTES} bytes`,
          413,
          request
        );
      }
      let queryRequest: Types.QueryRequest;

      try {
        // Exact: a bigint / decimal / int64 variable sent as a JSON number keeps every digit.
        queryRequest = parseExactJson(body) as Types.QueryRequest;
      } catch {
        return this.create_error_response("Invalid JSON", 400, request);
      }

      // Validate request
      const validationErrors = this.protocolHandler.validateRequest(
        queryRequest
      );
      if (validationErrors.length > 0) {
        return new Response(
          JSON.stringify({
            errors: validationErrors
          }),
          {
            status: 400,
            headers: this.get_default_headers("application/json")
          }
        );
      }

      // Resolve target database from request headers/params
      const queryUrl = new URL(request.url);
      const databaseName = this.resolveDatabaseName(request, queryUrl);

      // Validate the database exists in the registry (if registry is available)
      if (
        this.databaseRegistry &&
        !this.databaseRegistry.getDatabase(databaseName)
      ) {
        return this.create_error_response(
          `Unknown database: "${databaseName}"`,
          400
        );
      }

      // Create connection and session
      const remoteAddr = "hostname" in info.remoteAddr ?
        info.remoteAddr.hostname :
        "unknown";
      const connection = this.connection_manager.createConnection(
        "http",
        remoteAddr,
        undefined,
        request.headers.get("user-agent") || undefined
      );

      // Set the resolved database name on the session
      connection.session.database = databaseName;

      // Build the auth context. The service credential is a fixed
      // identity with no claims; a verified JWT (resolved once, in
      // `gateAuth`) fills in the user; otherwise the caller is anonymous.
      const authContext: Types.AuthContext = caller.service ?
        { userId: SERVICE_USER_ID, roles: [SERVICE_USER_ID], permissions: [] } :
        { roles: [], permissions: [] };
      const authResult = caller.auth;
      if (authResult) {
        authContext.userId = authResult.userId;
        // RBAC: roles come from the JWT claim populated by
        // `AuthProvider.generateJWT` at login. (gh/geldata#8177)
        if (authResult.roles && authResult.roles.length > 0) {
          authContext.roles = authResult.roles;
        }
        authContext.jwtClaims = {
          sub: authResult.sub,
          email: authResult.email,
          username: authResult.username,
          iss: authResult.iss,
          aud: authResult.aud,
          roles: authResult.roles
        };
      }

      // Per-request access-policy override (gh/geldata#6358). The
      // header opts out of policy injection for the upcoming query,
      // mirroring `apply_access_policies := false` in EdgeQL. Only
      // admins may exercise it — `admin`, or the `superuser` role that
      // `disc admin create-superuser` grants; for any other role the flag
      // is dropped so a regular user setting the header can't escalate.
      // The service credential always bypasses and needs no header.
      const bypassHeader = request
        .headers
        .get("X-Disc-Apply-Access-Policies");
      const bypassRequested = bypassHeader !== null &&
        /^(false|0|no)$/i.test(bypassHeader.trim());
      const callerIsAdmin = authContext.roles.includes("admin") ||
        authContext.roles.includes("superuser");
      const bypassAccessPolicies = caller.service ||
        (bypassRequested && callerIsAdmin);

      if (bypassAccessPolicies) {
        this.stats.bypassed_queries++;
      }
      if (caller.service) {
        // The query hash identifies what ran; the token itself is never logged.
        log.debug("Service credential query", {
          queryHash: (await sha256Hex(queryRequest.query)).slice(0, 16),
          requestId
        });
      }

      // Per-policy disable (gh/geldata#6432 slice 3). The header lists
      // qualified policy names (`<TypeName>.<policy_name>`) the caller
      // wants the evaluator to skip — surgical disable for testing,
      // versus the all-or-nothing `bypassAccessPolicies` above. Same
      // admin-gate so a non-admin can't disable a policy that protects
      // them.
      const disableHeader = request
        .headers
        .get("X-Disc-Disable-Policies");
      let disabledPolicies: Set<string> | undefined;
      if (disableHeader && callerIsAdmin) {
        const names = disableHeader
          .split(",")
          .map(s => s.trim())
          .filter(s => s.length > 0);
        if (names.length > 0) {
          disabledPolicies = new Set(names);
        }
      }

      // Explicit transaction (`DiscClient.transaction()`): the client sends
      // the id it got from `/transaction/begin`. Resolve it to the held
      // connection so this query runs inside that PostgreSQL session rather
      // than on an unrelated pooled one.
      const transactionId = request.headers.get("X-Transaction-ID");
      let transactionConnection;

      if (transactionId) {
        const access = this.authorize_transaction(
          transactionId,
          authContext.userId
        );

        if (!access.ok) {
          return this.create_error_response(
            access.message,
            access.status,
            request
          );
        }

        connection.session.transactionId = transactionId;
        transactionConnection = this
          .transaction_manager
          .get_transaction_connection(transactionId);
      }

      // Create query context
      const context: Types.QueryContext = {
        session: connection.session,
        auth: authContext,
        admin: this.isAdminCaller(caller),
        requestId,
        startedAt: new Date(),
        clientInfo: this.parse_client_info(request),
        bypassAccessPolicies,
        disabledPolicies,
        transactionConnection
      };

      // Execute query with optional HTTP-level timeout safety net. A handler that stops a query at
      // its deadline answers for it, once PostgreSQL has: the net then only catches one that doesn't.
      // A transaction's statement is not canceled: its transaction can no longer be committed.
      let response: Types.QueryResponse;
      const timeoutMs = this.config.requestTimeout;
      const handlerStops = this.protocolHandler.stopsAtDeadline && !transactionId;

      if (handlerStops && timeoutMs > 0) {
        context.timeout = { deadline: Date.now() + timeoutMs, ms: timeoutMs };
      }

      if (timeoutMs && timeoutMs > 0) {
        let timerId: ReturnType<typeof setTimeout> | undefined;

        const timeoutPromise = new Promise<Types.QueryResponse>(
          (_resolve, reject) => {
            timerId = setTimeout(() => {
              reject(new Error("__HTTP_TIMEOUT__"));
            }, handlerStops ? timeoutMs + CANCEL_GRACE_MS + 1000 : timeoutMs);
          }
        );

        try {
          response = await Promise.race([
            this.protocolHandler.handleRequest(queryRequest, context),
            timeoutPromise
          ]);
        } catch (error) {
          if (
            error instanceof Error &&
            error.message === "__HTTP_TIMEOUT__"
          ) {
            // The statement may still be running on the held connection;
            // its outcome is unknown, so the transaction cannot be committed.
            if (transactionId) {
              this.transaction_manager.markAborted(transactionId);
            }
            this.stats.failed_requests++;
            return new Response(
              JSON.stringify({
                errors: [{
                  message: `Request timed out after ${timeoutMs}ms`,
                  extensions: { code: "TIMEOUT", ...(transactionId ? {} : { outcomeUnknown: true }) }
                }]
              }),
              {
                status: 408,
                headers: this.get_default_headers("application/json")
              }
            );
          }
          throw error;
        } finally {
          if (timerId !== undefined) {
            clearTimeout(timerId);
          }
        }
      } else {
        response = await this.protocolHandler.handleRequest(
          queryRequest,
          context
        );
      }

      // Update session activity
      this.session_manager.updateActivity(connection.session.sessionId);

      // Determine HTTP status based on response content
      // Errors with code "WARNING" are not real errors (e.g. dry-run mode)
      const hasRealErrors = response.errors?.some(
        e => e.extensions?.code !== "WARNING"
      );

      // A statement that failed on PostgreSQL has aborted the transaction it
      // ran in (S11). One rejected before execution has not.
      if (
        transactionId &&
        response.errors?.some(e => !PRE_EXECUTION_ERROR_CODES.has(String(e.extensions?.code)))
      ) {
        this.transaction_manager.markAborted(transactionId);
      }

      if (hasRealErrors && !response.data) {
        this.stats.failed_requests++;
        const errorHeaders = this.get_default_headers("application/json");
        await this.apply_schema_drift_headers(request, errorHeaders);
        // An access policy violation, or a query the caller may not run
        // (a non-administrator's persistent CONFIGURE), is a refusal, not a
        // malformed request.
        const forbidden = response.errors?.some(e => e.extensions?.code === "ACCESS_POLICY_ERROR" || e.extensions?.code === "DISABLED_CAPABILITY");
        const timedOut = response.errors?.some(e => e.extensions?.code === "TIMEOUT");
        return new Response(JSON.stringify(response), {
          status: forbidden ? 403 : timedOut ? 408 : 400,
          headers: errorHeaders
        });
      }

      this.stats.successful_requests++;

      const successHeaders = this.get_default_headers("application/json");
      await this.apply_schema_drift_headers(request, successHeaders);
      return new Response(JSON.stringify(response), {
        headers: successHeaders
      });
    } catch (error) {
      log.error("Query execution failed", {
        requestId,
        error: error instanceof Error ? error.message : String(error)
      });

      // Whatever happened, the statement's outcome is unknown.
      const transactionId = request.headers.get("X-Transaction-ID");
      if (transactionId) {
        this.transaction_manager.markAborted(transactionId);
      }

      const errorResponse: Types.QueryResponse = {
        errors: [{
          message: "Internal server error",
          extensions: { code: "INTERNAL_ERROR" }
        }]
      };

      return new Response(JSON.stringify(errorResponse), {
        status: 500,
        headers: this.get_default_headers("application/json")
      });
    }
  }

  /**
   * Set schema-drift response headers on a `/query` response (Stage 2).
   *
   * Best-effort and non-blocking: when no drift provider is wired, or any
   * lookup throws, this returns without touching the response — drift
   * detection must never fail or block a query.
   *
   *  - `X-Disc-Schema-Version`  — always set when the current epoch is known.
   *  - `X-Disc-Schema-Mismatch` — set only when the client supplied an
   *    `X-Disc-Expected-Schema` header (nothing to compare otherwise).
   */
  protected async apply_schema_drift_headers(
    request: Request,
    headers: Headers
  ): Promise<void> {
    const provider = this.schemaDriftProvider;
    if (!provider) {
      return;
    }

    try {
      const currentEpoch = await provider.currentEpoch();
      if (currentEpoch !== null) {
        headers.set("X-Disc-Schema-Version", currentEpoch);
      }

      const expected = request.headers.get("X-Disc-Expected-Schema");
      if (expected !== null && expected.length > 0) {
        const mismatch = await provider.classify(expected);
        headers.set("X-Disc-Schema-Mismatch", mismatch);
      }
    } catch (error) {
      log.warn("schema-drift header computation failed; skipping", {
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }

  protected handle_health_live(request?: Request): Response {
    return new Response(
      JSON.stringify({ status: "alive" }),
      {
        status: 200,
        headers: this.get_default_headers("application/json", request)
      }
    );
  }

  protected async handle_health_ready(request?: Request): Promise<Response> {
    if (this.protocolHandler.checkHealth) {
      const health = await this.protocolHandler.checkHealth();
      const httpStatus = health.status === "unhealthy" ? 503 : 200;

      return new Response(
        JSON.stringify({ status: health.status }),
        {
          status: httpStatus,
          headers: this.get_default_headers("application/json", request)
        }
      );
    }

    // No checkHealth on handler — assume healthy
    return new Response(
      JSON.stringify({ status: "healthy" }),
      {
        status: 200,
        headers: this.get_default_headers("application/json", request)
      }
    );
  }

  protected async handle_health(request?: Request): Promise<Response> {
    // Gather extension health if available
    let extensionHealth:
      | Record<string, { healthy: boolean; details?: string; }>
      | undefined;
    if (this.extensionHealthGetter) {
      const extMap = await this.extensionHealthGetter();
      if (extMap.size > 0) {
        extensionHealth = Object.fromEntries(extMap);
      }
    }

    if (this.protocolHandler.checkHealth) {
      const health = await this.protocolHandler.checkHealth();
      const httpStatus = health.status === "unhealthy" ? 503 : 200;

      const body: Record<string, unknown> = {
        ...health,
        timestamp: new Date().toISOString(),
        uptimeMs: Date.now() - this.startTime.getTime()
      };

      if (extensionHealth !== undefined) {
        body.extensions = extensionHealth;
      }

      return new Response(JSON.stringify(body, null, 2), {
        status: httpStatus,
        headers: this.get_default_headers("application/json", request)
      });
    }

    // Fallback when handler does not support checkHealth
    const body: Record<string, unknown> = {
      status: "healthy",
      timestamp: new Date().toISOString(),
      uptimeMs: Date.now() - this.startTime.getTime(),
      connections: this.connection_manager.get_stats(),
      memory: this.get_memory_stats()
    };

    if (extensionHealth !== undefined) {
      body.extensions = extensionHealth;
    }

    return new Response(JSON.stringify(body, null, 2), {
      headers: this.get_default_headers("application/json", request)
    });
  }

  protected handle_stats(request?: Request): Response {
    const subscriptionStats = this
      .subscription_handler
      .get_subscription_stats();

    // Gather handler-level cache/metrics stats if available
    const handlerStats = this.protocolHandler.getStats?.();

    // Resolve database name for display. An explicit X-Database / ?database=
    // selection wins; otherwise fall back to the server's configured database
    // (the project instance name from the DSN) rather than the bare registry
    // default, so the UI shows the user's instance next to "Database Overview".
    const database = request ?
      this.resolveDatabaseName(request, new URL(request.url), this.configuredDatabaseName()) :
      this.configuredDatabaseName();
    const databases = this.databaseRegistry?.listDatabases() ?? [database];

    const stats: Types.ServerStats & {
      subscriptions: typeof subscriptionStats;
    } = {
      version: DISC_VERSION,
      database,
      databases,
      connections: this.connection_manager.get_stats(),
      queries: {
        total: this.stats.total_requests,
        successful: this.stats.successful_requests,
        failed: this.stats.failed_requests,
        avgDurationMs: this.stats.total_requests > 0 ?
          this.stats.total_duration_ms / this.stats.total_requests :
          0,
        bypassed: this.stats.bypassed_queries
      },
      transactions: this.transaction_manager.get_stats(),
      memoryUsage: this.get_memory_stats(),
      uptimeMs: Date.now() - this.startTime.getTime(),
      subscriptions: subscriptionStats,
      cache: handlerStats?.cache,
      queryMetrics: handlerStats?.queryMetrics,
      rateLimit: this.rate_limiter?.stats()
    };

    return new Response(JSON.stringify(stats, null, 2), {
      headers: this.get_default_headers("application/json", request)
    });
  }

  protected handle_metrics(request?: Request): Response {
    if (!this.config.enableMetrics) {
      return this.create_error_response("Not Found", 404, request);
    }

    const handlerStats = this.protocolHandler.getStats?.();
    const poolStats = this.protocolHandler.getPoolStats?.() ?? null;

    const source: MetricsSource = {
      http: {
        total_requests: this.stats.total_requests,
        successful_requests: this.stats.successful_requests,
        failed_requests: this.stats.failed_requests,
        total_duration_ms: this.stats.total_duration_ms
      },
      cache: handlerStats?.cache,
      queryMetrics: handlerStats?.queryMetrics,
      pool: poolStats,
      rateLimit: this.rate_limiter?.stats(),
      uptimeMs: Date.now() - this.startTime.getTime(),
      memory: this.get_memory_stats(),
      tls: this.tls_not_after_unix !== undefined ?
        {
          notAfterUnix: this.tls_not_after_unix,
          secondsUntilExpiry: this.tls_not_after_unix -
            Math.floor(Date.now() / 1000)
        } :
        undefined
    };

    const body = renderMetrics(source);
    const headers = new Headers({
      "Content-Type": "text/plain; version=0.0.4; charset=utf-8"
    });
    if (this.config.enableCors) {
      const origin = this.resolve_allowed_origin(request);
      if (origin !== null) {
        headers.set("Access-Control-Allow-Origin", origin);
      }
    }
    return new Response(body, { headers });
  }

  protected handle_preflight(request: Request): Response {
    if (!this.config.enableCors) {
      return this.create_error_response("CORS not enabled", 405);
    }

    const allowedOrigin = this.get_cors_origin(request);
    if (allowedOrigin === null) {
      // Origin not in allowlist — reject preflight instead of falsely allowing
      return new Response(null, { status: 403 });
    }

    const headers = new Headers();
    headers.set("Access-Control-Allow-Origin", allowedOrigin);
    headers.set(
      "Access-Control-Allow-Methods",
      (this.config.corsAllowedMethods ?? DEFAULT_CORS_METHODS).join(", ")
    );
    headers.set(
      "Access-Control-Allow-Headers",
      (this.config.corsAllowedHeaders ?? DEFAULT_CORS_HEADERS).join(", ")
    );
    if (this.config.corsExposeHeaders?.length) {
      headers.set(
        "Access-Control-Expose-Headers",
        this.config.corsExposeHeaders.join(", ")
      );
    }
    if (this.config.corsAllowCredentials && allowedOrigin !== "*") {
      headers.set("Access-Control-Allow-Credentials", "true");
    }
    headers.set(
      "Access-Control-Max-Age",
      String(this.config.corsMaxAge ?? DEFAULT_CORS_MAX_AGE)
    );

    return new Response(null, { status: 204, headers });
  }

  protected handle_websocket_upgrade(
    request: Request,
    info: Ende.ServeHandlerInfo
  ): Response {
    // Read everything we need off the request/info BEFORE upgrading. As of
    // Deno 2.8.3, `Ende.upgradeWebSocket()` consumes the request — any
    // subsequent access to `request.headers` or `info.remoteAddr` throws
    // `TypeError: Request closed`, which would bubble up as a failed upgrade
    // ("Upgrade response was not returned from callback") and hang every WS
    // client. (2.8.2 and earlier tolerated post-upgrade access.)
    const remoteAddr = "hostname" in info.remoteAddr ?
      info.remoteAddr.hostname :
      "unknown";
    const userAgent = request.headers.get("user-agent") || undefined;

    const { socket, response } = Ende.upgradeWebSocket(request);

    const connection = this.connection_manager.createConnection(
      "websocket",
      remoteAddr,
      undefined,
      userAgent
    );

    socket.onopen = () => {
      log.info("WebSocket connection opened", { connectionId: connection.id });
    };

    socket.onmessage = async event => {
      try {
        const message = JSON.parse(event.data);
        await this.handle_websocket_message(socket, connection, message);
      } catch (error) {
        log.error("WebSocket message error", {
          error: error instanceof Error ? error.message : String(error)
        });
        socket.send(JSON.stringify({
          type: "error",
          payload: { message: "Invalid message format" }
        }));
      }
    };

    socket.onclose = () => {
      log.info("WebSocket connection closed", { connectionId: connection.id });
      this.subscription_handler.cleanup_connection(
        connection.session.sessionId
      );
      this.connection_manager.closeConnection(connection.id);
    };

    socket.onerror = _error => {
      log.error("WebSocket error", { connectionId: connection.id });
      // A WebSocket error is normally followed by a close event, but clean up
      // here too so a missing close can't strand subscriptions/connections.
      // Both calls are idempotent.
      this.subscription_handler.cleanup_connection(
        connection.session.sessionId
      );
      this.connection_manager.closeConnection(connection.id);
    };

    return response;
  }

  private async handle_websocket_message(
    socket: WebSocket,
    connection: Types.Connection,
    message: any
  ): Promise<void> {
    const { type, payload } = message;

    switch (type) {
      case "query": {
        const context: Types.QueryContext = {
          session: connection.session,
          auth: {
            roles: [],
            permissions: [],
            ...connection.session.variables?._auth_context
          },
          requestId: this.generate_request_id(),
          startedAt: new Date()
        };

        try {
          const response = await this.protocolHandler.handleRequest(
            payload,
            context
          );
          socket.send(JSON.stringify({
            type: "query_result",
            payload: response
          }));
        } catch (error) {
          const errorMessage = error instanceof Error ?
            error.message :
            "Unknown error";
          socket.send(JSON.stringify({
            type: "error",
            payload: { message: errorMessage }
          }));
        }
        break;
      }

      case "subscribe": {
        const context: Types.QueryContext = {
          session: connection.session,
          auth: { roles: [], permissions: [] },
          requestId: this.generate_request_id(),
          startedAt: new Date()
        };

        try {
          await this.subscription_handler.handleSubscription(
            payload,
            context,
            socket
          );
        } catch (error) {
          const errorMessage = error instanceof Error ?
            error.message :
            "Unknown subscription error";
          socket.send(JSON.stringify({
            type: "error",
            payload: { message: errorMessage }
          }));
        }
        break;
      }

      case "unsubscribe": {
        const { subscriptionId } = payload;
        if (subscriptionId) {
          this.subscription_handler.stop_subscription(subscriptionId);
          socket.send(JSON.stringify({
            type: "subscription_stopped",
            payload: { subscriptionId }
          }));
        } else {
          socket.send(JSON.stringify({
            type: "error",
            payload: { message: "subscriptionId is required for unsubscribe" }
          }));
        }
        break;
      }

      default:
        socket.send(JSON.stringify({
          type: "error",
          payload: { message: `Unknown message type: ${type}` }
        }));
    }
  }

  protected async handleExtensionRoute(
    request: Request,
    url: URL,
    authContext?: import("../auth/middleware.ts").AuthContext | null,
    info?: Ende.ServeHandlerInfo
  ): Promise<Response> {
    // Parse /ext/<name>/<path>
    const parts = url.pathname.slice(5).split("/"); // strip "/ext/"
    const extName = parts[0];
    const extPath = "/" + parts.slice(1).join("/");

    const routes = this.extensionRoutes.get(extName);
    if (!routes) {
      return this.create_error_response(
        `Extension "${extName}" not found`,
        404
      );
    }

    const route = routes.find(
      r => r.path === extPath && r.method === request.method
    );
    if (!route) {
      return this.create_error_response("Extension route not found", 404);
    }

    try {
      // gh/geldata#6345 — forward auth context so extensions (graphql,
      // custom-functions, …) can enforce per-route authorization. The
      // connection info lets handlers (the auth extension's rate
      // limiter) key on the caller's address.
      return await route.handler(request, authContext ?? undefined, info);
    } catch (error) {
      log.error("Extension route error", {
        extension: extName,
        path: extPath,
        error: error instanceof Error ? error.message : String(error)
      });
      return this.create_error_response("Extension error", 500);
    }
  }

  /**
   * File-storage HTTP layer (gh/geldata#3567).
   *
   * Routes:
   *   POST   /files                  upload (raw octet-stream body)
   *   GET    /files                  list owner's files (JSON)
   *   GET    /files/:id              download (binary)
   *   GET    /files/:id/meta         metadata only (JSON)
   *   DELETE /files/:id              delete (owner-only)
   *
   * All routes require auth — owner is `context.userId`. Apps that want
   * unauthenticated reads should layer that on top with a custom route.
   */
  protected async handle_files_route(
    request: Request,
    url: URL,
    context: import("../auth/middleware.ts").AuthContext | null
  ): Promise<Response> {
    if (!this.fileManager) {
      return this.create_error_response("File storage not configured", 404);
    }
    if (!context?.userId) {
      // gateAuth already enforces requireAuth when configured; this is
      // the in-permissive-mode path. Files are sensitive enough that we
      // refuse without a user even when the rest of the server is open.
      return new Response(
        JSON.stringify({ error: "Authentication required" }),
        {
          status: 401,
          headers: { "Content-Type": "application/json" }
        }
      );
    }

    const userId = context.userId;
    const segments = url.pathname.split("/").filter(Boolean); // ["files", ...]
    try {
      if (segments.length === 1) {
        // /files
        if (request.method === "POST") {
          const body = new Uint8Array(await request.arrayBuffer());
          const meta = await this.fileManager.upload({
            ownerUserId: userId,
            name: request.headers.get("x-file-name") ?? undefined,
            contentType: request.headers.get("content-type") ?? undefined,
            body
          });
          return new Response(JSON.stringify(meta), {
            status: 201,
            headers: { "Content-Type": "application/json" }
          });
        }
        if (request.method === "GET") {
          const list = await this.fileManager.list(userId);
          return new Response(JSON.stringify({ files: list }), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
        return this.create_error_response("Method not allowed", 405);
      }

      if (segments.length === 2) {
        // /files/:id
        const id = segments[1];
        if (request.method === "GET") {
          const { metadata, body } = await this.fileManager.read(id, userId);
          return new Response(body as BodyInit, {
            status: 200,
            headers: {
              "Content-Type": metadata.contentType,
              "Content-Length": String(metadata.size),
              ...(metadata.name ?
                {
                  "Content-Disposition": `inline; filename="${metadata.name.replace(/"/g, "")}"`
                } :
                {})
            }
          });
        }
        if (request.method === "DELETE") {
          await this.fileManager.delete(id, userId);
          return new Response(null, { status: 204 });
        }
        return this.create_error_response("Method not allowed", 405);
      }

      if (segments.length === 3 && segments[2] === "meta") {
        // /files/:id/meta
        if (request.method !== "GET") {
          return this.create_error_response("Method not allowed", 405);
        }
        const meta = await this.fileManager.readMetadata(segments[1], userId);
        return new Response(JSON.stringify(meta), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }

      return this.create_error_response("Unknown files route", 404);
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      if (name === "FileNotFoundError") {
        return this.create_error_response("File not found", 404);
      }
      if (name === "FileAccessDeniedError") {
        return this.create_error_response("Access denied", 403);
      }
      if (name === "FileTooLargeError") {
        return this.create_error_response(
          err instanceof Error ? err.message : "File too large",
          413
        );
      }
      log.error("Files route error", {
        path: url.pathname,
        error: err instanceof Error ? err.message : String(err)
      });
      return this.create_error_response("Internal error", 500);
    }
  }

  /**
   * Live-schema-diff admin endpoints (Bundle K — Disc-original
   * feature #3a). Dispatches `/admin/schema-watch` and
   * `/admin/schema-apply` to the dedicated handlers in
   * `server/admin/`.
   *
   * Auth: when `requireAuth` is on, the global gate already enforced
   * a JWT and we're handed an `AuthContext`. When `requireAuth` is
   * off (dev default), these routes still respond — operators who
   * deploy the admin UI in production should pair it with
   * `requireAuth=true`.
   */
  protected async handleAdminSchemaRoute(
    request: Request,
    url: URL,
    _authContext: import("../auth/middleware.ts").AuthContext | null
  ): Promise<Response> {
    if (!this.adminSchemaWatch) {
      return this.create_error_response("Admin endpoints not configured", 404);
    }

    if (url.pathname === "/admin/schema-watch") {
      if (request.method !== "GET") {
        return this.create_error_response("Method Not Allowed", 405);
      }
      return handleSchemaWatch({
        source: this.adminSchemaWatch.source,
        appliedSdlProvider: this.adminSchemaWatch.appliedSdlProvider
      });
    }

    if (url.pathname === "/admin/schema-apply") {
      if (request.method !== "POST") {
        return this.create_error_response("Method Not Allowed", 405);
      }
      return await handleSchemaApply({
        request,
        url,
        source: this.adminSchemaWatch.source,
        databaseUrl: this.config.databaseUrl,
        appliedSdl: this.adminSchemaWatch.appliedSdlProvider(),
        onApplied: this.adminSchemaWatch.onApplied
      });
    }

    return this.create_error_response("Not Found", 404);
  }

  /**
   * Schema-derived REST surface (Bundle J — Disc-original feature #2).
   *
   * Builds a `QueryContext` shaped like `/query` would, so access
   * policies and the read-only-mode gate fire identically. Returns
   * `null` when the path isn't a recognized REST route — the dispatcher
   * then falls through to its existing 404 handling.
   */
  protected async handleRestRoute(
    request: Request,
    requestId: string,
    authContext: import("../auth/middleware.ts").AuthContext | null
  ): Promise<Response | null> {
    if (!this.schemaProvider) {
      return this.create_error_response(
        "REST surface not available — no schema provider configured",
        503
      );
    }
    const schema = this.schemaProvider();
    const sessionAuth: Types.AuthContext = {
      roles: authContext?.roles ?? [],
      permissions: [],
      userId: authContext?.userId,
      jwtClaims: authContext ?
        {
          sub: authContext.sub,
          email: authContext.email,
          username: authContext.username,
          iss: authContext.iss,
          aud: authContext.aud,
          roles: authContext.roles
        } :
        undefined
    };
    const session: Types.SessionContext = {
      sessionId: requestId,
      database: "disc",
      createdAt: new Date(),
      lastActivity: new Date(),
      variables: {}
    };
    const context: Types.QueryContext = {
      session,
      auth: sessionAuth,
      requestId,
      startedAt: new Date()
    };
    return await dispatchRest({
      request,
      schema,
      protocolHandler: this.protocolHandler,
      context
    });
  }

  protected handleOpenApi(_request: Request): Response {
    if (this.config.enableRest === false) {
      return this.create_error_response("REST surface disabled", 404);
    }
    if (!this.schemaProvider) {
      return this.create_error_response(
        "REST surface not available — no schema provider configured",
        503
      );
    }
    const schema = this.schemaProvider();
    const spec = renderOpenApiSpec(schema, {
      requireAuth: this.config.requireAuth === true,
      title: this.config.name ? `${this.config.name} API` : undefined
    });
    return new Response(JSON.stringify(spec, null, 2), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  }

  protected handle_schema_route(url: URL): Response {
    if (!this.schemaProvider) {
      return this.create_error_response(
        "Schema introspection not configured",
        404
      );
    }

    const routeCtx = {
      schemaProvider: this.schemaProvider,
      defaultHeaders: () => this.get_default_headers("application/json")
    };

    // Exact match: /schema
    if (url.pathname === "/schema") {
      return handleGetSchema(routeCtx);
    }

    // Exact match: /schema/types
    if (url.pathname === "/schema/types") {
      return handleGetSchemaTypes(routeCtx, url);
    }

    // Pattern match: /schema/types/:name
    if (url.pathname.startsWith("/schema/types/")) {
      const typeName = decodeURIComponent(
        url.pathname.slice("/schema/types/".length)
      );
      if (typeName) {
        return handleGetSchemaType(routeCtx, typeName);
      }
    }

    return this.create_error_response("Not Found", 404);
  }

  protected async handle_migrations(_request: Request): Promise<Response> {
    if (!this.migrationsProvider) {
      return this.create_error_response(
        "Migration history not configured",
        404
      );
    }

    return await handleGetMigrations({
      migrationsProvider: this.migrationsProvider,
      defaultHeaders: () => this.get_default_headers("application/json")
    });
  }

  /**
   * Look up a transaction and check the caller may drive it.
   *
   * The id is a bearer capability, so possession is the baseline check. When
   * the transaction was opened by an authenticated user we additionally pin
   * it to that user: a leaked id replayed by someone else is a 403, not a
   * successful hijack. Transactions opened anonymously (auth not configured)
   * carry no owner and the token alone suffices.
   */
  protected authorize_transaction(
    transactionId: string,
    callerUserId: string | undefined
  ):
    | { ok: true; transaction: Types.Transaction; }
    | { ok: false; message: string; status: number; } {
    const transaction = this.transaction_manager.getTransaction(transactionId);

    if (!transaction) {
      return {
        message: `Unknown transaction: "${transactionId}"`,
        ok: false,
        status: 404
      };
    }

    if (transaction.ownerUserId && transaction.ownerUserId !== callerUserId) {
      return {
        message: "Transaction belongs to another user",
        ok: false,
        status: 403
      };
    }

    return { ok: true, transaction };
  }

  /**
   * `POST /transaction/{begin,commit,rollback}` — the wire protocol behind
   * `DiscClient.transaction()`. Queries join a transaction by sending its id
   * in the `X-Transaction-ID` header on `/query`; see `handle_query`.
   *
   * Transaction state lives in this process, so a deployment running several
   * server replicas must pin a client's transaction requests to one replica.
   */
  protected async handle_transaction(
    request: Request,
    url: URL,
    caller: ResolvedCaller
  ): Promise<Response> {
    if (request.method !== "POST") {
      return this.create_error_response("Method Not Allowed", 405, request);
    }

    const action = url.pathname.slice("/transaction/".length);
    const callerUserId = this.caller_user_id(caller);

    if (action === "begin") {
      return await this.handle_transaction_begin(request, callerUserId);
    }

    if (action !== "commit" && action !== "rollback") {
      return this.create_error_response("Not Found", 404, request);
    }

    const transactionId = await this.read_transaction_id(request);
    if (!transactionId) {
      return this.create_error_response(
        "Missing transaction id: send it as the X-Transaction-ID header",
        400,
        request
      );
    }

    const access = this.authorize_transaction(transactionId, callerUserId);
    if (!access.ok) {
      return this.create_error_response(access.message, access.status, request);
    }

    try {
      if (action === "commit") {
        await this.transaction_manager.commitTransaction(transactionId);
      } else {
        await this.transaction_manager.rollbackTransaction(transactionId);
      }
    } catch (error) {
      log.error(`Transaction ${action} failed`, {
        error: error instanceof Error ? error.message : String(error),
        transactionId
      });

      // A failed statement had already aborted it; the commit rolled it back.
      if (error instanceof TransactionAbortedError) {
        return this.transaction_error_response(error.message, 409, { code: "TRANSACTION_ABORTED" }, request);
      }

      // PostgreSQL rejected the COMMIT/ROLLBACK itself (deferred constraint,
      // serialization failure, …): the SQLSTATE travels like a query error's.
      return this.transaction_error_response(
        `Transaction ${action} failed: ${error instanceof Error ? error.message : String(error)}`,
        500,
        { code: "EXECUTION_ERROR", ...postgresErrorFields(error) },
        request
      );
    }

    return new Response(JSON.stringify({ ok: true }), {
      headers: this.get_default_headers("application/json")
    });
  }

  /**
   * A `/transaction/*` failure in the `/query` error envelope (`errors[]`
   * with `extensions`), so a client classifies it exactly like a failed
   * statement. The other transaction errors (unknown id, wrong owner, bad
   * input) keep the plain `{ error }` body.
   */
  private transaction_error_response(
    message: string,
    status: number,
    extensions: Record<string, unknown>,
    request: Request
  ): Response {
    const body: Types.QueryResponse = { errors: [{ extensions, message }] };
    return new Response(JSON.stringify(body), {
      headers: this.get_default_headers("application/json", request),
      status
    });
  }

  private async handle_transaction_begin(
    request: Request,
    callerUserId: string | undefined
  ): Promise<Response> {
    let options: { isolationLevel?: unknown; readOnly?: unknown; } = {};

    const body = await request.text();
    if (body.trim().length > 0) {
      try {
        options = JSON.parse(body);
      } catch {
        return this.create_error_response("Invalid JSON", 400, request);
      }
    }

    const { isolationLevel, readOnly } = options;

    if (
      isolationLevel !== undefined &&
      !ISOLATION_LEVELS.includes(isolationLevel as Types.Transaction["isolationLevel"])
    ) {
      return this.create_error_response(
        `Invalid isolation level: ${JSON.stringify(isolationLevel)}. ` +
          `Expected one of ${ISOLATION_LEVELS.join(", ")}`,
        400,
        request
      );
    }

    if (readOnly !== undefined && typeof readOnly !== "boolean") {
      return this.create_error_response(
        "readOnly must be a boolean",
        400,
        request
      );
    }

    // Over HTTP every request is its own connection, so there is no
    // long-lived session to attach to — the transaction id is what ties
    // subsequent requests together. Record a synthetic session id so the
    // field stays meaningful for logging and abandoned-transaction sweeps.
    const transaction = this.transaction_manager.beginTransaction(
      `http:${crypto.randomUUID()}`,
      {
        isolationLevel: isolationLevel as
          | Types.Transaction["isolationLevel"]
          | undefined,
        ownerUserId: callerUserId,
        readOnly: readOnly as boolean | undefined
      }
    );

    // `beginTransaction` returns while BEGIN is still in flight. Await it so
    // the held connection exists before the client can send queries against
    // this id, and so a failed BEGIN surfaces here rather than as a confusing
    // error on the first query.
    try {
      await this.transaction_manager.ensureBegun(transaction.id);
    } catch (error) {
      await this
        .transaction_manager
        .rollbackTransaction(transaction.id)
        .catch(() => {
          // Already unwound by the failed BEGIN; nothing left to release.
        });

      log.error("Transaction begin failed", {
        error: error instanceof Error ? error.message : String(error)
      });
      return this.create_error_response(
        `Failed to begin transaction: ${error instanceof Error ? error.message : String(error)}`,
        500,
        request
      );
    }

    return new Response(
      JSON.stringify({ transactionId: transaction.id }),
      { headers: this.get_default_headers("application/json") }
    );
  }

  /**
   * Pull the transaction id off a commit/rollback request. The header is the
   * canonical location (it is what `/query` uses too); a JSON body is also
   * accepted so the endpoints are usable from a plain `curl`.
   */
  private async read_transaction_id(
    request: Request
  ): Promise<string | undefined> {
    const fromHeader = request.headers.get("X-Transaction-ID");
    if (fromHeader) {
      return fromHeader;
    }

    const body = await request.text();
    if (body.trim().length === 0) {
      return undefined;
    }

    try {
      const parsed = JSON.parse(body) as { transactionId?: unknown; };
      return typeof parsed.transactionId === "string" ?
        parsed.transactionId :
        undefined;
    } catch {
      return undefined;
    }
  }
}

/*** HELPER ------------------------------------------- ***/

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderRootHtml(title: string): string {
  const safe = escapeHtml(title);

  return dedent`
    <!DOCTYPE html>
    <html lang="en">
      <head>
        <meta charset="utf-8"/>
        <meta name="viewport" content="width=device-width, initial-scale=1"/>
        <title>${safe}</title>
        <link rel="icon" href="data:image/svg+xml;base64,PHN2ZyB2aWV3Qm94PSIwIDAgMzIgMzIiIHhtbG5zPSJodHRwOi8vd3d3LnczLm9yZy8yMDAwL3N2ZyI+CiAgPHBhdGggaWQ9ImJsYWNrIiBkPSJNMC44MjEgMjMuNzk1bC0wLjgyMSAtMGwwIC00LjkyM2wwLjgyMSAtMGwtMCA0LjkyM1ptLTAgLTQuOTIzbC0wIC0yLjQ2MmwwLjgyIDBsMCAyLjQ2MmwtMC44MiAtMFptMC44MiAtMi40NjJsMCAtMS42NDFsMC44MjEgMGwtMCAxLjY0MWwtMC44MjEgMFptMC44MjEgLTEuNjQxbC0wIC0wLjgybDAuODIgLTBsMCAwLjgybC0wLjgyIDBabTAuODIgLTAuODJsMCAtMS42NDFsMC44MjEgLTBsLTAgMS42NDFsLTAuODIxIC0wWm0wLjgyMSAtMS42NDFsLTAgLTAuODIxbDAuODIgMGwwIDAuODIxbC0wLjgyIC0wWm0wLjgyIC0wLjgyMWwwIC0wLjgybDAuODIxIC0wbC0wIDAuODJsLTAuODIxIDBabTAuODIxIC0wLjgybC0wIC0wLjgyMWwwLjgyIDBsMCAwLjgyMWwtMC44MiAtMFptMC44MiAtMC44MjFsMCAtMC44MmwwLjgyMSAtMGwtMCAwLjgybC0wLjgyMSAwWm0wLjgyMSAtMC44MmwtMCAtMC44MjFsMC44MiAwbDAgMC44MjFsLTAuODIgLTBabTAuODIgLTAuODIxbDAgLTAuODJsMS42NDEgLTBsMCAwLjgybC0xLjY0MSAwWm0xLjY0MSAtMC44MmwwIC0wLjgyMWwwLjgyMSAwbC0wIDAuODIxbC0wLjgyMSAtMFptMC44MjEgLTAuODIxbC0wIC0wLjgybDEuNjQxIC0wbC0wIDAuODJsLTEuNjQxIDBabTEuNjQxIC0wLjgybC0wIC0wLjgyMWwxLjY0MSAwbC0wIDAuODIxbC0xLjY0MSAtMFptMS42NDEgLTAuODIxbC0wIC0wLjgybDEuNjQxIC0wbC0wIDAuODJsLTEuNjQxIDBabTEuNjQxIC0wLjgybC0wIC0wLjgyMWwzLjI4MiAwbC0wIDAuODIxbC0zLjI4MiAtMFptMy4yODIgLTAuODIxbC0wIC0wLjgybDguMjA1IC0wbC0wIDAuODJsMC44MiAwbDAgMC44MjFsLTEuNjQxIC0wbDAgLTAuODIxbC03LjM4NCAwWm05LjAyNSAwLjgyMWwxLjY0MSAtMGwwIDAuODJsLTEuNjQxIDBsMCAtMC44MlptMS42NDEgMC44MmwwLjgyMSAwbC0wIDEuNjQxbC0wLjgyMSAwbDAgLTEuNjQxWm0wLjgyMSAxLjY0MWwwLjgyIDBsMCAxLjY0MWwtMC44MiAwbC0wIC0xLjY0MVptMC44MiAxLjY0MWwwLjgyMSAwbC0wIDQuOTIzbC0wLjgyMSAwbDAgLTQuOTIzWm0wIDQuOTIzbDAgMi40NjJsLTAuODIgLTBsLTAgLTIuNDYybDAuODIgMFptLTAuODIgMi40NjJsLTAgMS42NDFsLTAuODIxIC0wbDAgLTEuNjQxbDAuODIxIC0wWm0tMC44MjEgMS42NDFsMCAwLjgybC0wLjgyIDBsLTAgLTAuODJsMC44MiAtMFptLTAuODIgMC44MmwtMCAxLjY0MWwtMC44MjEgMGwwIC0xLjY0MWwwLjgyMSAwWm0tMC44MjEgMS42NDFsMCAwLjgyMWwtMC44MiAtMGwtMCAtMC44MjFsMC44MiAwWm0tMC44MiAwLjgyMWwtMCAwLjgybC0wLjgyMSAwbDAgLTAuODJsMC44MjEgLTBabS0wLjgyMSAwLjgybDAgMC44MjFsLTAuODIgLTBsLTAgLTAuODIxbDAuODIgMFptLTAuODIgMC44MjFsLTAgMC44MmwtMC44MjEgMGwwIC0wLjgybDAuODIxIC0wWm0tMC44MjEgMC44MmwwIDAuODIxbC0wLjgyIC0wbC0wIC0wLjgyMWwwLjgyIDBabS0wLjgyIDAuODIxbC0wIDAuODJsLTAuODIxIDBsMCAtMC44MmwwLjgyMSAtMFptLTAuODIxIDAuODJsMCAwLjgyMWwtMS42NDEgLTBsMCAtMC44MjFsMS42NDEgMFptLTEuNjQxIDAuODIxbDAgMC44MmwtMS42NDEgMGwwIC0wLjgybDEuNjQxIC0wWm0tMS42NDEgMC44MmwwIDAuODIxbC0xLjY0MSAtMGwwIC0wLjgyMWwxLjY0MSAwWm0tMS42NDEgMC44MjFsMCAwLjgybC0xLjY0MSAwbDAgLTAuODJsMS42NDEgLTBabS0xLjY0MSAwLjgybDAgMC44MjFsLTMuMjgyIC0wbDAgLTAuODIxbDMuMjgyIDBabS0zLjI4MiAwLjgyMWwwIDAuODJsLTcuMzg0IDBsLTAgLTAuODJsNy4zODQgLTBabS03LjM4NCAtMGwtMS42NDEgLTBsLTAgLTAuODIxbDEuNjQxIDBsLTAgMC44MjFabS0xLjY0MSAtMC44MjFsLTEuNjQxIDBsLTAgLTAuODJsMS42NDEgLTBsLTAgMC44MlptLTEuNjQxIC0wLjgybC0wLjgyMSAtMGwwIC0xLjY0MWwwLjgyMSAtMGwtMCAxLjY0MVptLTAuODIxIC0xLjY0MWwtMC44MiAtMGwtMCAtMS42NDFsMC44MiAtMGwwIDEuNjQxWm0xNy4yMzEgLTkuMDI2bC0wIDAuODIxbC0wLjgyMSAtMGwwIC0wLjgyMWwwLjgyMSAwWm0wLjgyIC0wLjgybDAgMC44MmwtMC44MiAwbC0wIC0wLjgybDAuODIgLTBabTAgLTMuMjgybDAuODIxIC0wbC0wIDMuMjgybC0wLjgyMSAtMGwwIC0zLjI4MlptLTAuODIgLTAuODIxbDAuODIgMGwwIDAuODIxbC0wLjgyIC0wbC0wIC0wLjgyMVptLTAuODIxIDUuNzQ0bDAgMC44MmwtMC44MiAwbC0wIC0wLjgybDAuODIgLTBabS0wLjgyIDAuODJsLTAgMC44MjFsLTAuODIxIC0wbDAgLTAuODIxbDAuODIxIDBabTEuNjQxIC02LjU2NGwtNC4xMDMgMGwwIC0wLjgybDQuMTAzIC0wbC0wIDAuODJabS01Ljc0NCA1Ljc0NGwtMC44MiAtMGwtMCAtMi40NjJsMC44MiAwbDAgMi40NjJabTAgLTIuNDYybDAgLTAuODJsMC44MjEgLTBsLTAgMC44MmwtMC44MjEgMFptMC44MjEgLTAuODJsLTAgLTAuODIxbDAuODIgMGwwIDAuODIxbC0wLjgyIC0wWm0wLjgyIC0wLjgyMWwwIC0wLjgybDIuNDYyIC0wbC0wIDAuODJsLTIuNDYyIDBabTIuNDYyIDBsMC44MiAwbDAgMi40NjJsLTAuODIgLTBsLTAgLTIuNDYyWm0tMCAyLjQ2MmwtMCAwLjgybC0wLjgyMSAwbDAgLTAuODJsMC44MjEgLTBabS0wLjgyMSAwLjgybDAgMC44MjFsLTAuODIgLTBsLTAgLTAuODIxbDAuODIgMFptLTAuODIgMC44MjFsLTAgMC44MmwtMi40NjIgMGwwIC0wLjgybDIuNDYyIC0wWm0tNC4xMDMgMS42NDFsNC4xMDMgLTBsLTAgMC44MmwtNC4xMDMgMGwwIC0wLjgyWm0tMC44MiAtMC44MjFsMC44MiAwbDAgMC44MjFsLTAuODIgLTBsLTAgLTAuODIxWm0tMCAtMy4yODJsLTAgLTAuODJsMC44MiAtMGwwIDAuODJsLTAuODIgMFptLTAgMy4yODJsLTAuODIxIDBsMCAtMy4yODJsMC44MjEgMGwtMCAzLjI4MlptMC44MiAtNC4xMDJsMCAtMC44MjFsMC44MjEgMGwtMCAwLjgyMWwtMC44MjEgLTBabTEuNjQxIC0xLjY0MWwwIC0wLjgyMWwwLjgyMSAwbC0wIDAuODIxbC0wLjgyMSAtMFptLTAuODIgMC44MmwtMCAtMC44MmwwLjgyIC0wbDAgMC44MmwtMC44MiAwWiIgc3R5bGU9ImZpbGw6ICMwNjA2MDg7IGZpbGwtcnVsZTogbm9uemVybzsiLz4KICA8cGF0aCBpZD0iZ3JlZW4iIGQ9Ik04LjIwNSAxOC4wNTFsMCAtMC44MmwxLjY0MSAtMGwwIDAuODJsLTEuNjQxIDBabS0wLjgyIDAuODIxbC0wIDAuODJsLTAuODIxIDBsMCAwLjgyMWwtMC44MiAtMGwtMCAwLjgybC0xLjY0MSAwbC0wIDAuODIxbC0wLjgyMSAtMGwwIDAuODJsLTAuODIgMGwtMCAwLjgyMWwtMS42NDEgLTBsLTAgLTEuNjQxbDAuODIgLTBsMCAtMC44MjFsMS42NDEgMGwwIC0wLjgybDAuODIxIC0wbC0wIC0wLjgyMWwxLjY0MSAwbC0wIC0wLjgybDEuNjQxIC0wWm0tMCAtMGwtMCAtMC44MjFsMC44MiAwbDAgMC44MjFsLTAuODIgLTBabTE3LjIzIC00LjEwM2wzLjI4MiAwbDAgMC44MjFsLTMuMjgyIC0wbDAgLTAuODIxWm0wIDBsLTIuNDYxIDBsLTAgLTAuODJsMi40NjEgLTBsMCAwLjgyWm0zLjI4MiAwLjgyMWwxLjY0MSAtMGwwIDAuODJsLTEuNjQxIDBsMCAtMC44MlptLTUuNzQzIC0zLjI4MmwtMCAtMC44MjFsMS42NDEgMGwtMCAtMC44MmwxLjY0MSAtMGwtMCAtMC44MjFsMi40NjEgMGwwIC0wLjgybDEuNjQxIC0wbDAgLTAuODIxbDEuNjQxIDBsMCAxLjY0MWwtMS42NDEgMGwwIDAuODIxbC0yLjQ2MSAtMGwtMCAwLjgybC0yLjQ2MiAwbDAgMC44MjFsLTIuNDYxIC0wWm0tMCAtMGwtMCAwLjgybC0xLjY0MSAwbC0wIC0wLjgybDEuNjQxIC0wWm0tMTUuNTkgNC45MjNsLTQuOTIzIC0wbDAgLTAuODIxbDQuOTIzIDBsMCAwLjgyMVoiIHN0eWxlPSJmaWxsOiAjODBkMWIxOyBmaWxsLXJ1bGU6IG5vbnplcm87Ii8+CiAgPHBhdGggaWQ9ImxpbWUiIGQ9Ik00LjEwMyAxOS42OTJsLTAgLTAuODJsMS42NDEgLTBsLTAgMC44MmwtMS42NDEgMFptMy4yODIgLTEuNjQxbC0wIC0wLjgybDAuODIgLTBsMCAwLjgybC0wLjgyIDBabS0xLjY0MSAwLjgyMWwtMCAtMC44MjFsMS42NDEgMGwtMCAwLjgyMWwtMS42NDEgLTBabS0xLjY0MSAwLjgybC0wIDAuODIxbC0wLjgyMSAtMGwwIDAuODJsLTEuNjQxIDBsMCAwLjgyMWwtMC44MiAtMGwtMCAtMS42NDFsMC44MiAtMGwwIC0wLjgyMWwyLjQ2MiAwWm0zLjI4MiAtMi40NjFsLTAuODIxIC0wbDAgLTAuODIxbDAuODIxIDBsLTAgMC44MjFabTE3LjIzIC00LjkyM2wwIDAuODJsLTIuNDYxIDBsLTAgLTAuODJsMi40NjEgLTBabTAgLTBsMCAtMC44MjFsMi40NjIgMGwtMCAtMC44MmwyLjQ2MSAtMGwwIC0wLjgyMWwxLjY0MSAwbDAgMS42NDFsLTMuMjgyIDBsMCAwLjgyMWwtMy4yODIgLTBabS0xOS42OTIgNS43NDNsLTMuMjgyIDBsMCAtMC44MmwzLjI4MiAtMGwwIDAuODJabTIyLjk3NCAtMy4yODJsLTMuMjgyIDBsMCAtMC44Mmw1Ljc0NCAtMGwtMCAxLjY0MWwtMi40NjIgLTBsMCAtMC44MjFabS0xOC4wNTEgMS42NDFsMCAwLjgyMWwtMC44MiAtMGwtMCAtMC44MjFsMC44MiAwWm0xMS40ODcgLTMuMjgybDAgMC44MjFsLTAuODIgLTBsLTAgLTAuODIxbDAuODIgMFoiIHN0eWxlPSJmaWxsOiAjZDhlZGEwOyBmaWxsLXJ1bGU6IG5vbnplcm87Ii8+CiAgPHBhdGggaWQ9InllbGxvdyIgZD0iTTcuMzg1IDE3LjIzMWwtMCAwLjgybC0xLjY0MSAwbC0wIDAuODIxbC0xLjY0MSAtMGwtMCAwLjgybC0yLjQ2MiAwbDAgMC44MjFsLTAuODIgLTBsLTAgLTEuNjQxbDAuODIgLTBsMCAtMC44MjFsMy4yODIgMGwwIC0wLjgybDIuNDYyIC0wWm0tMCAtMGwtMCAtMC44MjFsMS42NDEgMGwtMCAwLjgyMWwtMS42NDEgLTBabTIyLjk3NCAtMy4yODJsLTkuMDI2IC0wbDAgLTAuODIxbDMuMjgyIDBsMCAtMC44MmwzLjI4MiAtMGwwIC0wLjgyMWwzLjI4MiAwbDAgMS42NDFsLTAuODIgMGwtMCAwLjgyMVoiIHN0eWxlPSJmaWxsOiAjZmZlZWEwOyBmaWxsLXJ1bGU6IG5vbnplcm87Ii8+CiAgPHBhdGggaWQ9ImdyYXkiIGQ9Ik0xMC42NjcgMTQuNzY5bC0xLjY0MSAwbC0wIC0wLjgybC0zLjI4MiAtMGwtMCAtMC44MjFsLTEuNjQxIDBsLTAgLTAuODJsMC44MiAtMGwwIC0wLjgyMWwwLjgyMSAwbC0wIC0wLjgybDAuODIgLTBsMCAtMC44MjFsMC44MjEgMGwtMCAwLjgyMWwwLjgyIC0wbDAgMC44MmwxLjY0MSAwbDAgMC44MjFsMC44MjEgLTBsLTAgMC44MmwwLjgyIDBsMCAwLjgyMWwtMC44MiAtMGwtMCAwLjgyWm0wLjgyIC0wLjgybDAuODIxIC0wbC0wIC0wLjgyMWwwLjgyIDBsMCAtMC44MmwwLjgyMSAtMGwtMCAtMC44MjFsNC45MjMgMGwtMCAwLjgyMWwwLjgyIC0wbDAgMy4yODJsLTAuODIgLTBsLTAgMC44MmwtMC44MjEgMGwwIDAuODIxbC0wLjgyIC0wbC0wIDAuODJsLTAuODIxIDBsMCAwLjgyMWwtNC45MjMgLTBsMCAtMC44MjFsLTAuODIgMGwtMCAtMy4yODJsMC44MiAwbDAgLTAuODJabTAgNC45MjNsMCAwLjgybDAuODIxIDBsLTAgMS42NDFsLTAuODIxIDBsMCAxLjY0MWwtMC44MiAwbC0wIDIuNDYybC0wLjgyMSAtMGwwIDEuNjQxbC0wLjgyIC0wbC0wIDEuNjQxbC0zLjI4MiAtMGwtMCAtMC44MjFsLTAuODIxIDBsMCAtMC44MmwwLjgyMSAtMGwtMCAtMS42NDFsMC44MiAtMGwwIC0wLjgyMWwwLjgyMSAwbC0wIC0xLjY0MWwwLjgyIDBsMCAtMS42NDFsMC44MjEgMGwtMCAtMC44MmwwLjgyIC0wbDAgLTEuNjQxbDEuNjQxIC0wWm03LjM4NSAtNy4zODVsLTAgLTIuNDYxbDAuODIgLTBsMCAtMi40NjJsMC44MjEgMGwtMCAtMy4yODJsNS43NDMgMGwwIDAuODIxbC0wLjgyIC0wbC0wIDAuODJsLTAuODIxIDBsMCAwLjgyMWwtMC44MiAtMGwtMCAwLjgybC0wLjgyMSAwbDAgMC44MjFsLTAuODIgLTBsLTAgMS42NDFsLTAuODIxIC0wbDAgMC44MmwtMC44MiAwbC0wIDAuODIxbC0wLjgyMSAtMGwwIDAuODJsLTAuODIgMFptLTAgNC45MjNsMi40NjEgMGwwIDAuODIxbDEuNjQxIC0wbDAgMC44MmwxLjY0MSAwbDAgMC44MjFsMS42NDEgLTBsMCAwLjgybDAuODIxIDBsLTAgMC44MjFsLTAuODIxIC0wbDAgMC44MmwtMC44MiAwbC0wIDAuODIxbC0wLjgyMSAtMGwwIC0wLjgyMWwtMC44MiAwbC0wIC0wLjgybC0wLjgyMSAtMGwwIC0wLjgyMWwtMS42NDEgMGwwIC0wLjgybC0wLjgyIC0wbC0wIC0wLjgyMWwtMC44MjEgMGwwIC0wLjgybC0wLjgyIC0wbC0wIC0wLjgyMVptLTEuNjQxIC00LjEwMmwtMi40NjIgLTBsMCAwLjgybC0wLjgyIDBsLTAgMC44MjFsLTAuODIxIC0wbDAgMC44MmwtMC44MiAwbC0wIDIuNDYybDAuODIgLTBsMCAwLjgybDIuNDYyIDBsLTAgLTAuODJsMC44MiAtMGwwIC0wLjgyMWwwLjgyMSAwbC0wIC0wLjgybDAuODIgLTBsMCAtMi40NjJsLTAuODIgMGwtMCAtMC44MlptLTUuNzQ0IDE2LjQxbDAgLTEuNjQxbDAuODIxIC0wbC0wIC0zLjI4MmwwLjgyIC0wbDAgLTEuNjQxbDAuODIxIC0wbC0wIC0yLjQ2MmwwLjgyIDBsMCA0LjkyM2wtMC44MiAwbC0wIDMuMjgybC0wLjgyMSAwbDAgMC44MjFsLTEuNjQxIC0wWm00LjkyMyAtMTguMDUxbDAgLTMuMjgybDAuODIxIC0wbC0wIC0zLjI4MmwxLjY0MSAtMGwtMCAyLjQ2MWwtMC44MjEgMGwwIDIuNDYybC0wLjgyIC0wbC0wIDEuNjQxbC0wLjgyMSAtMFoiIHN0eWxlPSJmaWxsOiAjZDllMGVhOyBmaWxsLXJ1bGU6IG5vbnplcm87Ii8+CiAgPHBhdGggaWQ9IndoaXRlIiBkPSJNOS4wMjYgMjguNzE4bC0wIC0xLjY0MWwwLjgyIC0wbDAgLTEuNjQxbDAuODIxIC0wbC0wIC0yLjQ2MmwwLjgyIDBsMCAtMS42NDFsMC44MjEgMGwtMCAtMS42NDFsMS42NDEgMGwtMCAyLjQ2MmwtMC44MjEgLTBsMCAxLjY0MWwtMC44MiAtMGwtMCAzLjI4MmwtMC44MjEgLTBsMCAxLjY0MWwtMi40NjEgLTBabTQuOTIzIC0wLjgyMWwtMCAtMy4yODJsMC44MiAwbDAgLTQuOTIzbDAuODIxIDBsLTAgLTAuODJsMS42NDEgLTBsLTAgLTAuODIxbDAuODIgMGwwIC0wLjgybDEuNjQxIC0wbDAgMC44MmwwLjgyMSAwbC0wIDAuODIxbDAuODIgLTBsMCAwLjgybDEuNjQxIDBsMCAwLjgyMWwwLjgyMSAtMGwtMCAwLjgybDAuODIgMGwwIDEuNjQxbC0wLjgyIDBsLTAgMC44MjFsLTAuODIxIC0wbDAgMC44MmwtMS42NDEgMGwwIDAuODIxbC0xLjY0MSAtMGwwIDAuODJsLTEuNjQxIDBsMCAwLjgyMWwtMS42NDEgLTBsMCAwLjgybC0yLjQ2MSAwWm0tNi41NjQgLTE3LjIzbC0wIC0xLjY0MWwwLjgyIC0wbDAgLTAuODIxbDEuNjQxIDBsMCAtMC44MmwwLjgyMSAtMGwtMCAtMC44MjFsMS42NDEgMGwtMCAtMC44MmwxLjY0MSAtMGwtMCAtMC44MjFsMS42NDEgMGwtMCAtMC44MmwxLjY0MSAtMGwtMCAzLjI4MmwtMC44MjEgLTBsMCAzLjI4MmwtMS42NDEgLTBsMCAwLjgybC0xLjY0MSAwbDAgMC44MjFsLTAuODIgLTBsLTAgMC44MmwtMS42NDEgMGwtMCAtMC44MmwtMC44MjEgLTBsMCAtMC44MjFsLTEuNjQxIDBsMCAtMC44MmwtMC44MiAtMFptOS44NDYgLTBsLTAgLTEuNjQxbDAuODIgLTBsMCAtMi40NjJsMC44MjEgMGwtMCAtMy4yODJsMS42NDEgMGwtMCAzLjI4MmwtMC44MjEgMGwwIDIuNDYybC0wLjgyIC0wbC0wIDEuNjQxbC0xLjY0MSAtMFoiIHN0eWxlPSJmaWxsOiAjZmZmOyBmaWxsLXJ1bGU6IG5vbnplcm87Ii8+CiAgPHBhdGggaWQ9ImJsdWUiIGQ9Ik0yMi4xNTQgMTQuNzY5bDIuNDYxIDBsMCAwLjgyMWwtMi40NjEgLTBsLTAgLTAuODIxWm0yLjQ2MSAwLjgyMWwzLjI4MiAtMGwwIDAuODJsMS42NDEgMGwwIDAuODIxbC0wLjgyIC0wbC0wIDAuODJsLTAuODIxIDBsMCAtMC44MmwtMC44MiAtMGwtMCAtMC44MjFsLTIuNDYyIDBsMCAtMC44MlptLTIuNDYxIC0wLjgyMWwtMS42NDEgMGwtMCAtMC44MmwxLjY0MSAtMGwtMCAwLjgyWm0tMTkuNjkyIDEuNjQxbC0wIC0xLjY0MWw0LjEwMiAwbDAgMC44MjFsMy4yODIgLTBsMCAwLjgybC03LjM4NCAwWm0tMC44MjEgOS4wMjZsMCAtMS42NDFsMC44MjEgLTBsLTAgLTAuODIxbDAuODIgMGwwIC0wLjgybDAuODIxIC0wbC0wIC0wLjgyMWwxLjY0MSAwbC0wIC0wLjgybDAuODIgLTBsMCAtMC44MjFsMC44MjEgMGwtMCAtMC44MmwwLjgyIC0wbDAgLTAuODIxbDEuNjQxIDBsMCAwLjgyMWwtMC44MiAtMGwtMCAwLjgybC0wLjgyMSAwbDAgMC44MjFsLTAuODIgLTBsLTAgMC44MmwtMC44MjEgMGwwIDAuODIxbC0wLjgyIC0wbC0wIDAuODJsLTAuODIxIDBsMCAwLjgyMWwtMC44MiAtMGwtMCAwLjgybC0wLjgyMSAwbDAgMC44MjFsLTEuNjQxIC0wWm0yMC41MTMgLTEzLjEyOGwtMS42NDEgLTBsLTAgLTAuODIxbDAuODIgMGwwIC0wLjgybDEuNjQxIC0wbDAgLTAuODIxbDEuNjQxIDBsMCAtMC44MmwxLjY0MSAtMGwwIC0wLjgyMWwxLjY0MSAwbDAgLTAuODJsMS42NDEgLTBsMCAtMC44MjFsMC44MjEgMGwtMCAxLjY0MWwtMC44MjEgMGwwIDAuODIxbC0xLjY0MSAtMGwwIDAuODJsLTIuNDYxIDBsLTAgMC44MjFsLTEuNjQxIC0wbC0wIDAuODJsLTEuNjQxIDBsLTAgMC44MjFaIiBzdHlsZT0iZmlsbDogIzgzYmFjZTsgZmlsbC1ydWxlOiBub256ZXJvOyIvPgogIDxwYXRoIGlkPSJwdXJwbGUiIGQ9Ik05Ljg0NiAxOC44NzJsMCAxLjY0MWwtMC44MiAtMGwtMCAwLjgybC0wLjgyMSAwbDAgMS42NDFsLTAuODIgMGwtMCAxLjY0MWwtMC44MjEgMGwwIDAuODIxbC0wLjgyIC0wbC0wIDEuNjQxbC0wLjgyMSAtMGwwIDAuODJsLTAuODIgMGwtMCAtMC44MmwtMS42NDEgLTBsLTAgLTEuNjQxbDAuODIgLTBsMCAtMC44MjFsMC44MjEgMGwtMCAtMC44MmwwLjgyIC0wbDAgLTAuODIxbDAuODIxIDBsLTAgLTAuODJsMC44MiAtMGwwIC0wLjgyMWwwLjgyMSAwbC0wIC0wLjgybDAuODIgLTBsMCAtMC44MjFsMC44MjEgMGwtMCAtMC44MmwwLjgyIC0wWm0wIC0wbDAgLTAuODIxbDAuODIxIDBsLTAgMC44MjFsLTAuODIxIC0wWm0tMy4yODIgLTQuMTAzbC0zLjI4MiAwbDAgLTAuODJsMC44MjEgLTBsLTAgLTAuODIxbDEuNjQxIDBsLTAgMC44MjFsMy4yODIgLTBsLTAgMC44MmwwLjgyIDBsMCAwLjgyMWwtMy4yODIgLTBsMCAtMC44MjFabTE0Ljc2OSAxLjY0MWwtMS42NDEgMGwwIC0wLjgybDAuODIxIC0wbC0wIC0wLjgyMWwxLjY0MSAwbC0wIDAuODIxbDIuNDYxIC0wbDAgMC44MmwyLjQ2MiAwbC0wIDAuODIxbDAuODIgLTBsMCAyLjQ2MWwtMS42NDEgMGwwIC0wLjgybC0xLjY0MSAtMGwwIC0wLjgyMWwtMS42NDEgMGwwIC0wLjgybC0xLjY0MSAtMGwwIC0wLjgyMVptLTEuNjQxIC00LjEwMmwwIC0xLjY0MWwwLjgyMSAtMGwtMCAtMC44MjFsMC44MiAwbDAgLTAuODJsMC44MjEgLTBsLTAgLTEuNjQxbDAuODIgLTBsMCAtMC44MjFsMC44MjEgMGwtMCAtMC44MmwwLjgyIC0wbDAgLTAuODIxbDAuODIxIDBsLTAgLTAuODJsMi40NjEgLTBsMCAwLjgybDEuNjQxIDBsMCAyLjQ2MmwtMS42NDEgLTBsMCAwLjgybC0xLjY0MSAwbDAgMC44MjFsLTEuNjQxIC0wbDAgMC44MmwtMS42NDEgMGwwIDAuODIxbC0xLjY0MSAtMGwwIDAuODJsLTAuODIgMGwtMCAwLjgyMWwtMC44MjEgLTBaIiBzdHlsZT0iZmlsbDogI2I0YjhkMzsgZmlsbC1ydWxlOiBub256ZXJvOyIvPgo8L3N2Zz4K"/>

        <style>
          *, *::before, *::after {
            margin: 0; padding: 0;
            box-sizing: border-box;
          }

          html, body {
            width: 100%; height: 100%;
          }

          html {
            background-color: oklch(0.994 0 0);
            font-size: 12px;
          }

          body {
            align-items: center;
            color: oklch(0.2511 0.006 258.36);
            display: flex;
            flex-direction: column;
            font-family: "Berkeley Mono", ui-monospace, monospace;
            justify-content: center;
            line-height: 1.33;
            text-align: center;

            @media (min-width: 601px) {
              font-size: 1.5rem;
            }

            @media (max-width: 600px) {
              font-size: 1.25rem;
              padding-left: 2rem;
              padding-right: 2rem;
            }

            figure {
              height: 2rem;

              svg {
                width: 100%; height: 100%;
                fill: currentColor;
              }
            }

            h1 {
              line-height: 1;
              margin-bottom: 2rem;
              margin-top: 2rem;

              @media (min-width: 601px) {
                font-size: 5rem;
              }

              @media (max-width: 600px) {
                font-size: 3rem
              };
            }

            ul {
              display: flex;
              flex-direction: row;
              list-style-type: none;
              gap: 1rem;
              margin-top: 0.5rem;
            }

            a {
              transition: color 0.2s;

              &:not(:hover) {
                color: oklch(0.5487 0.222 260.33);
              }

              &:hover {
                color: oklch(0.4736 0.185 259.89);
              }
            }
          }
        </style>
      </head>

      <body>
        <figure>
          <svg viewBox="0 0 620 200" xmlns="http://www.w3.org/2000/svg">
            <path d="M475 55l0 -30l120 0l0 30l-120 0Zm0 90l-30 0l0 -90l30 0l0 90Zm0 0l120 0l0 30l-120 0l0 -30Zm-90 0l0 30l-120 0l0 -30l120 0Zm0 0l0 -30l-120 0l0 -60l30 0l0 30l120 0l0 60l-30 0Zm-90 -90l0 -30l120 0l0 30l-120 0Zm-150 90l0 30l-120 0l0 -150l120 0l0 30l-90 0l0 90l90 0Zm0 -90l30 0l0 90l-30 0l0 -90Zm60 120l0 -150l30 0l0 150l-30 0Z"/>
          </svg>
        </figure>

        <h1>${safe}</h1>
        <p>Disc database server v${escapeHtml(DISC_VERSION)}</p>

        <ul>
          <li><a href="/ui">Admin UI</a></li>
          <li><a href="/api/openapi.json">OpenAPI spec</a></li>
        </ul>
      </body>
    </html>
  `;
}

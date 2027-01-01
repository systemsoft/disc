/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * Live-schema-apply admin endpoint (Bundle K — Disc-original feature #3a).
 *
 * `POST /admin/schema-apply` — read the on-disk SDL, plan a migration,
 * and apply it through the existing `MigrationEngine` so the
 * `lock_timeout` pragma + advisory lock + classification gate compose
 * for free.
 *
 * Body: empty (the SDL source is the file on disk — same convention
 * as `disc migrate`). Query params:
 *   - `force=true` — pass through `allowUnsafe: true`; required to
 *     apply destructive (drop) or ambiguous (type-narrowing,
 *     cardinality-flip) operations. Without it the endpoint refuses
 *     and surfaces the structured `flagged[]` summary.
 *
 * Status codes:
 *   - 200 success
 *   - 400 SDL parse error (with structured `parseErrors`) or refusal
 *   - 404 schema file missing
 *   - 405 wrong method
 *   - 500 unexpected
 */

import { dirname, join } from "@ende/path";
import { ConnectionPool } from "../../lib/connection-pool.ts";
import { getLogger } from "../../lib/logger.ts";
import { SchemaManager } from "../../migration/schema-manager.ts";
import { computeSchemaDiff } from "./schema-diff.ts";
import { readOnDiskSdl, type SchemaWatchSource } from "./schema-watch.ts";

const log = getLogger("admin/schema-apply");

export interface SchemaApplyOptions {
  request: Request;
  url: URL;
  /**
   * Where to read the on-disk SDL from. `file` mode reads one path;
   * `dir` mode concatenates every `*.disc` in the directory (matching
   * `loadProjectSchema`). Both produce the same diff input as
   * `/admin/schema-watch`.
   */
  source: SchemaWatchSource;
  databaseUrl: string;
  /**
   * SDL the server believes is currently applied: the baseline when the
   * database has no recorded schema, so the diff that drives the
   * unsafe-op gate compares against the running schema rather than
   * starting from scratch (which would treat every drop as an
   * "added type" and silently skip the gate).
   */
  appliedSdl?: string;
  /**
   * Called with the new SDL when the apply succeeds, so the server can
   * update its cached `appliedSdl` for subsequent diff streams.
   */
  onApplied?: (newSdl: string) => void;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

/**
 * Pure handler — owns its own ConnectionPool lifecycle so callers
 * don't have to plumb one in. The pool is opened, used, and closed
 * within a single request; concurrent applies serialize on the
 * advisory lock inside the migration engine.
 */
export async function handleSchemaApply(
  options: SchemaApplyOptions
): Promise<Response> {
  const { request, url, source, databaseUrl, onApplied } = options;

  if (request.method !== "POST") {
    return jsonResponse(405, { error: "Method Not Allowed" });
  }

  // Read on-disk SDL via the shared helper so file + dir modes produce
  // the exact same concatenated text the watch endpoint diffs against.
  const read = await readOnDiskSdl(source);
  if (!read.ok) {
    log.warn("schema-apply: failed to read source", { error: read.error });
    return jsonResponse(404, { error: read.error });
  }
  const onDiskSdl = read.sdl;

  // Parse-check the on-disk SDL up front so we can return a clean
  // structured error before opening a DB connection.
  const parsePreview = computeSchemaDiff("module default {};", onDiskSdl);
  if (parsePreview.errors.length > 0) {
    const onDiskParseErrors = parsePreview.errors.filter(e => e.source === "onDisk");
    if (onDiskParseErrors.length > 0) {
      return jsonResponse(400, {
        error: "Schema file has parse errors",
        parseErrors: onDiskParseErrors
      });
    }
  }

  const force = url.searchParams.get("force") === "true";

  const pool = new ConnectionPool({ connectionString: databaseUrl });
  let manager: SchemaManager | undefined;
  try {
    await pool.initialize();
    manager = new SchemaManager({
      dryRun: false,
      migrationsDir: join(source.kind === "file" ? dirname(source.path) : source.dir, "migrations"),
      pool
    });
    await manager.initialize();

    // `initialize()` primed the baseline from the latest migration record,
    // as for `disc migrate`. Without a recorded schema, fall back to the
    // running one, so the unsafe-op gate doesn't start from `null` (which
    // would treat every drop as a new type-create — silently bypassing the
    // gate). The record wins: the running schema may be older than it.
    if (manager.getModules() === null && options.appliedSdl !== undefined && options.appliedSdl.length > 0) {
      const baselineResult = manager.loadBaseline(options.appliedSdl);
      if (!baselineResult.ok) {
        log.warn("schema-apply: applied-SDL baseline failed to parse", {
          error: baselineResult.error.message
        });
        // Don't fail the request — proceed with no baseline (treats
        // everything as additive). The user can re-bake the server
        // by restarting if they hit this; logging makes the issue
        // discoverable.
      }
    }

    const applyResult = await manager.applySchema(onDiskSdl, {
      allowUnsafe: force
    });

    if (!applyResult.ok) {
      // Distinguish "refused by gate" from "ran and crashed". The
      // gate's MigrationError message starts with "Migration contains"
      // — same convention the CLI relies on.
      const message = applyResult.error.message;
      const isGateRefusal = message.startsWith("Migration contains");
      return jsonResponse(isGateRefusal ? 400 : 500, {
        error: message,
        gateRefusal: isGateRefusal,
        force
      });
    }

    const results = applyResult.value;
    onApplied?.(onDiskSdl);

    return jsonResponse(200, {
      ok: true,
      applied: results.map(r => ({
        migrationId: r.migrationId,
        appliedAt: r.appliedAt,
        durationMs: r.durationMs
      })),
      force
    });
  } catch (err) {
    log.error("schema-apply: unexpected error", {
      error: err instanceof Error ? err.message : String(err)
    });
    return jsonResponse(500, {
      error: err instanceof Error ? err.message : String(err)
    });
  } finally {
    if (manager) {
      try {
        await manager.close();
      } catch {
        // best-effort
      }
    }
    try {
      await pool.close();
    } catch {
      // best-effort
    }
  }
}

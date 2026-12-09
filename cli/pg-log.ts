/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

// ende-lint-ignore-file no-console
/**
 * CLI PgLog Command Implementation - PostgreSQL log viewing functionality
 */

/*** NATIVE ------------------------------------------- ***/

import { join } from "@ende/path";

/*** UTILITY ------------------------------------------ ***/

import { discHome, resolveProjectContext } from "../lib/project-context.ts";

/*** EXPORT ------------------------------------------- ***/

export interface PgLogOptions {
  follow: boolean;
  level: string | undefined;
  lines: number;
  project: string | undefined;
}

export class PgLogCommand {
  /**
   * View and optionally follow PostgreSQL log output.
   */
  async execute(options: PgLogOptions): Promise<void> {
    const project = options.project || this.currentProjectName();
    const logPath = await this.resolveLogPath(project);

    /*** Check if the log file exists ***/
    try {
      await Ende.stat(logPath);
    } catch {
      throw new Error(`No log file found at ${logPath}. Is PostgreSQL running for project "${project}"?`);
    }

    /*** Read the log file ***/
    const content = await Ende.readTextFile(logPath);
    let lines = content.split("\n");

    /*** Filter by level if provided ***/
    if (options.level)
      lines = lines.filter(line => this.filterByLevel(line, options.level!));

    /*** Show last N lines ***/
    const count = options.lines || 50;
    const tail = lines.slice(-count);

    for (const line of tail) {
      console.log(line);
    }

    /*** Follow mode ***/
    if (options.follow) {
      const file = await Ende.open(logPath, { read: true });
      const stat = await file.stat();
      let position = stat.size;

      /*** Seek to end of file ***/
      await file.seek(position, Ende.SeekMode.Start);

      const decoder = new TextDecoder();
      let remainder = "";
      /*** Handle SIGINT to cleanly exit follow mode ***/
      let running = true;

      const handler = () => {
        running = false;
      };

      Ende.addSignalListener("SIGINT", handler);

      try {
        while (running) {
          const buf = new Uint8Array(4096);
          const bytesRead = await file.read(buf);

          if (bytesRead !== null && bytesRead > 0) {
            position += bytesRead;

            const chunk = decoder.decode(buf.subarray(0, bytesRead));
            const text = remainder + chunk;
            const parts = text.split("\n");

            /*** Last element may be incomplete; save it for next iteration ***/
            remainder = parts.pop() || "";

            for (const line of parts) {
              if (options.level) {
                if (this.filterByLevel(line, options.level))
                  console.log(line);
              } else {
                console.log(line);
              }
            }
          } else {
            /*** No new data; wait before polling again ***/
            await new Promise(resolve => setTimeout(resolve, 500));
          }
        }
      } finally {
        Ende.removeSignalListener("SIGINT", handler);
        file.close();
      }
    }
  }

  /*** PRIVATE ------------------------------------------ ***/

  /**
   * Derive the project name from the current working directory.
   */
  private currentProjectName(): string {
    const ctx = resolveProjectContext();
    return ctx?.instanceName || Ende.cwd().split("/").pop() || "default";
  }

  /**
   * Check if a PostgreSQL log line matches the given level filter.
   */
  private filterByLevel(line: string, level: string): boolean {
    const pattern = new RegExp(`^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}.*\\b${level}\\b`, "i");
    return pattern.test(line);
  }

  /**
   * Resolve the PostgreSQL log file for a given project: the newest file the
   * server's logging collector wrote to `data/log/` (one per weekday, see
   * `postgres/config.ts`), else pg_ctl's startup log in `logs/`, which only
   * holds output from before the collector starts.
   */
  private async resolveLogPath(project: string): Promise<string> {
    const instanceDir = join(discHome(), "instances", project);
    const collectorDir = join(instanceDir, "data", "log");
    let newest: { mtime: number; path: string; } | undefined;

    try {
      for await (const entry of Ende.readDir(collectorDir)) {
        if (!entry.isFile || !/^postgresql-.*\.log$/.test(entry.name))
          continue;

        const path = join(collectorDir, entry.name);
        const mtime = (await Ende.stat(path)).mtime?.getTime() ?? 0;

        if (!newest || mtime > newest.mtime)
          newest = { mtime, path };
      }
    } catch (error) {
      if (!(error instanceof Ende.errors.NotFound))
        throw error;
    }

    return newest?.path ?? join(instanceDir, "logs", "postgresql.log");
  }
}

export const pgLogCommand = new PgLogCommand();

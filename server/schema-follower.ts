/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

import { logger } from "../postgres/logger.ts";

import type { MigrationTracker } from "../migration/tracker.ts";
import type { Module } from "../schema/converter.ts";

const POLL_INTERVAL_MS = 1000;

/**
 * Tells a running server when the schema recorded in `disc_migrations` changes,
 * so it answers with what `disc migrate` just applied from another process. The
 * schema in the record when it starts is not reported: the server has already
 * loaded its own.
 */
export class SchemaFollower {
  private polling = false;
  private timer?: ReturnType<typeof setInterval>;
  private version: string | null = null;

  constructor(private tracker: MigrationTracker, private onChange: (modules: Module[]) => void | Promise<void>) {}

  async start(): Promise<void> {
    this.version = await this.tracker.getSchemaVersion();
    this.timer = setInterval(() => void this.poll(), POLL_INTERVAL_MS);
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private async poll(): Promise<void> {
    if (this.polling)
      return;

    this.polling = true;

    try {
      /*** Read before the schema, so a change between the two is picked up by the next poll ***/
      const version = await this.tracker.getSchemaVersion();

      if (version === this.version)
        return;

      const modules = await this.tracker.getLatestSchemaModules();

      if (!modules.ok)
        throw modules.error;

      /*** Stopped while this was reading ***/
      if (this.timer === undefined)
        return;

      if (modules.value !== null)
        await this.onChange(modules.value);

      this.version = version;
    } catch (error) {
      /*** Tried again at the next poll ***/
      logger.debug(`schema reload failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.polling = false;
    }
  }
}

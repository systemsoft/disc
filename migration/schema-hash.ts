/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/*** IMPORT ------------------------------------------- ***/

import { crypto } from "@ende/crypto";
import { encodeHex } from "@ende/encoding";

/*** UTILITY ------------------------------------------ ***/

import { normalizeModules, type Module } from "../schema/converter.ts";

/*** EXPORT ------------------------------------------- ***/

/**
 * The hash that identifies a schema: `disc_migrations.schema_hash`, and the
 * `SCHEMA_EPOCH` of a generated client. It is the same for modules as parsed,
 * normalized or read back from `schema_modules`, whose jsonb reorders keys.
 */
export function schemaHash(modules: Module[]): string {
  const content = JSON.stringify(normalizeModules(modules), (_key, value) =>
    value && typeof value === "object" && !Array.isArray(value) ?
      Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1)) :
      value);
  return encodeHex(crypto.subtle.digestSync("SHA-256", new TextEncoder().encode(content)));
}

/**
 * What `schema_hash` was up to v2026.12.12: a 32-bit hash that only depended
 * on how many modules the schema has. It can't tell whether a schema changed.
 */
export function legacySchemaHash(moduleCount: number): string {
  let hash = 0;
  for (const char of JSON.stringify(Array(moduleCount).fill({})))
    hash = ((hash << 5) - hash + char.charCodeAt(0)) | 0;
  return Math.abs(hash).toString(36);
}

/*** Whether `hash` has the form of a legacy one: at most six base-36 digits. ***/
export function isLegacySchemaHash(hash: string): boolean {
  return /^[0-9a-z]{1,6}$/.test(hash);
}

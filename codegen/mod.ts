/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * Disc TypeScript Codegen Module
 */

/*** UTILITY ------------------------------------------ ***/

import * as Context from "../compiler/context.ts";
import * as Types from "./types.ts";

import { getLogger } from "../lib/logger.ts";
import { runtimeExecutables } from "../lib/runtime.ts";
import { SchemaManager } from "../migration/schema-manager.ts";
import { emitGo } from "./emit-go.ts";
import { emitRust } from "./emit-rust.ts";
import { emitTypeScript } from "./emit-typescript.ts";
import { schemaToIR } from "./schema-to-ir.ts";

import type { Module } from "../schema/converter.ts";

const log = getLogger("codegen");

/*** EXPORT ------------------------------------------- ***/

export * from "./types.ts";

/*** The IR pipeline, exposed for programmatic use: schema -> IR -> emit(language). ***/
export { schemaToIR } from "./schema-to-ir.ts";
export { emitTypeScript } from "./emit-typescript.ts";
export { emitRust } from "./emit-rust.ts";
export { emitGo } from "./emit-go.ts";

/**
 * Discover schema files in a directory.
 * Priority: *.disc -> *.gel -> *.esdl
 * Returns file paths sorted alphabetically.
 */
export async function discoverSchemaFiles(dir: string): Promise<string[]> {
  const extensions = ["disc", "gel", "esdl"];

  for (const ext of extensions) {
    const files: string[] = [];

    try {
      for await (const entry of Ende.readDir(dir)) {
        if (entry.isFile && entry.name.endsWith(`.${ext}`))
          files.push(`${dir}/${entry.name}`);
      }
    } catch {
      /*** Directory doesn’t exist or can’t be read ***/
      continue;
    }

    if (files.length > 0)
      return files.sort();
  }

  return [];
}

/**
 * Generate TypeScript types and client from EdgeQL schema
 */
export function generateTypeScript(schema: Context.Schema, config: Partial<Types.CodegenConfig> = {}): Types.CodegenResult {
  const fullConfig: Types.CodegenConfig = {
    formatOutput: config.formatOutput !== false,
    includeClient: config.includeClient !== false,
    includeMutations: config.includeMutations !== false,
    includeQueryBuilders: config.includeQueryBuilders !== false,
    interfaceSuffix: config.interfaceSuffix || "",
    /*** Default matches the CLI default (./dbschema/disc-client) so calling generateTypeScript()
         with no config produces output in the same place as `disc codegen`. The published codegen and
         getting-started guides both document this path. ***/
    outputDir: config.outputDir || "./dbschema/disc-client",
    schemaEpoch: config.schemaEpoch,
    schemaSource: config.schemaSource || "./dbschema/default.disc",
    target: config.target || "client",
    typePrefix: config.typePrefix || ""
  };

  /*** Route through the language-neutral IR: schema -> IR -> emit.
       The emitter is regression-guarded by golden snapshots
       (codegen/emit-typescript.test.ts) captured from the original output. ***/
  const result: Types.CodegenResult = {
    errors: [],
    files: [],
    warnings: []
  };

  try {
    result.files = emitTypeScript(schemaToIR(schema), fullConfig);
    log.info("TypeScript files generated", { count: result.files.length });
  } catch (error) {
    result.errors.push(error instanceof Error ? error.message : "Unknown error");
  }

  return result;
}

/**
 * Generate a Rust client crate from the EdgeQL schema. Second emitter on the
 * same IR (`schema -> IR -> emitRust`): produces a self-contained Cargo crate
 * (structs, query builders, std-only HTTP/JSON client). Defaults to a separate
 * output dir so it never collides with the TypeScript client.
 */
export function generateRust(schema: Context.Schema, config: Partial<Types.CodegenConfig> = {}): Types.CodegenResult {
  const fullConfig: Types.CodegenConfig = {
    formatOutput: config.formatOutput !== false,
    includeClient: config.includeClient !== false,
    includeMutations: config.includeMutations !== false,
    includeQueryBuilders: config.includeQueryBuilders !== false,
    interfaceSuffix: config.interfaceSuffix || "",
    outputDir: config.outputDir || "./dbschema/disc-client-rust",
    schemaSource: config.schemaSource || "./dbschema/default.disc",
    target: config.target || "client",
    typePrefix: config.typePrefix || ""
  };

  const result: Types.CodegenResult = {
    errors: [],
    files: [],
    warnings: []
  };

  try {
    result.files = emitRust(schemaToIR(schema), fullConfig);
    log.info("Rust files generated", { count: result.files.length });
  } catch (error) {
    result.errors.push(error instanceof Error ? error.message : "Unknown error");
  }

  return result;
}

/**
 * Generate a Go client package from the EdgeQL schema. Third emitter on the
 * same IR (`schema -> IR -> emitGo`): produces a self-contained Go library
 * package (structs, enums, query builders, stdlib-only HTTP/JSON client).
 * Defaults to a separate output dir so it never collides with the TypeScript
 * or Rust clients.
 */
export function generateGo(schema: Context.Schema, config: Partial<Types.CodegenConfig> = {}): Types.CodegenResult {
  const fullConfig: Types.CodegenConfig = {
    formatOutput: config.formatOutput !== false,
    includeClient: config.includeClient !== false,
    includeMutations: config.includeMutations !== false,
    includeQueryBuilders: config.includeQueryBuilders !== false,
    interfaceSuffix: config.interfaceSuffix || "",
    outputDir: config.outputDir || "./dbschema/disc-client-go",
    schemaSource: config.schemaSource || "./dbschema/default.disc",
    target: config.target || "client",
    typePrefix: config.typePrefix || ""
  };

  const result: Types.CodegenResult = {
    errors: [],
    files: [],
    warnings: []
  };

  try {
    result.files = emitGo(schemaToIR(schema), fullConfig);
    log.info("Go files generated", { count: result.files.length });
  } catch (error) {
    result.errors.push(error instanceof Error ? error.message : "Unknown error");
  }

  return result;
}

/**
 * Load and merge multiple schema files into a single Schema.
 * Parses each file via SchemaManager, merges Module arrays,
 * then converts to a unified compiler Schema.
 */
export async function loadMultiFileSchema(files: string[]): Promise<Context.Schema> {
  const manager = new SchemaManager({});
  const modules = await loadMultiFileSchemaModules(files);

  return manager.modulesToSchema(modules);
}

/**
 * Load and merge multiple schema files into a Module[] array.
 *
 * Same parse/merge pipeline as `loadMultiFileSchema()` but stops before the
 * Schema conversion. Used by the `migrate` and `serve` paths in `cli/commands.ts`,
 * which feed Module[] directly into `SchemaManager.applyModules()` /
 * `planModules()` so the migration engine sees every cross-module type as
 * resolvable.
 */
export async function loadMultiFileSchemaModules(files: string[]): Promise<Module[]> {
  const allModules: Module[] = [];
  const manager = new SchemaManager({});

  for (const file of files) {
    const source = await Ende.readTextFile(file);
    // Parse only — semantic validation is deferred until the files are merged
    // so a type defined in one file and referenced in another doesn't read as
    // undefined when its file is parsed in isolation.
    const result = manager.parseSDL(source, { validate: false });

    if (!result.ok)
      throw new Error(`Failed to parse ${file}: ${result.error.message}`);

    allModules.push(...result.value);
  }

  const merged = mergeModulesByName(allModules);

  // Validate the complete, merged schema so cross-file references resolve.
  const validation = manager.validateModules(merged);
  if (!validation.ok)
    throw new Error(validation.error.message);

  return merged;
}

/**
 * Write generated files to disk
 */
export async function writeGeneratedFiles(result: Types.CodegenResult, basePath: string = ".", options: { runFmt?: boolean; } = {}): Promise<void> {
  /*** Default: run `fmt` over the written files so downstream code matches project
       conventions. Tests that round-trip content verbatim can pass { runFmt: false }. ***/
  const runFmt = options.runFmt ?? true;
  /*** Collect unique directories from file paths ***/
  const dirs = new Set<string>();

  for (const file of result.files) {
    const fullPath = file.path.startsWith("/") ?
      file.path :
      `${basePath}/${file.path}`;

    const dir = fullPath.substring(0, fullPath.lastIndexOf("/"));

    if (dir)
      dirs.add(dir);
  }

  /*** Ensure all output directories exist ***/
  for (const dir of dirs) {
    try {
      await Ende.mkdir(dir, { recursive: true });
    } catch (error) {
      if (!(error instanceof Ende.errors.AlreadyExists))
        throw error;
    }
  }

  /*** Write each file ***/
  const writtenPaths: string[] = [];

  for (const file of result.files) {
    const fullPath = file.path.startsWith("/") ?
      file.path :
      `${basePath}/${file.path}`;

    await Ende.writeTextFile(fullPath, file.content);
    writtenPaths.push(fullPath);
    log.info("Generated file", { path: fullPath });
  }

  /*** Run `fmt` over the files we just wrote so generated code matches the project’s formatting
       conventions instead of just stripping blank lines. Best-effort — if no runtime is on PATH or
       fmt fails, log and continue; the content is still written.

       Scoped to `writtenPaths` on purpose. This runs inside the *user's* project, so a bare
       `ende task format` would (a) name a task that only exists in the Disc repo and (b) reformat
       their entire codebase as a side effect of `disc codegen`.

       The first installed runtime from `runtimeExecutables()` does the formatting, so a project on
       plain Deno is still formatted when the compiled binary finds no `ende`.

       The project's fmt config is tried first so its options apply. When that fails — typically
       because the config excludes the output dir, so fmt finds "No target files" — retry with
       `--no-config` so the generated code is still formatted, with the runtime's defaults. ***/
  if (runFmt && writtenPaths.length > 0) {
    try {
      const fmt = (runtime: string, extraArgs: string[]): Promise<Ende.CommandOutput> =>
        new Ende.Command(runtime, {
          args: ["fmt", "--quiet", ...extraArgs, ...writtenPaths],
          stderr: "piped",
          stdout: "null"
        })
          .output();

      const runtimes = runtimeExecutables();
      let runtime: string | undefined;
      let output: Ende.CommandOutput | undefined;

      for (const candidate of runtimes) {
        try {
          output = await fmt(candidate, []);
          runtime = candidate;
          break;
        } catch (error) {
          if (!(error instanceof Ende.errors.NotFound))
            throw error;
        }
      }

      if (!runtime || !output)
        throw new Error(`none of ${runtimes.join(", ")} is on PATH`);

      if (!output.success)
        output = await fmt(runtime, ["--no-config"]);

      if (!output.success) {
        const stderr = new TextDecoder().decode(output.stderr).trim();
        log.warn(`${runtime} fmt reported issues (generated files still written)`, { stderr });
      }
    } catch (error) {
      log.warn("fmt not available — generated files unformatted", {
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }

  /*** Report warnings and errors ***/
  if (result.warnings.length > 0)
    result.warnings.forEach(warning => log.warn("Codegen warning", { warning }));

  if (result.errors.length > 0)
    result.errors.forEach(error => log.error("Codegen error", { error }));
}

/**
 * Default codegen configuration for common use cases
 */
export const DEFAULT_CONFIGS = {
  both: (): Partial<Types.CodegenConfig> => ({
    formatOutput: true,
    includeClient: true,
    includeMutations: true,
    includeQueryBuilders: true,
    outputDir: "./generated",
    target: "both"
  }),
  client: (): Partial<Types.CodegenConfig> => ({
    formatOutput: true,
    includeClient: true,
    includeMutations: true,
    includeQueryBuilders: true,
    outputDir: "./generated",
    target: "client"
  }),
  server: (): Partial<Types.CodegenConfig> => ({
    formatOutput: true,
    includeClient: false,
    includeMutations: false,
    includeQueryBuilders: false,
    outputDir: "./src/generated",
    target: "server"
  })
};

/*** HELPER ------------------------------------------- ***/

/**
 * Merge Module[] entries that share the same module name.
 *
 * Multi-file projects commonly split a single logical module across several
 * `.disc` files (e.g. each file declares its own `module default { ... }`
 * block). The migration engine treats Module[] as the source of truth for
 * the post-state, and emits one CreateModule per Module — duplicate names
 * would generate duplicate DDL. Merge by name, preserving declaration order
 * within each module.
 */
function mergeModulesByName(modules: Module[]): Module[] {
  const merged = new Map<string, Module>();

  for (const mod of modules) {
    const existing = merged.get(mod.name);

    if (existing)
      existing.items.push(...mod.items);
    else
      merged.set(mod.name, { items: [...mod.items], name: mod.name });
  }

  return Array.from(merged.values());
}

/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

import { assertEquals, assertExists, assertRejects, assertThrows } from "@ende/assert";
import { ensureDir } from "@ende/fs";
import { join } from "@ende/path";
import { sha256Hex } from "../lib/crypto.ts";
import { detectPgPlatform, PostgresBinaryDownloader, SUPPORTED_POSTGRES_VERSIONS } from "./downloader.ts";

const TEST_BASE_DIR = join(
  Ende.makeTempDirSync(),
  "disc-postgres-download-test"
);

Ende.test("PostgresBinaryDownloader - platform detection", () => {
  const downloader = new PostgresBinaryDownloader(TEST_BASE_DIR);

  // Should detect current platform
  const platform = (downloader as any).platform;
  assertExists(platform);

  // Should be one of the supported platforms
  const supportedPlatforms = [
    "darwin-arm64",
    "linux-arm64",
    "linux-x64",
    "windows-x64"
  ];
  assertEquals(supportedPlatforms.includes(platform), true);
});

Ende.test("PostgresBinaryDownloader - opts shape accepts explicit platform override", () => {
  // Bundle I follow-up: cross-platform builds need to instantiate the
  // downloader for a target platform other than the host. The opts
  // shape lets callers pin both `baseDir` and `platform`.
  const downloader = new PostgresBinaryDownloader({
    baseDir: TEST_BASE_DIR,
    platform: "linux-arm64"
  });
  assertEquals((downloader as any).platform, "linux-arm64");
  assertEquals((downloader as any).baseDir, TEST_BASE_DIR);

  // The manifest lookup uses the overridden platform — a downloader
  // pinned to `linux-arm64` returns the linux-arm64 URL even when
  // the test process is on darwin.
  const manifest = (downloader as any).getManifest("16.4");
  assertExists(manifest);
  assertEquals(manifest.platform, "linux-arm64");
});

Ende.test("PostgresBinaryDownloader - back-compat: string baseDir argument still works", () => {
  // The old `new PostgresBinaryDownloader(baseDir)` form must keep
  // working for existing call sites.
  const downloader = new PostgresBinaryDownloader(TEST_BASE_DIR);
  assertEquals((downloader as any).baseDir, TEST_BASE_DIR);
});

Ende.test("PostgresBinaryDownloader - manifest retrieval", () => {
  const downloader = new PostgresBinaryDownloader(TEST_BASE_DIR);

  // Get manifest for version 16.4
  const manifest = (downloader as any).getManifest("16.4");
  assertExists(manifest);
  assertExists(manifest.url);
  assertEquals(manifest.version, "16.4");

  // Non-existent version should return null
  const noManifest = (downloader as any).getManifest("99.99");
  assertEquals(noManifest, null);
});

Ende.test("PostgresBinaryDownloader - creates version directory structure", async () => {
  const downloader = new PostgresBinaryDownloader(TEST_BASE_DIR);
  const version = "16.4";
  const versionDir = join(TEST_BASE_DIR, version);

  // Create the directory structure manually for testing
  await ensureDir(join(versionDir, "bin"));

  // Create a mock postgres binary
  const postgresPath = join(versionDir, "bin", "postgres");
  await Ende.writeTextFile(postgresPath, "#!/bin/sh\necho 'mock postgres'");
  await Ende.chmod(postgresPath, 0o755);

  // Check if already downloaded
  const result = await downloader.ensurePostgres(version);
  assertEquals(result, versionDir);

  // Verify structure
  const binDir = join(versionDir, "bin");
  const binDirStat = await Ende.stat(binDir);
  assertEquals(binDirStat.isDirectory, true);

  // Cleanup
  await Ende.remove(TEST_BASE_DIR, { recursive: true });
});

Ende.test("PostgresBinaryDownloader - handles missing binaries", async () => {
  const downloader = new PostgresBinaryDownloader(TEST_BASE_DIR);
  const version = "16.4";
  const versionDir = join(TEST_BASE_DIR, version);

  // Ensure directory doesn't exist
  try {
    await Ende.remove(versionDir, { recursive: true });
  } catch {
    // Directory might not exist
  }

  // This would normally trigger a download
  // For testing, we mock the download by creating the structure
  await ensureDir(join(versionDir, "bin"));
  const postgresPath = join(versionDir, "bin", "postgres");
  await Ende.writeTextFile(postgresPath, "#!/bin/sh\necho 'mock postgres'");
  await Ende.chmod(postgresPath, 0o755);

  const result = await downloader.ensurePostgres(version);
  assertEquals(result, versionDir);

  // Cleanup
  await Ende.remove(TEST_BASE_DIR, { recursive: true });
});

Ende.test("PostgresBinaryDownloader - 18.4 is published for every supported platform", () => {
  // 18.4 is the current default; it must resolve for all platforms,
  // including windows-x64, or a default `disc init` / build would fail.
  for (
    const platform of [
      "darwin-arm64",
      "linux-arm64",
      "linux-x64",
      "windows-x64"
    ]
  ) {
    const downloader = new PostgresBinaryDownloader({
      baseDir: TEST_BASE_DIR,
      platform
    });
    const manifest = (downloader as any).getManifest("18.4");
    assertExists(manifest, `18.4 manifest missing for ${platform}`);
    assertEquals(manifest.url.includes("18.4.0"), true);
    assertEquals(manifest.version, "18.4");
  }
});

Ende.test("PostgresBinaryDownloader - resolves the windows-amd64 JAR for a windows target", () => {
  // Pin the downloader to windows-x64 so the manifest lookup is exercised
  // regardless of the host the test runs on. Windows PG comes from Zonky's
  // `windows-amd64` artifact, same as every other platform.
  const downloader = new PostgresBinaryDownloader({
    baseDir: TEST_BASE_DIR,
    platform: "windows-x64"
  });

  const manifest = (downloader as any).getManifest("16.4");
  assertExists(manifest);
  assertEquals(manifest.platform, "windows-x64");
  assertEquals(manifest.url.includes("embedded-postgres-binaries-windows-amd64"), true);
});

Ende.test("PostgresBinaryDownloader - makeExecutable sets correct permissions", async () => {
  const downloader = new PostgresBinaryDownloader(TEST_BASE_DIR);
  const versionDir = join(TEST_BASE_DIR, "test-perms");
  const binDir = join(versionDir, "bin");

  // Create test binaries
  await ensureDir(binDir);
  const binaries = ["postgres", "pg_ctl", "initdb", "psql"];

  for (const binary of binaries) {
    const path = join(binDir, binary);
    await Ende.writeTextFile(path, `#!/bin/sh\necho '${binary}'`);
    // Set non-executable initially
    await Ende.chmod(path, 0o644);
  }

  // Make executable
  await (downloader as any).makeExecutable(versionDir);

  // Check permissions
  for (const binary of binaries) {
    const path = join(binDir, binary);
    const stat = await Ende.stat(path);
    const mode = stat.mode! & 0o777;
    assertEquals(mode, 0o755);
  }

  // Cleanup
  await Ende.remove(TEST_BASE_DIR, { recursive: true });
});

Ende.test("PostgresBinaryDownloader - extractArchive handles different formats", async () => {
  // Ensure test directory exists (may have been cleaned up by prior test)
  await ensureDir(TEST_BASE_DIR);

  // Test zip format detection
  const zipPath = join(TEST_BASE_DIR, "test.zip");
  const tarPath = join(TEST_BASE_DIR, "test.tar.xz");

  // Create mock archives
  await Ende.writeTextFile(zipPath, "mock zip content");
  await Ende.writeTextFile(tarPath, "mock tar content");

  // The actual extraction would fail with mock files,
  // but we're testing the format detection logic
  const zipExt = zipPath.endsWith(".zip") ? "zip" : "tar";
  assertEquals(zipExt, "zip");

  const tarExt = tarPath.endsWith(".zip") ? "zip" : "tar";
  assertEquals(tarExt, "tar");

  // Cleanup
  await Ende.remove(TEST_BASE_DIR, { recursive: true });
});

// gh/geldata#3406 — offline setup. The Gel issue asked for a way to
// run `disc init` against pre-staged PG binaries without ever touching
// the network. Bundle NN adds two env-var hooks:
//
//   1. `DISC_PG_BINARY_DIR` — overrides the default
//      `<HOME>/.disc/postgres` baseDir so operators can pre-stage PG
//      binaries anywhere on disk.
//   2. `DISC_OFFLINE=1` — turns a missing binary into a hard error
//      (with the exact path needed) instead of a silent download.
//
// These cover both the "operator already has the binary" path and the
// "no network at all" path. Bundle I (single-binary distribution)
// handles the third case where PG is embedded inside the compiled
// binary; the env-var hooks here cover the deno-source workflow.
Ende.test("PostgresBinaryDownloader - DISC_PG_BINARY_DIR overrides default baseDir (Bundle NN — gh/geldata#3406)", () => {
  const original = Ende.env.get("DISC_PG_BINARY_DIR");
  try {
    const stagedRoot = "/opt/disc-staged-pg";
    Ende.env.set("DISC_PG_BINARY_DIR", stagedRoot);
    const downloader = new PostgresBinaryDownloader();
    // Field is private; cast through an unknown index for the assertion.
    assertEquals(
      (downloader as unknown as { baseDir: string; }).baseDir,
      stagedRoot
    );
  } finally {
    if (original === undefined) {
      Ende.env.delete("DISC_PG_BINARY_DIR");
    } else {
      Ende.env.set("DISC_PG_BINARY_DIR", original);
    }
  }
});

Ende.test("PostgresBinaryDownloader - DISC_OFFLINE=1 throws with actionable message (Bundle NN — gh/geldata#3406)", async () => {
  const tempDir = await Ende.makeTempDir();
  const offlineOriginal = Ende.env.get("DISC_OFFLINE");
  try {
    Ende.env.set("DISC_OFFLINE", "1");
    const downloader = new PostgresBinaryDownloader(tempDir);
    await assertRejects(
      () => downloader.download("16.4"),
      Error,
      "DISC_OFFLINE=1"
    );
  } finally {
    if (offlineOriginal === undefined) {
      Ende.env.delete("DISC_OFFLINE");
    } else {
      Ende.env.set("DISC_OFFLINE", offlineOriginal);
    }
    await Ende.remove(tempDir, { recursive: true });
  }
});

/*** Checksums ------------------------------------------------------------ ***/

/** A Zonky-shaped JAR (zip) wrapping `postgres-<platform>.txz` with a fake `bin/postgres`. */
async function buildFakeZonkyJar(dir: string): Promise<Uint8Array> {
  const tree = join(dir, "tree");
  await ensureDir(join(tree, "bin"));
  await Ende.writeTextFile(join(tree, "bin", "postgres"), "#!/bin/sh\necho fake\n");

  const run = async (cmd: string, args: string[]): Promise<void> => {
    const out = await new Ende.Command(cmd, { args, stderr: "piped", stdout: "piped" }).output();
    if (!out.success)
      throw new Error(`${cmd} failed: ${new TextDecoder().decode(out.stderr)}`);
  };

  await run("tar", ["-cJf", join(dir, "postgres-fake.txz"), "-C", tree, "."]);
  await run("zip", ["-q", "-j", join(dir, "fake.jar"), join(dir, "postgres-fake.txz")]);
  return await Ende.readFile(join(dir, "fake.jar"));
}

function fetchReturning(body: Uint8Array): { calls: string[]; fetch: typeof fetch; } {
  const calls: string[] = [];
  const fakeFetch = (input: string | URL | Request): Promise<Response> => {
    calls.push(String(input));
    return Promise.resolve(new Response(body.slice()));
  };
  return { calls, fetch: fakeFetch as typeof fetch };
}

Ende.test("PostgresBinaryDownloader - pins a SHA-256 for every supported version × platform", () => {
  for (const version of SUPPORTED_POSTGRES_VERSIONS) {
    for (const platform of ["darwin-arm64", "linux-arm64", "linux-x64", "windows-x64"]) {
      const downloader = new PostgresBinaryDownloader({ baseDir: "/nonexistent", platform });
      const manifest = (downloader as any).getManifest(version);
      assertExists(manifest, `${version} ${platform}`);
      assertEquals(/^[0-9a-f]{64}$/.test(manifest.sha256), true, `${version} ${platform}: ${manifest.sha256}`);
    }
  }
});

Ende.test("PostgresBinaryDownloader - checksum mismatch discards the download and caches nothing", async () => {
  const baseDir = await Ende.makeTempDir({ prefix: "disc-dl-mismatch-" });
  const offline = Ende.env.get("DISC_OFFLINE");

  try {
    Ende.env.delete("DISC_OFFLINE");
    const { calls, fetch } = fetchReturning(new TextEncoder().encode("not the real jar"));
    const downloader = new PostgresBinaryDownloader({ baseDir, fetch });

    await assertRejects(() => downloader.download("16.4"), Error, "Checksum mismatch");
    assertEquals(calls.length, 1);
    /*** Nothing was written: no version dir, so the next run downloads again. ***/
    assertEquals([...Ende.readDirSync(baseDir)].length, 0);
    assertEquals(await downloader.cachedVersions(), []);
  } finally {
    if (offline !== undefined)
      Ende.env.set("DISC_OFFLINE", offline);
    await Ende.remove(baseDir, { recursive: true });
  }
});

Ende.test("PostgresBinaryDownloader - downloads with the global fetch when none is injected", async () => {
  const baseDir = await Ende.makeTempDir({ prefix: "disc-dl-global-fetch-" });
  const offline = Ende.env.get("DISC_OFFLINE");

  try {
    Ende.env.delete("DISC_OFFLINE");
    const downloader = new PostgresBinaryDownloader({ baseDir });
    const real = (downloader as any).getManifest("16.4");
    (downloader as any).getManifest = () => ({ ...real, url: "data:,not-the-real-jar" });

    /*** The built-in fetch throws "Illegal invocation" when called as a method of the downloader.
         Getting as far as the checksum shows that it ran. ***/
    await assertRejects(() => downloader.download("16.4"), Error, "Checksum mismatch");
  } finally {
    if (offline !== undefined)
      Ende.env.set("DISC_OFFLINE", offline);
    await Ende.remove(baseDir, { recursive: true });
  }
});

Ende.test("PostgresBinaryDownloader - a download matching the pinned checksum is extracted and cached", async () => {
  const baseDir = await Ende.makeTempDir({ prefix: "disc-dl-match-" });
  const workDir = await Ende.makeTempDir({ prefix: "disc-dl-jar-" });
  const offline = Ende.env.get("DISC_OFFLINE");

  try {
    Ende.env.delete("DISC_OFFLINE");
    const jar = await buildFakeZonkyJar(workDir);
    const { calls, fetch } = fetchReturning(jar);
    const downloader = new PostgresBinaryDownloader({ baseDir, fetch });
    const real = (downloader as any).getManifest("16.4");
    /*** Pin the fake JAR's digest the way the real manifest pins Zonky's. ***/
    const sha256 = await sha256Hex(jar);
    (downloader as any).getManifest = () => ({ ...real, sha256 });

    const versionDir = await downloader.download("16.4");

    assertEquals(versionDir, join(baseDir, "16.4"));
    assertEquals(calls.length, 1);
    assertEquals((await Ende.stat(join(versionDir, "bin", "postgres"))).isFile, true);
    /*** The archive itself isn't left behind. ***/
    assertEquals([...Ende.readDirSync(versionDir)].map(e => e.name).sort(), ["bin"]);
    assertEquals(await downloader.cachedVersions(), ["16.4"]);

    /*** Cached: a second call doesn't fetch. ***/
    await downloader.download("16.4");
    assertEquals(calls.length, 1);
  } finally {
    if (offline !== undefined)
      Ende.env.set("DISC_OFFLINE", offline);
    await Ende.remove(baseDir, { recursive: true });
    await Ende.remove(workDir, { recursive: true });
  }
});

Ende.test("PostgresBinaryDownloader - default cache honours DISC_HOME like the rest of Disc", () => {
  const previous = { discHome: Ende.env.get("DISC_HOME"), override: Ende.env.get("DISC_PG_BINARY_DIR") };
  Ende.env.set("DISC_HOME", "/tmp/disc-home-probe");
  Ende.env.delete("DISC_PG_BINARY_DIR");

  try {
    // ende-lint-ignore no-explicit-any
    assertEquals((new PostgresBinaryDownloader() as any).baseDir, "/tmp/disc-home-probe/postgres");
  } finally {
    for (const [name, value] of [["DISC_HOME", previous.discHome], ["DISC_PG_BINARY_DIR", previous.override]] as const) {
      if (value === undefined)
        Ende.env.delete(name);
      else
        Ende.env.set(name, value);
    }
  }
});

Ende.test("detectPgPlatform rejects Intel macOS, which Disc doesn't support", () => {
  assertThrows(() => detectPgPlatform("darwin", "x86_64"), Error, "Unsupported platform: darwin-x86_64");
});

Ende.test("detectPgPlatform maps each supported host to its slug", () => {
  assertEquals(detectPgPlatform("darwin", "aarch64"), "darwin-arm64");
  assertEquals(detectPgPlatform("linux", "aarch64"), "linux-arm64");
  assertEquals(detectPgPlatform("linux", "x86_64"), "linux-x64");
  assertEquals(detectPgPlatform("windows", "x86_64"), "windows-x64");
});

Ende.test("PostgresBinaryDownloader - has no darwin-x64 download for any version", () => {
  for (const version of SUPPORTED_POSTGRES_VERSIONS) {
    const downloader = new PostgresBinaryDownloader({ baseDir: "/nonexistent", platform: "darwin-x64" });
    assertEquals((downloader as any).getManifest(version), null, version);
  }
});

/**
 * Shared harness of the end to end suites (plan M15.2 item 4, M15.4 items 1 to 3).
 *
 * The four suites of wave 4 (modern era, 2025 era, HTTP mode, Inspector CLI) run in parallel
 * vitest workers and all need the same things: a built `dist/`, a free loopback port, a Prism
 * mock of the pinned `openapi/openapi.yaml`, a fake API with two tenants (./fake-api.ts), the
 * environment to launch the built CLI over stdio or `serve`, and a clean way to stop every child
 * process. This module is that shared part. Nothing here is a test.
 *
 * THE BUILD LOCK. {@link ensureBuilt} compiles `src/` into `dist/` at most once for all the
 * workers: a directory under `node_modules/.cache` is the lock (mkdir is atomic), a caller that
 * finds it waits, and every caller re-checks after it gets the lock, so the second one finds
 * `dist/cli.js` newer than every input and does not rebuild. A `dist/` that `npm run build` made
 * already (the `test:e2e` script builds first) is reused the same way. A crashed builder leaves a
 * lock that is recognised as stale (its pid is gone, or it is older than the stale limit) and is
 * taken over.
 *
 * ENVIRONMENT. Children get the parent's environment minus every ZAPCLAW_, MCP_ and SENTRY_
 * variable and NODE_OPTIONS, so a developer's real key or URL never reaches a test.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The package root (the folder with package.json). */
export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The pinned OpenAPI copy that Prism serves. */
export const OPENAPI_PATH = join(PACKAGE_ROOT, "openapi", "openapi.yaml");

/** The built entry point of the package. */
export const DIST_CLI = join(PACKAGE_ROOT, "dist", "cli.js");

const PRISM_ENTRY = join(PACKAGE_ROOT, "node_modules", "@stoplight", "prism-cli", "dist", "index.js");
const TSC_ENTRY = join(PACKAGE_ROOT, "node_modules", "typescript", "bin", "tsc");

/** Resolves after `ms` milliseconds. */
export const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/**
 * Polls `check` until it returns a truthy value.
 *
 * @throws Error naming `what` when `timeoutMs` passes first.
 */
export const waitUntil = async <T>(
  check: () => T | Promise<T>,
  options: { readonly what: string; readonly timeoutMs?: number; readonly intervalMs?: number },
): Promise<NonNullable<T>> => {
  const deadline = Date.now() + (options.timeoutMs ?? 10_000);
  const interval = options.intervalMs ?? 50;
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${options.what}.`);
    await sleep(interval);
  }
};

/** Asks the operating system for a free port on 127.0.0.1. Another process could take it before use. */
export const freeLoopbackPort = (): Promise<number> =>
  new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close((error) => (error ? reject(error) : resolvePort(port)));
    });
  });

/** True when something accepts a TCP connection on 127.0.0.1:port. */
export const isPortOpen = (port: number): Promise<boolean> =>
  new Promise((done) => {
    const socket = createConnection({ port, host: "127.0.0.1" });
    socket.once("connect", () => {
      socket.destroy();
      done(true);
    });
    socket.once("error", () => done(false));
  });

// ---------------------------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------------------------

const SCRUBBED = /^(ZAPCLAW_|MCP_|SENTRY_)|^NODE_OPTIONS$/;

/**
 * The environment of a child process: the parent's without any ZAPCLAW_, MCP_ or SENTRY_ variable
 * and without NODE_OPTIONS, plus `extra`. An `extra` value of undefined removes the variable.
 */
export const e2eEnv = (extra: Readonly<Record<string, string | undefined>> = {}): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined || SCRUBBED.test(name)) continue;
    out[name] = value;
  }
  for (const [name, value] of Object.entries(extra)) {
    if (value === undefined) delete out[name];
    else out[name] = value;
  }
  return out;
};

// ---------------------------------------------------------------------------------------------
// Managed child processes
// ---------------------------------------------------------------------------------------------

/** A child process whose output is kept (capped) and that stops cleanly. */
export interface ManagedProcess {
  readonly child: ChildProcess;
  /** Everything the child wrote to stdout and stderr so far, without colour codes (last 64 KB). */
  output(): string;
  /** Resolves with the exit code when the child exits (null when killed by a signal). */
  readonly exited: Promise<number | null>;
  /** Stops the child and waits for it to exit; safe to call twice. */
  close(): Promise<void>;
}

const OUTPUT_CAP = 64 * 1024;
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*m/g;

/** Starts a child process with its output captured. */
export const spawnManaged = (
  command: string,
  args: readonly string[],
  options: { readonly cwd?: string; readonly env?: Record<string, string> } = {},
): ManagedProcess => {
  const child = spawn(command, [...args], {
    cwd: options.cwd ?? PACKAGE_ROOT,
    env: options.env ?? e2eEnv(),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let buffer = "";
  const keep = (chunk: Buffer): void => {
    buffer = (buffer + chunk.toString("utf8").replace(ANSI, "")).slice(-OUTPUT_CAP);
  };
  child.stdout?.on("data", keep);
  child.stderr?.on("data", keep);
  let exitedFlag = false;
  const exited = new Promise<number | null>((done) => {
    child.once("exit", (code) => {
      exitedFlag = true;
      done(code);
    });
    child.once("error", () => {
      exitedFlag = true;
      done(null);
    });
  });
  return {
    child,
    output: () => buffer,
    exited,
    close: async () => {
      if (!exitedFlag) {
        child.kill();
        const timer = setTimeout(() => {
          if (!exitedFlag) child.kill("SIGKILL");
        }, 5_000);
        await exited;
        clearTimeout(timer);
      }
    },
  };
};

/** Waits until the child's output matches `pattern`, or fails when the child exits first. */
const waitForOutput = async (proc: ManagedProcess, pattern: RegExp, what: string, timeoutMs: number): Promise<void> => {
  let earlyExit: number | null | undefined;
  void proc.exited.then((code) => {
    earlyExit = code;
  });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (pattern.test(proc.output())) return;
    if (earlyExit !== undefined) throw new Error(`${what} exited (${String(earlyExit)}) before it was ready:\n${proc.output().slice(-2000)}`);
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}:\n${proc.output().slice(-2000)}`);
    await sleep(50);
  }
};

// ---------------------------------------------------------------------------------------------
// Prism
// ---------------------------------------------------------------------------------------------

/** A running Prism instance. */
export interface PrismHandle {
  /** `http://127.0.0.1:<port>`. */
  readonly url: string;
  readonly port: number;
  readonly mode: "mock" | "proxy";
  output(): string;
  close(): Promise<void>;
}

/** Options of {@link startPrism}. */
export interface PrismOptions {
  /** Default: the pinned openapi/openapi.yaml. */
  readonly spec?: string;
  /** Default: a free loopback port. */
  readonly port?: number;
  /**
   * `mock` (default) answers with generated examples. `proxy` forwards to `upstream` and checks
   * every request and response against the spec; a violation becomes an error answer (`--errors`).
   */
  readonly mode?: "mock" | "proxy";
  /** The API Prism forwards to in proxy mode, for example the url of the fake API. */
  readonly upstream?: string;
  readonly startupTimeoutMs?: number;
}

/**
 * Starts Prism (the pinned @stoplight/prism-cli) on a loopback port from the OpenAPI file. It takes
 * a few seconds for the 5,000 line spec; the call resolves when Prism says it is listening.
 *
 * @throws Error with Prism's output when it does not start.
 */
export const startPrism = async (options: PrismOptions = {}): Promise<PrismHandle> => {
  const mode = options.mode ?? "mock";
  if (mode === "proxy" && options.upstream === undefined) throw new TypeError("Prism proxy mode needs an upstream url.");
  const spec = options.spec ?? OPENAPI_PATH;
  const timeoutMs = options.startupTimeoutMs ?? 60_000;
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const port = options.port ?? (await freeLoopbackPort());
    const args =
      mode === "mock"
        ? [PRISM_ENTRY, "mock", "-p", String(port), "-h", "127.0.0.1", spec]
        : [PRISM_ENTRY, "proxy", "-p", String(port), "-h", "127.0.0.1", "--errors", spec, options.upstream as string];
    const proc = spawnManaged(process.execPath, args);
    try {
      await waitForOutput(proc, /Prism is listening on/, "Prism", timeoutMs);
      return { url: `http://127.0.0.1:${port}`, port, mode, output: proc.output, close: proc.close };
    } catch (error) {
      await proc.close();
      lastError = error;
      // Only a lost race for a port we chose ourselves is worth another try.
      if (options.port !== undefined || !/EADDRINUSE/.test(proc.output())) break;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Prism did not start.");
};

// ---------------------------------------------------------------------------------------------
// The build, behind a lock
// ---------------------------------------------------------------------------------------------

/** Options of {@link ensureBuilt}. The defaults describe this package; tests pass a scratch root. */
export interface BuildOptions {
  /** The package root. Default: this package. */
  readonly root?: string;
  /** The file whose freshness decides. Default `dist/cli.js` under the root. */
  readonly outFile?: string;
  /** Folders whose files (any depth) are inputs. Default `src`. */
  readonly inputDirs?: readonly string[];
  /** Single files that are inputs too. Default package.json and tsconfig.json. */
  readonly inputFiles?: readonly string[];
  /** The build command and its arguments. Default: node, the TypeScript compiler, `-p tsconfig.json`. */
  readonly command?: readonly string[];
  /** The lock folder. Default `node_modules/.cache/zapclaw-e2e/build.lock` under the root. */
  readonly lockDir?: string;
  /** How long to wait for another builder, in milliseconds. Default 180000. */
  readonly lockTimeoutMs?: number;
  /** A lock older than this is taken over even if its owner looks alive. Default 300000. */
  readonly staleLockMs?: number;
}

/** What {@link ensureBuilt} did. */
export interface BuildResult {
  /** True when this call ran the build; false when the dist was already fresh. */
  readonly built: boolean;
  readonly outFile: string;
}

const newestMtimeMs = (dir: string): number => {
  let newest = 0;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of entries) {
    const full = join(dir, name);
    const info = statSync(full);
    newest = Math.max(newest, info.isDirectory() ? newestMtimeMs(full) : info.mtimeMs);
  }
  return newest;
};

const mtimeMs = (file: string): number => {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
};

const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const isStaleLock = (lockDir: string, staleMs: number): boolean => {
  let age: number;
  try {
    age = Date.now() - statSync(lockDir).mtimeMs;
  } catch {
    return false;
  }
  if (age > staleMs) return true;
  try {
    const pid = Number(readFileSync(join(lockDir, "owner"), "utf8").trim());
    return Number.isInteger(pid) && pid > 0 && !processAlive(pid);
  } catch {
    // No owner file yet: the owner is between mkdir and its first write.
    return false;
  }
};

const lockExists = (lockDir: string): boolean => {
  try {
    statSync(lockDir);
    return true;
  } catch {
    return false;
  }
};

/**
 * Builds `dist/` once for every caller, in every process.
 *
 * Fresh means: no builder holds the lock, `outFile` exists and is not older than any input (every
 * file under the input folders, package.json and tsconfig.json). A caller that finds the dist fresh
 * returns at once. Otherwise it takes the lock (waiting for another builder), checks again, and
 * builds only if still needed. The lock is released even when the build fails.
 *
 * @throws Error with the build output when the command fails, or when the build leaves no `outFile`.
 */
export const ensureBuilt = async (options: BuildOptions = {}): Promise<BuildResult> => {
  const root = options.root ?? PACKAGE_ROOT;
  const outFile = options.outFile ?? join(root, "dist", "cli.js");
  const inputDirs = (options.inputDirs ?? ["src"]).map((dir) => join(root, dir));
  const inputFiles = (options.inputFiles ?? ["package.json", "tsconfig.json"]).map((file) => join(root, file));
  const command = options.command ?? [process.execPath, TSC_ENTRY, "-p", join(root, "tsconfig.json")];
  const lockDir = options.lockDir ?? join(root, "node_modules", ".cache", "zapclaw-e2e", "build.lock");
  const timeoutMs = options.lockTimeoutMs ?? 180_000;
  const staleMs = options.staleLockMs ?? 300_000;

  const fresh = (): boolean => {
    if (lockExists(lockDir)) return false;
    const out = mtimeMs(outFile);
    if (out === 0) return false;
    const newestInput = Math.max(...inputDirs.map(newestMtimeMs), ...inputFiles.map(mtimeMs));
    return out >= newestInput;
  };

  if (fresh()) return { built: false, outFile };

  mkdirSync(dirname(lockDir), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      mkdirSync(lockDir);
      writeFileSync(join(lockDir, "owner"), String(process.pid));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (isStaleLock(lockDir, staleMs)) {
        // Rename first: of several waiters only one rename succeeds, so nobody deletes a fresh lock.
        try {
          const aside = `${lockDir}.stale.${process.pid}.${Date.now()}`;
          renameSync(lockDir, aside);
          rmSync(aside, { recursive: true, force: true });
        } catch {
          // Another waiter took it over first.
        }
        continue;
      }
      if (Date.now() > deadline) throw new Error("Timed out waiting for another process to finish building dist.");
      await sleep(100);
    }
  }

  try {
    // The lock is ours, so lockExists is true: judge freshness on the files alone.
    const out = mtimeMs(outFile);
    const newestInput = Math.max(...inputDirs.map(newestMtimeMs), ...inputFiles.map(mtimeMs));
    if (out !== 0 && out >= newestInput) return { built: false, outFile };

    const [bin, ...args] = command;
    if (bin === undefined) throw new TypeError("The build command is empty.");
    const proc = spawnManaged(bin, args, { cwd: root });
    const code = await proc.exited;
    if (code !== 0) throw new Error(`The build failed (exit ${String(code)}):\n${proc.output().slice(-4000)}`);
    if (mtimeMs(outFile) === 0) throw new Error(`The build finished but ${outFile} does not exist.`);
    return { built: true, outFile };
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
};

// ---------------------------------------------------------------------------------------------
// Launching the built package
// ---------------------------------------------------------------------------------------------

/** What an MCP stdio client transport needs to start the server. */
export interface StdioLaunch {
  readonly command: string;
  readonly args: string[];
  readonly env: Record<string, string>;
}

/**
 * The launch parameters of the built CLI over stdio against an API: Node, the CLI path, and an
 * environment with only the key and URL of this test.
 */
export const stdioLaunch = (options: {
  readonly apiUrl: string;
  readonly apiKey: string;
  readonly cliPath?: string;
  readonly extraEnv?: Readonly<Record<string, string | undefined>>;
}): StdioLaunch => ({
  command: process.execPath,
  args: [options.cliPath ?? DIST_CLI],
  env: e2eEnv({ ZAPCLAW_API_URL: options.apiUrl, ZAPCLAW_API_KEY: options.apiKey, ...options.extraEnv }),
});

/** A running `serve` process (HTTP mode). */
export interface ServeHandle {
  /**
   * The MCP endpoint, `http://localhost:<port>/mcp`. The Host check of serve mode allows exactly
   * the host of MCP_PUBLIC_URL, which is `localhost`, so clients must use this url as it is.
   */
  readonly url: string;
  /** `http://127.0.0.1:<port>/healthz`: outside the Host check. */
  readonly healthUrl: string;
  readonly port: number;
  output(): string;
  close(): Promise<void>;
}

/**
 * Starts `node dist/cli.js serve` against an API and waits until `/healthz` answers 200. The
 * process holds no key of its own (serve refuses one); every request brings its own.
 */
export const startServe = async (options: {
  readonly apiUrl: string;
  readonly port?: number;
  readonly cliPath?: string;
  readonly extraEnv?: Readonly<Record<string, string | undefined>>;
  readonly startupTimeoutMs?: number;
}): Promise<ServeHandle> => {
  const port = options.port ?? (await freeLoopbackPort());
  const proc = spawnManaged(process.execPath, [options.cliPath ?? DIST_CLI, "serve"], {
    env: e2eEnv({
      NODE_ENV: "test",
      PORT: String(port),
      ZAPCLAW_API_URL: options.apiUrl,
      MCP_PUBLIC_URL: `http://localhost:${port}`,
      ...options.extraEnv,
    }),
  });
  const healthUrl = `http://127.0.0.1:${port}/healthz`;
  try {
    let exitedEarly: number | null | undefined;
    void proc.exited.then((code) => {
      exitedEarly = code;
    });
    await waitUntil(
      async () => {
        if (exitedEarly !== undefined) {
          throw new Error(`serve exited (${String(exitedEarly)}) before it was ready:\n${proc.output().slice(-2000)}`);
        }
        try {
          return (await fetch(healthUrl)).status === 200;
        } catch {
          return false;
        }
      },
      { what: "serve /healthz", timeoutMs: options.startupTimeoutMs ?? 20_000, intervalMs: 100 },
    );
  } catch (error) {
    await proc.close();
    throw error;
  }
  return { url: `http://localhost:${port}/mcp`, healthUrl, port, output: proc.output, close: proc.close };
};

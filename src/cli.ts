#!/usr/bin/env node
/**
 * The command line entry of the ZapClaw WhatsApp MCP server: `zapclaw-whatsapp-mcp` (plan M12.2,
 * M12.3, M15.1).
 *
 * COMMANDS.
 * - no argument, or `stdio`: the local package over stdio (M12.2).
 * - `serve`: the remote endpoint over HTTP (M12.3), the command of the container image.
 * - `--version` and `--help`: print and exit. Anything else prints the usage on stderr and exits 2,
 *   without echoing the argument (someone may paste a key there).
 *
 * STDIO STARTUP (M12.2).
 * 1. config.ts reads the environment. A base URL that is not https (only http://localhost and
 *    http://127.0.0.1 are allowed) exits 1. A key that does not start with zc_agent_ exits 1 at once
 *    with exactly NOT_AGENT_KEY_MESSAGE on stderr, before any network call.
 * 2. Without a usable key (none set, both set, a missing, empty or unreadable key file, a malformed
 *    key) the server starts keyless: all eleven tools with assistant `_meta`, every call answers
 *    KEY_SETUP with the reason, so registries, catalogs and the Inspector can probe it.
 * 3. With an agent key, GET /api/v1/key runs once, bounded to STARTUP_PROBE_TIMEOUT_MS (5 s) in all,
 *    the 503 retry of the client included. Success lists the tools of the key's scopes with the
 *    `_meta` of its mode; a rejected key (401, or a standard key) starts keyless with the reason
 *    (expired or revoked); anything else (offline, timeout, 5xx, 429) lists all eleven and every
 *    call validates the key first (server.ts, auth kind `deferred`).
 * 4. Per process: a random 32 hex `X-ZapClaw-Run` and a random 32 byte requestState codec secret
 *    ({@link newProcessSecrets}). Neither is written anywhere.
 *
 * SERVE (M12.3). config.ts refuses to load while ZAPCLAW_API_KEY or ZAPCLAW_API_KEY_FILE is set,
 * and in production without MCP_PUBLIC_URL and MCP_STATE_SECRET. The app is http/app.ts
 * `createServeApp` with the authenticator of http/auth.ts `authenticatorFromServeConfig` (agent
 * keys, 60 s cache) and the server factory of server.ts over TOOLS. Sentry starts only with
 * SENTRY_DSN (http/sentry.ts). JSON logs go to stdout; a startup failure is one JSON line on stderr
 * and exit 1. In production the app trusts one proxy hop (the platform proxy in front of the
 * container), so the probe limit of http/auth.ts is kept per client address and not per proxy.
 *
 * SERVE, STAGE 2 (M13.2). ZAPCLAW_INTERNAL_API_URL and MCP_INTROSPECT_SECRET, both or neither,
 * switch it on; one without the other, a secret of another shape or a reused secret stops the
 * start. With them the same authenticator also takes OAuth access tokens through the introspection
 * verifier (http/introspection.ts), every 401 names the Protected Resource Metadata, and the app
 * serves that document. The `listening` line says `stage: 2`. When the introspection cannot
 * answer (a refused secret, switched off, offline, 5xx), one `introspection_unavailable` line with
 * its cause goes to stdout at most once a minute, with the count of the ones held back, also
 * without ZAPCLAW_MCP_DEBUG, because every OAuth request fails with 503 until it is fixed. Without
 * the two variables serve is exactly stage 1.
 *
 * SERVE, OPENAI DOMAIN CHALLENGE. OPENAI_APPS_CHALLENGE, optional, holds the domain verification
 * token of OpenAI's plugin portal; with it the app answers GET /.well-known/openai-apps-challenge
 * with that token as plain text, and without it that path is a 404. A value that is not one token
 * of 8 to 512 visible ASCII characters stops the start. A new token needs only the variable and a
 * restart of the service, no release.
 *
 * SECRECY.
 * - stdout carries only JSON-RPC over stdio. Every log line goes to stderr, carries metadata only
 *   (never a message, a body, a header value or a key), and console.log, info and debug are routed
 *   to stderr, redacted, from before the key check until the server closes, so a stray log line of
 *   a dependency (also one written during the startup probe) cannot corrupt the stream.
 * - The key lives in a Secret and in the closure of each API client. As a last line, every byte
 *   this module writes (JSON-RPC on stdout, lines on stderr) passes a redaction of the key, in
 *   case some text that came back from the API (an error message) quotes it.
 * - ZAPCLAW_MCP_DEBUG=1 adds one line per REST call: method, route template (never the raw path,
 *   which holds a phone number), status, duration, tool name and the API request id.
 */
import { randomBytes } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { Writable as WritableStream } from "node:stream";
import { pathToFileURL } from "node:url";
import { format } from "node:util";
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import { createApiClient, type RequestContext } from "./api/client.js";
import { fetchKeyInfo, type KeyInfoResult } from "./api/keyInfo.js";
import { OPERATIONS } from "./api/operations.js";
import { approvalHostModeFor } from "./approval.js";
import {
  AGENT_KEY_PREFIX,
  ConfigError,
  NOT_AGENT_KEY_MESSAGE,
  STATE_SECRET_BYTES,
  SecretBytes,
  loadServeConfig,
  loadStdioConfig,
  type Env,
  type Secret,
  type ServeConfig,
  type StdioConfig,
} from "./config.js";
import { hashKey, type AuthEvent } from "./http/auth.js";
import { createHoldStateCodec } from "./safety/state.js";
import { SERVER_NAME, createServerFactory, serverAuthFromProbe, type CredentialBinding, type ServerAuth } from "./server.js";
import { TOOLS, TOOL_ORDER } from "./toolOrder.js";

/** The whole time the startup key probe may take, retry included (plan M12.2 step 3). */
export const STARTUP_PROBE_TIMEOUT_MS = 5_000;

/** Bytes of the per process run id: 32 lowercase hex characters. */
export const RUN_ID_BYTES = 16;

/** The prefix of every stderr line of the stdio package. */
export const LOG_PREFIX = `${SERVER_NAME}:`;

/** Replaces the key wherever an output line would carry it. */
export const REDACTED = "[redacted]";

/** Exit code of a refused configuration or a failed start. */
export const EXIT_FAILURE = 1;

/** Exit code of an unknown command line. */
export const EXIT_USAGE = 2;

/** Serve, stage 2: the shortest gap between two `introspection_unavailable` lines. */
export const INTROSPECTION_WARN_INTERVAL_MS = 60_000;

/** The usage text. It never repeats what the user typed. */
export const USAGE = [
  `Usage: ${SERVER_NAME} [stdio | serve | --version | --help]`,
  "",
  "  stdio      Serve MCP over stdin and stdout (the default).",
  "  serve      Serve MCP over HTTP at /mcp (the remote endpoint).",
  "  --version  Print the package version.",
  "  --help     Print this text.",
  "",
  "Configuration comes from the environment only: ZAPCLAW_API_KEY or ZAPCLAW_API_KEY_FILE,",
  "ZAPCLAW_API_URL (optional) and ZAPCLAW_MCP_DEBUG=1 for request metadata on stderr.",
].join("\n");

/** The run id and requestState codec secret of one process (plan M12.2 step 4). */
export interface ProcessSecrets {
  /** `X-ZapClaw-Run`: 32 lowercase hex characters. */
  readonly runId: string;
  /** The requestState codec key: 32 random bytes, redacted in every serialization. */
  readonly stateSecret: SecretBytes;
}

/**
 * Draws the run id and the codec secret of one process from the system random source.
 *
 * @param random Test seam; node:crypto randomBytes by default.
 */
export const newProcessSecrets = (random: (size: number) => Buffer = randomBytes): ProcessSecrets => ({
  runId: random(RUN_ID_BYTES).toString("hex"),
  stateSecret: new SecretBytes(random(STATE_SECRET_BYTES)),
});

/** Options of {@link runCli}. Every field has the real process value as its default. */
export interface CliOptions {
  /** The arguments after the script, `process.argv.slice(2)` by default. */
  readonly argv?: readonly string[] | undefined;
  readonly env?: Env | undefined;
  readonly stdin?: Readable | undefined;
  readonly stdout?: Writable | undefined;
  readonly stderr?: Writable | undefined;
  /** The fetch of every REST call; the global fetch, read at call time, by default. */
  readonly fetch?: typeof fetch | undefined;
  /** The package version; package.json by default. */
  readonly version?: string | undefined;
  /** Test seam for the startup probe bound; STARTUP_PROBE_TIMEOUT_MS by default. */
  readonly probeTimeoutMs?: number | undefined;
  /** The run id and codec secret; {@link newProcessSecrets} by default. */
  readonly processSecrets?: ProcessSecrets | undefined;
  /**
   * Route console.log, info and debug to stderr from before the key check until the stdio server
   * closes; a startup that fails restores the console before it returns. Default: true when
   * stdout is the process stdout, which is the JSON-RPC stream.
   */
  readonly guardConsole?: boolean | undefined;
  /** Serve only: where to listen instead of PORT on 0.0.0.0 (tests listen on port 0). */
  readonly listen?: { readonly port: number; readonly host?: string | undefined } | undefined;
}

/** A running stdio server. */
export interface StdioRun {
  readonly kind: "stdio";
  /** The `X-ZapClaw-Run` of this process. */
  readonly runId: string;
  /** What the startup decided: keyless, key (probe succeeded) or deferred (probe did not finish). */
  readonly auth: ServerAuth["kind"];
  /** Closes the connection and restores console. */
  close(): Promise<void>;
}

/** A listening serve app. */
export interface ServeRun {
  readonly kind: "serve";
  readonly port: number;
  close(): Promise<void>;
}

/** What {@link runCli} did. */
export type CliRun = { readonly kind: "exit"; readonly exitCode: number } | StdioRun | ServeRun;

// ---------------------------------------------------------------------------------------------
// Output helpers
// ---------------------------------------------------------------------------------------------

/** Builds the redaction of a set of secret strings; an empty set leaves text unchanged. */
export const redactorFor = (secrets: readonly string[]): ((text: string) => string) => {
  const list = [...new Set(secrets.filter((secret) => secret.length >= 8))].sort((a, b) => b.length - a.length);
  if (list.length === 0) return (text) => text;
  return (text) => {
    let out = text;
    for (const secret of list) if (out.includes(secret)) out = out.split(secret).join(REDACTED);
    return out;
  };
};

/** The texts to redact for a key: the key, and its body without the prefix. */
const keySecrets = (key: Secret | undefined): string[] => {
  if (key === undefined) return [];
  const text = key.reveal();
  return [text, text.slice(AGENT_KEY_PREFIX.length)];
};

/**
 * A writable that redacts every chunk before it reaches `target`. The stdio transport writes one
 * whole serialized message per write, so a secret is never split across two chunks.
 */
class RedactingWritable extends WritableStream {
  readonly #target: Writable;
  readonly #redact: (text: string) => string;

  constructor(target: Writable, redact: (text: string) => string) {
    super({ decodeStrings: false });
    this.#target = target;
    this.#redact = redact;
    target.on("error", (error: Error) => this.destroy(error));
  }

  override _write(chunk: unknown, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
    this.#target.write(this.#redact(text), (error?: Error | null) => callback(error ?? null));
  }
}

/** The name of an error, safe for a log line (its message may name a URL or a peer). */
const errorName = (error: unknown): string => {
  const name = error instanceof Error ? error.name : "NonError";
  return /^[A-Za-z0-9_]{1,64}$/.test(name) ? name : "Error";
};

/**
 * Routes console.log, info, debug, dir and table to `write`, and warn, error and trace through
 * the same redaction. Returns the function that restores the originals.
 */
const guardConsoleOutput = (write: (line: string) => void): (() => void) => {
  const names = ["log", "info", "debug", "warn", "error", "trace", "dir", "table"] as const;
  const saved = names.map((name) => [name, console[name]] as const);
  for (const name of names) {
    (console as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => write(format(...args));
  }
  return () => {
    for (const [name, original] of saved) (console as unknown as Record<string, unknown>)[name] = original;
  };
};

/** Reads the version of package.json, one level above both src/cli.ts and dist/cli.js. */
export const readPackageVersion = (): string => {
  const parsed: unknown = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const version = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>)["version"] : undefined;
  if (typeof version !== "string" || version === "") throw new Error("package.json has no version.");
  return version;
};

// ---------------------------------------------------------------------------------------------
// Debug metadata of REST calls
// ---------------------------------------------------------------------------------------------

/** Route templates of the REST operations, most specific first. */
const ROUTES: readonly { readonly template: string; readonly pattern: RegExp }[] = OPERATIONS.map((op) => ({
  template: op.path,
  pattern: new RegExp(`^${op.path.replace(/\{[^}]+\}/g, "[^/]+")}/?$`),
}));

/** The template of a REST path, or `other`. Never the raw path, which may hold a phone number. */
export const routeTemplateOf = (url: string): string => {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return "other";
  }
  return ROUTES.find((route) => route.pattern.test(pathname))?.template ?? "other";
};

/** What one REST call contributes to a debug line. */
export interface RequestMetadata {
  readonly method: string;
  readonly route: string;
  readonly status?: number | undefined;
  readonly durationMs: number;
  readonly tool?: string | undefined;
  readonly requestId?: string | undefined;
  readonly error?: string | undefined;
}

const KNOWN_TOOLS: ReadonlySet<string> = new Set(TOOL_ORDER);
const METHODS: ReadonlySet<string> = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

/**
 * Wraps a fetch so each call reports its metadata. Only fixed vocabularies and shapes pass: a
 * method of the five, a route template, a tool of TOOL_ORDER and a request id of safe characters.
 */
export const metadataFetch = (base: typeof fetch | undefined, report: (meta: RequestMetadata) => void): typeof fetch =>
  (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const started = performance.now();
    const rawMethod = (init?.method ?? "GET").toUpperCase();
    const method = METHODS.has(rawMethod) ? rawMethod : "OTHER";
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const route = routeTemplateOf(url);
    const toolHeader = new Headers(init?.headers).get("x-zapclaw-tool") ?? undefined;
    const tool = toolHeader !== undefined && KNOWN_TOOLS.has(toolHeader) ? toolHeader : undefined;
    const elapsed = (): number => Math.round(performance.now() - started);
    const emit = (meta: RequestMetadata): void => {
      try {
        report(meta);
      } catch {
        // Reporting never breaks a call.
      }
    };
    try {
      const response = await (base ?? globalThis.fetch)(input, init);
      const id = response.headers.get("x-request-id");
      emit({
        method,
        route,
        status: response.status,
        durationMs: elapsed(),
        tool,
        requestId: id !== null && /^[A-Za-z0-9._-]{1,64}$/.test(id) ? id : undefined,
      });
      return response;
    } catch (error) {
      emit({ method, route, durationMs: elapsed(), tool, error: errorName(error) });
      throw error;
    }
  }) as typeof fetch;

/** One human readable debug line of the stdio package. */
const describeMetadata = (meta: RequestMetadata): string => {
  const outcome = meta.status === undefined ? `failed (${meta.error ?? "Error"})` : String(meta.status);
  const extras = [meta.tool === undefined ? "" : `tool ${meta.tool}`, meta.requestId === undefined ? "" : `request ${meta.requestId}`]
    .filter((part) => part !== "")
    .join(", ");
  return `debug: ${meta.method} ${meta.route} ${outcome} in ${meta.durationMs} ms${extras === "" ? "" : ` (${extras})`}`;
};

// ---------------------------------------------------------------------------------------------
// stdio
// ---------------------------------------------------------------------------------------------

/** The stderr line of the startup decision. Fixed texts and enum values only. */
const startupLine = (auth: ServerAuth, probe: KeyInfoResult | undefined, config: StdioConfig): string => {
  if (auth.kind === "key") {
    const scopes = auth.access.scopes.length === 0 ? "none" : auth.access.scopes.join(", ");
    return `AI agent key checked: ${auth.access.mode} mode, scopes ${scopes}.`;
  }
  if (auth.kind === "deferred") {
    const kind = probe !== undefined && !probe.ok ? probe.failure.kind : "unreachable";
    return `The key check gave no answer about access (${kind}). All eleven tools are listed and each call checks the key.`;
  }
  if (auth.reason !== undefined) return `${auth.reason} Every tool answers KEY_SETUP.`;
  return config.key.status === "setup"
    ? `${config.key.detail} Every tool answers KEY_SETUP.`
    : "No usable AI agent key. Every tool answers KEY_SETUP.";
};

const runStdio = async (options: CliOptions, version: string): Promise<CliRun> => {
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;

  let config: StdioConfig;
  try {
    config = loadStdioConfig(env);
  } catch (error) {
    const text = error instanceof ConfigError ? error.message : `The configuration could not be read (${errorName(error)}).`;
    stderr.write(`${LOG_PREFIX} ${text}\n`);
    return { kind: "exit", exitCode: EXIT_FAILURE };
  }
  if (config.key.status === "not_agent_key") {
    // Exactly the message of plan M12.2, with nothing added, and before any network call.
    stderr.write(`${NOT_AGENT_KEY_MESSAGE}\n`);
    return { kind: "exit", exitCode: EXIT_FAILURE };
  }

  const key = config.key.status === "ready" ? config.key.key : undefined;
  const redact = redactorFor(keySecrets(key));
  const log = (text: string): void => {
    try {
      stderr.write(redact(`${LOG_PREFIX} ${text}\n`));
    } catch {
      // A closed stderr never stops the server.
    }
  };
  // The console guard goes in as soon as the redaction exists, before the key probe: a dependency
  // that logs during the probe (the fetch layer, a debug hook) must not reach the JSON-RPC stream
  // nor print the key. Every path out of this function after this line restores it, except the
  // running server, whose close does.
  const guard = options.guardConsole ?? stdout === process.stdout;
  const restoreConsole = guard ? guardConsoleOutput((line) => log(line)) : () => undefined;
  try {
    const secrets = options.processSecrets ?? newProcessSecrets();
    const fetchImpl = config.debug ? metadataFetch(options.fetch, (meta) => log(describeMetadata(meta))) : options.fetch;

    let auth: ServerAuth;
    let probe: KeyInfoResult | undefined;
    if (key === undefined) {
      const reason = config.key.status === "setup" && config.key.reason !== "no_key" ? config.key.detail : undefined;
      auth = { kind: "keyless", reason };
    } else {
      const keyText = key.reveal();
      const binding: CredentialBinding = {
        createClient: (context: RequestContext) =>
          createApiClient({
            baseUrl: config.apiUrl,
            credential: { kind: "agentKey", key: keyText },
            transport: { kind: "stdio", runId: secrets.runId },
            packageVersion: version,
            context,
            ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }),
          }),
        credentialId: keyText,
        holdState: createHoldStateCodec({
          secret: secrets.stateSecret.reveal(),
          credential: { kind: "agent_key", id: hashKey(key) },
        }),
      };
      const limit = options.probeTimeoutMs ?? STARTUP_PROBE_TIMEOUT_MS;
      if (config.debug) log(`debug: checking the key at ${config.apiUrl} within ${limit} ms.`);
      probe = await fetchKeyInfo(binding.createClient({}), { timeoutMs: limit, signal: AbortSignal.timeout(limit) });
      auth = serverAuthFromProbe(probe, binding);
    }
    log(startupLine(auth, probe, config));

    const factory = createServerFactory({
      version,
      auth,
      transport: "stdio",
      approvalHostMode: approvalHostModeFor(config.apiUrl),
      tools: TOOLS,
    });
    const wire = new StdioServerTransport(options.stdin ?? process.stdin, new RedactingWritable(stdout, redact));
    const handle = serveStdio(factory, { transport: wire, onerror: (error) => log(`protocol error (${errorName(error)}).`) });
    let closed = false;
    return {
      kind: "stdio",
      runId: secrets.runId,
      auth: auth.kind,
      close: async () => {
        if (closed) return;
        closed = true;
        try {
          await handle.close();
        } finally {
          restoreConsole();
        }
      },
    };
  } catch (error) {
    restoreConsole();
    throw error;
  }
};

// ---------------------------------------------------------------------------------------------
// serve
// ---------------------------------------------------------------------------------------------

const runServe = async (options: CliOptions, version: string): Promise<CliRun> => {
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const line = (target: Writable, level: string, msg: string, fields: Record<string, string | number | boolean> = {}): void => {
    try {
      target.write(`${JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields })}\n`);
    } catch {
      // A broken stream never stops the service.
    }
  };

  let config: ServeConfig;
  try {
    config = loadServeConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) {
      line(stderr, "error", "startup_failed", { code: error.code, variable: error.variable, message: error.message });
    } else {
      line(stderr, "error", "startup_failed", { error: errorName(error) });
    }
    return { kind: "exit", exitCode: EXIT_FAILURE };
  }

  try {
    const [{ createServeApp, listenServeApp }, auth, { initSentry }] = await Promise.all([
      import("./http/app.js"),
      import("./http/auth.js"),
      import("./http/sentry.js"),
    ]);
    const sentryOn = initSentry({ env, release: `${SERVER_NAME}@${version}` });
    const sentry = sentryOn ? await import("@sentry/node") : undefined;
    const fetchImpl = config.debug
      ? metadataFetch(options.fetch, (meta) => line(stdout, "info", "api_request", { ...compact(meta) }))
      : options.fetch;
    // Stage 2: an introspection that cannot answer fails every OAuth request, so its cause is
    // logged even without debug, at most once per INTROSPECTION_WARN_INTERVAL_MS.
    const unavailable = { lastAt: Number.NEGATIVE_INFINITY, held: 0 };
    const warnUnavailable = (event: AuthEvent): void => {
      const at = Date.now();
      if (at - unavailable.lastAt < INTROSPECTION_WARN_INTERVAL_MS) {
        unavailable.held += 1;
        return;
      }
      line(stdout, "error", "introspection_unavailable", {
        cause: event.introspection ?? "unexpected",
        heldBack: unavailable.held,
      });
      unavailable.lastAt = at;
      unavailable.held = 0;
    };
    const onEvent =
      config.debug || config.oauth !== undefined
        ? (event: AuthEvent): void => {
            if (config.debug) line(stdout, "info", "auth", { ...compact(event) });
            if (event.reason === "auth_unavailable") warnUnavailable(event);
          }
        : undefined;
    const authenticator = auth.authenticatorFromServeConfig(config, {
      packageVersion: version,
      ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }),
      ...(onEvent === undefined ? {} : { onEvent }),
    });
    const app = createServeApp({
      config,
      authenticate: auth.toHttpAuthenticator(authenticator),
      createFactory: (serverOptions) => createServerFactory({ ...serverOptions, tools: TOOLS }),
      version,
      log: (text) => {
        try {
          stdout.write(`${text}\n`);
        } catch {
          // A broken log stream never breaks a request.
        }
      },
      onError: (error) => {
        sentry?.captureException(error);
      },
      ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }),
    });
    // The platform proxy in front of the container is the one trusted hop (see the module comment).
    if (config.production) app.set("trust proxy", 1);
    const port = options.listen?.port ?? config.port;
    const listening = await listenServeApp(app, port, options.listen?.host ?? "0.0.0.0");
    line(stdout, "info", "listening", { port: listening.port, version, stage: config.oauth === undefined ? 1 : 2 });
    let closed = false;
    return {
      kind: "serve",
      port: listening.port,
      close: async () => {
        if (closed) return;
        closed = true;
        await listening.close();
      },
    };
  } catch (error) {
    const code = error !== null && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
    line(stderr, "error", "startup_failed", {
      error: errorName(error),
      ...(typeof code === "string" && /^[A-Z_]{1,32}$/.test(code) ? { code } : {}),
    });
    return { kind: "exit", exitCode: EXIT_FAILURE };
  }
};

/** Drops undefined fields and keeps only strings, numbers and booleans. */
const compact = (value: object): Record<string, string | number | boolean> => {
  const out: Record<string, string | number | boolean> = {};
  for (const [name, field] of Object.entries(value)) {
    if (typeof field === "string" || typeof field === "number" || typeof field === "boolean") out[name] = field;
  }
  return out;
};

// ---------------------------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------------------------

/**
 * Runs one command line. Returns how it ended (`exit`) or the running server; it never calls
 * process.exit, so tests drive it in process.
 */
export const runCli = async (options: CliOptions = {}): Promise<CliRun> => {
  const argv = options.argv ?? process.argv.slice(2);
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const [command, ...rest] = argv;
  if (rest.length > 0 || (command !== undefined && !["stdio", "serve", "--version", "-v", "--help", "-h"].includes(command))) {
    stderr.write(`${USAGE}\n`);
    return { kind: "exit", exitCode: EXIT_USAGE };
  }
  if (command === "--help" || command === "-h") {
    stdout.write(`${USAGE}\n`);
    return { kind: "exit", exitCode: 0 };
  }
  let version: string;
  try {
    version = options.version ?? readPackageVersion();
  } catch (error) {
    stderr.write(`${LOG_PREFIX} The package version could not be read (${errorName(error)}).\n`);
    return { kind: "exit", exitCode: EXIT_FAILURE };
  }
  if (command === "--version" || command === "-v") {
    stdout.write(`${version}\n`);
    return { kind: "exit", exitCode: 0 };
  }
  return command === "serve" ? runServe(options, version) : runStdio(options, version);
};

/** The real process: run, then exit with the code, keep the server alive, or stop on a signal. */
const main = async (): Promise<void> => {
  const run = await runCli();
  if (run.kind === "exit") {
    process.exitCode = run.exitCode;
    return;
  }
  const stop = (): void => {
    void run.close().finally(() => process.exit(0));
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  if (run.kind === "stdio") {
    // The MCP stdio binding: exit promptly once the client closes stdin. The timer is unref'd, so
    // it only fires when something else still holds the process open.
    const leave = (): void => {
      void run.close().finally(() => setTimeout(() => process.exit(0), 200).unref());
    };
    process.stdin.once("end", leave);
    process.stdin.once("close", leave);
  }
};

/** True when this file is the script node runs (also through an npm bin symlink). */
const isEntryPoint = (): boolean => {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return pathToFileURL(realpathSync(entry)).href === import.meta.url;
  } catch {
    return false;
  }
};

if (isEntryPoint()) {
  main().catch((error: unknown) => {
    process.stderr.write(`${LOG_PREFIX} Startup failed (${errorName(error)}).\n`);
    process.exitCode = EXIT_FAILURE;
  });
}

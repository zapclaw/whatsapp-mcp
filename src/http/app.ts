/**
 * The HTTP app of serve mode, the remote endpoint https://mcp.zapclaw.app/mcp (plan M12.3, M3).
 *
 * WHAT IT SERVES.
 * - `POST /mcp`: the MCP endpoint. `createMcpHandler(factory, { legacy: 'stateless' })` answers
 *   2026-07-28 requests on the modern path and 2025 era requests from a fresh stateless instance.
 * - `GET`, `DELETE` and every other method on `/mcp`: 405 with `Allow: POST`, the answer the SDK's
 *   stateless legacy leg gives, sent before authentication because there is nothing to serve.
 * - `GET /healthz`: 200 with `{ status, version }`, version equal to package.json, so the release
 *   workflow can poll https://mcp.zapclaw.app/healthz for the version it just deployed. It sits
 *   outside the Host check so a container health probe on localhost works; it reveals only the
 *   public package version.
 * - Stage 2 only (config.oauth set, plan M13.2): `GET /.well-known/oauth-protected-resource/mcp`,
 *   the RFC 9728 Protected Resource Metadata with exactly the M13.2 fields: `resource` (the MCP
 *   endpoint), `authorization_servers` (the one REST API origin), `scopes_supported` (the three
 *   scopes) and `bearer_methods_supported: ["header"]`. The path is the SDK's
 *   getOAuthProtectedResourceMetadataUrl of the resource, the one the 401 challenge names. It is
 *   public, static and read by browser based clients too, so it sits outside the Host and Origin
 *   checks with `Access-Control-Allow-Origin: *`; HEAD and OPTIONS (CORS preflight) are answered,
 *   any other method gets 405. It is built here and not with the SDK's mcpAuthMetadataRouter
 *   because that router has no `bearer_methods_supported` and also serves a copy of the
 *   authorization server metadata under this host, whose issuer would not match the URL it is read
 *   from (RFC 8414 section 3.3). Without config.oauth the path is not served (404), as in stage 1.
 * - Only while OPENAI_APPS_CHALLENGE is set (config.ts `openaiAppsChallenge`):
 *   `GET /.well-known/openai-apps-challenge`, the domain check of OpenAI's plugin portal. It
 *   answers 200 `text/plain` whose body is exactly the token, with no line break, and
 *   `Cache-Control: no-store`, so a new token is live as soon as the service restarts with it.
 *   Like `/healthz` it sits outside the Host check; it reveals only the token, which is not a
 *   secret. Without the variable the path is not served (404).
 * - `GET /icon.png` and `GET /favicon.ico`: ZapClaw's icon (http/icon.ts), the mark on a white
 *   square, cached for a day. Claude and its directory show a connector's favicon, and serverInfo
 *   names /icon.png for the clients that read MCP icons. Like `/healthz` they sit outside the Host
 *   check; they reveal nothing.
 *
 * HOST AND ORIGIN. `createMcpExpressApp({ host: '0.0.0.0', allowedHosts, allowedOrigins })` adds
 * `express.json()` and the DNS rebinding guards. Both lists are the hostnames that config.ts derives
 * from MCP_PUBLIC_URL, so production accepts only mcp.zapclaw.app and a loopback MCP_PUBLIC_URL
 * works in tests. A wrong Host or a present Origin of another host gets 403; a request without
 * Origin (every non browser client) passes.
 *
 * ORDER ON `POST /mcp`. Authentication, then the edge limit, then the MCP handler.
 * 1. The injected authenticator (http/auth.ts: agent keys, and in stage 2 OAuth access tokens)
 *    decides. A refusal is relayed as it is (status, headers such as `WWW-Authenticate`, JSON
 *    body) and no server is built.
 * 2. The edge limit: 120 tool calls (`tools/call` messages) per minute per key hash, a sliding
 *    window kept per app instance, never module state. The 121st call gets 429 with Retry-After
 *    and a JSON-RPC error; other methods are not counted, and another key is not affected.
 *    `subscriptions/listen` is refused before that with JSON-RPC -32601 (HTTP 200, the in-band
 *    answer of a method the server does not serve): the handler lives for one request, so its
 *    event bus has no publisher and a listen stream would only hold a server and a socket open,
 *    uncounted, for as long as the client likes. The server advertises `listChanged: false`
 *    everywhere, so no client has a reason to listen.
 * 3. A new context per request: an API client factory bound to this request's credential with
 *    transport http (no run id), a requestState codec bound to this credential, a ServerAuth of
 *    kind `key` (the probe gave mode and scopes) or `deferred` (it could not finish, so every call
 *    validates the key), and a new handler around the injected server factory. Nothing of one
 *    request survives into the next, so two tenants interleaved in one process never share a
 *    client, a codec or an instance (plan M12.3, isolation in one process).
 *
 * WHAT NEVER LEAVES. The forwarded web Request carries no Authorization, X-API-Key, Cookie or
 * Proxy-Authorization header, so the SDK and the handlers never see the credential; tool calls
 * reach the REST API through the client, which holds it in a closure. The app passes no authInfo.
 *
 * ROUTING IS CASE SENSITIVE. `/MCP` or `/Healthz` is not served (404), so the route of a log line
 * always names what was served. As in Express without strict routing, one trailing slash is
 * accepted (`/mcp/` is `/mcp`), and `routeOf` follows the same rule.
 *
 * LOGS. One JSON line per request on stdout: time, level, method, route (`/mcp`, `/healthz`, the
 * icon paths, the metadata path in stage 2, the challenge path while it is served, or `other`,
 * never the raw path, which a confused client may fill with a key), status, duration, the
 * JSON-RPC method names (known names only, others as `other`), the tool name (TOOL_ORDER names
 * only), and the first 12 hex characters of the key hash. Never a body, a header value, a key or a
 * query string. Error lines carry only the error name.
 */
import { readFileSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { createMcpExpressApp } from "@modelcontextprotocol/express";
import { createMcpHandler, type McpServerFactory } from "@modelcontextprotocol/server";
import { createApiClient, type Credential, type RequestContext } from "../api/client.js";
import { approvalHostModeFor } from "../approval.js";
import type { ServeConfig } from "../config.js";
import { createHoldStateCodec, type CredentialRef } from "../safety/state.js";
import type { CredentialBinding, KeyAccess, ServerAuth, ZapclawServerOptions } from "../server.js";
import { TOOL_ORDER } from "../toolOrder.js";
import { FAVICON_ICO, ICON_PNG } from "./icon.js";
import { protectedResourceMetadataOf, protectedResourceMetadataUrlOf } from "./introspection.js";

/** Tool calls one key hash may make in one window (plan M12.3, operations). */
export const EDGE_LIMIT_CALLS = 120;

/** The window of the edge limit, in milliseconds. */
export const EDGE_LIMIT_WINDOW_MS = 60_000;

/** Most key hashes the edge limiter tracks before it evicts the idlest ones. */
export const EDGE_LIMIT_MAX_KEYS = 50_000;

/** Largest JSON body `express.json()` parses on `/mcp`. A real tool call is a few kilobytes. */
export const JSON_BODY_LIMIT = "100kb";

/** The MCP endpoint path. */
export const MCP_PATH = "/mcp";

/** The health path polled by the release workflow (MCPR-12) and the container probe. */
export const HEALTH_PATH = "/healthz";

/** Where OpenAI's plugin portal reads its domain verification token. */
export const OPENAI_APPS_CHALLENGE_PATH = "/.well-known/openai-apps-challenge";

/** ZapClaw's icon, 256 by 256 PNG; serverInfo names it (server.ts SERVER_ICONS). */
export const ICON_PATH = "/icon.png";

/** The same icon as a favicon, the file browsers and directories ask a host for. */
export const FAVICON_PATH = "/favicon.ico";

/** How long a client may keep the icon: one day. */
const ICON_CACHE_CONTROL = "public, max-age=86400";

/** Hex characters of the key hash a log line carries. */
const LOG_KEY_PREFIX_LENGTH = 12;

/** A SHA-256 hex digest: the only shape a key hash may have. */
const KEY_HASH_PATTERN = /^[0-9a-f]{64}$/;

/** JSON-RPC methods a log line may name; anything else is logged as `other`. */
const KNOWN_RPC_METHODS: ReadonlySet<string> = new Set([
  "initialize",
  "ping",
  "server/discover",
  "tools/list",
  "tools/call",
  "resources/list",
  "resources/read",
  "resources/templates/list",
  "prompts/list",
  "prompts/get",
  "completion/complete",
  "logging/setLevel",
  "subscriptions/listen",
  "notifications/initialized",
  "notifications/cancelled",
  "notifications/progress",
  "notifications/roots/list_changed",
]);

/** HTTP methods a log line may name; anything else is logged as `OTHER`. */
const KNOWN_HTTP_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

/** Most JSON-RPC method names one log line lists. */
const MAX_LOGGED_RPC = 10;

/** Request headers never forwarded to the SDK handler: credentials and hop by hop headers. */
const NOT_FORWARDED: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "cookie",
  "host",
  "connection",
  "keep-alive",
  "content-length",
  "transfer-encoding",
  "upgrade",
  "expect",
  "te",
  "trailer",
]);

/** Response headers the adapter does not copy (Node sets its own framing). */
const NOT_COPIED: ReadonlySet<string> = new Set(["connection", "keep-alive", "transfer-encoding", "content-length"]);

/** The methods the Protected Resource Metadata route answers (stage 2). */
const METADATA_METHODS = "GET, HEAD, OPTIONS";

/** How long a client may keep the metadata document; it changes only with a deployment. */
const METADATA_CACHE_CONTROL = "public, max-age=3600";

/** Header names a CORS preflight may ask for, as reflected back: tokens and commas only. */
const PREFLIGHT_HEADERS = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+(\s*,\s*[A-Za-z0-9!#$%&'*+.^_`|~-]+)*$/;

// ---------------------------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------------------------

/**
 * Who the authenticator says is calling. The app builds the request context from it and never
 * keeps it past the request.
 */
export interface HttpCaller {
  /**
   * SHA-256 of the presented credential (for an OAuth connection, of its grant reference, so it
   * survives token refreshes), 64 lowercase hex characters: the edge limit key and the key prefix
   * of the log line. Anything else is refused as a programming fault, so a raw key can never
   * become a map key or reach a log.
   */
  readonly keyHash: string;
  /** The credential the REST API calls of this request carry. */
  readonly credential: Credential;
  /**
   * What the key probe (cached for 60 seconds by key hash) said: mode and scopes. Undefined when
   * the probe could not finish (offline, timeout, 5xx): the server then validates the key per call.
   */
  readonly access: KeyAccess | undefined;
  /**
   * The derived Idempotency-Key input (safety/idempotency.ts). Defaults to the agent key itself,
   * as that module documents for the remote endpoint; an internal token (stage 2) must pass the
   * grant's stable id.
   */
  readonly credentialId?: string | undefined;
  /**
   * The identity the requestState codec is bound to. Defaults to `{ kind: 'agent_key', id: keyHash }`
   * for an agent key; an internal token (stage 2) must pass its grant.
   */
  readonly credentialRef?: CredentialRef | undefined;
}

/** A refusal the app relays as it is: 401 with `WWW-Authenticate` for a missing or invalid key. */
export interface HttpAuthRejection {
  readonly ok: false;
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body: unknown;
}

/** What the authenticator answers for one request. */
export type HttpAuthOutcome = { readonly ok: true; readonly caller: HttpCaller } | HttpAuthRejection;

/** Decides who calls `POST /mcp` (http/auth.ts: agent keys, and OAuth access tokens in stage 2). */
export type HttpAuthenticator = (request: Request) => Promise<HttpAuthOutcome>;

/** Builds the server factory of one request; server.ts `createServerFactory` in production. */
export type ServerFactoryBuilder = (options: ZapclawServerOptions) => McpServerFactory;

/** Severity of a log line. */
export type LogLevel = "info" | "warn" | "error";

/** Field values a log line may carry. */
export type LogValue = string | number | boolean | null | readonly string[];

/** Receives one finished JSON log line (without the newline). */
export type LogSink = (line: string) => void;

/**
 * What the app reads from the serve configuration (config.ts `loadServeConfig`). `oauth` is the
 * stage 2 switch: present, the app serves the Protected Resource Metadata; absent, it does not.
 * `openaiAppsChallenge`, present, is the token of the OpenAI domain challenge route.
 */
export type ServeAppConfig = Pick<ServeConfig, "apiUrl" | "allowedHosts" | "resourceUrl" | "stateSecret"> & {
  readonly oauth?: ServeConfig["oauth"];
  readonly openaiAppsChallenge?: ServeConfig["openaiAppsChallenge"];
};

/** Dependencies of {@link createServeApp}. */
export interface ServeAppDeps {
  readonly config: ServeAppConfig;
  readonly authenticate: HttpAuthenticator;
  readonly createFactory: ServerFactoryBuilder;
  /** The package version, for `/healthz`, `serverInfo` and `User-Agent`. Default: package.json. */
  readonly version?: string | undefined;
  /** Where JSON log lines go. Default: stdout. */
  readonly log?: LogSink | undefined;
  /** Reports faults (a 500, a handler failure), for example to Sentry. Receives the error only. */
  readonly onError?: ((error: Error) => void) | undefined;
  /** Clock of the edge limit and of the log time, in milliseconds. Default: Date.now. */
  readonly now?: (() => number) | undefined;
  /** Edge limit overrides, for tests. */
  readonly edgeLimit?: Partial<EdgeLimiterOptions> | undefined;
  /** Test seam: the fetch the per-request API clients use. Default: the global fetch. */
  readonly fetch?: typeof fetch | undefined;
}

// ---------------------------------------------------------------------------------------------
// Package version
// ---------------------------------------------------------------------------------------------

/**
 * Reads the version of package.json. The file sits two levels above both src/http/app.ts and
 * dist/http/app.js, and npm always ships package.json, so the same path works from source and
 * from the published package.
 *
 * @throws Error when package.json cannot be read or has no version string.
 */
export const readPackageVersion = (): string => {
  const raw = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
  const parsed: unknown = JSON.parse(raw);
  const version = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>)["version"] : undefined;
  if (typeof version !== "string" || version === "") throw new Error("package.json has no version.");
  return version;
};

// ---------------------------------------------------------------------------------------------
// Edge limit
// ---------------------------------------------------------------------------------------------

/** Options of {@link createEdgeLimiter}. */
export interface EdgeLimiterOptions {
  readonly limit: number;
  readonly windowMs: number;
  readonly maxKeys: number;
  readonly now: () => number;
}

/** The answer of one {@link EdgeLimiter.take}. */
export type EdgeDecision =
  | { readonly allowed: true; readonly remaining: number }
  | { readonly allowed: false; readonly retryAfterSeconds: number };

/** A sliding window counter per key. */
export interface EdgeLimiter {
  /**
   * Takes `count` calls for `key`. Either all fit in the window and are recorded, or none is
   * recorded and the answer says how long to wait. A count of zero is always allowed.
   */
  take(key: string, count: number): EdgeDecision;
  /** Keys currently tracked. */
  size(): number;
}

const positiveInteger = (value: unknown, name: string): number => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive integer.`);
  }
  return value;
};

/**
 * Builds a sliding window limiter: a key may make `limit` calls in any `windowMs`. Each key keeps
 * at most `limit` timestamps; the idlest keys are evicted beyond `maxKeys`.
 */
export const createEdgeLimiter = (options: Partial<EdgeLimiterOptions> = {}): EdgeLimiter => {
  const limit = positiveInteger(options.limit ?? EDGE_LIMIT_CALLS, "limit");
  const windowMs = positiveInteger(options.windowMs ?? EDGE_LIMIT_WINDOW_MS, "windowMs");
  const maxKeys = positiveInteger(options.maxKeys ?? EDGE_LIMIT_MAX_KEYS, "maxKeys");
  const now = options.now ?? Date.now;
  /** Timestamps per key, oldest first. Map order is least recently used first. */
  const hits = new Map<string, number[]>();

  const prune = (list: number[], at: number): void => {
    while (list.length > 0 && (list[0] as number) <= at - windowMs) list.shift();
  };

  const evict = (at: number): void => {
    // Cheap step on every call: the least recently used key goes once its window is empty.
    const first = hits.entries().next();
    if (!first.done) {
      const [key, list] = first.value;
      prune(list, at);
      if (list.length === 0) hits.delete(key);
    }
    if (hits.size <= maxKeys) return;
    for (const [key, list] of hits) {
      prune(list, at);
      if (list.length === 0) hits.delete(key);
    }
    for (const key of hits.keys()) {
      if (hits.size <= maxKeys) break;
      hits.delete(key);
    }
  };

  return {
    take(key: string, count: number): EdgeDecision {
      if (typeof key !== "string" || key === "") throw new TypeError("The edge limit key must be a non empty string.");
      if (!Number.isInteger(count) || count < 0) throw new TypeError("The call count must be a whole number.");
      const at = now();
      const list = hits.get(key) ?? [];
      prune(list, at);
      hits.delete(key);
      if (count === 0) {
        if (list.length > 0) hits.set(key, list);
        evict(at);
        return { allowed: true, remaining: limit - list.length };
      }
      if (list.length + count > limit) {
        if (list.length > 0) hits.set(key, list);
        evict(at);
        const free = list.length + count - limit;
        const releasedAt = count > limit ? at + windowMs : (list[free - 1] as number) + windowMs;
        return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((releasedAt - at) / 1000)) };
      }
      for (let i = 0; i < count; i += 1) list.push(at);
      hits.set(key, list);
      evict(at);
      return { allowed: true, remaining: limit - list.length };
    },
    size: () => hits.size,
  };
};

// ---------------------------------------------------------------------------------------------
// JSON-RPC helpers
// ---------------------------------------------------------------------------------------------

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** The JSON-RPC messages of a parsed body: one object, or the objects of a batch array. */
const rpcMessages = (body: unknown): Record<string, unknown>[] => {
  if (Array.isArray(body)) return body.filter(isPlainObject);
  return isPlainObject(body) ? [body] : [];
};

/** The JSON-RPC method this endpoint refuses (see the module comment, ORDER ON `POST /mcp`). */
export const REFUSED_LISTEN_METHOD = "subscriptions/listen";

/** Whether the body holds a `subscriptions/listen` message, alone or inside a batch. */
export const asksToListen = (body: unknown): boolean =>
  rpcMessages(body).some((message) => message["method"] === REFUSED_LISTEN_METHOD);

/** How many `tools/call` messages the body holds: what the edge limit counts. */
export const countToolCalls = (body: unknown): number =>
  rpcMessages(body).filter((message) => message["method"] === "tools/call").length;

/** The id to echo in an error answer: the id of a single request, else null. */
const echoId = (body: unknown): string | number | null => {
  if (!isPlainObject(body)) return null;
  const id = body["id"];
  return typeof id === "string" || typeof id === "number" ? id : null;
};

const rpcError = (code: number, message: string, id: string | number | null, data?: Record<string, unknown>) => ({
  jsonrpc: "2.0",
  error: { code, message, ...(data === undefined ? {} : { data }) },
  id,
});

// ---------------------------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------------------------

/** What one request contributes to its log line; filled while the request runs. */
interface RequestLogState {
  rpc?: string[];
  tool?: string;
  key?: string;
  limited?: boolean;
}

const KNOWN_TOOLS: ReadonlySet<string> = new Set(TOOL_ORDER);

/**
 * The route a log line names. It matches the way Express routes here: case sensitive, with one
 * optional trailing slash (no strict routing), so a path is logged as `/mcp` only when the `/mcp`
 * routes served it.
 *
 * @param path The request path.
 * @param served Further routes this app serves (the metadata path in stage 2, the challenge path
 *   while OPENAI_APPS_CHALLENGE is set); none by default.
 */
export const routeOf = (path: string, served: readonly string[] = []): string => {
  const trimmed = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
  return trimmed === MCP_PATH || trimmed === HEALTH_PATH || served.includes(trimmed) ? trimmed : "other";
};

const describeBody = (body: unknown, state: RequestLogState): void => {
  const messages = rpcMessages(body);
  if (messages.length === 0) return;
  state.rpc = messages.slice(0, MAX_LOGGED_RPC).map((message) => {
    const method = message["method"];
    if (typeof method === "string") return KNOWN_RPC_METHODS.has(method) ? method : "other";
    return "response";
  });
  const call = messages.find((message) => message["method"] === "tools/call");
  const name = call !== undefined && isPlainObject(call["params"]) ? call["params"]["name"] : undefined;
  if (call !== undefined) state.tool = typeof name === "string" && KNOWN_TOOLS.has(name) ? name : "unknown";
};

const errorName = (error: unknown): string => {
  const name = error instanceof Error ? error.name : "NonError";
  return /^[A-Za-z0-9_]{1,64}$/.test(name) ? name : "Error";
};

const toError = (error: unknown): Error => (error instanceof Error ? error : new Error("Non error value thrown."));

// ---------------------------------------------------------------------------------------------
// Express and web fetch adapter
// ---------------------------------------------------------------------------------------------

/**
 * The web Request the SDK handler serves: the method and the headers of the Node request without
 * credentials or hop by hop headers, at the configured resource URL (never a URL rebuilt from the
 * Host header). The body is not copied: express.json() parsed it and it travels as parsedBody.
 */
const toWebRequest = (req: Request, url: string, signal: AbortSignal): globalThis.Request => {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || NOT_FORWARDED.has(name.toLowerCase())) continue;
    try {
      headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    } catch {
      // A header the fetch Headers class refuses is dropped; Node already parsed it.
    }
  }
  return new globalThis.Request(url, { method: req.method, headers, signal });
};

/** Writes a web Response to the Node response, streaming an SSE body as it arrives. */
const sendWebResponse = async (res: Response, response: globalThis.Response): Promise<void> => {
  res.status(response.status);
  response.headers.forEach((value, name) => {
    if (!NOT_COPIED.has(name.toLowerCase())) res.setHeader(name, value);
  });
  if (response.body === null) {
    res.end();
    return;
  }
  res.flushHeaders();
  try {
    await pipeline(Readable.fromWeb(response.body as unknown as NodeWebReadableStream), res);
  } catch {
    // The client went away mid stream; pipeline already cancelled the body.
  }
};

// ---------------------------------------------------------------------------------------------
// The app
// ---------------------------------------------------------------------------------------------

/** Checks what the authenticator returned for a caller. Faults are programming errors (500). */
const checkCaller = (caller: HttpCaller): HttpCaller => {
  if (caller === null || typeof caller !== "object") throw new TypeError("The authenticator returned no caller.");
  if (typeof caller.keyHash !== "string" || !KEY_HASH_PATTERN.test(caller.keyHash)) {
    throw new TypeError("The caller key hash must be 64 lowercase hex characters.");
  }
  const { credential } = caller;
  if (credential?.kind !== "agentKey" && credential?.kind !== "internalToken") {
    throw new TypeError("The caller has no usable credential.");
  }
  if (credential.kind === "internalToken" && (caller.credentialId === undefined || caller.credentialRef === undefined)) {
    throw new TypeError("An internal token needs its grant as credentialId and credentialRef.");
  }
  return caller;
};

/**
 * Builds the context of one request: the API client factory with transport http, the codec of
 * this credential and the ServerAuth. Called once per request; nothing is cached.
 */
const requestServerOptions = (
  caller: HttpCaller,
  deps: { config: ServeAppConfig; version: string; fetch: typeof fetch | undefined },
): ZapclawServerOptions => {
  const { credential } = caller;
  const binding: CredentialBinding = {
    createClient: (context: RequestContext) =>
      createApiClient({
        baseUrl: deps.config.apiUrl,
        credential,
        transport: { kind: "http" },
        packageVersion: deps.version,
        context,
        ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
      }),
    credentialId: caller.credentialId ?? (credential.kind === "agentKey" ? credential.key : ""),
    holdState: createHoldStateCodec({
      secret: deps.config.stateSecret.reveal(),
      credential: caller.credentialRef ?? { kind: "agent_key", id: caller.keyHash },
    }),
  };
  const auth: ServerAuth =
    caller.access === undefined
      ? { kind: "deferred", credential: binding }
      : { kind: "key", credential: binding, access: caller.access };
  return {
    version: deps.version,
    auth,
    transport: "http",
    approvalHostMode: approvalHostModeFor(deps.config.apiUrl),
  };
};

/** Relays an authenticator refusal: its status (4xx or 5xx), its headers and its JSON body. */
const relayRejection = (res: Response, rejection: HttpAuthRejection): void => {
  const status = Number.isInteger(rejection.status) && rejection.status >= 400 && rejection.status <= 599 ? rejection.status : 500;
  for (const [name, value] of Object.entries(rejection.headers ?? {})) res.setHeader(name, value);
  res.status(status).json(rejection.body ?? { error: "Unauthorized" });
};

/**
 * Builds the Express app of serve mode. It does not listen; {@link listenServeApp} does.
 *
 * @throws TypeError when a dependency is missing or the config has no allowed host.
 */
export const createServeApp = (deps: ServeAppDeps): Express => {
  if (typeof deps?.authenticate !== "function") throw new TypeError("createServeApp needs an authenticator.");
  if (typeof deps.createFactory !== "function") throw new TypeError("createServeApp needs a server factory builder.");
  const { config } = deps;
  if (!Array.isArray(config?.allowedHosts) || config.allowedHosts.length === 0) {
    throw new TypeError("The serve config needs at least one allowed host.");
  }
  const version = deps.version ?? readPackageVersion();
  const now = deps.now ?? Date.now;
  const sink: LogSink = deps.log ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const limiter = createEdgeLimiter({ now, ...deps.edgeLimit });
  const logStates = new WeakMap<Response, RequestLogState>();
  // Stage 2 only: the Protected Resource Metadata and its path, built once (see the module comment).
  const metadata = config.oauth === undefined ? undefined : protectedResourceMetadataOf(config);
  const metadataPath =
    metadata === undefined ? undefined : new URL(protectedResourceMetadataUrlOf(config.resourceUrl)).pathname;
  const challenge = config.openaiAppsChallenge;
  const servedRoutes: readonly string[] = [
    ICON_PATH,
    FAVICON_PATH,
    ...(metadataPath === undefined ? [] : [metadataPath]),
    ...(challenge === undefined ? [] : [OPENAI_APPS_CHALLENGE_PATH]),
  ];

  const log = (level: LogLevel, msg: string, fields: Record<string, LogValue | undefined> = {}): void => {
    const record: Record<string, LogValue> = { time: new Date(now()).toISOString(), level, msg };
    for (const [name, value] of Object.entries(fields)) if (value !== undefined) record[name] = value;
    try {
      sink(JSON.stringify(record));
    } catch {
      // A broken log sink never breaks a request.
    }
  };

  const report = (error: unknown): void => {
    try {
      deps.onError?.(toError(error));
    } catch {
      // Reporting is best effort.
    }
  };

  const stateOf = (res: Response): RequestLogState => {
    let state = logStates.get(res);
    if (state === undefined) {
      state = {};
      logStates.set(res, state);
    }
    return state;
  };

  const root = express();
  root.disable("x-powered-by");
  // Set before the first route, because Express builds the app router lazily with this option.
  root.enable("case sensitive routing");

  // One line per request, written when the response closes. /healthz is polled often and skipped.
  root.use((req: Request, res: Response, next: NextFunction) => {
    const route = routeOf(req.path, servedRoutes);
    if (route === HEALTH_PATH) {
      next();
      return;
    }
    const started = performance.now();
    res.on("close", () => {
      const state = stateOf(res);
      const method = req.method.toUpperCase();
      log(res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "info", "http_request", {
        method: KNOWN_HTTP_METHODS.has(method) ? method : "OTHER",
        route,
        status: res.statusCode,
        durationMs: Math.round(performance.now() - started),
        rpc: state.rpc,
        tool: state.tool,
        key: state.key,
        limited: state.limited,
        aborted: res.writableFinished ? undefined : true,
      });
    });
    next();
  });

  root.get(HEALTH_PATH, (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({ status: "ok", version });
  });

  root.get(ICON_PATH, (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", ICON_CACHE_CONTROL);
    res.setHeader("Content-Type", "image/png");
    res.status(200).send(ICON_PNG);
  });

  root.get(FAVICON_PATH, (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", ICON_CACHE_CONTROL);
    res.setHeader("Content-Type", "image/x-icon");
    res.status(200).send(FAVICON_ICO);
  });

  if (challenge !== undefined) {
    root.get(OPENAI_APPS_CHALLENGE_PATH, (_req: Request, res: Response) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.status(200).send(challenge);
    });
  }

  if (metadata !== undefined && metadataPath !== undefined) {
    root.all(metadataPath, (req: Request, res: Response) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      if (req.method === "OPTIONS") {
        res.setHeader("Access-Control-Allow-Methods", METADATA_METHODS);
        const asked = req.get("access-control-request-headers")?.trim();
        if (asked !== undefined && asked.length <= 512 && PREFLIGHT_HEADERS.test(asked)) {
          res.setHeader("Access-Control-Allow-Headers", asked);
          res.setHeader("Vary", "Access-Control-Request-Headers");
        }
        res.status(204).end();
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.setHeader("Allow", METADATA_METHODS);
        res.status(405).json({ error: "Method not allowed.", code: "METHOD_NOT_ALLOWED" });
        return;
      }
      res.setHeader("Cache-Control", METADATA_CACHE_CONTROL);
      res.status(200).json(metadata);
    });
  }

  const mcp = createMcpExpressApp({
    host: "0.0.0.0",
    allowedHosts: [...config.allowedHosts],
    allowedOrigins: [...config.allowedHosts],
    jsonLimit: JSON_BODY_LIMIT,
  });
  mcp.disable("x-powered-by");
  // createMcpExpressApp already built its app router (host, origin and JSON middleware), so its
  // case sensitivity setting comes too late; the /mcp routes live on a case sensitive router.
  const mcpRoutes = express.Router({ caseSensitive: true });

  mcpRoutes.post(MCP_PATH, async (req: Request, res: Response) => {
    const state = stateOf(res);
    describeBody(req.body, state);

    const outcome = await deps.authenticate(req);
    if (!outcome.ok) {
      relayRejection(res, outcome);
      return;
    }
    const caller = checkCaller(outcome.caller);
    state.key = caller.keyHash.slice(0, LOG_KEY_PREFIX_LENGTH);

    if (asksToListen(req.body)) {
      res
        .status(200)
        .json(
          rpcError(-32601, `Method not found: ${REFUSED_LISTEN_METHOD} is not served on this endpoint.`, echoId(req.body), {
            code: "LISTEN_NOT_SUPPORTED",
          }),
        );
      return;
    }

    const decision = limiter.take(caller.keyHash, countToolCalls(req.body));
    if (!decision.allowed) {
      state.limited = true;
      res.setHeader("Retry-After", String(decision.retryAfterSeconds));
      res
        .status(429)
        .json(
          rpcError(
            -32000,
            `Rate limit: ${EDGE_LIMIT_CALLS} tool calls per minute per key. Retry after ${decision.retryAfterSeconds} seconds.`,
            echoId(req.body),
            { code: "RATE_LIMITED", retryAfterSeconds: decision.retryAfterSeconds },
          ),
        );
      return;
    }

    const options = requestServerOptions(caller, { config, version, fetch: deps.fetch });
    const handler = createMcpHandler(deps.createFactory(options), {
      legacy: "stateless",
      onerror: (error: Error) => log("warn", "mcp_rejected", { error: errorName(error) }),
    });
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) controller.abort();
      void handler.close().catch(() => undefined);
    });
    const response = await handler.fetch(
      toWebRequest(req, config.resourceUrl, controller.signal),
      req.body === undefined ? {} : { parsedBody: req.body },
    );
    await sendWebResponse(res, response);
  });

  // Every other method on /mcp: the stateless answer, before authentication.
  mcpRoutes.all(MCP_PATH, (_req: Request, res: Response) => {
    res.setHeader("Allow", "POST");
    res.status(405).json(rpcError(-32000, "Method not allowed.", null));
  });
  mcp.use(mcpRoutes);

  const notFound = (_req: Request, res: Response): void => {
    res.status(404).json({ error: "Not found.", code: "NOT_FOUND" });
  };

  // Body parser faults answer as JSON-RPC errors; nothing of the body, the stack or a header
  // value is echoed or logged.
  const onFault = (error: unknown, _req: Request, res: Response, next: NextFunction): void => {
    if (res.headersSent) {
      next(error);
      return;
    }
    const status = error !== null && typeof error === "object" ? (error as { status?: unknown }).status : undefined;
    if (status === 400) {
      res.status(400).json(rpcError(-32700, "Parse error: the request body is not valid JSON.", null));
      return;
    }
    if (status === 413) {
      res.status(413).json(rpcError(-32000, `Request body larger than ${JSON_BODY_LIMIT}.`, null));
      return;
    }
    if (status === 415) {
      res.status(415).json(rpcError(-32000, "Unsupported Media Type: Content-Type must be application/json.", null));
      return;
    }
    log("error", "http_fault", { error: errorName(error) });
    report(error);
    res.status(500).json(rpcError(-32603, "Internal error.", null));
  };

  mcp.use(notFound);
  mcp.use(onFault);
  root.use(mcp);
  root.use(notFound);
  root.use(onFault);
  return root;
};

/** A listening serve app. */
export interface ListeningServeApp {
  readonly server: HttpServer;
  /** The bound port (useful with port 0). */
  readonly port: number;
  /** Stops accepting connections and closes idle ones. */
  close(): Promise<void>;
}

/**
 * Listens with the app on `port` (default host 0.0.0.0, the container interface; the Host check
 * of the app, not the bind address, restricts who is served).
 */
export const listenServeApp = (app: Express, port: number, host = "0.0.0.0"): Promise<ListeningServeApp> =>
  new Promise((resolve, reject) => {
    const server = createServer(app);
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      const address = server.address() as AddressInfo;
      resolve({
        server,
        port: address.port,
        close: () =>
          new Promise<void>((done, fail) => {
            server.close((error) => (error ? fail(error) : done()));
            server.closeIdleConnections();
          }),
      });
    });
  });

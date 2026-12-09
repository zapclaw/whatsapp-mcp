import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { McpServer, type McpRequestContext, type McpServerFactory } from "@modelcontextprotocol/server";
import { loadServeConfig, type ServeConfig } from "../../src/config.js";
import {
  EDGE_LIMIT_CALLS,
  EDGE_LIMIT_WINDOW_MS,
  FAVICON_PATH,
  HEALTH_PATH,
  ICON_PATH,
  MCP_PATH,
  OPENAI_APPS_CHALLENGE_PATH,
  countToolCalls,
  createEdgeLimiter,
  createServeApp,
  listenServeApp,
  readPackageVersion,
  routeOf,
  type HttpAuthenticator,
  type HttpCaller,
  type ListeningServeApp,
  type ServeAppDeps,
} from "../../src/http/app.js";
import { FAVICON_ICO, ICON_PNG } from "../../src/http/icon.js";
import type { KeyAccess, ZapclawServerOptions } from "../../src/server.js";

// ---------------------------------------------------------------------------------------------
// Fixtures: two fake tenants. The keys are built at run time and only have the agent key shape.
// ---------------------------------------------------------------------------------------------

const KEY_A = `zc_agent_${"A".repeat(32)}`;
const KEY_B = `zc_agent_${"B".repeat(32)}`;
const KEY_C = `zc_agent_${"C".repeat(32)}`;
const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

/** Text a tool argument carries; it must never reach a log line. */
const BODY_MARKER = "body-marker-7f3a-never-logged";

const ACCESS_A: KeyAccess = { mode: "assistant", scopes: ["account:read", "conversations:read", "messages:send"] };

/** KEY_A probed fine, KEY_B's probe could not finish (deferred), KEY_C is a third tenant. */
const TENANTS = new Map<string, { tenant: string; access: KeyAccess | undefined }>([
  [KEY_A, { tenant: "tenant-a", access: ACCESS_A }],
  [KEY_B, { tenant: "tenant-b", access: undefined }],
  [KEY_C, { tenant: "tenant-c", access: ACCESS_A }],
]);

const PACKAGE_VERSION = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
  version: string;
}).version;

// ---------------------------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------------------------

interface Harness {
  readonly port: number;
  readonly lines: string[];
  readonly built: ZapclawServerOptions[];
  readonly contexts: McpRequestContext[];
  readonly apiHeaders: Record<string, string>[];
  readonly authCalls: { count: number };
  readonly clock: { now: number };
  readonly errors: Error[];
}

let listening: ListeningServeApp | undefined;

afterEach(async () => {
  await listening?.close();
  listening = undefined;
});

const fakeAuthenticator =
  (calls: { count: number }, override?: (key: string) => HttpCaller | undefined): HttpAuthenticator =>
  async (req) => {
    calls.count += 1;
    const key = req.get("x-api-key") ?? "";
    const custom = override?.(key);
    if (custom !== undefined) return { ok: true, caller: custom };
    const entry = TENANTS.get(key);
    if (entry === undefined) {
      return {
        ok: false,
        status: 401,
        headers: { "WWW-Authenticate": 'Bearer realm="zapclaw"' },
        body: { error: "Send an AI agent key in X-API-Key.", code: "KEY_SETUP" },
      };
    }
    return { ok: true, caller: { keyHash: sha256(key), credential: { kind: "agentKey", key }, access: entry.access } };
  };

/**
 * A fake server factory builder: records the options of each request and serves one tool named
 * zapclaw_whoami whose handler calls GET /api/v1/key through the request's own client.
 */
const fakeFactoryBuilder =
  (built: ZapclawServerOptions[], contexts: McpRequestContext[]) =>
  (options: ZapclawServerOptions): McpServerFactory => {
    built.push(options);
    return (ctx) => {
      contexts.push(ctx);
      const server = new McpServer({ name: "fake", version: options.version });
      server.registerTool(
        "zapclaw_whoami",
        { description: "Fake whoami", inputSchema: z.object({ marker: z.string().optional() }) },
        async () => {
          if (options.auth.kind === "keyless") return { content: [{ type: "text", text: "keyless" }] };
          const client = options.auth.credential.createClient({ clientName: "fake-client", clientVersion: "1.0.0" });
          const answer = await client.request<{ tenant: string }>({ method: "GET", path: "/api/v1/key", tool: "zapclaw_whoami" });
          const tenant = answer.ok ? (answer.body?.tenant ?? "none") : "failed";
          return { content: [{ type: "text", text: JSON.stringify({ tenant, kind: options.auth.kind }) }] };
        },
      );
      return server;
    };
  };

/** The REST API stand in: answers the tenant of the X-API-Key it receives. */
const fakeApiFetch =
  (apiHeaders: Record<string, string>[]): typeof fetch =>
  async (_input, init) => {
    const headers = new Headers(init?.headers);
    const recorded: Record<string, string> = {};
    headers.forEach((value, name) => {
      recorded[name] = value;
    });
    apiHeaders.push(recorded);
    const tenant = TENANTS.get(headers.get("x-api-key") ?? "")?.tenant ?? "unknown";
    return new Response(JSON.stringify({ tenant }), { status: 200, headers: { "content-type": "application/json" } });
  };

const loopbackConfig = (): ServeConfig =>
  loadServeConfig({ NODE_ENV: "test", MCP_PUBLIC_URL: "http://127.0.0.1:8080", ZAPCLAW_API_URL: "http://127.0.0.1:9" });

const start = async (overrides: Partial<ServeAppDeps> = {}, authOverride?: (key: string) => HttpCaller | undefined): Promise<Harness> => {
  const harness = {
    lines: [] as string[],
    built: [] as ZapclawServerOptions[],
    contexts: [] as McpRequestContext[],
    apiHeaders: [] as Record<string, string>[],
    authCalls: { count: 0 },
    clock: { now: Date.UTC(2026, 10, 3, 12, 0, 0) },
    errors: [] as Error[],
  };
  const app = createServeApp({
    config: loopbackConfig(),
    authenticate: fakeAuthenticator(harness.authCalls, authOverride),
    createFactory: fakeFactoryBuilder(harness.built, harness.contexts),
    version: PACKAGE_VERSION,
    log: (line) => harness.lines.push(line),
    onError: (error) => harness.errors.push(error),
    now: () => harness.clock.now,
    fetch: fakeApiFetch(harness.apiHeaders),
    ...overrides,
  });
  listening = await listenServeApp(app, 0, "127.0.0.1");
  return { ...harness, port: listening.port };
};

interface RawResponse {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly text: string;
  readonly bytes: Buffer;
}

/** A raw HTTP request, so the test controls Host and Origin. */
const send = (
  port: number,
  options: { method?: string; path?: string; headers?: Record<string, string>; body?: string },
): Promise<RawResponse> =>
  new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "POST",
        path: options.path ?? MCP_PATH,
        headers: { host: `127.0.0.1:${port}`, ...options.headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const bytes = Buffer.concat(chunks);
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text: bytes.toString("utf8"), bytes });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });

const LEGACY_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };

const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "modern-test-client", version: "2.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

const toolCallBody = (id: number, marker = BODY_MARKER): string =>
  JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "zapclaw_whoami", arguments: { marker } } });

/** A legacy era tools/call with one key. */
const legacyCall = (port: number, key: string | undefined, id = 1, extra: Record<string, string> = {}): Promise<RawResponse> =>
  send(port, { headers: { ...LEGACY_HEADERS, ...(key === undefined ? {} : { "x-api-key": key }), ...extra }, body: toolCallBody(id) });

/** The JSON-RPC message of a JSON or SSE answer. */
const rpcOf = (response: RawResponse): { id?: unknown; result?: Record<string, unknown>; error?: { code: number; message: string; data?: Record<string, unknown> } } => {
  const text = response.text.trim();
  const json = text.startsWith("{") ? text : (text.split("\n").find((line) => line.startsWith("data: ")) ?? "").slice(6);
  return JSON.parse(json);
};

const toolTextOf = (response: RawResponse): { tenant: string; kind: string } => {
  const message = rpcOf(response);
  const content = message.result?.["content"] as Array<{ text: string }> | undefined;
  return JSON.parse(content?.[0]?.text ?? "{}");
};

// ---------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------

describe("GET /healthz", () => {
  it("answers 200 with the package.json version", async () => {
    const h = await start();
    const res = await send(h.port, { method: "GET", path: HEALTH_PATH });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text)).toEqual({ status: "ok", version: PACKAGE_VERSION });
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(readPackageVersion()).toBe(PACKAGE_VERSION);
  });

  it("defaults the version to package.json when none is injected", async () => {
    const h = await start({ version: undefined });
    const res = await send(h.port, { method: "GET", path: HEALTH_PATH });
    expect(JSON.parse(res.text).version).toBe(PACKAGE_VERSION);
  });

  it("answers a container probe whose Host is not the public host", async () => {
    const h = await start();
    const res = await send(h.port, { method: "GET", path: HEALTH_PATH, headers: { host: "localhost:8080" } });
    expect(res.status).toBe(200);
  });
});

describe("POST /mcp through createMcpHandler", () => {
  it("serves a 2025 era tools/call statelessly", async () => {
    const h = await start();
    const res = await legacyCall(h.port, KEY_A);
    expect(res.status).toBe(200);
    expect(toolTextOf(res)).toEqual({ tenant: "tenant-a", kind: "key" });
    expect(h.contexts.map((ctx) => ctx.era)).toEqual(["legacy"]);
  });

  it("serves a 2025 era initialize from a fresh instance", async () => {
    const h = await start();
    const res = await send(h.port, {
      headers: { ...LEGACY_HEADERS, "x-api-key": KEY_A },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "legacy", version: "1.0.0" } },
      }),
    });
    expect(res.status).toBe(200);
    const message = rpcOf(res);
    expect(message.id).toBe(7);
    expect((message.result?.["serverInfo"] as { version: string }).version).toBe(PACKAGE_VERSION);
    expect(res.headers["mcp-session-id"]).toBeUndefined();
  });

  it("serves a 2026-07-28 tools/call on the modern path", async () => {
    const h = await start();
    const res = await send(h.port, {
      headers: {
        ...LEGACY_HEADERS,
        "x-api-key": KEY_A,
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": "zapclaw_whoami",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "zapclaw_whoami", arguments: {}, _meta: ENVELOPE },
      }),
    });
    expect(res.status).toBe(200);
    expect(toolTextOf(res)).toEqual({ tenant: "tenant-a", kind: "key" });
    expect(h.contexts.map((ctx) => ctx.era)).toEqual(["modern"]);
  });

  it("answers 405 with Allow: POST to GET and DELETE, before authentication", async () => {
    const h = await start();
    for (const method of ["GET", "DELETE"]) {
      const res = await send(h.port, { method, headers: { accept: "text/event-stream" } });
      expect(res.status).toBe(405);
      expect(res.headers["allow"]).toBe("POST");
      expect(JSON.parse(res.text)).toEqual({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
    }
    expect(h.authCalls.count).toBe(0);
    expect(h.built).toHaveLength(0);
  });

  it("answers a malformed JSON body with a JSON-RPC parse error and no stack", async () => {
    const h = await start();
    const res = await send(h.port, { headers: { ...LEGACY_HEADERS, "x-api-key": KEY_A }, body: `{"jsonrpc": ${BODY_MARKER}` });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.text).error.code).toBe(-32700);
    expect(res.text).not.toContain(BODY_MARKER);
    expect(res.text).not.toContain("at ");
    expect(h.authCalls.count).toBe(0);
  });

  it("answers 415 for a body that is not JSON", async () => {
    const h = await start();
    const res = await send(h.port, { headers: { "content-type": "text/plain", accept: LEGACY_HEADERS.accept, "x-api-key": KEY_A }, body: "hello" });
    expect(res.status).toBe(415);
  });

  it("answers JSON 404 for an unknown path", async () => {
    const h = await start();
    const res = await send(h.port, { method: "GET", path: "/nope" });
    expect(res.status).toBe(404);
    expect(JSON.parse(res.text)).toEqual({ error: "Not found.", code: "NOT_FOUND" });
  });
});

describe("Host and Origin validation from the config", () => {
  it("derives the allowed host from a loopback MCP_PUBLIC_URL", () => {
    expect(loopbackConfig().allowedHosts).toEqual(["127.0.0.1"]);
  });

  it("refuses another Host with 403 before authentication", async () => {
    const h = await start();
    const res = await legacyCall(h.port, KEY_A, 1, { host: "evil.example" });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.text).error.code).toBe(-32000);
    expect(h.authCalls.count).toBe(0);
  });

  it("refuses an invalid Origin with 403", async () => {
    const h = await start();
    for (const origin of ["https://evil.example", "not a url"]) {
      const res = await legacyCall(h.port, KEY_A, 1, { origin });
      expect(res.status).toBe(403);
    }
    expect(h.authCalls.count).toBe(0);
  });

  it("serves an Origin of the allowed host, on any port", async () => {
    const h = await start();
    const res = await legacyCall(h.port, KEY_A, 1, { origin: "http://127.0.0.1:5173" });
    expect(res.status).toBe(200);
  });

  it("serves only mcp.zapclaw.app with the production config", async () => {
    const config = loadServeConfig({
      NODE_ENV: "production",
      MCP_PUBLIC_URL: "https://mcp.zapclaw.app",
      MCP_STATE_SECRET: Buffer.alloc(32, 7).toString("base64url"),
    });
    expect(config.allowedHosts).toEqual(["mcp.zapclaw.app"]);
    const h = await start({ config });
    const refused = await legacyCall(h.port, KEY_A);
    expect(refused.status).toBe(403);
    const served = await legacyCall(h.port, KEY_A, 1, { host: "mcp.zapclaw.app", origin: "https://mcp.zapclaw.app" });
    expect(served.status).toBe(200);
  });
});

describe("authentication", () => {
  it("relays the authenticator's 401 and builds no server", async () => {
    const h = await start();
    for (const key of [undefined, `zc_agent_${"Z".repeat(32)}`]) {
      const res = await legacyCall(h.port, key);
      expect(res.status).toBe(401);
      expect(res.headers["www-authenticate"]).toBe('Bearer realm="zapclaw"');
      expect(JSON.parse(res.text)).toEqual({ error: "Send an AI agent key in X-API-Key.", code: "KEY_SETUP" });
    }
    expect(h.built).toHaveLength(0);
  });

  it("answers 500 when the authenticator hands over something that is not a key hash", async () => {
    const h = await start({}, (key) =>
      key === KEY_C ? { keyHash: key, credential: { kind: "agentKey", key }, access: ACCESS_A } : undefined,
    );
    const res = await legacyCall(h.port, KEY_C);
    expect(res.status).toBe(500);
    expect(JSON.parse(res.text).error.code).toBe(-32603);
    expect(h.built).toHaveLength(0);
    expect(h.errors.map((error) => error.name)).toEqual(["TypeError"]);
    for (const line of h.lines) expect(line).not.toContain(KEY_C);
  });
});

describe("edge limit: 120 tool calls per minute per key hash", () => {
  it("limits the 121st call of one key while another key is served", async () => {
    const h = await start();
    for (let batch = 0; batch < EDGE_LIMIT_CALLS / 20; batch += 1) {
      const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => legacyCall(h.port, KEY_A, batch * 20 + i + 1)));
      for (const answer of answers) expect(answer.status).toBe(200);
    }
    const limited = await legacyCall(h.port, KEY_A, 121);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers["retry-after"])).toBe(60);
    const message = rpcOf(limited);
    expect(message.id).toBe(121);
    expect(message.error?.code).toBe(-32000);
    expect(message.error?.data).toEqual({ code: "RATE_LIMITED", retryAfterSeconds: 60 });

    const other = await legacyCall(h.port, KEY_C, 1);
    expect(other.status).toBe(200);
    expect(toolTextOf(other).tenant).toBe("tenant-c");

    // A limited call builds no server and reaches no API.
    expect(h.built).toHaveLength(EDGE_LIMIT_CALLS + 1);
    expect(h.lines.some((line) => JSON.parse(line).limited === true)).toBe(true);

    h.clock.now += EDGE_LIMIT_WINDOW_MS;
    expect((await legacyCall(h.port, KEY_A, 122)).status).toBe(200);
  });

  it("does not count methods other than tools/call", async () => {
    const h = await start({ edgeLimit: { limit: 1 } });
    for (let i = 0; i < 3; i += 1) {
      const res = await send(h.port, {
        headers: { ...LEGACY_HEADERS, "x-api-key": KEY_A },
        body: JSON.stringify({ jsonrpc: "2.0", id: i, method: "tools/list", params: {} }),
      });
      expect(res.status).toBe(200);
    }
    expect((await legacyCall(h.port, KEY_A, 10)).status).toBe(200);
    expect((await legacyCall(h.port, KEY_A, 11)).status).toBe(429);
  });

  it("counts every tools/call of a batch", () => {
    const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: {} };
    expect(countToolCalls(call)).toBe(1);
    expect(countToolCalls([call, { ...call, id: 2 }, { jsonrpc: "2.0", id: 3, method: "tools/list" }])).toBe(2);
    expect(countToolCalls(undefined)).toBe(0);
    expect(countToolCalls("tools/call")).toBe(0);
  });
});

describe("subscriptions/listen is refused", () => {
  const MODERN_LISTEN_HEADERS = {
    ...LEGACY_HEADERS,
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": "subscriptions/listen",
  };
  const listenBody = (id: number): string =>
    JSON.stringify({ jsonrpc: "2.0", id, method: "subscriptions/listen", params: { _meta: ENVELOPE } });

  it("answers -32601 at once, builds no server and opens no stream", async () => {
    const h = await start();
    const res = await send(h.port, { headers: { ...MODERN_LISTEN_HEADERS, "x-api-key": KEY_A }, body: listenBody(5) });
    expect(res.status).toBe(200);
    expect(String(res.headers["content-type"])).toContain("application/json");
    const message = rpcOf(res);
    expect(message.id).toBe(5);
    expect(message.error?.code).toBe(-32601);
    expect(message.error?.data).toEqual({ code: "LISTEN_NOT_SUPPORTED" });
    expect(h.built).toHaveLength(0);
    expect(h.contexts).toHaveLength(0);
  });

  it("closes every one of 50 concurrent listen requests of one key", async () => {
    const h = await start();
    const answers = await Promise.race([
      Promise.all(
        Array.from({ length: 50 }, (_, i) =>
          send(h.port, { headers: { ...MODERN_LISTEN_HEADERS, "x-api-key": KEY_A }, body: listenBody(i + 1) }),
        ),
      ),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("a listen stream stayed open")), 5_000)),
    ]);
    for (const answer of answers) expect(rpcOf(answer).error?.code).toBe(-32601);
    expect(h.built).toHaveLength(0);
  });

  it("refuses a batch that holds a listen and still authenticates first", async () => {
    const h = await start();
    const batch = JSON.stringify([
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 2, method: "subscriptions/listen", params: {} },
    ]);
    const refused = await send(h.port, { headers: { ...LEGACY_HEADERS, "x-api-key": KEY_A }, body: batch });
    expect(rpcOf(refused)).toMatchObject({ id: null, error: { code: -32601 } });
    const unauthenticated = await send(h.port, { headers: MODERN_LISTEN_HEADERS, body: listenBody(1) });
    expect(unauthenticated.status).toBe(401);
    expect(h.built).toHaveLength(0);
  });

  it("does not use the edge limit, which stays for tool calls", async () => {
    const h = await start({ edgeLimit: { limit: 1 } });
    for (let i = 0; i < 3; i += 1) {
      const res = await send(h.port, { headers: { ...MODERN_LISTEN_HEADERS, "x-api-key": KEY_A }, body: listenBody(i + 1) });
      expect(rpcOf(res).error?.code).toBe(-32601);
    }
    expect((await legacyCall(h.port, KEY_A, 10)).status).toBe(200);
    expect((await legacyCall(h.port, KEY_A, 11)).status).toBe(429);
  });
});

describe("case sensitive routing", () => {
  it("serves only the exact /mcp and /healthz paths, one trailing slash allowed", async () => {
    const h = await start();
    for (const path of ["/MCP", "/Mcp", "/mcp//"]) {
      const res = await send(h.port, { path, headers: { ...LEGACY_HEADERS, "x-api-key": KEY_A }, body: toolCallBody(1) });
      expect(res.status).toBe(404);
    }
    expect((await send(h.port, { method: "GET", path: "/HEALTHZ" })).status).toBe(404);
    expect(h.authCalls.count).toBe(0);
    expect(h.built).toHaveLength(0);

    const slash = await send(h.port, { path: "/mcp/", headers: { ...LEGACY_HEADERS, "x-api-key": KEY_A }, body: toolCallBody(2) });
    expect(slash.status).toBe(200);
    expect((await send(h.port, { method: "GET", path: "/healthz/" })).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const records = h.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    for (const record of records.filter((r) => r["status"] === 404)) expect(record["route"]).toBe("other");
    expect(records.filter((r) => r["status"] === 404)).toHaveLength(4);
    expect(records.find((r) => r["status"] === 200)).toMatchObject({ route: "/mcp", tool: "zapclaw_whoami" });
    expect(records.some((r) => r["route"] === HEALTH_PATH)).toBe(false);
  });

  it("names a route the way Express matches it", () => {
    expect(routeOf("/mcp")).toBe("/mcp");
    expect(routeOf("/mcp/")).toBe("/mcp");
    expect(routeOf("/healthz/")).toBe("/healthz");
    expect(routeOf("/MCP")).toBe("other");
    expect(routeOf("/mcp//")).toBe("other");
    expect(routeOf("/")).toBe("other");
  });
});

describe("createEdgeLimiter", () => {
  let clock: number;
  beforeEach(() => {
    clock = 1_000_000;
  });

  it("slides the window and tells how long to wait", () => {
    const limiter = createEdgeLimiter({ limit: 3, windowMs: 60_000, now: () => clock });
    expect(limiter.take("a", 1)).toEqual({ allowed: true, remaining: 2 });
    clock += 10_000;
    expect(limiter.take("a", 2)).toEqual({ allowed: true, remaining: 0 });
    expect(limiter.take("a", 1)).toEqual({ allowed: false, retryAfterSeconds: 50 });
    expect(limiter.take("b", 1)).toEqual({ allowed: true, remaining: 2 });
    clock += 50_000;
    expect(limiter.take("a", 1)).toEqual({ allowed: true, remaining: 0 });
    expect(limiter.take("a", 0)).toEqual({ allowed: true, remaining: 0 });
  });

  it("records nothing for a refused take and refuses a count above the limit", () => {
    const limiter = createEdgeLimiter({ limit: 2, windowMs: 1_000, now: () => clock });
    expect(limiter.take("a", 3)).toEqual({ allowed: false, retryAfterSeconds: 1 });
    expect(limiter.take("a", 2)).toEqual({ allowed: true, remaining: 0 });
  });

  it("evicts idle keys beyond maxKeys", () => {
    const limiter = createEdgeLimiter({ limit: 5, windowMs: 1_000, maxKeys: 3, now: () => clock });
    for (const key of ["a", "b", "c", "d", "e"]) limiter.take(key, 1);
    expect(limiter.size()).toBeLessThanOrEqual(3);
    clock += 2_000;
    limiter.take("f", 1);
    expect(limiter.size()).toBeLessThanOrEqual(3);
  });

  it("refuses bad options and arguments", () => {
    expect(() => createEdgeLimiter({ limit: 0 })).toThrow(TypeError);
    const limiter = createEdgeLimiter();
    expect(() => limiter.take("", 1)).toThrow(TypeError);
    expect(() => limiter.take("a", -1)).toThrow(TypeError);
  });
});

describe("a new context and API client per request, transport http", () => {
  it("builds fresh options, client and codec for every request", async () => {
    const h = await start();
    await legacyCall(h.port, KEY_A, 1);
    await legacyCall(h.port, KEY_A, 2);
    await legacyCall(h.port, KEY_B, 3);
    expect(h.built).toHaveLength(3);
    const [first, second, third] = h.built as [ZapclawServerOptions, ZapclawServerOptions, ZapclawServerOptions];
    for (const options of h.built) {
      expect(options.transport).toBe("http");
      expect(options.version).toBe(PACKAGE_VERSION);
      expect(options.approvalHostMode).toBe("local");
    }
    expect(first).not.toBe(second);
    expect(first.auth).not.toBe(second.auth);
    if (first.auth.kind === "keyless" || second.auth.kind === "keyless" || third.auth.kind === "keyless") throw new Error("unexpected");
    expect(first.auth.credential).not.toBe(second.auth.credential);
    expect(first.auth.credential.holdState).not.toBe(second.auth.credential.holdState);
    // One key binds the same identity on every request; another key binds another.
    expect(first.auth.credential.holdState.credentialHash).toBe(second.auth.credential.holdState.credentialHash);
    expect(third.auth.credential.holdState.credentialHash).not.toBe(first.auth.credential.holdState.credentialHash);
    expect(first.auth.credential.credentialId).not.toBe(third.auth.credential.credentialId);
    // The probe result decides the auth kind: a probe that could not finish is deferred.
    expect(first.auth).toMatchObject({ kind: "key", access: ACCESS_A });
    expect(third.auth.kind).toBe("deferred");

    const client = first.auth.credential.createClient({});
    expect(client.transport).toBe("http");
    expect(client.baseUrl).toBe("http://127.0.0.1:9");
    expect(first.auth.credential.createClient({})).not.toBe(client);
  });

  it("calls the REST API with the caller's key, transport http and no run id", async () => {
    const h = await start();
    await legacyCall(h.port, KEY_A, 1);
    expect(h.apiHeaders).toHaveLength(1);
    const headers = h.apiHeaders[0] as Record<string, string>;
    expect(headers["x-api-key"]).toBe(KEY_A);
    expect(headers["x-zapclaw-transport"]).toBe("http");
    expect(headers["x-zapclaw-run"]).toBeUndefined();
    expect(headers["x-zapclaw-tool"]).toBe("zapclaw_whoami");
    expect(headers["user-agent"]).toBe(`zapclaw-whatsapp-mcp/${PACKAGE_VERSION}`);
  });

  it("never hands the credential or authInfo to the SDK handler", async () => {
    const h = await start();
    await legacyCall(h.port, KEY_A, 1, { authorization: `Bearer ${KEY_A}`, cookie: "a=b" });
    expect(h.contexts).toHaveLength(1);
    const ctx = h.contexts[0] as McpRequestContext;
    expect(ctx.authInfo).toBeUndefined();
    const forwarded = ctx.requestInfo as Request;
    expect(forwarded.headers.get("x-api-key")).toBeNull();
    expect(forwarded.headers.get("authorization")).toBeNull();
    expect(forwarded.headers.get("cookie")).toBeNull();
    expect(forwarded.url).toBe("http://127.0.0.1:8080/mcp");
  });

  it("keeps two tenants apart when their calls interleave", async () => {
    const h = await start();
    const keys = Array.from({ length: 30 }, (_, i) => (i % 2 === 0 ? KEY_A : KEY_C));
    const answers = await Promise.all(keys.map((key, i) => legacyCall(h.port, key, i + 1)));
    answers.forEach((answer, i) => {
      expect(answer.status).toBe(200);
      expect(toolTextOf(answer).tenant).toBe(keys[i] === KEY_A ? "tenant-a" : "tenant-c");
    });
  });
});

describe("JSON logs", () => {
  it("writes one JSON line per request with no body, key or header value", async () => {
    const h = await start();
    await legacyCall(h.port, KEY_A, 1, { authorization: `Bearer ${KEY_B}` });
    await legacyCall(h.port, undefined, 2);
    await send(h.port, { method: "GET", path: `/mcp/${KEY_A}?key=${KEY_A}` });
    await send(h.port, { headers: { ...LEGACY_HEADERS, "x-api-key": KEY_A }, body: `{"broken": "${BODY_MARKER}` });
    await send(h.port, { method: "GET", path: HEALTH_PATH });
    // Lines are written on close; let the last ones land.
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(h.lines.length).toBeGreaterThanOrEqual(4);
    for (const line of h.lines) {
      expect(line).not.toContain(KEY_A);
      expect(line).not.toContain(KEY_B);
      expect(line).not.toContain(BODY_MARKER);
      expect(line).not.toContain("Bearer");
      expect(line.includes("\n")).toBe(false);
    }
    const records = h.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const served = records.find((record) => record["status"] === 200);
    expect(served).toMatchObject({
      level: "info",
      msg: "http_request",
      method: "POST",
      route: "/mcp",
      rpc: ["tools/call"],
      tool: "zapclaw_whoami",
      key: sha256(KEY_A).slice(0, 12),
    });
    expect(typeof served?.["durationMs"]).toBe("number");
    expect(records.find((record) => record["status"] === 401)).toMatchObject({ level: "warn", route: "/mcp" });
    expect(records.find((record) => record["status"] === 404)).toMatchObject({ route: "other" });
    expect(records.some((record) => record["route"] === HEALTH_PATH)).toBe(false);
  });

  it("logs an unknown tool or method name as a fixed word", async () => {
    const h = await start();
    await send(h.port, {
      headers: { ...LEGACY_HEADERS, "x-api-key": KEY_A },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: KEY_B, arguments: {} } }),
    });
    await send(h.port, {
      headers: { ...LEGACY_HEADERS, "x-api-key": KEY_A },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: KEY_B, params: {} }),
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    for (const line of h.lines) expect(line).not.toContain(KEY_B);
    const records = h.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records.some((record) => record["tool"] === "unknown")).toBe(true);
    expect(records.some((record) => Array.isArray(record["rpc"]) && (record["rpc"] as string[]).includes("other"))).toBe(true);
  });

  it("writes to stdout by default", async () => {
    const writes: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      const h = await start({ log: undefined });
      await legacyCall(h.port, undefined, 1);
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      process.stdout.write = original;
    }
    const line = writes.find((chunk) => chunk.includes("http_request"));
    expect(line?.endsWith("\n")).toBe(true);
    expect(JSON.parse(line ?? "{}").status).toBe(401);
  });
});

describe("stage 2: the Protected Resource Metadata route", () => {
  const PRM_PATH = "/.well-known/oauth-protected-resource/mcp";
  /** The production stage 2 environment; every secret is a placeholder of the right shape. */
  const productionStage2 = (): ServeConfig =>
    loadServeConfig({
      NODE_ENV: "production",
      MCP_PUBLIC_URL: "https://mcp.zapclaw.app",
      MCP_STATE_SECRET: Buffer.alloc(32, 9).toString("base64url"),
      ZAPCLAW_INTERNAL_API_URL: "http://zapclaw-api:3101",
      MCP_INTROSPECT_SECRET: "introspect-secret-placeholder-0001",
    });

  it("is not served without config.oauth, exactly as in stage 1", async () => {
    const h = await start();
    for (const path of [PRM_PATH, "/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server"]) {
      const res = await send(h.port, { method: "GET", path });
      expect(res.status, path).toBe(404);
      expect(JSON.parse(res.text)).toEqual({ error: "Not found.", code: "NOT_FOUND" });
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    const records = h.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    for (const record of records) expect(record["route"]).toBe("other");
    expect(h.authCalls.count).toBe(0);
  });

  it("serves exactly the M13.2 fields with config.oauth, outside the Host and Origin checks", async () => {
    const h = await start({ config: productionStage2() });
    const headerSets: Record<string, string>[] = [
      { host: "mcp.zapclaw.app" },
      { host: "127.0.0.1" },
      { host: "mcp.zapclaw.app", origin: "http://localhost:6274" },
    ];
    for (const headers of headerSets) {
      const res = await send(h.port, { method: "GET", path: PRM_PATH, headers });
      expect(res.status).toBe(200);
      expect(JSON.parse(res.text)).toEqual({
        resource: "https://mcp.zapclaw.app/mcp",
        authorization_servers: ["https://api.zapclaw.app"],
        scopes_supported: ["account:read", "conversations:read", "messages:send"],
        bearer_methods_supported: ["header"],
      });
      expect(res.headers["access-control-allow-origin"]).toBe("*");
      expect(res.headers["cache-control"]).toBe("public, max-age=3600");
      expect(String(res.headers["content-type"])).toMatch(/application\/json/);
    }
    // One trailing slash is the same route; another case is not.
    expect((await send(h.port, { method: "GET", path: `${PRM_PATH}/`, headers: { host: "mcp.zapclaw.app" } })).status).toBe(200);
    expect((await send(h.port, { method: "GET", path: PRM_PATH.toUpperCase(), headers: { host: "mcp.zapclaw.app" } })).status).toBe(404);
    // The root document would describe another resource (RFC 9728 section 3.3), so it is not served.
    expect((await send(h.port, { method: "GET", path: "/.well-known/oauth-protected-resource", headers: { host: "mcp.zapclaw.app" } })).status).toBe(404);
    expect(h.authCalls.count).toBe(0);
    expect(h.built).toHaveLength(0);
  });

  it("answers HEAD and a CORS preflight, and 405 to any other method", async () => {
    const h = await start({ config: productionStage2() });
    const head = await send(h.port, { method: "HEAD", path: PRM_PATH, headers: { host: "mcp.zapclaw.app" } });
    expect(head.status).toBe(200);
    expect(head.text).toBe("");

    const preflight = await send(h.port, {
      method: "OPTIONS",
      path: PRM_PATH,
      headers: { host: "mcp.zapclaw.app", origin: "http://localhost:6274", "access-control-request-headers": "mcp-protocol-version" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers["access-control-allow-origin"]).toBe("*");
    expect(preflight.headers["access-control-allow-methods"]).toBe("GET, HEAD, OPTIONS");
    expect(preflight.headers["access-control-allow-headers"]).toBe("mcp-protocol-version");

    const odd = await send(h.port, {
      method: "OPTIONS",
      path: PRM_PATH,
      headers: { host: "mcp.zapclaw.app", "access-control-request-headers": "x y" },
    });
    expect(odd.status).toBe(204);
    expect(odd.headers["access-control-allow-headers"]).toBeUndefined();

    for (const method of ["POST", "PUT", "DELETE"]) {
      const res = await send(h.port, { method, path: PRM_PATH, headers: { host: "mcp.zapclaw.app" }, body: "{}" });
      expect(res.status, method).toBe(405);
      expect(res.headers["allow"]).toBe("GET, HEAD, OPTIONS");
      expect(JSON.parse(res.text)).toEqual({ error: "Method not allowed.", code: "METHOD_NOT_ALLOWED" });
    }
  });

  it("logs the metadata route by name, never the raw path", async () => {
    const h = await start({ config: productionStage2() });
    await send(h.port, { method: "GET", path: PRM_PATH, headers: { host: "mcp.zapclaw.app" } });
    await send(h.port, { method: "GET", path: `${PRM_PATH}x`, headers: { host: "mcp.zapclaw.app" } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const records = h.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records.find((record) => record["status"] === 200)).toMatchObject({ route: PRM_PATH, method: "GET" });
    expect(records.find((record) => record["status"] === 404)).toMatchObject({ route: "other" });
  });

  it("names a served route only when the app serves it", () => {
    expect(routeOf(PRM_PATH)).toBe("other");
    expect(routeOf(PRM_PATH, [PRM_PATH])).toBe(PRM_PATH);
    expect(routeOf(`${PRM_PATH}/`, [PRM_PATH])).toBe(PRM_PATH);
    expect(routeOf(PRM_PATH.toUpperCase(), [PRM_PATH])).toBe("other");
    expect(routeOf("/mcp", [PRM_PATH])).toBe("/mcp");
  });
});

describe("the OpenAI domain challenge route", () => {
  /** A placeholder of the token's shape; OpenAI's real token goes into no file. */
  const TOKEN = "challenge-token-placeholder-0001";
  const withChallenge = (): ServeConfig =>
    loadServeConfig({
      NODE_ENV: "test",
      MCP_PUBLIC_URL: "http://127.0.0.1:8080",
      ZAPCLAW_API_URL: "http://127.0.0.1:9",
      OPENAI_APPS_CHALLENGE: TOKEN,
    });

  it("is the path OpenAI's plugin portal reads", () => {
    expect(OPENAI_APPS_CHALLENGE_PATH).toBe("/.well-known/openai-apps-challenge");
  });

  it("answers 404 without OPENAI_APPS_CHALLENGE", async () => {
    const h = await start();
    const res = await send(h.port, { method: "GET", path: OPENAI_APPS_CHALLENGE_PATH });
    expect(res.status).toBe(404);
    expect(JSON.parse(res.text)).toEqual({ error: "Not found.", code: "NOT_FOUND" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(JSON.parse(h.lines[0] ?? "{}")).toMatchObject({ route: "other", status: 404 });
    expect(h.authCalls.count).toBe(0);
  });

  it("answers exactly the token as plain text, not cached, with no credential and outside the Host check", async () => {
    const h = await start({ config: withChallenge() });
    for (const headers of [{}, { host: "mcp.zapclaw.app" }, { host: "localhost:8080" }]) {
      const res = await send(h.port, { method: "GET", path: OPENAI_APPS_CHALLENGE_PATH, headers });
      expect(res.status).toBe(200);
      expect(res.text).toBe(TOKEN);
      expect(res.headers["content-type"]).toBe("text/plain; charset=utf-8");
      expect(res.headers["cache-control"]).toBe("no-store");
    }
    const head = await send(h.port, { method: "HEAD", path: OPENAI_APPS_CHALLENGE_PATH });
    expect(head.status).toBe(200);
    expect(head.text).toBe("");
    expect(h.authCalls.count).toBe(0);
    expect(h.built).toHaveLength(0);
  });

  it("serves the token at that exact path and to GET only", async () => {
    const h = await start({ config: withChallenge() });
    for (const path of [`${OPENAI_APPS_CHALLENGE_PATH}x`, OPENAI_APPS_CHALLENGE_PATH.toUpperCase(), "/openai-apps-challenge"]) {
      const res = await send(h.port, { method: "GET", path });
      expect(res.status, path).toBe(404);
      expect(res.text).not.toContain(TOKEN);
    }
    const post = await send(h.port, {
      method: "POST",
      path: OPENAI_APPS_CHALLENGE_PATH,
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(post.status).toBe(404);
    expect(post.text).not.toContain(TOKEN);
  });

  it("logs the route by name and never the token", async () => {
    const h = await start({ config: withChallenge() });
    await send(h.port, { method: "GET", path: OPENAI_APPS_CHALLENGE_PATH });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const records = h.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records.find((record) => record["status"] === 200)).toMatchObject({ route: OPENAI_APPS_CHALLENGE_PATH, method: "GET" });
    expect(h.lines.join("\n")).not.toContain(TOKEN);
  });
});

describe("the icon routes", () => {
  const ROUTES = [
    { path: ICON_PATH, type: "image/png", bytes: ICON_PNG },
    { path: FAVICON_PATH, type: "image/x-icon", bytes: FAVICON_ICO },
  ];

  it("are the paths clients and directories ask a host for", () => {
    expect(ICON_PATH).toBe("/icon.png");
    expect(FAVICON_PATH).toBe("/favicon.ico");
  });

  it("answer the icon bytes, cached for a day, with no credential and outside the Host check", async () => {
    const h = await start();
    for (const route of ROUTES) {
      for (const headers of [{}, { host: "mcp.zapclaw.app" }, { host: "localhost:8080" }]) {
        const res = await send(h.port, { method: "GET", path: route.path, headers });
        expect(res.status, route.path).toBe(200);
        expect(res.headers["content-type"]).toBe(route.type);
        expect(res.headers["cache-control"]).toBe("public, max-age=86400");
        expect(res.bytes.equals(route.bytes)).toBe(true);
      }
      const head = await send(h.port, { method: "HEAD", path: route.path });
      expect(head.status).toBe(200);
      expect(head.bytes).toHaveLength(0);
    }
    expect(h.authCalls.count).toBe(0);
    expect(h.built).toHaveLength(0);
  });

  it("serve the icons at those exact paths and to GET only", async () => {
    const h = await start();
    for (const path of ["/ICON.png", "/favicon.png", "/icon.png.bak", "/assets/icon.png"]) {
      const res = await send(h.port, { method: "GET", path });
      expect(res.status, path).toBe(404);
    }
    const post = await send(h.port, { method: "POST", path: ICON_PATH, headers: { "content-type": "application/json" }, body: "{}" });
    expect(post.status).toBe(404);
  });

  it("log the route by name", async () => {
    const h = await start();
    await send(h.port, { method: "GET", path: ICON_PATH });
    await send(h.port, { method: "GET", path: FAVICON_PATH });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const records = h.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records.map((record) => record["route"])).toEqual([ICON_PATH, FAVICON_PATH]);
    expect(records.every((record) => record["status"] === 200)).toBe(true);
  });
});

describe("createServeApp arguments", () => {
  it("refuses missing dependencies and a config without allowed hosts", () => {
    const base = { config: loopbackConfig(), authenticate: fakeAuthenticator({ count: 0 }), createFactory: fakeFactoryBuilder([], []) };
    expect(() => createServeApp({ ...base, authenticate: undefined as never })).toThrow(TypeError);
    expect(() => createServeApp({ ...base, createFactory: undefined as never })).toThrow(TypeError);
    expect(() => createServeApp({ ...base, config: { ...base.config, allowedHosts: [] } })).toThrow(TypeError);
  });
});

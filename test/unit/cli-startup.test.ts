/**
 * Startup of the command line (plan M12.2 startup, M12.3 serve, M15.1 startup cases).
 *
 * The stdio server runs in process over PassThrough streams and is driven with raw JSON-RPC lines,
 * the way a client drives the real binary. The REST API is a fake fetch. The keys are built at run
 * time and only have the agent key shape; none is a real credential.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  EXIT_FAILURE,
  EXIT_USAGE,
  STARTUP_PROBE_TIMEOUT_MS,
  USAGE,
  newProcessSecrets,
  routeTemplateOf,
  runCli,
  type CliOptions,
  type CliRun,
  type ServeRun,
  type StdioRun,
} from "../../src/cli.js";
import { NOT_AGENT_KEY_MESSAGE } from "../../src/config.js";
import { KEY_SETUP_REASONS } from "../../src/server.js";
import { TOOL_ORDER, TOOLS, type ToolName } from "../../src/toolOrder.js";
import { META_REQUIRES_USER_INTERACTION } from "../../src/tools/shared.js";

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

const VERSION = "1.0.0-test";
const API_URL = "http://127.0.0.1:9";
const agentKey = (): string => `zc_agent_${randomBytes(24).toString("base64url")}`;
const liveKey = (): string => `zc_live_${randomBytes(24).toString("base64url")}`;

const fixture = (name: string): { status: number; body: unknown } =>
  JSON.parse(readFileSync(new URL(`../fixtures/rest/${name}.json`, import.meta.url), "utf8")) as { status: number; body: unknown };

const keyInfo = (mode: "assistant" | "autonomous", scopes: string[]): unknown => {
  const body = structuredClone(fixture("get-key-200").body) as { connection: { mode: string; scopes: string[] } };
  body.connection.mode = mode;
  body.connection.scopes = scopes;
  return body;
};

const ALL_SCOPES = ["account:read", "conversations:read", "messages:send"];

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

interface ApiCall {
  readonly url: string;
  readonly path: string;
  readonly method: string;
  readonly headers: Record<string, string>;
}

type ApiHandler = (call: ApiCall, signal: AbortSignal | undefined) => Response | Promise<Response>;

/** A fake REST API: records every call and answers through `handler`. */
const fakeApi = (handler: ApiHandler): { calls: ApiCall[]; fetch: typeof fetch } => {
  const calls: ApiCall[] = [];
  const fetchFn = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const call = { url, path: new URL(url).pathname, method: init?.method ?? "GET", headers };
    calls.push(call);
    return handler(call, init?.signal ?? undefined);
  }) as typeof fetch;
  return { calls, fetch: fetchFn };
};

/** Answers /api/v1/key with `keyBody` and the other routes from the REST fixtures. */
const workingApi = (keyBody: unknown): ApiHandler => (call) => {
  if (call.path === "/api/v1/key") return json(200, keyBody);
  if (call.path === "/api/v1/send/numbers") return json(200, fixture("list-numbers-200").body);
  return json(404, { error: "Not found.", code: "NOT_FOUND" });
};

const offline: ApiHandler = () => Promise.reject(new TypeError("fetch failed"));

/** Never answers; rejects when the caller aborts. */
const hanging: ApiHandler = (_call, signal) =>
  new Promise<Response>((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
  });

/** Valid arguments of every tool, so each call reaches the handler. */
const VALID_ARGS: Record<ToolName, Record<string, unknown>> = {
  zapclaw_whoami: {},
  whatsapp_list_numbers: {},
  whatsapp_list_templates: {},
  whatsapp_check_contact: { contact: "15550100042" },
  whatsapp_list_conversations: {},
  whatsapp_read_conversation: { contact: "15550100042" },
  whatsapp_send_text: { contact: "15550100042", text: "Hello" },
  whatsapp_send_template: { contact: "15550100042", templateName: "order_update", language: "en_US" },
  whatsapp_send_media: { contact: "15550100042", mediaType: "image", url: "https://example.com/photo.jpg" },
  whatsapp_mark_read: { messageId: "wamid.ABCDEFGHIJKLMNOP" },
  whatsapp_get_send_status: { id: "msg_7d1f3c2a-4b5e-4c6d-8e9f-0a1b2c3d4e5f" },
};

const SCOPE_OF: Record<ToolName, string> = Object.fromEntries(TOOLS.map((tool) => [tool.name, tool.scope])) as Record<ToolName, string>;
const SEND_TOOLS: readonly string[] = ["whatsapp_send_text", "whatsapp_send_template", "whatsapp_send_media"];

// ---------------------------------------------------------------------------------------------
// Harness: one stdio server over PassThrough streams
// ---------------------------------------------------------------------------------------------

interface RpcMessage {
  jsonrpc?: string;
  id?: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

interface Session {
  readonly run: StdioRun;
  readonly out: string[];
  readonly err: string[];
  request(method: string, params?: Record<string, unknown>): Promise<RpcMessage>;
  notify(method: string): void;
}

const open: { close(): Promise<void> }[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const item of open.splice(0)) await item.close().catch(() => undefined);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Streams {
  readonly stdin: PassThrough;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  readonly out: string[];
  readonly err: string[];
}

const streams = (): Streams => {
  const s = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), out: [] as string[], err: [] as string[] };
  s.stdout.on("data", (chunk: Buffer) => s.out.push(chunk.toString("utf8")));
  s.stderr.on("data", (chunk: Buffer) => s.err.push(chunk.toString("utf8")));
  return s;
};

const cli = async (options: CliOptions, s: Streams = streams()): Promise<{ run: CliRun; s: Streams }> => {
  const run = await runCli({ version: VERSION, guardConsole: false, stdin: s.stdin, stdout: s.stdout, stderr: s.stderr, ...options });
  if (run.kind !== "exit") open.push(run);
  return { run, s };
};

const startStdio = async (env: Record<string, string>, fetchFn?: typeof fetch, extra: Partial<CliOptions> = {}): Promise<Session> => {
  const { run, s } = await cli({ argv: [], env: { ZAPCLAW_API_URL: API_URL, ...env }, fetch: fetchFn, ...extra });
  if (run.kind !== "stdio") throw new Error(`Expected a stdio run, got ${run.kind}.`);
  let buffer = "";
  let nextId = 0;
  const waiting = new Map<number, (message: RpcMessage) => void>();
  s.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line !== "") {
        const message = JSON.parse(line) as RpcMessage;
        if (typeof message.id === "number") waiting.get(message.id)?.(message);
      }
      index = buffer.indexOf("\n");
    }
  });
  const write = (message: Record<string, unknown>): void => {
    s.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  };
  return {
    run,
    out: s.out,
    err: s.err,
    request: (method, params) =>
      new Promise<RpcMessage>((resolve, reject) => {
        nextId += 1;
        const id = nextId;
        const timer = setTimeout(() => reject(new Error(`No answer to ${method}.`)), 8_000);
        waiting.set(id, (message) => {
          clearTimeout(timer);
          waiting.delete(id);
          resolve(message);
        });
        write({ id, method, ...(params === undefined ? {} : { params }) });
      }),
    notify: (method) => write({ method }),
  };
};

/** The legacy handshake, then tools/list. */
const initialize = async (session: Session): Promise<void> => {
  const answer = await session.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "cli-startup-test", version: "1.0.0" },
  });
  expect(answer.error).toBeUndefined();
  session.notify("notifications/initialized");
};

interface ListedTool {
  name: string;
  _meta?: Record<string, unknown>;
}

const listTools = async (session: Session): Promise<ListedTool[]> => {
  await initialize(session);
  const answer = await session.request("tools/list");
  return (answer.result?.["tools"] ?? []) as ListedTool[];
};

const callTool = async (session: Session, name: ToolName): Promise<{ isError?: boolean; text: string; structured?: unknown }> => {
  const answer = await session.request("tools/call", { name, arguments: VALID_ARGS[name] });
  expect(answer.error).toBeUndefined();
  const result = answer.result as { isError?: boolean; content?: { text: string }[]; structuredContent?: unknown };
  return { isError: result.isError, text: result.content?.[0]?.text ?? "", structured: result.structuredContent };
};

const errorOf = (text: string): { code: string; message: string } => (JSON.parse(text) as { error: { code: string; message: string } }).error;

const tempFile = (content: string): string => {
  const dir = mkdtempSync(join(tmpdir(), "zapclaw-cli-"));
  tempDirs.push(dir);
  const path = join(dir, "key.txt");
  writeFileSync(path, content, "utf8");
  return path;
};

// ---------------------------------------------------------------------------------------------
// stdio
// ---------------------------------------------------------------------------------------------

describe("stdio without a key", () => {
  it("lists all eleven tools with assistant _meta and makes no network call", async () => {
    const api = fakeApi(offline);
    const session = await startStdio({}, api.fetch);
    expect(session.run.auth).toBe("keyless");
    const tools = await listTools(session);
    expect(tools.map((tool) => tool.name)).toEqual([...TOOL_ORDER]);
    for (const tool of tools) {
      expect(tool._meta?.[META_REQUIRES_USER_INTERACTION] === true).toBe(SEND_TOOLS.includes(tool.name));
    }
    expect(api.calls).toEqual([]);
  });

  it("answers KEY_SETUP on every one of the eleven tools", async () => {
    const api = fakeApi(offline);
    const session = await startStdio({}, api.fetch);
    await initialize(session);
    for (const name of TOOL_ORDER) {
      const result = await callTool(session, name);
      expect(result.isError).toBe(true);
      expect(errorOf(result.text).code).toBe("KEY_SETUP");
    }
    expect(api.calls).toEqual([]);
    expect(session.err.join("")).toContain("Every tool answers KEY_SETUP.");
  });

  it("treats blank variables as unset", async () => {
    const session = await startStdio({ ZAPCLAW_API_KEY: "   ", ZAPCLAW_API_KEY_FILE: "" }, fakeApi(offline).fetch);
    expect(session.run.auth).toBe("keyless");
    expect(await listTools(session)).toHaveLength(11);
  });
});

describe("a key that is not an AI agent key", () => {
  it("exits non zero with exactly the M12.2 message on stderr and calls nothing", async () => {
    const api = fakeApi(offline);
    const { run, s } = await cli({ argv: [], env: { ZAPCLAW_API_KEY: liveKey(), ZAPCLAW_API_URL: API_URL }, fetch: api.fetch });
    expect(run).toEqual({ kind: "exit", exitCode: EXIT_FAILURE });
    expect(s.err.join("")).toBe("This is not an AI agent key. Create one at https://app.zapclaw.app/api-keys\n");
    expect(s.err.join("")).toBe(`${NOT_AGENT_KEY_MESSAGE}\n`);
    expect(s.out.join("")).toBe("");
    expect(api.calls).toEqual([]);
  });

  it("refuses a zc_live_ key read from ZAPCLAW_API_KEY_FILE the same way", async () => {
    const path = tempFile(`${liveKey()}\n`);
    const { run, s } = await cli({ argv: ["stdio"], env: { ZAPCLAW_API_KEY_FILE: path } });
    expect(run).toEqual({ kind: "exit", exitCode: EXIT_FAILURE });
    expect(s.err.join("")).toBe(`${NOT_AGENT_KEY_MESSAGE}\n`);
  });
});

describe("offline with a key", () => {
  it("lists all eleven tools, and a call checks the key again", async () => {
    let online = false;
    const api = fakeApi((call, signal) => (online ? workingApi(keyInfo("assistant", ALL_SCOPES))(call, signal) : offline(call, signal)));
    const session = await startStdio({ ZAPCLAW_API_KEY: agentKey() }, api.fetch);
    expect(session.run.auth).toBe("deferred");
    const tools = await listTools(session);
    expect(tools.map((tool) => tool.name)).toEqual([...TOOL_ORDER]);
    expect(session.err.join("")).toContain("(unreachable)");

    const still = await callTool(session, "zapclaw_whoami");
    expect(still.isError).toBe(true);
    expect(errorOf(still.text).code).toBe("UNREACHABLE");

    online = true;
    const now = await callTool(session, "zapclaw_whoami");
    expect(now.isError).toBeUndefined();
    expect((now.structured as { connection: { mode: string } }).connection.mode).toBe("assistant");
  });

  it("lists all eleven when the probe does not answer within its bound", async () => {
    const session = await startStdio({ ZAPCLAW_API_KEY: agentKey() }, fakeApi(hanging).fetch, { probeTimeoutMs: 150 });
    expect(session.run.auth).toBe("deferred");
    expect(await listTools(session)).toHaveLength(11);
  });

  it("bounds the startup probe to 5 seconds in all", async () => {
    expect(STARTUP_PROBE_TIMEOUT_MS).toBe(5_000);
    const started = Date.now();
    const session = await startStdio({ ZAPCLAW_API_KEY: agentKey() }, fakeApi(hanging).fetch);
    const elapsed = Date.now() - started;
    expect(session.run.auth).toBe("deferred");
    expect(elapsed).toBeGreaterThanOrEqual(4_900);
    expect(elapsed).toBeLessThan(7_500);
  }, 12_000);

  it("treats a 503 answer as no answer and lists all eleven", async () => {
    const session = await startStdio(
      { ZAPCLAW_API_KEY: agentKey() },
      fakeApi(() => json(503, { error: "Down.", code: "UNAVAILABLE" })).fetch,
      { probeTimeoutMs: 1_000 },
    );
    expect(session.run.auth).toBe("deferred");
    expect(await listTools(session)).toHaveLength(11);
  });
});

describe("a key whose probe succeeds", () => {
  it("lists only the tools of the key's scopes, in the fixed order", async () => {
    const api = fakeApi(workingApi(keyInfo("autonomous", ["account:read"])));
    const session = await startStdio({ ZAPCLAW_API_KEY: agentKey() }, api.fetch);
    expect(session.run.auth).toBe("key");
    const tools = await listTools(session);
    const expected = TOOL_ORDER.filter((name) => SCOPE_OF[name] === "account:read");
    expect(tools.map((tool) => tool.name)).toEqual(expected);
    expect(expected).toHaveLength(5);
    expect(session.err.join("")).toContain("AI agent key checked: autonomous mode, scopes account:read.");
  });

  it("filters by every scope set", async () => {
    const sets: string[][] = [["conversations:read"], ["messages:send"], ["account:read", "messages:send"], []];
    for (const scopes of sets) {
      const session = await startStdio({ ZAPCLAW_API_KEY: agentKey() }, fakeApi(workingApi(keyInfo("assistant", scopes))).fetch);
      const tools = await listTools(session);
      expect(tools.map((tool) => tool.name)).toEqual(TOOL_ORDER.filter((name) => scopes.includes(SCOPE_OF[name])));
    }
  });

  it("sets _meta by mode: assistant send tools need the user, autonomous ones do not", async () => {
    const assistant = await listTools(await startStdio({ ZAPCLAW_API_KEY: agentKey() }, fakeApi(workingApi(keyInfo("assistant", ALL_SCOPES))).fetch));
    const autonomous = await listTools(await startStdio({ ZAPCLAW_API_KEY: agentKey() }, fakeApi(workingApi(keyInfo("autonomous", ALL_SCOPES))).fetch));
    expect(assistant.map((tool) => tool.name)).toEqual([...TOOL_ORDER]);
    for (const tool of assistant) expect(tool._meta?.[META_REQUIRES_USER_INTERACTION] === true).toBe(SEND_TOOLS.includes(tool.name));
    for (const tool of autonomous) expect(tool._meta?.[META_REQUIRES_USER_INTERACTION]).toBeUndefined();
  });

  it("serves a tool call with the key's mode", async () => {
    const session = await startStdio({ ZAPCLAW_API_KEY: agentKey() }, fakeApi(workingApi(keyInfo("assistant", ALL_SCOPES))).fetch);
    await initialize(session);
    const result = await callTool(session, "whatsapp_list_numbers");
    expect(result.isError).toBeUndefined();
  });
});

describe("a key the API refuses at startup", () => {
  it("starts keyless and every call answers KEY_SETUP with the expiry reason", async () => {
    const expired = fixture("error-key-expired-401");
    const session = await startStdio({ ZAPCLAW_API_KEY: agentKey() }, fakeApi(() => json(expired.status, expired.body)).fetch);
    expect(session.run.auth).toBe("keyless");
    expect(await listTools(session)).toHaveLength(11);
    const result = await callTool(session, "whatsapp_send_text");
    expect(errorOf(result.text)).toMatchObject({ code: "KEY_SETUP", message: KEY_SETUP_REASONS.expired });
  });

  it("names a standard key refused with AGENT_CREDENTIAL_REQUIRED", async () => {
    const session = await startStdio(
      { ZAPCLAW_API_KEY: agentKey() },
      fakeApi(() => json(403, { error: "Agent credential required.", code: "AGENT_CREDENTIAL_REQUIRED" })).fetch,
    );
    expect(session.run.auth).toBe("keyless");
    await initialize(session);
    expect(errorOf((await callTool(session, "zapclaw_whoami")).text)).toMatchObject({ code: "KEY_SETUP", message: KEY_SETUP_REASONS.notAgentKey });
  });
});

describe("headers and per process secrets", () => {
  it("probes GET /api/v1/key with the key, a 32 hex run id and the stdio transport", async () => {
    const key = agentKey();
    const api = fakeApi(workingApi(keyInfo("assistant", ALL_SCOPES)));
    const session = await startStdio({ ZAPCLAW_API_KEY: key }, api.fetch);
    expect(api.calls).toHaveLength(1);
    const probe = api.calls[0] as ApiCall;
    expect(probe.method).toBe("GET");
    expect(probe.path).toBe("/api/v1/key");
    expect(probe.headers["x-api-key"]).toBe(key);
    expect(probe.headers["x-zapclaw-transport"]).toBe("stdio");
    expect(probe.headers["x-zapclaw-run"]).toMatch(/^[0-9a-f]{32}$/);
    expect(probe.headers["x-zapclaw-run"]).toBe(session.run.runId);
    expect(probe.headers["user-agent"]).toBe(`zapclaw-whatsapp-mcp/${VERSION}`);
    expect(probe.headers["x-zapclaw-tool"]).toBeUndefined();

    await initialize(session);
    await callTool(session, "whatsapp_list_numbers");
    const call = api.calls[1] as ApiCall;
    expect(call.headers["x-zapclaw-run"]).toBe(session.run.runId);
    expect(call.headers["x-zapclaw-tool"]).toBe("whatsapp_list_numbers");
    expect(call.headers["x-zapclaw-client"]).toBe("cli-startup-test/1.0.0");
  });

  it("draws a new run id for every process", async () => {
    const a = await startStdio({ ZAPCLAW_API_KEY: agentKey() }, fakeApi(workingApi(keyInfo("assistant", ALL_SCOPES))).fetch);
    const b = await startStdio({ ZAPCLAW_API_KEY: agentKey() }, fakeApi(workingApi(keyInfo("assistant", ALL_SCOPES))).fetch);
    expect(a.run.runId).toMatch(/^[0-9a-f]{32}$/);
    expect(a.run.runId).not.toBe(b.run.runId);
  });

  it("newProcessSecrets gives a 32 hex run id and a 32 byte redacted state secret, new each time", () => {
    const one = newProcessSecrets();
    const two = newProcessSecrets();
    expect(one.runId).toMatch(/^[0-9a-f]{32}$/);
    expect(one.stateSecret.length).toBe(32);
    expect(one.runId).not.toBe(two.runId);
    expect(one.stateSecret.equals(two.stateSecret)).toBe(false);
    expect(JSON.stringify(one)).not.toContain(one.stateSecret.reveal().toString("hex"));
    expect(String(one.stateSecret)).toBe("[redacted]");
  });

  it("newProcessSecrets reads the random source for 16 run id bytes and 32 secret bytes", () => {
    const sizes: number[] = [];
    newProcessSecrets((size) => {
      sizes.push(size);
      return randomBytes(size);
    });
    expect(sizes).toEqual([16, 32]);
  });
});

describe("configuration", () => {
  it("refuses a base URL that is not https, before any call", async () => {
    const api = fakeApi(offline);
    const { run, s } = await cli({ argv: [], env: { ZAPCLAW_API_KEY: agentKey(), ZAPCLAW_API_URL: "http://api.example.com" }, fetch: api.fetch });
    expect(run).toEqual({ kind: "exit", exitCode: EXIT_FAILURE });
    expect(s.err.join("")).toContain("ZAPCLAW_API_URL must use https");
    expect(s.err.join("")).not.toContain("api.example.com");
    expect(api.calls).toEqual([]);
  });

  it("reads the key from ZAPCLAW_API_KEY_FILE, ignoring a byte order mark and the newline", async () => {
    const key = agentKey();
    const api = fakeApi(workingApi(keyInfo("assistant", ALL_SCOPES)));
    const session = await startStdio({ ZAPCLAW_API_KEY_FILE: tempFile(`﻿${key}\r\n`) }, api.fetch);
    expect(session.run.auth).toBe("key");
    expect(api.calls[0]?.headers["x-api-key"]).toBe(key);
  });

  it("answers KEY_SETUP when the key file is missing", async () => {
    const api = fakeApi(offline);
    const session = await startStdio({ ZAPCLAW_API_KEY_FILE: join(tmpdir(), `zapclaw-missing-${randomBytes(6).toString("hex")}.txt`) }, api.fetch);
    expect(session.run.auth).toBe("keyless");
    await initialize(session);
    const error = errorOf((await callTool(session, "zapclaw_whoami")).text);
    expect(error.code).toBe("KEY_SETUP");
    expect(error.message).toContain("does not exist");
    expect(api.calls).toEqual([]);
  });

  it("answers KEY_SETUP when both key variables are set", async () => {
    const session = await startStdio({ ZAPCLAW_API_KEY: agentKey(), ZAPCLAW_API_KEY_FILE: tempFile(agentKey()) }, fakeApi(offline).fetch);
    expect(session.run.auth).toBe("keyless");
    await initialize(session);
    expect(errorOf((await callTool(session, "zapclaw_whoami")).text).message).toContain("Set only one.");
  });

  it("answers KEY_SETUP for a truncated agent key", async () => {
    const session = await startStdio({ ZAPCLAW_API_KEY: "zc_agent_short" }, fakeApi(offline).fetch);
    expect(session.run.auth).toBe("keyless");
  });
});

describe("command line", () => {
  it("prints the usage on stderr for an unknown argument, without echoing it", async () => {
    const key = agentKey();
    const { run, s } = await cli({ argv: [key] });
    expect(run).toEqual({ kind: "exit", exitCode: EXIT_USAGE });
    expect(s.err.join("")).toBe(`${USAGE}\n`);
    expect(s.err.join("")).not.toContain(key);
    expect(s.out.join("")).toBe("");
  });

  it("refuses extra arguments", async () => {
    const { run } = await cli({ argv: ["serve", "now"] });
    expect(run).toEqual({ kind: "exit", exitCode: EXIT_USAGE });
  });

  it("prints the version and the help on stdout", async () => {
    const version = await cli({ argv: ["--version"] });
    expect(version.run).toEqual({ kind: "exit", exitCode: 0 });
    expect(version.s.out.join("")).toBe(`${VERSION}\n`);
    const help = await cli({ argv: ["--help"] });
    expect(help.s.out.join("")).toBe(`${USAGE}\n`);
  });

  it("reads the version from package.json by default", async () => {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
    const { s } = await cli({ argv: ["-v"], version: undefined });
    expect(s.out.join("")).toBe(`${pkg.version}\n`);
  });

  it("names REST routes by template, never by the raw path", () => {
    expect(routeTemplateOf("https://api.zapclaw.app/api/v1/send/contacts/15550100042?from=1555")).toBe("/api/v1/send/contacts/{contact}");
    expect(routeTemplateOf("https://api.zapclaw.app/api/v1/send/status/hold_7d1f3c2a-4b5e-4c6d-8e9f-0a1b2c3d4e5f")).toBe("/api/v1/send/status/{id}");
    expect(routeTemplateOf("https://api.zapclaw.app/api/v1/key")).toBe("/api/v1/key");
    expect(routeTemplateOf("https://api.zapclaw.app/somewhere/else")).toBe("other");
    expect(routeTemplateOf("not a url")).toBe("other");
  });
});

// ---------------------------------------------------------------------------------------------
// serve
// ---------------------------------------------------------------------------------------------

interface RawResponse {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly text: string;
}

const send = (port: number, options: { method?: string; path?: string; headers?: Record<string, string>; body?: string }): Promise<RawResponse> =>
  new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, method: options.method ?? "POST", path: options.path ?? "/mcp", headers: { host: `127.0.0.1:${port}`, ...options.headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });

const MCP_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };

const rpcOf = (response: RawResponse): RpcMessage => {
  const text = response.text.trim();
  const body = text.startsWith("{") ? text : (text.split("\n").find((line) => line.startsWith("data: ")) ?? "").slice(6);
  return JSON.parse(body) as RpcMessage;
};

const SERVE_ENV = { NODE_ENV: "test", MCP_PUBLIC_URL: "http://127.0.0.1:8080", ZAPCLAW_API_URL: API_URL };

const startServe = async (fetchFn: typeof fetch, env: Record<string, string> = {}): Promise<{ run: ServeRun; s: Streams }> => {
  const { run, s } = await cli({ argv: ["serve"], env: { ...SERVE_ENV, ...env }, fetch: fetchFn, listen: { port: 0, host: "127.0.0.1" } });
  if (run.kind !== "serve") throw new Error(`Expected a serve run, got ${JSON.stringify(run)}: ${s.err.join("")}`);
  return { run, s };
};

describe("serve", () => {
  it("refuses to start while ZAPCLAW_API_KEY is set, without printing the key", async () => {
    const key = agentKey();
    const { run, s } = await cli({ argv: ["serve"], env: { ...SERVE_ENV, ZAPCLAW_API_KEY: key } });
    expect(run).toEqual({ kind: "exit", exitCode: EXIT_FAILURE });
    const line = JSON.parse(s.err.join("").trim()) as Record<string, string>;
    expect(line).toMatchObject({ level: "error", msg: "startup_failed", code: "SERVE_REFUSES_API_KEY", variable: "ZAPCLAW_API_KEY" });
    expect(s.err.join("")).not.toContain(key);
  });

  it("refuses to start while ZAPCLAW_API_KEY_FILE is set", async () => {
    const { run, s } = await cli({ argv: ["serve"], env: { ...SERVE_ENV, ZAPCLAW_API_KEY_FILE: "/run/secrets/key" } });
    expect(run).toEqual({ kind: "exit", exitCode: EXIT_FAILURE });
    expect(s.err.join("")).toContain("SERVE_REFUSES_API_KEY");
  });

  it("refuses to start in production without a state secret", async () => {
    const { run, s } = await cli({ argv: ["serve"], env: { NODE_ENV: "production", MCP_PUBLIC_URL: "https://mcp.zapclaw.app" } });
    expect(run).toEqual({ kind: "exit", exitCode: EXIT_FAILURE });
    expect(s.err.join("")).toContain("STATE_SECRET_REQUIRED");
  });

  it("serves /healthz with the version and logs listening as JSON on stdout", async () => {
    const { run, s } = await startServe(fakeApi(offline).fetch);
    const res = await send(run.port, { method: "GET", path: "/healthz" });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text)).toEqual({ status: "ok", version: VERSION });
    const first = JSON.parse(s.out.join("").split("\n")[0] as string) as Record<string, unknown>;
    expect(first).toMatchObject({ level: "info", msg: "listening", port: run.port, version: VERSION, stage: 1 });
  });

  it("refuses POST /mcp without a key with the stage 1 challenge from the MCPP-15 authenticator", async () => {
    const api = fakeApi(offline);
    const { run } = await startServe(api.fetch);
    const res = await send(run.port, { headers: MCP_HEADERS, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    expect(res.status).toBe(401);
    expect(res.headers["www-authenticate"]).toBe('Bearer realm="zapclaw"');
    expect((JSON.parse(res.text) as { error: { code: string } }).error.code).toBe("CREDENTIAL_INVALID");
    expect(api.calls).toEqual([]);
  });

  it("builds the server from TOOLS, shaped by the caller's key probe over transport http", async () => {
    const key = agentKey();
    const api = fakeApi(workingApi(keyInfo("assistant", ["account:read"])));
    const { run } = await startServe(api.fetch);
    const res = await send(run.port, {
      headers: { ...MCP_HEADERS, "x-api-key": key },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(200);
    const tools = (rpcOf(res).result?.["tools"] ?? []) as ListedTool[];
    expect(tools.map((tool) => tool.name)).toEqual(TOOL_ORDER.filter((name) => SCOPE_OF[name] === "account:read"));
    const probe = api.calls[0] as ApiCall;
    expect(probe.path).toBe("/api/v1/key");
    expect(probe.headers["x-api-key"]).toBe(key);
    expect(probe.headers["x-zapclaw-transport"]).toBe("http");
    expect(probe.headers["x-zapclaw-run"]).toBeUndefined();

    const call = await send(run.port, {
      headers: { ...MCP_HEADERS, authorization: `Bearer ${key}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "whatsapp_list_numbers", arguments: {} } }),
    });
    expect(call.status).toBe(200);
    expect((rpcOf(call).result as { isError?: boolean }).isError).toBeUndefined();
    const toolCall = api.calls.find((entry) => entry.path === "/api/v1/send/numbers") as ApiCall;
    expect(toolCall.headers["x-api-key"]).toBe(key);
    expect(toolCall.headers["x-zapclaw-tool"]).toBe("whatsapp_list_numbers");
  });

  it("lists all eleven when the caller's probe cannot finish", async () => {
    const { run } = await startServe(fakeApi(offline).fetch);
    const res = await send(run.port, {
      headers: { ...MCP_HEADERS, "x-api-key": agentKey() },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(((rpcOf(res).result?.["tools"] ?? []) as ListedTool[]).map((tool) => tool.name)).toEqual([...TOOL_ORDER]);
  });
});

// ---------------------------------------------------------------------------------------------
// serve, stage 2
// ---------------------------------------------------------------------------------------------

/** The backend's recorded introspection placeholders (test/fixtures/introspect, MCP-119). */
const INTROSPECT = JSON.parse(readFileSync(new URL("../fixtures/introspect/index.json", import.meta.url), "utf8")) as {
  placeholders: Record<"secret" | "accessToken" | "internalToken", string>;
};
const INTROSPECT_200 = JSON.parse(readFileSync(new URL("../fixtures/introspect/introspect-200.json", import.meta.url), "utf8")) as {
  response: { body: Record<string, unknown> };
};
const INTERNAL_URL = "http://127.0.0.1:7";
const STAGE2_ENV = { ZAPCLAW_INTERNAL_API_URL: INTERNAL_URL, MCP_INTROSPECT_SECRET: INTROSPECT.placeholders.secret };
const OAUTH_CHALLENGE =
  'Bearer resource_metadata="http://127.0.0.1:8080/.well-known/oauth-protected-resource/mcp", scope="account:read conversations:read messages:send"';

/** The recorded live answer for the loopback resource, with its times next to now. */
const liveIntrospection = (): unknown => {
  const body = structuredClone(INTROSPECT_200.response.body);
  body["expiresAt"] = new Date(Date.now() + 300_000).toISOString();
  body["expiresIn"] = 300;
  body["accessTokenExpiresAt"] = new Date(Date.now() + 3_600_000).toISOString();
  body["resource"] = "http://127.0.0.1:8080/mcp";
  return body;
};

/** The REST API on port 9 and the introspection on port 7. */
const stage2Api = (introspection: () => Response): ApiHandler => (call) => {
  const url = new URL(call.url);
  if (url.port === "7" && call.path === "/internal/mcp/introspect") return introspection();
  if (url.port === "9") return workingApi(keyInfo("assistant", ALL_SCOPES))(call, undefined);
  return json(404, { error: "Not found.", code: "NOT_FOUND" });
};

const stdoutLines = (s: Streams): Record<string, unknown>[] =>
  s.out
    .join("")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

describe("serve, stage 2", () => {
  it("starts at stage 2 with the OAuth pair, says so and serves the Protected Resource Metadata", async () => {
    const { run, s } = await startServe(fakeApi(offline).fetch, STAGE2_ENV);
    expect(stdoutLines(s)[0]).toMatchObject({ msg: "listening", stage: 2, version: VERSION });
    const res = await send(run.port, { method: "GET", path: "/.well-known/oauth-protected-resource/mcp" });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text)).toEqual({
      resource: "http://127.0.0.1:8080/mcp",
      authorization_servers: [API_URL],
      scopes_supported: ALL_SCOPES,
      bearer_methods_supported: ["header"],
    });
  });

  it("serves no metadata and the realm challenge without the pair", async () => {
    const { run } = await startServe(fakeApi(offline).fetch);
    expect((await send(run.port, { method: "GET", path: "/.well-known/oauth-protected-resource/mcp" })).status).toBe(404);
  });

  it("refuses POST /mcp without a credential with the resource metadata challenge", async () => {
    const api = fakeApi(offline);
    const { run } = await startServe(api.fetch, STAGE2_ENV);
    const res = await send(run.port, { headers: MCP_HEADERS, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    expect(res.status).toBe(401);
    expect(res.headers["www-authenticate"]).toBe(OAUTH_CHALLENGE);
    expect(api.calls).toEqual([]);
  });

  it("serves an OAuth tool call through the internal token, never the access token", async () => {
    const api = fakeApi(stage2Api(() => json(200, liveIntrospection())));
    const { run, s } = await startServe(api.fetch, STAGE2_ENV);
    const call = await send(run.port, {
      headers: { ...MCP_HEADERS, authorization: `Bearer ${INTROSPECT.placeholders.accessToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whatsapp_list_numbers", arguments: {} } }),
    });
    expect(call.status).toBe(200);
    expect((rpcOf(call).result as { isError?: boolean }).isError).toBeUndefined();
    const introspection = api.calls.find((entry) => entry.path === "/internal/mcp/introspect") as ApiCall;
    expect(introspection.url).toBe(`${INTERNAL_URL}/internal/mcp/introspect`);
    expect(introspection.headers["authorization"]).toBe(`Bearer ${INTROSPECT.placeholders.secret}`);
    const rest = api.calls.find((entry) => entry.path === "/api/v1/send/numbers") as ApiCall;
    expect(rest.headers["authorization"]).toBe(`Bearer ${INTROSPECT.placeholders.internalToken}`);
    expect(rest.headers["x-api-key"]).toBeUndefined();
    for (const entry of api.calls.filter((c) => c.path !== "/internal/mcp/introspect")) {
      expect(JSON.stringify(entry)).not.toContain(INTROSPECT.placeholders.accessToken);
      expect(JSON.stringify(entry)).not.toContain(INTROSPECT.placeholders.secret);
    }
    for (const text of [s.out.join(""), s.err.join("")]) {
      for (const secret of Object.values(INTROSPECT.placeholders)) expect(text).not.toContain(secret);
    }
  });

  it("refuses to start with only one of the pair, without printing the secret", async () => {
    const { run, s } = await cli({ argv: ["serve"], env: { ...SERVE_ENV, MCP_INTROSPECT_SECRET: INTROSPECT.placeholders.secret } });
    expect(run).toEqual({ kind: "exit", exitCode: EXIT_FAILURE });
    expect(JSON.parse(s.err.join("").trim())).toMatchObject({ msg: "startup_failed", code: "OAUTH_HALF_CONFIGURED" });
    expect(s.err.join("")).not.toContain(INTROSPECT.placeholders.secret);
  });

  it("logs why the introspection cannot answer at most once a minute, also without debug", async () => {
    const refused = (): Response =>
      new Response(JSON.stringify({ error: "A valid introspection secret is required", code: "UNAUTHENTICATED" }), {
        status: 401,
        headers: { "content-type": "application/json", "www-authenticate": 'Bearer realm="zapclaw-introspection"' },
      });
    const api = fakeApi(stage2Api(refused));
    const { run, s } = await startServe(api.fetch, STAGE2_ENV);
    for (let i = 0; i < 2; i += 1) {
      const res = await send(run.port, {
        headers: { ...MCP_HEADERS, authorization: `Bearer ${INTROSPECT.placeholders.accessToken}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: i + 1, method: "tools/list" }),
      });
      expect(res.status).toBe(503);
      expect(res.headers["www-authenticate"]).toBeUndefined();
      expect(Number(res.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    const warnings = stdoutLines(s).filter((line) => line["msg"] === "introspection_unavailable");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ level: "error", cause: "secret_refused", heldBack: 0 });
    expect(s.out.join("")).not.toContain(INTROSPECT.placeholders.secret);
    expect(s.out.join("")).not.toContain(INTROSPECT.placeholders.accessToken);
  });
});

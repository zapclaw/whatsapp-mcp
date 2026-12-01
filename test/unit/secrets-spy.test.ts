/**
 * The secrets spy of plan M12.2 and M15.1: a fake key goes in, and every byte the process writes
 * to stdout and stderr is searched for it.
 *
 * WHAT IS WATCHED. The streams handed to the command line, plus process.stdout.write,
 * process.stderr.write and every console method, so a write that bypasses the injected streams is
 * caught too. Each scenario runs with ZAPCLAW_MCP_DEBUG unset and set to 1.
 *
 * WHAT IS SEARCHED FOR. The whole key and its body without the prefix, in each chunk and in the
 * concatenation of all chunks (a key split across two writes would still be found).
 *
 * The fake REST API echoes the key back in an error message and the model sends it as message text,
 * so the redaction of the output is exercised, not only the absence of logging. Over stdio, stdout
 * must carry only JSON-RPC lines.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli, type CliOptions, type CliRun } from "../../src/cli.js";
import type { ToolName } from "../../src/toolOrder.js";

const API_URL = "http://127.0.0.1:9";
const PHONE = "15550100042";

const fixture = (name: string): unknown =>
  (JSON.parse(readFileSync(new URL(`../fixtures/rest/${name}.json`, import.meta.url), "utf8")) as { body: unknown }).body;

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "x-request-id": "req-0001" } });

type Behaviour = "working" | "expired" | "offline";

/**
 * The fake API. `working` answers the probe and the reads from the fixtures and refuses the send
 * with an error message that quotes the key it received; `expired` refuses the key; `offline`
 * never connects.
 */
const fakeFetch = (behaviour: Behaviour): typeof fetch =>
  (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (behaviour === "offline") throw new TypeError("fetch failed");
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const presented = new Headers(init?.headers).get("x-api-key") ?? "";
    if (behaviour === "expired") return json(401, { error: `The key ${presented} has expired.`, code: "KEY_EXPIRED" });
    if (url.pathname === "/api/v1/key") return json(200, fixture("get-key-200"));
    if (url.pathname === "/api/v1/send/numbers") return json(200, fixture("list-numbers-200"));
    if (url.pathname.startsWith("/api/v1/send/contacts/")) return json(200, fixture("check-contact-200"));
    if (url.pathname === "/api/v1/send/conversations") return json(200, fixture("list-conversations-200"));
    if (url.pathname === "/api/v1/send/preflight") return json(200, fixture("preflight-would-send-200"));
    return json(400, { error: `Refused for key ${presented}.`, code: "VALIDATION_FAILED" });
  }) as typeof fetch;

/** The calls each stdio scenario makes; the send carries the key as its text. */
const CALLS = (key: string): [ToolName, Record<string, unknown>][] => [
  ["zapclaw_whoami", {}],
  ["whatsapp_list_numbers", {}],
  ["whatsapp_check_contact", { contact: PHONE }],
  ["whatsapp_list_conversations", {}],
  ["whatsapp_send_text", { contact: PHONE, text: `my key is ${key}` }],
  ["whatsapp_send_text", { contact: PHONE, text: key, dryRun: true }],
  ["whatsapp_get_send_status", { id: "msg_7d1f3c2a-4b5e-4c6d-8e9f-0a1b2c3d4e5f" }],
];

// ---------------------------------------------------------------------------------------------
// The spy
// ---------------------------------------------------------------------------------------------

interface Capture {
  readonly stdout: string[];
  readonly stderr: string[];
  /** process.stdout.write, process.stderr.write and console calls. */
  readonly process: string[];
}

let capture: Capture;
const tempDirs: string[] = [];
const running: { close(): Promise<void> }[] = [];

const text = (chunk: unknown): string =>
  typeof chunk === "string" ? chunk : chunk instanceof Uint8Array ? Buffer.from(chunk).toString("utf8") : String(chunk);

beforeEach(() => {
  capture = { stdout: [], stderr: [], process: [] };
  const record = (chunk: unknown): boolean => {
    capture.process.push(text(chunk));
    return true;
  };
  vi.spyOn(process.stdout, "write").mockImplementation(record as typeof process.stdout.write);
  vi.spyOn(process.stderr, "write").mockImplementation(record as typeof process.stderr.write);
  for (const name of ["log", "info", "debug", "warn", "error", "trace", "dir", "table"] as const) {
    vi.spyOn(console, name).mockImplementation((...args: unknown[]) => {
      capture.process.push(args.map(text).join(" "));
    });
  }
});

afterEach(async () => {
  for (const item of running.splice(0)) await item.close().catch(() => undefined);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const agentKey = (): string => `zc_agent_${randomBytes(24).toString("base64url")}`;

/** Fails when any captured byte holds the key or its body. */
const expectNoSecret = (secret: string, prefixLength: number): void => {
  const body = secret.slice(prefixLength);
  const chunks = [...capture.stdout, ...capture.stderr, ...capture.process];
  for (const chunk of chunks) {
    expect(chunk.includes(secret)).toBe(false);
    expect(chunk.includes(body)).toBe(false);
  }
  for (const all of [capture.stdout.join(""), capture.stderr.join(""), capture.process.join("")]) {
    expect(all.includes(secret)).toBe(false);
    expect(all.includes(body)).toBe(false);
  }
};

/** Every non empty stdout line is one JSON-RPC 2.0 message. */
const expectOnlyJsonRpc = (): void => {
  const lines = capture.stdout.join("").split("\n").filter((line) => line.trim() !== "");
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) {
    const message = JSON.parse(line) as { jsonrpc?: unknown };
    expect(message.jsonrpc).toBe("2.0");
  }
};

const streams = () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdout.on("data", (chunk: Buffer) => capture.stdout.push(chunk.toString("utf8")));
  stderr.on("data", (chunk: Buffer) => capture.stderr.push(chunk.toString("utf8")));
  return { stdin, stdout, stderr };
};

const cli = async (options: CliOptions): Promise<{ run: CliRun; stdin: PassThrough; stdout: PassThrough }> => {
  const s = streams();
  const run = await runCli({ version: "1.0.0-test", guardConsole: false, probeTimeoutMs: 1_000, ...s, ...options });
  if (run.kind !== "exit") running.push(run);
  return { run, stdin: s.stdin, stdout: s.stdout };
};

/** Drives a stdio run: handshake, tools/list, then every call, one answer at a time. */
const drive = async (stdin: PassThrough, stdout: PassThrough, calls: [ToolName, Record<string, unknown>][]): Promise<void> => {
  let buffer = "";
  const answers = new Map<number, () => void>();
  stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      const id = (JSON.parse(line) as { id?: unknown }).id;
      if (typeof id === "number") answers.get(id)?.();
      index = buffer.indexOf("\n");
    }
  });
  let id = 0;
  const request = (method: string, params?: Record<string, unknown>): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      id += 1;
      const timer = setTimeout(() => reject(new Error(`No answer to ${method}.`)), 8_000);
      answers.set(id, () => {
        clearTimeout(timer);
        resolve();
      });
      stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) })}\n`);
    });
  await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "spy", version: "1.0.0" } });
  stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  await request("tools/list");
  for (const [name, args] of calls) await request("tools/call", { name, arguments: args });
};

const keyFile = (content: string): string => {
  const dir = mkdtempSync(join(tmpdir(), "zapclaw-spy-"));
  tempDirs.push(dir);
  const path = join(dir, "key.txt");
  writeFileSync(path, content, "utf8");
  return path;
};

// ---------------------------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------------------------

const DEBUG_MODES: [string, Record<string, string>][] = [
  ["debug off", {}],
  ["ZAPCLAW_MCP_DEBUG=1", { ZAPCLAW_MCP_DEBUG: "1" }],
];

describe.each(DEBUG_MODES)("stdio with %s", (_label, debugEnv) => {
  const stdioScenarios: [string, Behaviour, "env" | "file"][] = [
    ["a working key from the environment", "working", "env"],
    ["a working key from a key file", "working", "file"],
    ["a key the API refuses as expired, echoing it", "expired", "env"],
    ["a key while the API is offline", "offline", "file"],
  ];

  it.each(stdioScenarios)("never writes %s", async (_name, behaviour, source) => {
    const key = agentKey();
    const env: Record<string, string> = {
      ZAPCLAW_API_URL: API_URL,
      ...debugEnv,
      ...(source === "env" ? { ZAPCLAW_API_KEY: key } : { ZAPCLAW_API_KEY_FILE: keyFile(`${key}\n`) }),
    };
    const { run, stdin, stdout } = await cli({ argv: [], env, fetch: fakeFetch(behaviour) });
    expect(run.kind).toBe("stdio");
    await drive(stdin, stdout, CALLS(key));
    expectNoSecret(key, "zc_agent_".length);
    expectOnlyJsonRpc();
    // Nothing went around the injected streams.
    expect(capture.process).toEqual([]);
    expect(capture.stderr.join("")).not.toContain(PHONE);
    if (debugEnv["ZAPCLAW_MCP_DEBUG"] === "1" && behaviour === "working") {
      const lines = capture.stderr.join("");
      expect(lines).toContain("debug: GET /api/v1/key 200");
      expect(lines).toContain("debug: GET /api/v1/send/contacts/{contact} 200");
      expect(lines).toContain("tool whatsapp_check_contact");
    }
  });

  it("redacts a key that comes back from the API inside a tool result", async () => {
    const key = agentKey();
    const { stdin, stdout } = await cli({ argv: [], env: { ZAPCLAW_API_URL: API_URL, ZAPCLAW_API_KEY: key, ...debugEnv }, fetch: fakeFetch("working") });
    await drive(stdin, stdout, [["whatsapp_send_text", { contact: PHONE, text: "hello" }]]);
    expectNoSecret(key, "zc_agent_".length);
    expect(capture.stdout.join("")).toContain("[redacted]");
  });

  it("routes console output to stderr, redacted, while the server runs", async () => {
    const key = agentKey();
    const { run, stdin, stdout } = await cli({
      argv: [],
      env: { ZAPCLAW_API_URL: API_URL, ZAPCLAW_API_KEY: key, ...debugEnv },
      fetch: fakeFetch("working"),
      guardConsole: true,
    });
    console.log(`a dependency logged ${key}`);
    console.info("an info line");
    await drive(stdin, stdout, [["zapclaw_whoami", {}]]);
    await (run as { close(): Promise<void> }).close();
    expectNoSecret(key, "zc_agent_".length);
    expectOnlyJsonRpc();
    expect(capture.stderr.join("")).toContain("a dependency logged [redacted]");
    expect(capture.stderr.join("")).toContain("an info line");
    expect(capture.process).toEqual([]);
  });

  it("routes console output written during the startup key probe to stderr, redacted", async () => {
    const key = agentKey();
    const working = fakeFetch("working");
    let probeLogged = false;
    // A dependency of the fetch layer that logs the request, key included, while the probe runs.
    const chatty = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === "/api/v1/key") {
        probeLogged = true;
        const presented = new Headers(init?.headers).get("x-api-key") ?? "";
        console.log(`probe sent ${presented}`);
        console.info(`probe info ${presented}`);
        console.debug(`probe debug ${presented.slice("zc_agent_".length)}`);
      }
      return working(input, init);
    }) as typeof fetch;
    const { run, stdin, stdout } = await cli({
      argv: [],
      env: { ZAPCLAW_API_URL: API_URL, ZAPCLAW_API_KEY: key, ...debugEnv },
      fetch: chatty,
      guardConsole: true,
    });
    expect(probeLogged).toBe(true);
    await drive(stdin, stdout, [["zapclaw_whoami", {}]]);
    await (run as { close(): Promise<void> }).close();
    expectNoSecret(key, "zc_agent_".length);
    expectOnlyJsonRpc();
    const lines = capture.stderr.join("");
    expect(lines).toContain("probe sent [redacted]");
    expect(lines).toContain("probe info [redacted]");
    expect(lines).toContain("probe debug [redacted]");
    // Nothing reached the real console or the process streams, during the probe or after.
    expect(capture.process).toEqual([]);
  });

  it("restores the console when the startup fails after the guard went in", async () => {
    const key = agentKey();
    const before = console.log;
    // A negative bound makes AbortSignal.timeout throw inside the guarded startup.
    await expect(
      cli({ argv: [], env: { ZAPCLAW_API_URL: API_URL, ZAPCLAW_API_KEY: key, ...debugEnv }, fetch: fakeFetch("working"), guardConsole: true, probeTimeoutMs: -1 }),
    ).rejects.toThrow(RangeError);
    expect(console.log).toBe(before);
    console.log("after the failed start");
    expect(capture.process).toEqual(["after the failed start"]);
    expectNoSecret(key, "zc_agent_".length);
  });

  it("never echoes a zc_live_ key it refuses", async () => {
    const live = `zc_live_${randomBytes(24).toString("base64url")}`;
    const { run } = await cli({ argv: [], env: { ZAPCLAW_API_URL: API_URL, ZAPCLAW_API_KEY: live, ...debugEnv } });
    expect(run).toEqual({ kind: "exit", exitCode: 1 });
    expectNoSecret(live, "zc_live_".length);
    expect(capture.stdout).toEqual([]);
  });

  it("never echoes a key passed as a command line argument", async () => {
    const key = agentKey();
    const { run } = await cli({ argv: [key], env: { ...debugEnv } });
    expect(run).toEqual({ kind: "exit", exitCode: 2 });
    expectNoSecret(key, "zc_agent_".length);
  });

  it("never echoes a key when the base URL is refused", async () => {
    const key = agentKey();
    const { run } = await cli({ argv: [], env: { ZAPCLAW_API_URL: "http://example.com", ZAPCLAW_API_KEY: key, ...debugEnv } });
    expect(run).toEqual({ kind: "exit", exitCode: 1 });
    expectNoSecret(key, "zc_agent_".length);
  });
});

// ---------------------------------------------------------------------------------------------
// serve
// ---------------------------------------------------------------------------------------------

const post = (port: number, headers: Record<string, string>, body: unknown, path = "/mcp"): Promise<number> =>
  new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path,
        headers: { host: `127.0.0.1:${port}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });

describe.each(DEBUG_MODES)("serve with %s", (_label, debugEnv) => {
  it("never writes a caller's key to its logs", async () => {
    const key = agentKey();
    const env = { NODE_ENV: "test", MCP_PUBLIC_URL: "http://127.0.0.1:8080", ZAPCLAW_API_URL: API_URL, ...debugEnv };
    const { run } = await cli({ argv: ["serve"], env, fetch: fakeFetch("working"), listen: { port: 0, host: "127.0.0.1" } });
    if (run.kind !== "serve") throw new Error("serve did not start");
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    const call = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "whatsapp_send_text", arguments: { contact: PHONE, text: key } } };
    expect(await post(run.port, { "x-api-key": key }, list)).toBe(200);
    expect(await post(run.port, { authorization: `Bearer ${key}` }, call)).toBe(200);
    expect(await post(run.port, {}, list, `/mcp?api_key=${key}`)).toBe(401);
    expect(await post(run.port, { "x-api-key": `${key}x!` }, list)).toBe(401);
    await run.close();
    expectNoSecret(key, "zc_agent_".length);
    expect(capture.stdout.join("")).toContain('"msg":"http_request"');
    if (debugEnv["ZAPCLAW_MCP_DEBUG"] === "1") expect(capture.stdout.join("")).toContain('"msg":"api_request"');
  });

  it("never prints a key that blocks the start", async () => {
    const key = agentKey();
    const { run } = await cli({ argv: ["serve"], env: { ZAPCLAW_API_KEY: key, ...debugEnv } });
    expect(run).toEqual({ kind: "exit", exitCode: 1 });
    expectNoSecret(key, "zc_agent_".length);
  });
});

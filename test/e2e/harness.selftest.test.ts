/**
 * Self test of the end to end harness (MCPP-20): Prism, the fake two tenant API, the build lock,
 * the launch helpers and the shared scenarios. It does not need dist/: the scenarios are checked
 * against the real server code mounted in process, over HTTP, with a v2 client.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { loadServeConfig } from "../../src/config.js";
import { createServeApp, listenServeApp, type ListeningServeApp } from "../../src/http/app.js";
import { authenticatorFromServeConfig, toHttpAuthenticator } from "../../src/http/auth.js";
import { createServerFactory } from "../../src/server.js";
import {
  APPROVAL_URL_PUBLIC_PATTERN,
  HOLD_CODE_PATTERN,
} from "../../src/approval.js";
import {
  EXPIRED_KEY,
  HOLD_MARKER,
  TENANT_ALPHA,
  TENANT_BETA,
  startFakeApi,
  type FakeApi,
} from "./fake-api.js";
import {
  OPENAPI_PATH,
  e2eEnv,
  ensureBuilt,
  freeLoopbackPort,
  isPortOpen,
  spawnManaged,
  startPrism,
  startServe,
  stdioLaunch,
  waitUntil,
  type PrismHandle,
} from "./harness.js";
import {
  EXPECTED_TOOL_ORDER,
  SCENARIOS,
  scenariosFor,
  type ListedTool,
  type ScenarioClient,
  type ToolCallOutcome,
} from "./scenarios.js";

const keyHeaders = (key: string): Record<string, string> => ({ "X-API-Key": key });

const getJson = async (url: string, key?: string): Promise<{ status: number; body: any; headers: Headers }> => {
  const res = await fetch(url, { headers: key === undefined ? {} : keyHeaders(key) });
  const text = await res.text();
  return { status: res.status, body: text === "" ? undefined : JSON.parse(text), headers: res.headers };
};

const postJson = async (
  url: string,
  key: string,
  body: unknown,
  extra: Record<string, string> = {},
): Promise<{ status: number; body: any; headers: Headers }> => {
  const res = await fetch(url, {
    method: "POST",
    headers: { ...keyHeaders(key), "content-type": "application/json", ...extra },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json(), headers: res.headers };
};

// ---------------------------------------------------------------------------------------------
// Prism
// ---------------------------------------------------------------------------------------------

describe("Prism mock", () => {
  let prism: PrismHandle;
  beforeAll(async () => {
    prism = await startPrism();
  });
  afterAll(async () => {
    await prism?.close();
  });

  it("starts from openapi/openapi.yaml on a free loopback port", async () => {
    expect(OPENAPI_PATH.endsWith("openapi.yaml")).toBe(true);
    expect(prism.url).toBe(`http://127.0.0.1:${prism.port}`);
    expect(prism.port).toBeGreaterThan(1023);
    expect(await isPortOpen(prism.port)).toBe(true);
  });

  it("answers a fixture GET from the spec and refuses a request without a key", async () => {
    const ok = await getJson(`${prism.url}/api/v1/send/numbers`, TENANT_ALPHA.key);
    expect(ok.status).toBe(200);
    expect(Array.isArray(ok.body.numbers)).toBe(true);
    const refused = await getJson(`${prism.url}/api/v1/send/numbers`);
    expect(refused.status).toBe(401);
  });

  it("stops cleanly and frees its port", async () => {
    const second = await startPrism();
    const { port } = second;
    expect(port).not.toBe(prism.port);
    await second.close();
    await second.close();
    await waitUntil(async () => !(await isPortOpen(port)), { what: "Prism to release its port" });
  });
});

// ---------------------------------------------------------------------------------------------
// The fake API
// ---------------------------------------------------------------------------------------------

describe("fake API", () => {
  let fake: FakeApi;
  beforeAll(async () => {
    fake = await startFakeApi();
  });
  afterAll(async () => {
    await fake?.close();
  });

  it("binds a free loopback port, and two instances never share one", async () => {
    expect(fake.url).toBe(`http://127.0.0.1:${fake.port}`);
    const other = await startFakeApi();
    try {
      expect(other.port).not.toBe(fake.port);
    } finally {
      await other.close();
    }
  });

  it("answers per key: two tenants get distinct data", async () => {
    const a = await getJson(`${fake.url}/api/v1/key`, TENANT_ALPHA.key);
    const b = await getJson(`${fake.url}/api/v1/key`, TENANT_BETA.key);
    expect(a.body.client.name).toBe(TENANT_ALPHA.clientName);
    expect(b.body.client.name).toBe(TENANT_BETA.clientName);
    expect(a.body.numbers[0].from).toBe(TENANT_ALPHA.from);
    expect(b.body.numbers[0].from).toBe(TENANT_BETA.from);
    for (const [tenant, other] of [
      [TENANT_ALPHA, TENANT_BETA],
      [TENANT_BETA, TENANT_ALPHA],
    ] as const) {
      const numbers = await getJson(`${fake.url}/api/v1/send/numbers`, tenant.key);
      expect(numbers.body.numbers.map((n: { from: string }) => n.from)).toEqual([tenant.from]);
      const templates = await getJson(`${fake.url}/api/v1/send/templates`, tenant.key);
      expect(templates.body.templates[0].name).toBe(tenant.templateName);
      const read = await getJson(`${fake.url}/api/v1/send/conversations/${tenant.contact}/messages`, tenant.key);
      expect(read.status).toBe(200);
      expect(JSON.stringify(read.body)).not.toContain(other.orderNumber);
      const peek = await getJson(`${fake.url}/api/v1/send/conversations/${other.contact}/messages`, tenant.key);
      expect(peek.status).toBe(404);
    }
  });

  it("refuses an unknown key, an expired key and a missing scope", async () => {
    expect((await getJson(`${fake.url}/api/v1/key`)).status).toBe(401);
    expect((await getJson(`${fake.url}/api/v1/key`, "zc_agent_unknownunknownunknownunknown0000")).status).toBe(401);
    const expired = await getJson(`${fake.url}/api/v1/key`, EXPIRED_KEY);
    expect(expired.status).toBe(401);
    expect(expired.body.code).toBe("KEY_EXPIRED");

    const narrow = await startFakeApi({ tenants: [{ ...TENANT_ALPHA, scopes: ["account:read"] }] });
    try {
      const denied = await getJson(`${narrow.url}/api/v1/send/conversations`, TENANT_ALPHA.key);
      expect(denied.status).toBe(403);
      expect(denied.body.code).toBe("KEY_SCOPE");
      expect(denied.body.scope).toBe("conversations:read");
    } finally {
      await narrow.close();
    }
  });

  it("returns a 202 held body for a marked send and 201 for an unmarked one", async () => {
    fake.reset();
    const held = await postJson(`${fake.url}/api/v1/send/text`, TENANT_ALPHA.key, {
      from: TENANT_ALPHA.from,
      to: TENANT_ALPHA.contact,
      text: `please ${HOLD_MARKER}`,
    });
    expect(held.status).toBe(202);
    expect(held.body.outcome).toBe("held");
    expect(held.body.approvalUrl).toMatch(APPROVAL_URL_PUBLIC_PATTERN);
    expect(held.body.code).toMatch(HOLD_CODE_PATTERN);
    expect(held.body.approvalUrl.endsWith(held.body.holdId)).toBe(true);
    expect(fake.sent()).toHaveLength(0);
    expect(fake.holds(TENANT_ALPHA.id)).toHaveLength(1);

    const sent = await postJson(`${fake.url}/api/v1/send/text`, TENANT_ALPHA.key, {
      from: TENANT_ALPHA.from,
      to: TENANT_ALPHA.contact,
      text: "hello",
    });
    expect(sent.status).toBe(201);
    expect(sent.body.message.direction).toBe("outbound");
    expect(fake.sent(TENANT_ALPHA.id)).toHaveLength(1);
  });

  it("replays an Idempotency-Key as the same hold, and keeps keys per tenant", async () => {
    fake.reset();
    const body = { from: TENANT_ALPHA.from, to: TENANT_ALPHA.contact, text: `${HOLD_MARKER} again` };
    const first = await postJson(`${fake.url}/api/v1/send/text`, TENANT_ALPHA.key, body, { "Idempotency-Key": "k1" });
    const second = await postJson(`${fake.url}/api/v1/send/text`, TENANT_ALPHA.key, body, { "Idempotency-Key": "k1" });
    expect(second.status).toBe(202);
    expect(second.headers.get("idempotency-replayed")).toBe("true");
    expect(second.body.holdId).toBe(first.body.holdId);
    expect(fake.holds()).toHaveLength(1);
    const beta = await postJson(
      `${fake.url}/api/v1/send/text`,
      TENANT_BETA.key,
      { from: TENANT_BETA.from, to: TENANT_BETA.contact, text: `${HOLD_MARKER} again` },
      { "Idempotency-Key": "k1" },
    );
    expect(beta.headers.get("idempotency-replayed")).toBeNull();
    expect(fake.holds()).toHaveLength(2);
  });

  it("keeps a hold private to its tenant and lets a test resolve it", async () => {
    fake.reset();
    const held = await postJson(`${fake.url}/api/v1/send/text`, TENANT_ALPHA.key, {
      from: TENANT_ALPHA.from,
      to: TENANT_ALPHA.contact,
      text: HOLD_MARKER,
    });
    const id = `hold_${held.body.holdId}`;
    expect((await getJson(`${fake.url}/api/v1/send/status/${id}`, TENANT_ALPHA.key)).body.status).toBe("held");
    expect((await getJson(`${fake.url}/api/v1/send/status/${id}`, TENANT_BETA.key)).status).toBe(404);
    fake.resolveHold(held.body.holdId, "rejected");
    expect((await getJson(`${fake.url}/api/v1/send/status/${id}`, TENANT_ALPHA.key)).body.status).toBe("rejected");
  });

  it("records requests without the credential", async () => {
    fake.reset();
    await getJson(`${fake.url}/api/v1/key`, TENANT_BETA.key);
    expect(fake.requests).toHaveLength(1);
    expect(fake.requestsOf(TENANT_BETA.id)).toHaveLength(1);
    expect(JSON.stringify(fake.requests)).not.toContain(TENANT_BETA.key);
  });
});

describe("fake API behind Prism in proxy mode", () => {
  it("answers every route the tools use with bodies that match the spec", async () => {
    const fake = await startFakeApi();
    const prism = await startPrism({ mode: "proxy", upstream: fake.url });
    try {
      const reads = [
        "/api/v1/key",
        "/api/v1/send/numbers",
        "/api/v1/send/templates",
        `/api/v1/send/contacts/${TENANT_ALPHA.contact}`,
        "/api/v1/send/conversations",
        `/api/v1/send/conversations/${TENANT_ALPHA.contact}/messages`,
      ];
      for (const path of reads) {
        const res = await getJson(`${prism.url}${path}`, TENANT_ALPHA.key);
        expect(res.status, `${path}: ${JSON.stringify(res.body)}`).toBe(200);
      }
      const sent = await postJson(`${prism.url}/api/v1/send/text`, TENANT_ALPHA.key, {
        from: TENANT_ALPHA.from,
        to: TENANT_ALPHA.contact,
        text: "hello",
      });
      expect(sent.status, JSON.stringify(sent.body)).toBe(201);
      const held = await postJson(`${prism.url}/api/v1/send/text`, TENANT_ALPHA.key, {
        from: TENANT_ALPHA.from,
        to: TENANT_ALPHA.contact,
        text: HOLD_MARKER,
      });
      expect(held.status, JSON.stringify(held.body)).toBe(202);
      const status = await getJson(`${prism.url}/api/v1/send/status/hold_${held.body.holdId}`, TENANT_ALPHA.key);
      expect(status.status, JSON.stringify(status.body)).toBe(200);
    } finally {
      await prism.close();
      await fake.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// The build lock
// ---------------------------------------------------------------------------------------------

describe("ensureBuilt", () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  /** A scratch package whose "build" counts its runs and takes a moment. */
  const scratch = () => {
    const root = mkdtempSync(join(tmpdir(), "zapclaw-e2e-build-"));
    roots.push(root);
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
    writeFileSync(join(root, "package.json"), "{}\n");
    writeFileSync(join(root, "tsconfig.json"), "{}\n");
    const code = [
      'const fs = require("fs");',
      'fs.appendFileSync("build-count.txt", "x\\n");',
      "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);",
      'fs.mkdirSync("dist", { recursive: true });',
      'fs.writeFileSync("dist/cli.js", "// built\\n");',
    ].join("\n");
    const count = (): number => (existsSync(join(root, "build-count.txt")) ? readFileSync(join(root, "build-count.txt"), "utf8").trim().split("\n").length : 0);
    return { root, command: [process.execPath, "-e", code], count };
  };

  it("builds once for four concurrent callers", async () => {
    const { root, command, count } = scratch();
    const results = await Promise.all([1, 2, 3, 4].map(() => ensureBuilt({ root, command })));
    expect(count()).toBe(1);
    expect(results.filter((r) => r.built)).toHaveLength(1);
    expect(existsSync(join(root, "node_modules", ".cache", "zapclaw-e2e", "build.lock"))).toBe(false);
  });

  it("reuses a dist newer than src and rebuilds once src is newer", async () => {
    const { root, command, count } = scratch();
    await ensureBuilt({ root, command });
    expect((await ensureBuilt({ root, command })).built).toBe(false);
    expect(count()).toBe(1);
    // The dist becomes older than src: as if a source file was edited after the last build.
    const past = new Date(Date.now() - 60_000);
    utimesSync(join(root, "dist", "cli.js"), past, past);
    const again = await Promise.all([ensureBuilt({ root, command }), ensureBuilt({ root, command })]);
    expect(again.filter((r) => r.built)).toHaveLength(1);
    expect(count()).toBe(2);
  });

  it("takes over the lock of a builder that died, and frees the lock after a failed build", async () => {
    const { root, command, count } = scratch();
    const dead = spawnManaged(process.execPath, ["-e", ""]);
    await dead.exited;
    const lockDir = join(root, "node_modules", ".cache", "zapclaw-e2e", "build.lock");
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, "owner"), String(dead.child.pid));
    expect((await ensureBuilt({ root, command, lockTimeoutMs: 10_000 })).built).toBe(true);
    expect(count()).toBe(1);

    const failing = scratch();
    await expect(
      ensureBuilt({ root: failing.root, command: [process.execPath, "-e", 'console.error("boom"); process.exit(3)'] }),
    ).rejects.toThrow(/exit 3[\s\S]*boom/);
    expect(existsSync(join(failing.root, "node_modules", ".cache", "zapclaw-e2e", "build.lock"))).toBe(false);
  });

  it("fails clearly when the build leaves no output file", async () => {
    const { root } = scratch();
    await expect(ensureBuilt({ root, command: [process.execPath, "-e", ""] })).rejects.toThrow(/does not exist/);
  });
});

// ---------------------------------------------------------------------------------------------
// Launch helpers
// ---------------------------------------------------------------------------------------------

describe("launch helpers", () => {
  it("scrubs ZAPCLAW_, MCP_ and SENTRY_ variables and NODE_OPTIONS from the child environment", () => {
    const saved = { ...process.env };
    process.env["ZAPCLAW_API_KEY"] = "host-value";
    process.env["MCP_STATE_SECRET"] = "host-value";
    process.env["SENTRY_DSN"] = "host-value";
    process.env["NODE_OPTIONS"] = "--no-warnings";
    try {
      const env = e2eEnv({ KEEP_ME: "1", GONE: undefined });
      expect(Object.keys(env).filter((name) => /^(ZAPCLAW_|MCP_|SENTRY_)/.test(name))).toEqual([]);
      expect(env["NODE_OPTIONS"]).toBeUndefined();
      expect(env["KEEP_ME"]).toBe("1");
      const launch = stdioLaunch({ apiUrl: "http://127.0.0.1:1", apiKey: TENANT_ALPHA.key });
      expect(launch.command).toBe(process.execPath);
      expect(launch.args[0]?.endsWith("cli.js")).toBe(true);
      expect(launch.env["ZAPCLAW_API_URL"]).toBe("http://127.0.0.1:1");
      expect(launch.env["ZAPCLAW_API_KEY"]).toBe(TENANT_ALPHA.key);
      expect(launch.env["SENTRY_DSN"]).toBeUndefined();
    } finally {
      for (const name of ["ZAPCLAW_API_KEY", "MCP_STATE_SECRET", "SENTRY_DSN", "NODE_OPTIONS"]) {
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
      }
    }
  });

  it("starts and stops a serve process and waits for /healthz", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zapclaw-e2e-serve-"));
    const stub = join(dir, "stub-cli.js");
    writeFileSync(
      stub,
      [
        'const http = require("http");',
        'if (process.argv[2] !== "serve") process.exit(2);',
        'const server = http.createServer((req, res) => { res.statusCode = req.url === "/healthz" ? 200 : 404; res.end("{}"); });',
        'setTimeout(() => server.listen(Number(process.env.PORT), "127.0.0.1"), 300);',
        'console.log("stub ready", process.env.MCP_PUBLIC_URL, process.env.ZAPCLAW_API_KEY === undefined);',
      ].join("\n"),
    );
    try {
      const serve = await startServe({ apiUrl: "http://127.0.0.1:1", cliPath: stub });
      expect(serve.url).toBe(`http://localhost:${serve.port}/mcp`);
      expect((await fetch(serve.healthUrl)).status).toBe(200);
      expect(serve.output()).toContain(`stub ready http://localhost:${serve.port} true`);
      await serve.close();
      await waitUntil(async () => !(await isPortOpen(serve.port)), { what: "serve to stop" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports a serve process that dies before it is ready", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zapclaw-e2e-serve-"));
    const stub = join(dir, "dead-cli.js");
    writeFileSync(stub, 'console.error("config refused"); process.exit(1);\n');
    try {
      await expect(startServe({ apiUrl: "http://127.0.0.1:1", cliPath: stub })).rejects.toThrow(/config refused/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("finds free ports", async () => {
    const [a, b] = await Promise.all([freeLoopbackPort(), freeLoopbackPort()]);
    expect(a).toBeGreaterThan(1023);
    expect(b).toBeGreaterThan(1023);
  });
});

// ---------------------------------------------------------------------------------------------
// The shared scenarios, against the real server code mounted in process
// ---------------------------------------------------------------------------------------------

/** Adapts a v2 client to the scenario client. */
const adaptV2 = (client: Client): ScenarioClient => ({
  era: client.getProtocolEra() === "legacy" ? "legacy" : "modern",
  transport: "http",
  declaresUrlElicitation: false,
  async discover() {
    const result = await client.discover();
    const meta = result._meta as Record<string, { name?: string } | undefined> | undefined;
    return {
      serverName: meta?.["io.modelcontextprotocol/serverInfo"]?.name ?? client.getServerVersion()?.name,
      supportedVersions: result.supportedVersions,
      hasTools: result.capabilities.tools !== undefined,
    };
  },
  async listTools() {
    const result = await client.listTools();
    return result.tools as unknown as ListedTool[];
  },
  async callTool(name, args): Promise<ToolCallOutcome> {
    const result = await client.callTool({ name, arguments: args });
    const content = Array.isArray(result.content) ? result.content : [];
    return {
      isError: result.isError === true,
      structuredContent: result.structuredContent as Record<string, unknown> | undefined,
      text: content.map((block) => (block.type === "text" ? block.text : "")).join("\n"),
      elicitedUrls: [],
    };
  },
});

describe("shared scenarios against the real server in process", () => {
  let fake: FakeApi;
  let app: ListeningServeApp;
  let clientA: Client;
  let clientB: Client;

  beforeAll(async () => {
    fake = await startFakeApi();
    const port = await freeLoopbackPort();
    const config = loadServeConfig({
      NODE_ENV: "test",
      PORT: String(port),
      ZAPCLAW_API_URL: fake.url,
      MCP_PUBLIC_URL: `http://localhost:${port}`,
    });
    const express = createServeApp({
      config,
      authenticate: toHttpAuthenticator(authenticatorFromServeConfig(config, { packageVersion: "0.0.0-selftest" })),
      createFactory: createServerFactory,
      version: "0.0.0-selftest",
      log: () => {},
    });
    app = await listenServeApp(express, port, "127.0.0.1");
    const connect = async (key: string): Promise<Client> => {
      const client = new Client({ name: "e2e-selftest", version: "0.0.0" }, { capabilities: {}, versionNegotiation: { mode: "auto" } });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://localhost:${port}/mcp`), { requestInit: { headers: keyHeaders(key) } }),
      );
      return client;
    };
    clientA = await connect(TENANT_ALPHA.key);
    clientB = await connect(TENANT_BETA.key);
  });

  afterAll(async () => {
    await clientA?.close();
    await clientB?.close();
    await app?.close();
    await fake?.close();
  });

  it("exports the discover, list, every tool, held send and isolation scenarios", () => {
    const ids = SCENARIOS.map((scenario) => scenario.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("discover");
    expect(ids).toContain("list-tools");
    for (const name of EXPECTED_TOOL_ORDER) expect(ids).toContain(`tool:${name}`);
    expect(ids).toEqual(expect.arrayContaining(["held-send:text", "held-send:template", "held-send:media", "two-tenants"]));
  });

  it("filters by client capabilities", () => {
    const base = { era: "legacy", transport: "stdio", declaresUrlElicitation: false, listTools: async () => [], callTool: async () => ({}) as never } as const;
    expect(scenariosFor(base).some((s) => s.id === "discover")).toBe(false);
    expect(scenariosFor(base).some((s) => s.id === "two-tenants")).toBe(false);
    expect(scenariosFor({ ...base, discover: async () => ({}) as never }, { secondClient: true }).map((s) => s.id)).toEqual(
      expect.arrayContaining(["discover", "two-tenants"]),
    );
  });

  it("runs every scenario to a pass", async () => {
    const a = adaptV2(clientA);
    const b = adaptV2(clientB);
    expect(a.era).toBe("modern");
    const scenarios = scenariosFor(a, { secondClient: true });
    expect(scenarios.length).toBeGreaterThanOrEqual(16);
    for (const scenario of scenarios) {
      try {
        await scenario.run({ client: a, second: b, fake, tenant: TENANT_ALPHA, other: TENANT_BETA });
      } catch (error) {
        throw new Error(`Scenario ${scenario.id} failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    }
  });

  it("sent a request of its own per tool with the analytics headers and never the key", () => {
    const tools = new Set(fake.requestsOf(TENANT_ALPHA.id).map((r) => r.headers["x-zapclaw-tool"]).filter(Boolean));
    expect(tools.size).toBeGreaterThanOrEqual(8);
    expect(JSON.stringify(fake.requests)).not.toContain(TENANT_ALPHA.key);
    expect(JSON.stringify(fake.requests)).not.toContain(TENANT_BETA.key);
  });
});

// A server that is not the package: proves the helper rejects a port already in use cleanly.
describe("isPortOpen", () => {
  it("is true only while something listens", async () => {
    const port = await freeLoopbackPort();
    expect(await isPortOpen(port)).toBe(false);
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    expect(await isPortOpen(port)).toBe(true);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(await isPortOpen(port)).toBe(false);
  });
});

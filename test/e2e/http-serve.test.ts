/**
 * End to end, HTTP mode (plan M15.4 item 3, MCPP-23): both client eras run the shared scenarios
 * against the built CLI in `serve` mode on loopback.
 *
 * WHAT RUNS. `node dist/cli.js serve` is started once (harness `startServe`). Behind it sits Prism
 * in proxy mode in front of the two tenant fake API (./fake-api.ts), so every REST request the
 * service makes and every answer it relays is checked against the pinned `openapi/openapi.yaml`,
 * the same set up as the stdio suites. The service holds no key of its own: every client brings
 * its own in `X-API-Key`, and the service sends it on to the REST API for that request only.
 *
 * WHO CONNECTS.
 * - Modern era (v2 `@modelcontextprotocol/client`): `plain` (no elicitation), `elicit` (URL
 *   elicitation declared, the SDK answers it), `manual` (autoFulfill off, the round trip by hand)
 *   and `other` (the second tenant).
 * - 2025 era (`@modelcontextprotocol/sdk` 1.32.1, the path n8n uses): `legacyElicit` (declares URL
 *   elicitation), `legacyPlain` and `legacyOther`.
 *
 * KEYS. The service limits tool calls to 120 per minute per key. Each group of clients therefore
 * has a key of its own (clones of the two fixture tenants with the same data and another key), so
 * no key comes near the limit; the end of the file checks that the service never answered 429.
 *
 * THE POINT OF THE LEGACY GROUP. Legacy HTTP is stateless: no session can carry a server to client
 * request. A held send reaches a 2025 client as a tool result with `approval.url` and
 * `approval.code`, even when the client declared URL elicitation, and `elicitation/create` is
 * never sent (src/approval.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { readFileSync } from "node:fs";
import { Client, StreamableHTTPClientTransport, type CallToolResult } from "@modelcontextprotocol/client";
import { Client as LegacyClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport as LegacyHttpTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { APPROVAL_INPUT_KEY } from "../../src/approval.js";
import { INVALID_REQUEST_STATE_MESSAGE } from "../../src/safety/state.js";
import { INSTRUCTIONS_MAX_LENGTH, SERVER_INSTRUCTIONS } from "../../src/instructions.js";
import { TENANT_ALPHA, TENANT_BETA, startFakeApi, type FakeApi, type TenantFixture } from "./fake-api.js";
import {
  DIST_CLI,
  PACKAGE_ROOT,
  e2eEnv,
  ensureBuilt,
  freeLoopbackPort,
  isPortOpen,
  spawnManaged,
  startPrism,
  startServe,
  waitUntil,
  type PrismHandle,
  type ServeHandle,
} from "./harness.js";
import {
  EXPECTED_SERVER_NAME,
  EXPECTED_TOOL_ORDER,
  HELD_SEND_CASES,
  callChecked,
  expectsElicitation,
  heldText,
  scenariosFor,
  type ListedTool,
  type ScenarioClient,
  type ToolCallOutcome,
} from "./scenarios.js";

// ---------------------------------------------------------------------------------------------
// Tenants and keys
// ---------------------------------------------------------------------------------------------

/** A syntactically valid agent key built from a seed, so no key literal exists in the file. */
const keyFrom = (seed: string): string => `zc_agent_${seed.padEnd(32, "x").slice(0, 32)}`;

/** The same tenant data under another id and key: another credential, the same fixtures. */
const withKey = (base: TenantFixture, id: string, seed: string): TenantFixture => ({ ...base, id, key: keyFrom(seed) });

const MODERN_ELICIT_A = withKey(TENANT_ALPHA, "alpha-modern-elicit", "AlphaModernElicitHttpHarness");
const MODERN_MANUAL_A = withKey(TENANT_ALPHA, "alpha-modern-manual", "AlphaModernManualHttpHarness");
const LEGACY_ELICIT_A = withKey(TENANT_ALPHA, "alpha-legacy-elicit", "AlphaLegacyElicitHttpHarness");
const LEGACY_PLAIN_A = withKey(TENANT_ALPHA, "alpha-legacy-plain", "AlphaLegacyPlainHttpHarness");
const LEGACY_B = withKey(TENANT_BETA, "beta-legacy", "BetaLegacyHttpHarness");

const ALL_TENANTS: readonly TenantFixture[] = [
  TENANT_ALPHA,
  TENANT_BETA,
  MODERN_ELICIT_A,
  MODERN_MANUAL_A,
  LEGACY_ELICIT_A,
  LEGACY_PLAIN_A,
  LEGACY_B,
];

const PACKAGE_VERSION = (JSON.parse(readFileSync(`${PACKAGE_ROOT}/package.json`, "utf8")) as { version: string }).version;

// ---------------------------------------------------------------------------------------------
// Clients
// ---------------------------------------------------------------------------------------------

const keyHeaders = (key: string): Record<string, string> => ({ "X-API-Key": key });

/** A connected v2 client over HTTP. */
interface ModernConnection {
  readonly client: Client;
  readonly adapter: ScenarioClient;
  /** The URLs the client's elicitation handler was asked to open, oldest first. */
  readonly elicited: string[];
  close(): Promise<void>;
}

const connectModern = async (options: {
  readonly url: string;
  readonly tenant: TenantFixture;
  readonly urlElicitation: boolean;
  readonly autoFulfill?: boolean;
}): Promise<ModernConnection> => {
  const client = new Client(
    { name: "modern-http-e2e", version: "0.0.0" },
    {
      capabilities: options.urlElicitation ? { elicitation: { url: {} } } : {},
      versionNegotiation: { mode: "auto" },
      ...(options.autoFulfill === false ? { inputRequired: { autoFulfill: false } } : {}),
    },
  );
  const elicited: string[] = [];
  if (options.urlElicitation) {
    client.setRequestHandler("elicitation/create", async (request) => {
      const params = request.params as { mode?: string; url?: string };
      if (params.mode === "url" && typeof params.url === "string") elicited.push(params.url);
      return { action: "accept" };
    });
  }
  await client.connect(
    new StreamableHTTPClientTransport(new URL(options.url), { requestInit: { headers: keyHeaders(options.tenant.key) } }),
  );
  const adapter: ScenarioClient = {
    era: client.getProtocolEra() === "legacy" ? "legacy" : "modern",
    transport: "http",
    declaresUrlElicitation: options.urlElicitation,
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
      const seen = elicited.length;
      const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
      const content = Array.isArray(result.content) ? result.content : [];
      return {
        isError: result.isError === true,
        structuredContent: result.structuredContent as Record<string, unknown> | undefined,
        text: content.map((block) => (block.type === "text" ? block.text : "")).join("\n"),
        elicitedUrls: elicited.slice(seen),
      };
    },
  };
  return { client, adapter, elicited, close: () => client.close() };
};

/** A connected 2025 era client over HTTP. */
interface LegacyConnection {
  readonly sdk: LegacyClient;
  readonly adapter: ScenarioClient;
  /** Every elicitation/create request the client received. It must stay empty over HTTP. */
  readonly elicitationRequests: unknown[];
  close(): Promise<void>;
}

const connectLegacy = async (options: {
  readonly url: string;
  readonly tenant: TenantFixture;
  readonly urlElicitation: boolean;
}): Promise<LegacyConnection> => {
  const sdk = new LegacyClient(
    { name: "legacy-http-e2e", version: "0.0.0" },
    { capabilities: options.urlElicitation ? { elicitation: { url: {} } } : {} },
  );
  const elicitationRequests: unknown[] = [];
  if (options.urlElicitation) {
    sdk.setRequestHandler(ElicitRequestSchema, async (request) => {
      elicitationRequests.push(request.params);
      return { action: "accept" };
    });
  }
  await sdk.connect(
    new LegacyHttpTransport(new URL(options.url), { requestInit: { headers: keyHeaders(options.tenant.key) } }),
  );
  const adapter: ScenarioClient = {
    era: "legacy",
    transport: "http",
    declaresUrlElicitation: options.urlElicitation,
    async listTools() {
      const result = await sdk.listTools();
      return result.tools as unknown as ListedTool[];
    },
    async callTool(name, args): Promise<ToolCallOutcome> {
      const result = await sdk.callTool({ name, arguments: args });
      const content = Array.isArray(result.content) ? result.content : [];
      return {
        isError: result.isError === true,
        structuredContent: result.structuredContent as Record<string, unknown> | undefined,
        text: content.map((block) => (block.type === "text" ? String(block.text) : "")).join("\n"),
        elicitedUrls: [],
      };
    },
  };
  return { sdk, adapter, elicitationRequests, close: () => sdk.close() };
};

// ---------------------------------------------------------------------------------------------
// Raw HTTP
// ---------------------------------------------------------------------------------------------

interface RawResponse {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly text: string;
}

/** A raw request with full control of Host, Origin and headers. */
const rawRequest = (
  port: number,
  options: { method?: string; path?: string; headers?: Record<string, string>; body?: string },
): Promise<RawResponse> =>
  new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "POST",
        path: options.path ?? "/mcp",
        headers: { host: `localhost:${port}`, ...options.headers },
      },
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

const JSON_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };

const initializeBody = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw-http-e2e", version: "0.0.0" } },
});

/** The JSON-RPC message of a JSON or SSE answer. */
const rpcOf = (response: RawResponse): { result?: Record<string, any>; error?: { code: number; message: string } } => {
  const text = response.text.trim();
  const json = text.startsWith("{") ? text : (text.split("\n").find((line) => line.startsWith("data: ")) ?? "").slice(6);
  return JSON.parse(json);
};

// ---------------------------------------------------------------------------------------------
// The suite
// ---------------------------------------------------------------------------------------------

describe("serve mode over HTTP against Prism", () => {
  let fake: FakeApi;
  let prism: PrismHandle;
  let serve: ServeHandle;

  let plain: ModernConnection;
  let elicit: ModernConnection;
  let manual: ModernConnection;
  let other: ModernConnection;
  let legacyElicit: LegacyConnection;
  let legacyPlain: LegacyConnection;
  let legacyOther: LegacyConnection;

  beforeAll(async () => {
    await ensureBuilt();
    fake = await startFakeApi({ tenants: ALL_TENANTS });
    prism = await startPrism({ mode: "proxy", upstream: fake.url });
    serve = await startServe({ apiUrl: prism.url });
    [plain, elicit, manual, other, legacyElicit, legacyPlain, legacyOther] = await Promise.all([
      connectModern({ url: serve.url, tenant: TENANT_ALPHA, urlElicitation: false }),
      connectModern({ url: serve.url, tenant: MODERN_ELICIT_A, urlElicitation: true }),
      connectModern({ url: serve.url, tenant: MODERN_MANUAL_A, urlElicitation: true, autoFulfill: false }),
      connectModern({ url: serve.url, tenant: TENANT_BETA, urlElicitation: false }),
      connectLegacy({ url: serve.url, tenant: LEGACY_ELICIT_A, urlElicitation: true }),
      connectLegacy({ url: serve.url, tenant: LEGACY_PLAIN_A, urlElicitation: false }),
      connectLegacy({ url: serve.url, tenant: LEGACY_B, urlElicitation: true }),
    ]);
  });

  afterAll(async () => {
    await Promise.allSettled([
      plain?.close(),
      elicit?.close(),
      manual?.close(),
      other?.close(),
      legacyElicit?.close(),
      legacyPlain?.close(),
      legacyOther?.close(),
    ]);
    await serve?.close();
    await prism?.close();
    await fake?.close();
  });

  // -------------------------------------------------------------------------------------------
  // Both eras negotiate
  // -------------------------------------------------------------------------------------------

  describe("negotiation", () => {
    it("serves the built CLI over HTTP and negotiates the modern era for a v2 client", () => {
      expect(DIST_CLI.endsWith("cli.js")).toBe(true);
      expect(serve.url).toMatch(/^http:\/\/localhost:\d+\/mcp$/);
      for (const connection of [plain, elicit, manual, other]) {
        expect(connection.client.getProtocolEra()).toBe("modern");
        expect(connection.client.getServerVersion()?.name).toBe(EXPECTED_SERVER_NAME);
      }
    });

    it("answers a 2025 client with initialize, the instructions of M6.1 and the tools capability", () => {
      for (const connection of [legacyElicit, legacyPlain, legacyOther]) {
        expect(connection.sdk.getServerVersion()?.name).toBe(EXPECTED_SERVER_NAME);
        const instructions = connection.sdk.getInstructions();
        expect(instructions).toBe(SERVER_INSTRUCTIONS);
        expect((instructions ?? "").length).toBeLessThanOrEqual(INSTRUCTIONS_MAX_LENGTH);
        expect(connection.sdk.getServerCapabilities()?.tools).toBeDefined();
        expect(connection.adapter.discover).toBeUndefined();
      }
    });

    // `manual` is left out here and listed after its round trip below: once a v2 client has cached
    // the output schemas from tools/list, it validates even an input_required result against the
    // tool's outputSchema and throws, whatever allowInputRequired says. That is the SDK's rule, so
    // the manual client lists its tools last.
    it("lists the eleven tools in order for every other connection of both eras", async () => {
      for (const adapter of [plain, elicit, other, legacyElicit, legacyPlain, legacyOther].map((c) => c.adapter)) {
        const tools = await adapter.listTools();
        expect(tools.map((tool) => tool.name)).toEqual([...EXPECTED_TOOL_ORDER]);
      }
    });
  });

  // -------------------------------------------------------------------------------------------
  // Modern era
  // -------------------------------------------------------------------------------------------

  describe("modern era without URL elicitation declared", () => {
    const shape = { era: "modern", transport: "http", declaresUrlElicitation: false, discover: async () => ({}) as never, listTools: async () => [], callTool: async () => ({}) as never } as const;
    for (const scenario of scenariosFor(shape, { secondClient: true })) {
      it(`${scenario.id}: ${scenario.title}`, async () => {
        await scenario.run({ client: plain.adapter, second: other.adapter, fake, tenant: TENANT_ALPHA, other: TENANT_BETA });
      });
    }

    it("answers a held send with the approval link and code, never with inputRequired", async () => {
      const before = fake.holds(TENANT_ALPHA.id).length;
      const body = await callChecked(plain.adapter, "whatsapp_send_text", {
        contact: TENANT_ALPHA.contact,
        text: heldText("No elicitation over HTTP"),
      });
      const holds = fake.holds(TENANT_ALPHA.id);
      expect(holds.length).toBe(before + 1);
      expect(body["outcome"]).toBe("held_for_approval");
      const approval = body["approval"] as { url: string; code: string };
      expect(approval.url).toBe(holds.at(-1)?.approvalUrl);
      expect(approval.code).toBe(holds.at(-1)?.code);
      expect(plain.elicited).toEqual([]);
    });
  });

  describe("modern era with URL elicitation declared and the SDK answering it", () => {
    for (const scenario of scenariosFor({ era: "modern", transport: "http", declaresUrlElicitation: true, discover: async () => ({}) as never, listTools: async () => [], callTool: async () => ({}) as never })) {
      it(`${scenario.id}: ${scenario.title}`, async () => {
        await scenario.run({ client: elicit.adapter, fake, tenant: MODERN_ELICIT_A, other: TENANT_BETA });
      });
    }

    it("opens the approval link once per held send, for text, template and media", async () => {
      for (const heldCase of HELD_SEND_CASES) {
        const seen = elicit.elicited.length;
        const holds = fake.holds(MODERN_ELICIT_A.id).length;
        const outcome = await elicit.adapter.callTool(heldCase.tool, { ...heldCase.args(MODERN_ELICIT_A) });
        expect(outcome.isError, `${heldCase.tool}: ${outcome.text}`).toBe(false);
        const hold = fake.holds(MODERN_ELICIT_A.id).at(-1);
        expect(fake.holds(MODERN_ELICIT_A.id).length).toBe(holds + 1);
        expect(elicit.elicited.slice(seen)).toEqual([hold?.approvalUrl]);
        expect(outcome.structuredContent?.["outcome"]).toBe("held_for_approval");
        expect(outcome.structuredContent?.["id"]).toBe(`hold_${hold?.holdId}`);
      }
    });
  });

  describe("the manual round trip over HTTP (autoFulfill off)", () => {
    const sendText = (text: string, extra: Record<string, unknown> = {}) =>
      manual.client.callTool(
        { name: "whatsapp_send_text", arguments: { contact: MODERN_MANUAL_A.contact, text }, ...extra } as never,
        { allowInputRequired: true },
      ) as Promise<Record<string, any>>;

    it("returns inputRequired with the approval link and an opaque requestState for a held send", async () => {
      const holds = fake.holds(MODERN_MANUAL_A.id).length;
      const sent = fake.sent(MODERN_MANUAL_A.id).length;
      const first = await sendText(heldText("Manual over HTTP"));
      const hold = fake.holds(MODERN_MANUAL_A.id).at(-1);
      expect(fake.holds(MODERN_MANUAL_A.id).length).toBe(holds + 1);
      expect(fake.sent(MODERN_MANUAL_A.id).length).toBe(sent);
      expect(first["resultType"]).toBe("input_required");
      expect(typeof first["requestState"]).toBe("string");
      const request = first["inputRequests"]?.[APPROVAL_INPUT_KEY];
      expect(request?.method).toBe("elicitation/create");
      expect(request?.params?.mode).toBe("url");
      expect(request?.params?.url).toBe(hold?.approvalUrl);
      expect(first["requestState"]).not.toContain(hold?.holdId);
      expect(JSON.stringify(first)).not.toContain(MODERN_MANUAL_A.key);
    });

    it("reads the hold on a retry with the requestState, creates no second hold and sends nothing", async () => {
      const text = heldText("Manual retry over HTTP");
      const first = await sendText(text);
      const hold = fake.holds(MODERN_MANUAL_A.id).at(-1);
      const holds = fake.holds(MODERN_MANUAL_A.id).length;
      const sent = fake.sent(MODERN_MANUAL_A.id).length;
      const retry = await sendText(text, {
        requestState: first["requestState"],
        inputResponses: { [APPROVAL_INPUT_KEY]: { action: "accept" } },
      });
      expect(retry["structuredContent"]?.["outcome"]).toBe("held_for_approval");
      expect(retry["structuredContent"]?.["id"]).toBe(`hold_${hold?.holdId}`);
      expect(fake.holds(MODERN_MANUAL_A.id).length).toBe(holds);
      expect(fake.sent(MODERN_MANUAL_A.id).length).toBe(sent);
      fake.resolveHold(hold?.holdId as string, "sent");
      const approved = await sendText(text, { requestState: first["requestState"] });
      expect(approved["structuredContent"]?.["outcome"]).toBe("sent");
    });

    it("refuses a requestState that another key minted", async () => {
      const first = await sendText(heldText("Manual cross key over HTTP"));
      expect(first["resultType"]).toBe("input_required");
      const holdIdOfFirst = fake.holds(MODERN_MANUAL_A.id).at(-1)?.holdId as string;
      expect(typeof holdIdOfFirst).toBe("string");
      const holdsBefore = fake.holds(TENANT_BETA.id).length;
      const foreign = await other.client
        .callTool(
          {
            name: "whatsapp_send_text",
            arguments: { contact: TENANT_BETA.contact, text: heldText("Cross key over HTTP") },
            requestState: first["requestState"],
          } as never,
          { allowInputRequired: true },
        )
        .then(
          (result) => ({ rejected: false as const, result }),
          (error: unknown) => ({ rejected: true as const, error }),
        );
      // Only the codec's credential binding may refuse this: a JSON-RPC error -32602 with the fixed
      // message. An isError result or the REST 404 that the other key gets for a foreign hold would
      // also pass a bare "failed" check with the binding removed.
      expect(foreign.rejected, "another credential must get a JSON-RPC error").toBe(true);
      const refusal = (foreign as { error: unknown }).error as { code?: unknown; message?: unknown };
      expect(refusal.code, "the refusal is invalid params").toBe(-32602);
      expect(String(refusal.message)).toContain(INVALID_REQUEST_STATE_MESSAGE);
      expect(
        fake.requestsOf(TENANT_BETA.id).filter((r) => r.path.includes(holdIdOfFirst)),
        "the other key must not reach the REST API with this hold id",
      ).toEqual([]);
      expect(fake.holds(TENANT_BETA.id).length).toBe(holdsBefore);
    });
  });

  describe("after the manual round trip", () => {
    it("lists the eleven tools in order for the manual connection too", async () => {
      const tools = await manual.adapter.listTools();
      expect(tools.map((tool) => tool.name)).toEqual([...EXPECTED_TOOL_ORDER]);
    });
  });

  // -------------------------------------------------------------------------------------------
  // 2025 era
  // -------------------------------------------------------------------------------------------

  describe("2025 era, client that declared URL elicitation", () => {
    const shape = { era: "legacy", transport: "http", declaresUrlElicitation: true, listTools: async () => [], callTool: async () => ({}) as never } as const;

    it("is told a held send needs no elicitation: the rule says approval for legacy HTTP", () => {
      expect(expectsElicitation(legacyElicit.adapter)).toBe(false);
    });

    for (const scenario of scenariosFor(shape, { secondClient: true })) {
      it(`${scenario.id}: ${scenario.title}`, async () => {
        await scenario.run({ client: legacyElicit.adapter, second: legacyOther.adapter, fake, tenant: LEGACY_ELICIT_A, other: LEGACY_B });
      });
    }

    for (const heldCase of HELD_SEND_CASES) {
      it(`a held ${heldCase.kind} send returns approval.url and approval.code and never elicits`, async () => {
        const seen = legacyElicit.elicitationRequests.length;
        const holds = fake.holds(LEGACY_ELICIT_A.id).length;
        const sent = fake.sent(LEGACY_ELICIT_A.id).length;
        const outcome = await legacyElicit.adapter.callTool(heldCase.tool, { ...heldCase.args(LEGACY_ELICIT_A) });
        const list = fake.holds(LEGACY_ELICIT_A.id);
        expect(list.length).toBe(holds + 1);
        expect(fake.sent(LEGACY_ELICIT_A.id).length).toBe(sent);
        const hold = list.at(-1);
        expect(outcome.isError, outcome.text).toBe(false);
        expect(outcome.structuredContent?.["outcome"]).toBe("held_for_approval");
        expect(outcome.structuredContent?.["id"]).toBe(`hold_${hold?.holdId}`);
        const approval = outcome.structuredContent?.["approval"] as { url: string; code: string };
        expect(approval.url).toBe(hold?.approvalUrl);
        expect(approval.code).toBe(hold?.code);
        expect(outcome.text).toContain(hold?.code ?? "no code");
        expect(outcome.elicitedUrls).toEqual([]);
        expect(legacyElicit.elicitationRequests.length, "no elicitation/create over stateless HTTP").toBe(seen);
      });
    }

    it("was never sent an elicitation/create during the whole run", () => {
      expect(legacyElicit.elicitationRequests).toEqual([]);
      expect(legacyOther.elicitationRequests).toEqual([]);
    });
  });

  describe("2025 era, client without URL elicitation", () => {
    for (const scenario of scenariosFor({ era: "legacy", transport: "http", declaresUrlElicitation: false, listTools: async () => [], callTool: async () => ({}) as never })) {
      it(`${scenario.id}: ${scenario.title}`, async () => {
        await scenario.run({ client: legacyPlain.adapter, fake, tenant: LEGACY_PLAIN_A, other: LEGACY_B });
      });
    }
  });

  // -------------------------------------------------------------------------------------------
  // The edge of the service
  // -------------------------------------------------------------------------------------------

  describe("the HTTP edge", () => {
    it("answers /healthz with the package version, outside the Host check", async () => {
      const res = await rawRequest(serve.port, { method: "GET", path: "/healthz", headers: { host: `127.0.0.1:${serve.port}` } });
      expect(res.status).toBe(200);
      expect(JSON.parse(res.text)).toEqual({ status: "ok", version: PACKAGE_VERSION });
    });

    it("refuses a request without a key with 401 and the realm challenge", async () => {
      const res = await rawRequest(serve.port, { headers: JSON_HEADERS, body: initializeBody });
      expect(res.status).toBe(401);
      expect(String(res.headers["www-authenticate"])).toMatch(/^Bearer realm="zapclaw"/);
      expect(JSON.parse(res.text)).toBeTypeOf("object");
    });

    it("refuses a key in the query string even when a header carries a valid one", async () => {
      const res = await rawRequest(serve.port, {
        path: `/mcp?api_key=${LEGACY_PLAIN_A.key}`,
        headers: { ...JSON_HEADERS, ...keyHeaders(LEGACY_PLAIN_A.key) },
        body: initializeBody,
      });
      expect(res.status).toBe(401);
      expect(res.text).not.toContain(LEGACY_PLAIN_A.key);
    });

    it("accepts the key as a Bearer token", async () => {
      const res = await rawRequest(serve.port, {
        headers: { ...JSON_HEADERS, authorization: `Bearer ${LEGACY_PLAIN_A.key}` },
        body: initializeBody,
      });
      expect(res.status).toBe(200);
      expect(rpcOf(res).result?.["serverInfo"]?.name).toBe(EXPECTED_SERVER_NAME);
    });

    it("answers GET and DELETE on /mcp with 405 and Allow: POST", async () => {
      for (const method of ["GET", "DELETE"]) {
        const res = await rawRequest(serve.port, { method, headers: keyHeaders(LEGACY_PLAIN_A.key) });
        expect(res.status, method).toBe(405);
        expect(res.headers["allow"]).toBe("POST");
      }
    });

    it("refuses a Host that is not the public host and an Origin of another host with 403", async () => {
      const badHost = await rawRequest(serve.port, {
        headers: { ...JSON_HEADERS, ...keyHeaders(LEGACY_PLAIN_A.key), host: `127.0.0.1:${serve.port}` },
        body: initializeBody,
      });
      expect(badHost.status).toBe(403);
      const badOrigin = await rawRequest(serve.port, {
        headers: { ...JSON_HEADERS, ...keyHeaders(LEGACY_PLAIN_A.key), origin: "https://evil.example" },
        body: initializeBody,
      });
      expect(badOrigin.status).toBe(403);
    });
  });

  // -------------------------------------------------------------------------------------------
  // serve refuses a key of its own
  // -------------------------------------------------------------------------------------------

  describe("serve and ZAPCLAW_API_KEY", () => {
    for (const variable of ["ZAPCLAW_API_KEY", "ZAPCLAW_API_KEY_FILE"] as const) {
      it(`refuses to start while ${variable} is set, opens no port and does not echo the value`, async () => {
        const port = await freeLoopbackPort();
        const value = variable === "ZAPCLAW_API_KEY" ? TENANT_ALPHA.key : `${PACKAGE_ROOT}/package.json`;
        const proc = spawnManaged(process.execPath, [DIST_CLI, "serve"], {
          env: e2eEnv({
            NODE_ENV: "test",
            PORT: String(port),
            ZAPCLAW_API_URL: prism.url,
            MCP_PUBLIC_URL: `http://localhost:${port}`,
            [variable]: value,
          }),
        });
        try {
          const code = await Promise.race([
            proc.exited,
            new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 20_000)),
          ]);
          expect(code, `serve must exit, output:\n${proc.output()}`).not.toBe("timeout");
          expect(code).not.toBe(0);
          expect(proc.output()).toContain("startup_failed");
          expect(proc.output()).toContain("SERVE_REFUSES_API_KEY");
          expect(proc.output()).toContain(variable);
          expect(proc.output()).not.toContain(TENANT_ALPHA.key);
          expect(await isPortOpen(port)).toBe(false);
        } finally {
          await proc.close();
        }
      });
    }
  });

  // -------------------------------------------------------------------------------------------
  // Hygiene of the service
  // -------------------------------------------------------------------------------------------

  describe("hygiene", () => {
    it("never wrote a key to its log, and logs the key only as a 12 character hash prefix", async () => {
      await waitUntil(() => serve.output().includes('"route":"/mcp"'), { what: "the service log" });
      const log = serve.output();
      for (const tenant of ALL_TENANTS) {
        expect(log, `the log must not hold ${tenant.id}'s key`).not.toContain(tenant.key);
        expect(JSON.stringify(fake.requests)).not.toContain(tenant.key);
      }
      const prefixes = new Set<string>();
      for (const line of log.split("\n")) {
        if (!line.startsWith("{")) continue;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (typeof parsed["key"] === "string") prefixes.add(parsed["key"]);
      }
      const expected = new Set(ALL_TENANTS.map((t) => createHash("sha256").update(t.key).digest("hex").slice(0, 12)));
      expect(prefixes.size).toBeGreaterThan(0);
      for (const prefix of prefixes) expect(expected.has(prefix), `unknown key prefix ${prefix}`).toBe(true);
    });

    it("sent every REST call with transport http, without a run id, and with a known key", () => {
      expect(fake.requests.length).toBeGreaterThan(50);
      expect(fake.requests.filter((r) => r.tenantId === null)).toEqual([]);
      for (const request of fake.requests) {
        expect(request.headers["x-zapclaw-transport"]).toBe("http");
        expect(request.headers["x-zapclaw-run"]).toBeUndefined();
      }
    });

    it("never hit the edge limit of 120 tool calls per minute per key", () => {
      expect(serve.output()).not.toContain('"status":429');
    });
  });
});

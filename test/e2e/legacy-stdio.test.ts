/**
 * End to end, 2025 era over stdio (plan M15.4 item 2): the same scenarios as the modern suite, with
 * the 2025 client SDK (`@modelcontextprotocol/sdk` 1.32.1, the path n8n uses) spawning the built
 * CLI as a child process.
 *
 * WHAT IS DIFFERENT FROM THE MODERN ERA. There is no `server/discover`: the 2025 client sends
 * `initialize` and gets the instructions of plan M6.1 in its result. A held send cannot use the
 * modern retry. The tool answers `inputRequired` and the SDK legacy shim of the server turns it
 * into a real URL mode `elicitation/create` request over the open stdio connection, waits for the
 * client's answer, and re-enters the tool with the requestState (src/approval.ts). So this suite
 * checks that request on the wire: the client's elicitation handler is called while the tool call
 * is still pending, with mode `url`, the approval link of the hold, an elicitation id and a message
 * that carries the hold code.
 *
 * Three clients are used. `alpha` and `beta` declare URL mode elicitation and authenticate as the
 * two fixture tenants (the two tenant scenarios need both). `plain` declares no elicitation and
 * authenticates as alpha: a held send must reach it as a tool result with the approval link and
 * code, and no `elicitation/create` may be sent to it. Each client is its own CLI process.
 *
 * The REST API behind the CLI is the fake two tenant API of ./fake-api.ts, which the harness
 * selftest proves against Prism in proxy mode; no test reaches the network.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { INSTRUCTIONS_MAX_LENGTH, SERVER_INSTRUCTIONS } from "../../src/instructions.js";
import { TENANT_ALPHA, TENANT_BETA, startFakeApi, type FakeApi, type TenantFixture } from "./fake-api.js";
import { DIST_CLI, ensureBuilt, stdioLaunch } from "./harness.js";
import {
  EXPECTED_SERVER_NAME,
  EXPECTED_TOOL_ORDER,
  HELD_SEND_CASES,
  expectsElicitation,
  scenariosFor,
  type ListedTool,
  type ScenarioClient,
  type ToolCallOutcome,
} from "./scenarios.js";

/** The raw parameters of one URL mode elicitation/create request, as the client received it. */
interface ElicitationSeen {
  readonly mode: unknown;
  readonly url: unknown;
  readonly elicitationId: unknown;
  readonly message: unknown;
  /** True when the tool call that caused the request had not returned yet. */
  readonly callPending: boolean;
}

/** A connected 2025 client plus what the tests need to look at behind the scenario adapter. */
interface LegacyConnection {
  readonly sdk: Client;
  readonly adapter: ScenarioClient;
  /** Everything the elicitation handler received, oldest first. */
  readonly elicitations: ElicitationSeen[];
  /** What the handler answers next: accept (default), decline or cancel. */
  answer: "accept" | "decline" | "cancel";
  stderr(): string;
  close(): Promise<void>;
}

const connect = async (options: {
  readonly apiUrl: string;
  readonly tenant: TenantFixture;
  readonly urlElicitation: boolean;
}): Promise<LegacyConnection> => {
  const launch = stdioLaunch({ apiUrl: options.apiUrl, apiKey: options.tenant.key });
  const transport = new StdioClientTransport({
    command: launch.command,
    args: launch.args,
    env: launch.env,
    stderr: "pipe",
  });
  let stderrText = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderrText = (stderrText + chunk.toString("utf8")).slice(-64 * 1024);
  });

  const sdk = new Client(
    { name: "e2e-legacy-stdio", version: "0.0.0" },
    { capabilities: options.urlElicitation ? { elicitation: { url: {} } } : {} },
  );

  const elicitations: ElicitationSeen[] = [];
  let callsInFlight = 0;
  const seen: { urls: string[] } = { urls: [] };
  const connection: LegacyConnection = {
    sdk,
    adapter: undefined as unknown as ScenarioClient,
    elicitations,
    answer: "accept",
    stderr: () => stderrText,
    close: () => sdk.close(),
  };

  if (options.urlElicitation) {
    sdk.setRequestHandler(ElicitRequestSchema, async (request) => {
      const params = request.params as Record<string, unknown>;
      elicitations.push({
        mode: params["mode"],
        url: params["url"],
        elicitationId: params["elicitationId"],
        message: params["message"],
        callPending: callsInFlight > 0,
      });
      if (typeof params["url"] === "string") seen.urls.push(params["url"]);
      return { action: connection.answer };
    });
  }

  await sdk.connect(transport);

  const adapter: ScenarioClient = {
    era: "legacy",
    transport: "stdio",
    declaresUrlElicitation: options.urlElicitation,
    async listTools() {
      const result = await sdk.listTools();
      return result.tools as unknown as ListedTool[];
    },
    async callTool(name, args): Promise<ToolCallOutcome> {
      seen.urls = [];
      callsInFlight += 1;
      try {
        const result = await sdk.callTool({ name, arguments: args });
        const content = Array.isArray(result.content) ? result.content : [];
        return {
          isError: result.isError === true,
          structuredContent: result.structuredContent as Record<string, unknown> | undefined,
          text: content.map((block) => (block.type === "text" ? String(block.text) : "")).join("\n"),
          elicitedUrls: [...seen.urls],
        };
      } finally {
        callsInFlight -= 1;
      }
    },
  };
  return Object.assign(connection, { adapter });
};

describe("2025 era client (SDK 1.32.1) over stdio against the built CLI", () => {
  let fake: FakeApi;
  let alpha: LegacyConnection;
  let beta: LegacyConnection;
  let plain: LegacyConnection;

  beforeAll(async () => {
    await ensureBuilt();
    fake = await startFakeApi();
    [alpha, beta, plain] = await Promise.all([
      connect({ apiUrl: fake.url, tenant: TENANT_ALPHA, urlElicitation: true }),
      connect({ apiUrl: fake.url, tenant: TENANT_BETA, urlElicitation: true }),
      connect({ apiUrl: fake.url, tenant: TENANT_ALPHA, urlElicitation: false }),
    ]);
  });

  afterAll(async () => {
    await Promise.allSettled([alpha?.close(), beta?.close(), plain?.close()]);
    await fake?.close();
  });

  it("runs the CLI that the harness built", () => {
    expect(DIST_CLI.endsWith("cli.js")).toBe(true);
    expect(alpha.sdk.getServerVersion()?.name).toBe(EXPECTED_SERVER_NAME);
  });

  describe("initialize", () => {
    it("returns the M6.1 instructions, the server name and the tools capability", () => {
      const instructions = alpha.sdk.getInstructions();
      expect(instructions).toBe(SERVER_INSTRUCTIONS);
      expect((instructions ?? "").length).toBeLessThanOrEqual(INSTRUCTIONS_MAX_LENGTH);
      expect(alpha.sdk.getServerVersion()?.name).toBe(EXPECTED_SERVER_NAME);
      const capabilities = alpha.sdk.getServerCapabilities();
      expect(capabilities?.tools).toBeDefined();
    });

    it("returns the same instructions to a client that declares no elicitation", () => {
      expect(plain.sdk.getInstructions()).toBe(SERVER_INSTRUCTIONS);
    });

    it("is a legacy era connection: there is no server/discover to call", () => {
      expect(alpha.adapter.era).toBe("legacy");
      expect(alpha.adapter.discover).toBeUndefined();
      expect(scenariosFor(alpha.adapter, { secondClient: true }).some((s) => s.id === "discover")).toBe(false);
    });
  });

  describe("shared scenarios, client with URL elicitation", () => {
    const scenarios = scenariosFor(
      { era: "legacy", transport: "stdio", declaresUrlElicitation: true, listTools: async () => [], callTool: async () => ({}) as never },
      { secondClient: true },
    );

    it("applies the scenarios of every tool, the held sends, the dry run and the tenant isolation", () => {
      const ids = scenarios.map((s) => s.id);
      expect(ids).toEqual(
        expect.arrayContaining([
          "list-tools",
          ...EXPECTED_TOOL_ORDER.map((name) => `tool:${name}`),
          "held-send:text",
          "held-send:template",
          "held-send:media",
          "held-send:status",
          "dry-run",
          "two-tenants",
        ]),
      );
    });

    for (const scenario of scenarios) {
      it(`${scenario.id}: ${scenario.title}`, async () => {
        await scenario.run({ client: alpha.adapter, second: beta.adapter, fake, tenant: TENANT_ALPHA, other: TENANT_BETA });
      });
    }
  });

  describe("shared scenarios, client without URL elicitation", () => {
    const scenarios = scenariosFor(
      { era: "legacy", transport: "stdio", declaresUrlElicitation: false, listTools: async () => [], callTool: async () => ({}) as never },
    );

    for (const scenario of scenarios) {
      it(`${scenario.id}: ${scenario.title}`, async () => {
        await scenario.run({ client: plain.adapter, fake, tenant: TENANT_ALPHA, other: TENANT_BETA });
      });
    }

    it("was never sent an elicitation/create", () => {
      expect(plain.elicitations).toEqual([]);
    });
  });

  describe("held send over the open connection", () => {
    it("expects an elicitation exactly when the client declared URL mode", () => {
      expect(expectsElicitation(alpha.adapter)).toBe(true);
      expect(expectsElicitation(plain.adapter)).toBe(false);
    });

    for (const heldCase of HELD_SEND_CASES) {
      it(`a held ${heldCase.kind} send triggers a real URL mode elicitation/create while the call is pending`, async () => {
        alpha.answer = "accept";
        const before = alpha.elicitations.length;
        const holdsBefore = fake.holds(TENANT_ALPHA.id).length;
        const sentBefore = fake.sent(TENANT_ALPHA.id).length;

        const outcome = await alpha.adapter.callTool(heldCase.tool, { ...heldCase.args(TENANT_ALPHA) });

        const holds = fake.holds(TENANT_ALPHA.id);
        expect(holds).toHaveLength(holdsBefore + 1);
        const hold = holds[holds.length - 1];
        expect(hold?.status).toBe("held");
        expect(fake.sent(TENANT_ALPHA.id)).toHaveLength(sentBefore);

        const received = alpha.elicitations.slice(before);
        expect(received, "exactly one elicitation/create reached the client").toHaveLength(1);
        const request = received[0] as ElicitationSeen;
        expect(request.mode).toBe("url");
        expect(request.url).toBe(hold?.approvalUrl);
        expect(typeof request.elicitationId).toBe("string");
        expect((request.elicitationId as string).length).toBeGreaterThan(0);
        expect(request.message).toEqual(expect.stringContaining(hold?.code ?? "no code"));
        expect(request.callPending, "the request arrived before the tool call returned").toBe(true);

        // The client accepted the link, but a person has not decided: nothing is claimed as sent.
        expect(outcome.isError).toBe(false);
        expect(outcome.elicitedUrls).toEqual([hold?.approvalUrl]);
        expect(outcome.structuredContent?.["outcome"]).not.toBe("sent");
      });
    }

    it("re-enters the tool with the requestState and reads the hold's state at that moment, not before", async () => {
      alpha.answer = "accept";
      const target = HELD_SEND_CASES[0];
      const before = fake.requestsOf(TENANT_ALPHA.id).length;
      await alpha.adapter.callTool(target.tool, { ...target.args(TENANT_ALPHA) });
      const mine = fake.requestsOf(TENANT_ALPHA.id).slice(before);
      const sends = mine.filter((r) => r.method === "POST" && r.path === "/api/v1/send/text");
      const lookups = mine.filter((r) => r.method === "GET" && r.path.startsWith("/api/v1/send/status/hold_"));
      expect(sends, "the retry after the elicitation never sends again").toHaveLength(1);
      expect(lookups.length, "the retry looked the hold up").toBeGreaterThanOrEqual(1);
    });

    it("a hold the person rejects after the elicitation reads as rejected and sends nothing", async () => {
      alpha.answer = "accept";
      const target = HELD_SEND_CASES[0];
      const sentBefore = fake.sent(TENANT_ALPHA.id).length;
      const outcome = await alpha.adapter.callTool(target.tool, { ...target.args(TENANT_ALPHA) });
      const hold = fake.holds(TENANT_ALPHA.id).at(-1);
      expect(outcome.structuredContent?.["outcome"]).not.toBe("sent");
      fake.resolveHold(hold?.holdId ?? "", "rejected");
      expect(fake.sent(TENANT_ALPHA.id)).toHaveLength(sentBefore);
      const status = await alpha.adapter.callTool("whatsapp_get_send_status", { id: `hold_${hold?.holdId}` });
      expect(status.structuredContent?.["status"]).toBe("rejected");
    });

    for (const answer of ["decline", "cancel"] as const) {
      it(`a client that answers ${answer} gets no send and no error about the protocol`, async () => {
        alpha.answer = answer;
        try {
          const target = HELD_SEND_CASES[0];
          const sentBefore = fake.sent(TENANT_ALPHA.id).length;
          const outcome = await alpha.adapter.callTool(target.tool, { ...target.args(TENANT_ALPHA) });
          expect(fake.sent(TENANT_ALPHA.id)).toHaveLength(sentBefore);
          expect(outcome.structuredContent?.["outcome"]).not.toBe("sent");
          expect(outcome.text).not.toMatch(/-32\d{3}/);
        } finally {
          alpha.answer = "accept";
        }
      });
    }

    it("a client without URL elicitation gets the approval link and code in the tool result", async () => {
      const target = HELD_SEND_CASES[0];
      const outcome = await plain.adapter.callTool(target.tool, { ...target.args(TENANT_ALPHA) });
      const hold = fake.holds(TENANT_ALPHA.id).at(-1);
      expect(outcome.elicitedUrls).toEqual([]);
      expect(outcome.structuredContent?.["outcome"]).toBe("held_for_approval");
      const approval = outcome.structuredContent?.["approval"] as { url: string; code: string };
      expect(approval.url).toBe(hold?.approvalUrl);
      expect(approval.code).toBe(hold?.code);
      expect(outcome.text).toContain(hold?.code ?? "no code");
    });
  });

  describe("secrets", () => {
    it("never prints a key on the server's stderr, and the fake API never recorded one", () => {
      for (const tenant of [TENANT_ALPHA, TENANT_BETA]) {
        for (const connection of [alpha, beta, plain]) {
          expect(connection.stderr()).not.toContain(tenant.key);
        }
        expect(JSON.stringify(fake.requests)).not.toContain(tenant.key);
      }
    });
  });
});

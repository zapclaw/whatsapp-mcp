/**
 * End to end, modern era over stdio (plan M15.4 item 1, MCPP-21).
 *
 * A v2 `@modelcontextprotocol/client` spawns the built CLI (`dist/cli.js`) as a child process, one
 * per key, and talks to it over stdio. The CLI talks to Prism running in proxy mode in front of the
 * two tenant fake API (./fake-api.ts): Prism checks every request the package makes and every answer
 * the fake gives against the pinned `openapi/openapi.yaml`, so a drift of the package from the
 * published contract fails here (an error answer from Prism reaches the tools as a failure).
 *
 * Three clients are connected:
 * - `plain`: tenant Alpha, no URL elicitation declared. A held send reaches it as a tool result with
 *   the approval link and code.
 * - `elicit`: tenant Alpha, URL elicitation declared, the SDK auto fulfils `inputRequired`. A held
 *   send reaches its elicitation handler once, with the approval link.
 * - `other`: tenant Beta, for the two tenant scenario.
 * A fourth client in manual mode (autoFulfill off) drives the round trip by hand: the first answer
 * is `inputRequired` with a requestState, and the retry with that requestState returns the hold's
 * state at that moment, without sending again.
 *
 * Every scenario of ./scenarios.ts runs for `plain` and for `elicit`; the manual round trip and the
 * hygiene of the child processes (no key on the wire or in a log, a clean exit) are checked here.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, type CallToolResult } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { APPROVAL_INPUT_KEY } from "../../src/approval.js";
import { TENANT_ALPHA, TENANT_BETA, startFakeApi, type FakeApi, type TenantFixture } from "./fake-api.js";
import { DIST_CLI, ensureBuilt, startPrism, stdioLaunch, type PrismHandle } from "./harness.js";
import {
  EXPECTED_SERVER_NAME,
  EXPECTED_TOOL_ORDER,
  HELD_SEND_CASES,
  callChecked,
  heldText,
  scenariosFor,
  type ListedTool,
  type ScenarioClient,
  type ToolCallOutcome,
} from "./scenarios.js";

/** A connected v2 client and the child process it spawned. */
interface Connection {
  readonly client: Client;
  readonly transport: StdioClientTransport;
  /** Everything the child wrote to stderr. */
  stderr(): string;
  /** The URLs the client's elicitation handler was asked to open, oldest first. */
  readonly elicited: string[];
  close(): Promise<void>;
}

interface ConnectOptions {
  readonly tenant: TenantFixture;
  readonly apiUrl: string;
  /** Declare URL mode elicitation and answer it. */
  readonly urlElicitation: boolean;
  /** Let the SDK fulfil `inputRequired` itself (default true). */
  readonly autoFulfill?: boolean;
}

const connect = async (options: ConnectOptions): Promise<Connection> => {
  const launch = stdioLaunch({ apiUrl: options.apiUrl, apiKey: options.tenant.key });
  const transport = new StdioClientTransport({
    command: launch.command,
    args: launch.args,
    env: launch.env,
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString("utf8")).slice(-64 * 1024);
  });
  const client = new Client(
    { name: "modern-stdio-e2e", version: "0.0.0" },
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
      // The person has seen the link; the decision itself happens in ZapClaw, not here.
      return { action: "accept" };
    });
  }
  await client.connect(transport);
  return { client, transport, stderr: () => stderr, elicited, close: () => client.close() };
};

/** Adapts a connection to the scenario client. */
const adapt = (connection: Connection, declaresUrlElicitation: boolean): ScenarioClient => {
  const { client } = connection;
  return {
    era: client.getProtocolEra() === "legacy" ? "legacy" : "modern",
    transport: "stdio",
    declaresUrlElicitation,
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
      const seen = connection.elicited.length;
      const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
      const content = Array.isArray(result.content) ? result.content : [];
      return {
        isError: result.isError === true,
        structuredContent: result.structuredContent as Record<string, unknown> | undefined,
        text: content.map((block) => (block.type === "text" ? block.text : "")).join("\n"),
        elicitedUrls: connection.elicited.slice(seen),
      };
    },
  };
};

describe("modern era over stdio against Prism", () => {
  let fake: FakeApi;
  let prism: PrismHandle;
  let plain: Connection;
  let elicit: Connection;
  let other: Connection;
  let manual: Connection;

  beforeAll(async () => {
    await ensureBuilt();
    fake = await startFakeApi();
    prism = await startPrism({ mode: "proxy", upstream: fake.url });
    [plain, elicit, other, manual] = await Promise.all([
      connect({ tenant: TENANT_ALPHA, apiUrl: prism.url, urlElicitation: false }),
      connect({ tenant: TENANT_ALPHA, apiUrl: prism.url, urlElicitation: true }),
      connect({ tenant: TENANT_BETA, apiUrl: prism.url, urlElicitation: false }),
      connect({ tenant: TENANT_ALPHA, apiUrl: prism.url, urlElicitation: true, autoFulfill: false }),
    ]);
  });

  afterAll(async () => {
    await Promise.allSettled([plain?.close(), elicit?.close(), other?.close(), manual?.close()]);
    await prism?.close();
    await fake?.close();
  });

  it("spawns dist/cli.js and negotiates the modern era", () => {
    expect(DIST_CLI.endsWith("cli.js")).toBe(true);
    for (const connection of [plain, elicit, other, manual]) {
      expect(connection.client.getProtocolEra()).toBe("modern");
      expect(connection.client.getServerVersion()?.name).toBe(EXPECTED_SERVER_NAME);
    }
  });

  describe("without URL elicitation declared", () => {
    for (const scenario of scenariosFor({ era: "modern", transport: "stdio", declaresUrlElicitation: false, discover: async () => ({}) as never, listTools: async () => [], callTool: async () => ({}) as never }, { secondClient: true })) {
      it(scenario.title, async () => {
        await scenario.run({
          client: adapt(plain, false),
          second: adapt(other, false),
          fake,
          tenant: TENANT_ALPHA,
          other: TENANT_BETA,
        });
      });
    }

    it("answers a held send with the approval link and code, never with inputRequired", async () => {
      const before = fake.holds(TENANT_ALPHA.id).length;
      const body = await callChecked(adapt(plain, false), "whatsapp_send_text", {
        contact: TENANT_ALPHA.contact,
        text: heldText("No elicitation"),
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

  describe("with URL elicitation declared and the SDK answering it", () => {
    for (const scenario of scenariosFor({ era: "modern", transport: "stdio", declaresUrlElicitation: true, discover: async () => ({}) as never, listTools: async () => [], callTool: async () => ({}) as never })) {
      it(scenario.title, async () => {
        await scenario.run({
          client: adapt(elicit, true),
          fake,
          tenant: TENANT_ALPHA,
          other: TENANT_BETA,
        });
      });
    }

    it("opens the approval link once per held send, for text, template and media", async () => {
      for (const heldCase of HELD_SEND_CASES) {
        const seen = elicit.elicited.length;
        const holds = fake.holds(TENANT_ALPHA.id).length;
        const outcome = await adapt(elicit, true).callTool(heldCase.tool, { ...heldCase.args(TENANT_ALPHA) });
        expect(outcome.isError, `${heldCase.tool}: ${outcome.text}`).toBe(false);
        const hold = fake.holds(TENANT_ALPHA.id).at(-1);
        expect(fake.holds(TENANT_ALPHA.id).length).toBe(holds + 1);
        expect(elicit.elicited.slice(seen)).toEqual([hold?.approvalUrl]);
        // The retry after the elicitation reads the hold: still held, so the answer says so.
        expect(outcome.structuredContent?.["outcome"]).toBe("held_for_approval");
        expect(outcome.structuredContent?.["id"]).toBe(`hold_${hold?.holdId}`);
      }
    });
  });

  describe("the manual round trip (autoFulfill off)", () => {
    const sendText = (text: string, extra: Record<string, unknown> = {}) =>
      manual.client.callTool(
        { name: "whatsapp_send_text", arguments: { contact: TENANT_ALPHA.contact, text }, ...extra } as never,
        { allowInputRequired: true },
      ) as Promise<Record<string, any>>;

    it("returns inputRequired with the approval link and a requestState for a held send", async () => {
      const holds = fake.holds(TENANT_ALPHA.id).length;
      const sent = fake.sent(TENANT_ALPHA.id).length;
      const first = await sendText(heldText("Manual round trip"));
      const hold = fake.holds(TENANT_ALPHA.id).at(-1);

      expect(fake.holds(TENANT_ALPHA.id).length).toBe(holds + 1);
      expect(fake.sent(TENANT_ALPHA.id).length).toBe(sent);
      expect(first["resultType"]).toBe("input_required");
      expect(typeof first["requestState"]).toBe("string");
      expect((first["requestState"] as string).length).toBeGreaterThan(20);
      const request = first["inputRequests"]?.[APPROVAL_INPUT_KEY];
      expect(request?.method).toBe("elicitation/create");
      expect(request?.params?.mode).toBe("url");
      expect(request?.params?.url).toBe(hold?.approvalUrl);
      expect(request?.params?.message).toContain(hold?.code);
      // The state is opaque: it never shows the hold id, the key or the approval link.
      expect(first["requestState"]).not.toContain(hold?.holdId);
      expect(JSON.stringify(first)).not.toContain(TENANT_ALPHA.key);
    });

    it("answers a retry with the requestState with the hold state, and sends nothing", async () => {
      const text = heldText("Manual retry");
      const first = await sendText(text);
      const hold = fake.holds(TENANT_ALPHA.id).at(-1);
      expect(first["resultType"]).toBe("input_required");
      const holds = fake.holds(TENANT_ALPHA.id).length;
      const sent = fake.sent(TENANT_ALPHA.id).length;

      // The retry carries the state byte for byte, and the answer the person's client collected.
      const retry = await sendText(text, {
        requestState: first["requestState"],
        inputResponses: { [APPROVAL_INPUT_KEY]: { action: "accept" } },
      });
      expect(retry["isError"]).not.toBe(true);
      expect(retry["resultType"]).not.toBe("input_required");
      expect(retry["structuredContent"]?.["outcome"]).toBe("held_for_approval");
      expect(retry["structuredContent"]?.["id"]).toBe(`hold_${hold?.holdId}`);
      expect(fake.holds(TENANT_ALPHA.id).length, "a retry creates no second hold").toBe(holds);
      expect(fake.sent(TENANT_ALPHA.id).length, "a retry sends nothing").toBe(sent);

      // Once a person approves in ZapClaw, the same retry reads the outcome.
      fake.resolveHold(hold?.holdId as string, "sent");
      const approved = await sendText(text, { requestState: first["requestState"] });
      expect(approved["structuredContent"]?.["outcome"]).toBe("sent");
      expect(String(approved["structuredContent"]?.["id"])).toMatch(/^msg_/);
    });

    it("reads a rejected hold as an error on the retry", async () => {
      const text = heldText("Manual reject");
      const first = await sendText(text);
      const hold = fake.holds(TENANT_ALPHA.id).at(-1);
      fake.resolveHold(hold?.holdId as string, "rejected");
      const retry = await sendText(text, { requestState: first["requestState"] });
      expect(retry["isError"]).toBe(true);
      expect(JSON.stringify(retry["content"])).toContain("rejected");
    });

    it("refuses a requestState that another key minted", async () => {
      const first = await sendText(heldText("Manual cross key"));
      const betaHolds = fake.holds(TENANT_BETA.id).length;
      expect(first["resultType"]).toBe("input_required");
      // Tenant Beta's process holds another codec secret, so it cannot read Alpha's state.
      const foreign = await other.client
        .callTool(
          {
            name: "whatsapp_send_text",
            arguments: { contact: TENANT_BETA.contact, text: heldText("Cross key") },
            requestState: first["requestState"],
          } as never,
          { allowInputRequired: true },
        )
        .then(
          (result) => ({ rejected: false as const, result }),
          (error: unknown) => ({ rejected: true as const, error }),
        );
      const failed = foreign.rejected || (foreign.result as { isError?: boolean }).isError === true;
      expect(failed, "another credential must not resume this hold").toBe(true);
      expect(fake.holds(TENANT_BETA.id).length).toBe(betaHolds);
    });
  });

  describe("tools/list", () => {
    it("lists the eleven tools in order for every connection", async () => {
      for (const connection of [plain, elicit, other, manual]) {
        const tools = await connection.client.listTools();
        expect(tools.tools.map((tool) => tool.name)).toEqual([...EXPECTED_TOOL_ORDER]);
      }
    });
  });

  describe("process hygiene", () => {
    it("never wrote a key to stderr and the requests carried the analytics headers", () => {
      for (const connection of [plain, elicit, other, manual]) {
        for (const tenant of [TENANT_ALPHA, TENANT_BETA]) expect(connection.stderr()).not.toContain(tenant.key);
      }
      expect(JSON.stringify(fake.requests)).not.toContain(TENANT_ALPHA.key);
      expect(JSON.stringify(fake.requests)).not.toContain(TENANT_BETA.key);
      const tools = new Set(fake.requestsOf(TENANT_ALPHA.id).map((r) => r.headers["x-zapclaw-tool"]).filter(Boolean));
      expect(tools.size).toBeGreaterThanOrEqual(8);
    });

    it("exits when the client closes the connection", async () => {
      const extra = await connect({ tenant: TENANT_BETA, apiUrl: prism.url, urlElicitation: false });
      const pid = extra.transport.pid;
      expect(typeof pid).toBe("number");
      await extra.close();
      await new Promise((resolve) => setTimeout(resolve, 300));
      let alive = true;
      try {
        process.kill(pid as number, 0);
      } catch {
        alive = false;
      }
      expect(alive, "the CLI child must have exited").toBe(false);
    });
  });
});

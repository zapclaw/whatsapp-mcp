import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  InMemoryTransport,
  McpServer,
  ProtocolError,
  createMcpHandler,
  type ClientCapabilities,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { Client as ModernClient } from "@modelcontextprotocol/client";
import { Client as LegacyClient } from "@modelcontextprotocol/sdk/client/index.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  APPROVAL_INPUT_KEY,
  HOLD_REASON_MESSAGES,
  HeldBodyError,
  approvalElicitationMessage,
  approvalHostModeFor,
  approvalRequestFor,
  chooseApprovalPath,
  declaredClientCapabilities,
  isValidApprovalUrl,
  parseHeldForApproval,
  requestEra,
  respondToHold,
  resumeHold,
  supportsUrlElicitation,
  type ApprovalRequest,
  type ApprovalTransport,
  type ProtocolEra,
} from "../../src/approval.js";
import { createHoldStateCodec, type HoldStateCodec } from "../../src/safety/state.js";

// Placeholder material only: no real key, token or secret.
const SECRET = new Uint8Array(32).fill(3);
const CRED = { kind: "agent_key", id: "9a1c3e5b-7d2f-4a6e-8b0c-6e2a4c8f1d3b" } as const;

const fixture = (name: string): { body: Record<string, unknown> } =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`../fixtures/rest/${name}`, import.meta.url)), "utf8"));

const HELD = fixture("send-template-202-held.json").body;
const HOLD_STATUS = fixture("get-send-status-hold-200.json").body;
const HOLD_ID = HELD["holdId"] as string;
const URL_CAPS: ClientCapabilities = { elicitation: { url: {} } };

const ENVELOPE_KEYS = {
  version: "io.modelcontextprotocol/protocolVersion",
  info: "io.modelcontextprotocol/clientInfo",
  caps: "io.modelcontextprotocol/clientCapabilities",
};

/** A minimal handler context: only what this module reads. */
const fakeCtx = (fields: {
  envelope?: Record<string, unknown>;
  requestState?: unknown;
  inputResponses?: Record<string, unknown>;
}): ServerContext =>
  ({
    mcpReq: {
      envelope: fields.envelope,
      inputResponses: fields.inputResponses,
      requestState: () => fields.requestState,
    },
  }) as unknown as ServerContext;

const modernEnvelope = (caps: unknown): Record<string, unknown> => ({
  [ENVELOPE_KEYS.version]: "2026-07-28",
  [ENVELOPE_KEYS.info]: { name: "test-client", version: "1.0.0" },
  [ENVELOPE_KEYS.caps]: caps,
});

const req = (era: ProtocolEra, transport: ApprovalTransport, caps?: ClientCapabilities): ApprovalRequest => ({
  era,
  transport,
  clientCapabilities: caps,
});

const newCodec = (): HoldStateCodec => createHoldStateCodec({ secret: SECRET, credential: CRED });

describe("parseHeldForApproval", () => {
  it("accepts the CT-16 held fixture and keeps only the contract's fields", () => {
    const hold = parseHeldForApproval({ ...HELD, extra: "dropped" });
    expect(hold).toEqual({
      outcome: "held",
      holdId: HOLD_ID,
      code: HELD["code"],
      approvalUrl: `https://app.zapclaw.app/approvals/${HOLD_ID}`,
      expiresAt: HELD["expiresAt"],
      reasons: ["CROSS_CONTACT", "NEW_CONTACT"],
    });
    expect(parseHeldForApproval({ ...HELD, duplicate: true }).duplicate).toBe(true);
  });

  it("refuses an approval URL that is not exactly the production page of this hold", () => {
    const other = "00000000-0000-4000-8000-000000000000";
    const bad = [
      `https://app.zapclaw.app.evil.example/approvals/${HOLD_ID}`,
      `https://evil.example/approvals/${HOLD_ID}`,
      `http://app.zapclaw.app/approvals/${HOLD_ID}`,
      `https://app.zapclaw.app:443/approvals/${HOLD_ID}`,
      `https://app.zapclaw.app/approvals/${HOLD_ID}?next=x`,
      `https://app.zapclaw.app/approvals/${HOLD_ID}#x`,
      `https://app.zapclaw.app/x/approvals/${HOLD_ID}`,
      `https://app.zapclaw.app/approvals/${other}`,
      `https://app.zapclaw.app/approvals/${HOLD_ID}\n`,
      `http://localhost:3000/approvals/${HOLD_ID}`,
    ];
    for (const approvalUrl of bad) {
      expect(() => parseHeldForApproval({ ...HELD, approvalUrl })).toThrow(HeldBodyError);
    }
  });

  it("accepts developer hosts only in local mode, still bound to the hold id", () => {
    const local = `http://localhost:3000/approvals/${HOLD_ID}`;
    expect(parseHeldForApproval({ ...HELD, approvalUrl: local }, "local").approvalUrl).toBe(local);
    expect(parseHeldForApproval({ ...HELD, approvalUrl: `https://[::1]:8443/approvals/${HOLD_ID}` }, "local").holdId).toBe(HOLD_ID);
    expect(() => parseHeldForApproval({ ...HELD, approvalUrl: `http://localhost:80/approvals/${HOLD_ID}` }, "local")).toThrow(HeldBodyError);
    expect(() => parseHeldForApproval({ ...HELD, approvalUrl: `http://192.168.0.10/approvals/${HOLD_ID}` }, "local")).toThrow(HeldBodyError);
    expect(() =>
      parseHeldForApproval({ ...HELD, approvalUrl: "http://localhost:3000/approvals/00000000-0000-4000-8000-000000000000" }, "local"),
    ).toThrow(HeldBodyError);
    expect(isValidApprovalUrl(`https://app.zapclaw.app/approvals/${HOLD_ID}`, HOLD_ID, "local")).toBe(true);
  });

  it("refuses every other field that breaks the contract, naming only the field", () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ ...HELD, outcome: "sent" }, "outcome"],
      [{ ...HELD, holdId: HOLD_ID.toUpperCase() }, "hold_id"],
      [{ ...HELD, code: "K0QF" }, "code"],
      [{ ...HELD, code: "k7qf" }, "code"],
      [{ ...HELD, expiresAt: "tomorrow" }, "expires_at"],
      [{ ...HELD, expiresAt: "2026-13-45T99:00:00Z" }, "expires_at"],
      [{ ...HELD, reasons: [] }, "reasons"],
      [{ ...HELD, reasons: ["NEW_CONTACT", "NEW_CONTACT"] }, "reasons"],
      [{ ...HELD, reasons: ["WINDOW_CLOSED"] }, "reasons"],
      [{ ...HELD, reasons: "NEW_CONTACT" }, "reasons"],
      [{ ...HELD, duplicate: "yes" }, "duplicate"],
    ];
    for (const [body, reason] of cases) {
      let error: unknown;
      try {
        parseHeldForApproval(body);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(HeldBodyError);
      expect((error as HeldBodyError).reason).toBe(reason);
      expect((error as HeldBodyError).code).toBe("HELD_BODY_INVALID");
    }
    expect(() => parseHeldForApproval(null)).toThrow(HeldBodyError);
    expect(() => parseHeldForApproval([HELD])).toThrow(HeldBodyError);
  });

  it("orders reasons by step and gives each its plain language message", async () => {
    const answer = await respondToHold({
      body: { ...HELD, reasons: ["TEMPLATE_MOSTLY_VARIABLES", "CROSS_CONTACT"] },
      request: req("modern", "http"),
      codec: newCodec(),
    });
    expect(answer.approval.reasons).toEqual([
      { code: "CROSS_CONTACT", message: HOLD_REASON_MESSAGES.CROSS_CONTACT },
      { code: "TEMPLATE_MOSTLY_VARIABLES", message: HOLD_REASON_MESSAGES.TEMPLATE_MOSTLY_VARIABLES },
    ]);
  });
});

describe("era, capabilities and the approval path", () => {
  it("reads the era and the declared capabilities from the request envelope", () => {
    const modern = fakeCtx({ envelope: modernEnvelope(URL_CAPS) });
    expect(requestEra(modern)).toBe("modern");
    expect(declaredClientCapabilities(modern, "modern")).toEqual(URL_CAPS);
    const legacy = fakeCtx({});
    expect(requestEra(legacy)).toBe("legacy");
    expect(declaredClientCapabilities(legacy, "legacy", URL_CAPS)).toEqual(URL_CAPS);
    expect(declaredClientCapabilities(legacy, "legacy")).toBeUndefined();
    expect(requestEra(fakeCtx({ envelope: { [ENVELOPE_KEYS.version]: "2025-11-25" } }))).toBe("legacy");
    expect(declaredClientCapabilities(fakeCtx({ envelope: modernEnvelope("nope") }), "modern")).toBeUndefined();
    expect(approvalRequestFor(modern, { transport: "stdio" })).toEqual(req("modern", "stdio", URL_CAPS));
  });

  it("counts only an explicit elicitation.url declaration as URL elicitation", () => {
    expect(supportsUrlElicitation(URL_CAPS)).toBe(true);
    expect(supportsUrlElicitation({ elicitation: { form: {}, url: {} } })).toBe(true);
    expect(supportsUrlElicitation({ elicitation: {} })).toBe(false);
    expect(supportsUrlElicitation({ elicitation: { form: {} } })).toBe(false);
    expect(supportsUrlElicitation({ elicitation: { url: null } } as unknown as ClientCapabilities)).toBe(false);
    expect(supportsUrlElicitation({})).toBe(false);
    expect(supportsUrlElicitation(undefined)).toBe(false);
  });

  it("elicits only where a round trip can complete", () => {
    expect(chooseApprovalPath(req("modern", "stdio", URL_CAPS))).toBe("elicit_url");
    expect(chooseApprovalPath(req("modern", "http", URL_CAPS))).toBe("elicit_url");
    expect(chooseApprovalPath(req("legacy", "stdio", URL_CAPS))).toBe("elicit_url");
    expect(chooseApprovalPath(req("legacy", "http", URL_CAPS))).toBe("approval");
    expect(chooseApprovalPath(req("modern", "http", { elicitation: {} }))).toBe("approval");
    expect(chooseApprovalPath(req("modern", "stdio"))).toBe("approval");
    expect(chooseApprovalPath(req("legacy", "stdio"))).toBe("approval");
    expect(chooseApprovalPath(req("legacy", "http"))).toBe("approval");
  });

  it("treats only developer hosts as a local API run", () => {
    expect(approvalHostModeFor("http://localhost:3100")).toBe("local");
    expect(approvalHostModeFor("http://127.0.0.1:3100")).toBe("local");
    expect(approvalHostModeFor("https://api.zapclaw.app")).toBe("production");
    expect(approvalHostModeFor("https://localhost.evil.example")).toBe("production");
    expect(approvalHostModeFor("not a url")).toBe("production");
  });
});

describe("respondToHold", () => {
  it("modern era with declared URL elicitation returns inputRequired with elicitUrl and a minted state", async () => {
    const codec = newCodec();
    const answer = await respondToHold({ body: HELD, request: req("modern", "http", URL_CAPS), codec });
    expect(answer.kind).toBe("input_required");
    if (answer.kind !== "input_required") return;
    expect(answer.result.resultType).toBe("input_required");
    const request = answer.result.inputRequests?.[APPROVAL_INPUT_KEY] as { method: string; params: Record<string, unknown> };
    expect(request.method).toBe("elicitation/create");
    expect(request.params).toMatchObject({
      mode: "url",
      url: `https://app.zapclaw.app/approvals/${HOLD_ID}`,
      message: approvalElicitationMessage(HELD["code"] as string),
    });
    expect(String(request.params["message"])).toContain(HELD["code"] as string);
    const state = await codec.verify(answer.result.requestState as string);
    expect(state.holdId).toBe(HOLD_ID);
    expect(answer.approval.url).toBe(`https://app.zapclaw.app/approvals/${HOLD_ID}`);
  });

  it("without the capability returns approval.url and approval.code and mints nothing", async () => {
    const codec = newCodec();
    const mint = vi.spyOn(codec, "mint");
    for (const request of [req("modern", "http"), req("modern", "stdio", { elicitation: {} }), req("legacy", "stdio")]) {
      const answer = await respondToHold({ body: HELD, request, codec });
      expect(answer.kind).toBe("approval");
      expect(answer.approval).toMatchObject({
        url: `https://app.zapclaw.app/approvals/${HOLD_ID}`,
        code: HELD["code"],
        expiresAt: HELD["expiresAt"],
      });
    }
    expect(mint).not.toHaveBeenCalled();
  });

  it("legacy era over HTTP never attempts elicitation, even when URL elicitation is declared", async () => {
    const codec = newCodec();
    const mint = vi.spyOn(codec, "mint");
    const answer = await respondToHold({ body: HELD, request: req("legacy", "http", URL_CAPS), codec });
    expect(answer.kind).toBe("approval");
    expect(mint).not.toHaveBeenCalled();
  });

  it("a held body that breaks the contract is refused before anything is minted", async () => {
    const codec = newCodec();
    const mint = vi.spyOn(codec, "mint");
    await expect(
      respondToHold({ body: { ...HELD, approvalUrl: "https://evil.example/approvals/" + HOLD_ID }, request: req("modern", "http", URL_CAPS), codec }),
    ).rejects.toThrow(HeldBodyError);
    expect(mint).not.toHaveBeenCalled();
  });
});

describe("resumeHold", () => {
  it("returns undefined and looks nothing up when the request carries no state", async () => {
    const lookup = vi.fn();
    expect(await resumeHold(fakeCtx({}), { codec: newCodec(), lookup })).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
  });

  it("a retry with valid state resolves to the hold's current state through the caller's lookup", async () => {
    const codec = newCodec();
    const decoded = await codec.verify(await codec.mint(HOLD_ID));
    const lookup = vi.fn(async (holdId: string) => ({ ...HOLD_STATUS, id: `hold_${holdId}` }));
    const resumed = await resumeHold(
      fakeCtx({ requestState: decoded, inputResponses: { [APPROVAL_INPUT_KEY]: { action: "accept" } } }),
      { codec, lookup },
    );
    expect(lookup).toHaveBeenCalledWith(HOLD_ID);
    expect(resumed).toEqual({ holdId: HOLD_ID, current: { ...HOLD_STATUS, id: `hold_${HOLD_ID}` }, elicitation: "accept" });
  });

  it("verifies a raw wire string itself when no verify hook decoded it", async () => {
    const codec = newCodec();
    const state = await codec.mint(HOLD_ID);
    const lookup = vi.fn(async () => "held");
    const resumed = await resumeHold(fakeCtx({ requestState: state, inputResponses: { [APPROVAL_INPUT_KEY]: { action: "drop table" } } }), { codec, lookup });
    expect(resumed).toEqual({ holdId: HOLD_ID, current: "held", elicitation: null });
    const tampered = state.slice(0, 8) + (state[8] === "A" ? "B" : "A") + state.slice(9);
    await expect(resumeHold(fakeCtx({ requestState: tampered }), { codec, lookup })).rejects.toBeInstanceOf(ProtocolError);
  });

  it("refuses a decoded payload of another credential with -32602 and looks nothing up", async () => {
    const other = createHoldStateCodec({ secret: SECRET, credential: { kind: "agent_key", id: "2d4f6a8c-1e3b-4c5d-9e7f-8a0b2c4d6e8f" } });
    const foreign = await other.verify(await other.mint(HOLD_ID));
    const lookup = vi.fn();
    const error = await resumeHold(fakeCtx({ requestState: foreign }), { codec: newCodec(), lookup }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProtocolError);
    expect((error as ProtocolError).code).toBe(-32602);
    expect(lookup).not.toHaveBeenCalled();
  });
});

/**
 * A send tool shaped like the real ones: a retry with state resolves the hold, a first call
 * answers the held body through respondToHold.
 */
const registerSendProbe = (
  server: McpServer,
  options: { codec: HoldStateCodec; transport: ApprovalTransport; era?: ProtocolEra; lookup: (holdId: string) => Promise<unknown> },
): void => {
  server.registerTool("whatsapp_send_template", { description: "probe", inputSchema: z.object({}) }, async (_args, ctx) => {
    const resumed = await resumeHold(ctx, { codec: options.codec, lookup: options.lookup });
    if (resumed !== undefined) return { content: [{ type: "text", text: JSON.stringify({ resumed }) }] };
    const answer = await respondToHold({
      body: HELD,
      request: approvalRequestFor(ctx, {
        transport: options.transport,
        ...(options.era === undefined ? {} : { era: options.era }),
        ...(server.server.getClientCapabilities() === undefined ? {} : { legacyCapabilities: server.server.getClientCapabilities()! }),
      }),
      codec: options.codec,
    });
    if (answer.kind === "input_required") return answer.result;
    return { content: [{ type: "text", text: JSON.stringify({ approval: answer.approval }) }] };
  });
};

describe("over the real SDK", () => {
  const buildServer = (era: ProtocolEra | undefined, transport: ApprovalTransport, lookup: (holdId: string) => Promise<unknown>) => {
    const codec = newCodec();
    const server = new McpServer(
      { name: "approval-test", version: "0.0.0" },
      { capabilities: { tools: {} }, requestState: { verify: (state: string, ctx: ServerContext) => codec.verify(state, ctx) } },
    );
    registerSendProbe(server, { codec, transport, ...(era === undefined ? {} : { era }), lookup });
    return server;
  };

  const httpCall = async (
    handler: ReturnType<typeof createMcpHandler>,
    params: Record<string, unknown>,
    modern: boolean,
  ): Promise<{ result?: Record<string, unknown>; error?: { code: number } }> => {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": modern ? "2026-07-28" : "2025-11-25",
    };
    if (modern) {
      headers["mcp-method"] = "tools/call";
      headers["mcp-name"] = "whatsapp_send_template";
    }
    const res = await handler.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "whatsapp_send_template", arguments: {}, ...params } }),
      }),
    );
    const text = await res.text();
    const json = text.startsWith("{") ? text : (text.split("\n").find((line) => line.startsWith("data: ")) ?? "").slice(6);
    return JSON.parse(json);
  };

  it("modern HTTP: elicitUrl with state, then the retry resolves the hold's current state", async () => {
    const lookup = vi.fn(async () => HOLD_STATUS);
    const handler = createMcpHandler(({ era }) => buildServer(era, "http", lookup), { legacy: "stateless" });
    const first = await httpCall(handler, { _meta: modernEnvelope(URL_CAPS) }, true);
    expect(first.error).toBeUndefined();
    expect(first.result?.["resultType"]).toBe("input_required");
    const elicit = (first.result?.["inputRequests"] as Record<string, { params: Record<string, unknown> }>)[APPROVAL_INPUT_KEY];
    expect(elicit?.params["url"]).toBe(`https://app.zapclaw.app/approvals/${HOLD_ID}`);
    const requestState = first.result?.["requestState"] as string;

    const retry = await httpCall(
      handler,
      { _meta: modernEnvelope(URL_CAPS), requestState, inputResponses: { [APPROVAL_INPUT_KEY]: { action: "accept" } } },
      true,
    );
    expect(retry.error).toBeUndefined();
    const text = (retry.result?.["content"] as Array<{ text: string }>)[0]?.text ?? "";
    expect(JSON.parse(text)).toEqual({ resumed: { holdId: HOLD_ID, current: HOLD_STATUS, elicitation: "accept" } });
    expect(lookup).toHaveBeenCalledTimes(1);

    const tampered = requestState.slice(0, 9) + (requestState[9] === "A" ? "B" : "A") + requestState.slice(10);
    const refused = await httpCall(handler, { _meta: modernEnvelope(URL_CAPS), requestState: tampered }, true);
    expect(refused.error?.code).toBe(-32602);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("modern HTTP without the capability: the approval comes back in the result, never -32021", async () => {
    const handler = createMcpHandler(({ era }) => buildServer(era, "http", async () => HOLD_STATUS), { legacy: "stateless" });
    const answer = await httpCall(handler, { _meta: modernEnvelope({}) }, true);
    expect(answer.error).toBeUndefined();
    const text = (answer.result?.["content"] as Array<{ text: string }>)[0]?.text ?? "";
    expect(JSON.parse(text).approval).toMatchObject({ url: `https://app.zapclaw.app/approvals/${HOLD_ID}`, code: HELD["code"] });
  });

  it("legacy HTTP (stateless): approval in the result and no elicitation attempt", async () => {
    const handler = createMcpHandler(({ era }) => buildServer(era, "http", async () => HOLD_STATUS), { legacy: "stateless" });
    const answer = await httpCall(handler, {}, false);
    expect(answer.error).toBeUndefined();
    expect(answer.result?.["isError"]).toBeUndefined();
    const text = (answer.result?.["content"] as Array<{ text: string }>)[0]?.text ?? "";
    expect(JSON.parse(text).approval).toMatchObject({ url: `https://app.zapclaw.app/approvals/${HOLD_ID}`, code: HELD["code"] });
  });

  const legacyStdioCall = async (capabilities: Record<string, unknown>) => {
    const lookup = vi.fn(async () => HOLD_STATUS);
    const server = buildServer(undefined, "stdio", lookup);
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new LegacyClient({ name: "legacy-client", version: "1.0.0" }, { capabilities });
    const elicitations: Array<Record<string, unknown>> = [];
    if (capabilities["elicitation"] !== undefined) {
      client.setRequestHandler(ElicitRequestSchema, async (request) => {
        elicitations.push(request.params as Record<string, unknown>);
        return { action: "accept" };
      });
    }
    await client.connect(clientSide as never);
    try {
      const result = await client.callTool({ name: "whatsapp_send_template", arguments: {} });
      return { result, elicitations, lookup };
    } finally {
      await client.close();
      await server.close();
    }
  };

  it("legacy stdio with URL elicitation: the SDK shim sends a real elicitation/create, then resolves the hold", async () => {
    const { result, elicitations, lookup } = await legacyStdioCall({ elicitation: { url: {} } });
    expect(elicitations).toHaveLength(1);
    expect(elicitations[0]).toMatchObject({
      mode: "url",
      url: `https://app.zapclaw.app/approvals/${HOLD_ID}`,
      message: approvalElicitationMessage(HELD["code"] as string),
    });
    expect(lookup).toHaveBeenCalledWith(HOLD_ID);
    const text = (result["content"] as Array<{ text: string }>)[0]?.text ?? "";
    expect(JSON.parse(text)).toEqual({ resumed: { holdId: HOLD_ID, current: HOLD_STATUS, elicitation: "accept" } });
  });

  it("modern stdio with URL elicitation: the era comes from the envelope, the client fulfils the elicitUrl and retries", async () => {
    const lookup = vi.fn(async () => HOLD_STATUS);
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    // No era from the caller: the handler reads it from the request's own envelope.
    const handle = serveStdio(() => buildServer(undefined, "stdio", lookup), { transport: serverSide });
    const client = new ModernClient(
      { name: "modern-client", version: "1.0.0" },
      { capabilities: { elicitation: { url: {} } }, versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    const elicitations: Array<Record<string, unknown>> = [];
    client.setRequestHandler("elicitation/create", async (request) => {
      elicitations.push(request.params as Record<string, unknown>);
      return { action: "accept" };
    });
    await client.connect(clientSide as never);
    try {
      const result = await client.callTool({ name: "whatsapp_send_template", arguments: {} });
      expect(elicitations).toHaveLength(1);
      expect(elicitations[0]).toMatchObject({ mode: "url", url: `https://app.zapclaw.app/approvals/${HOLD_ID}` });
      expect(lookup).toHaveBeenCalledWith(HOLD_ID);
      const text = (result["content"] as Array<{ text: string }>)[0]?.text ?? "";
      expect(JSON.parse(text)).toEqual({ resumed: { holdId: HOLD_ID, current: HOLD_STATUS, elicitation: "accept" } });
    } finally {
      await client.close();
      await handle.close();
    }
  });

  it("legacy stdio without the capability: approval in the result, no elicitation", async () => {
    const { result, elicitations, lookup } = await legacyStdioCall({});
    expect(elicitations).toHaveLength(0);
    expect(lookup).not.toHaveBeenCalled();
    expect(result["isError"]).toBeUndefined();
    const text = (result["content"] as Array<{ text: string }>)[0]?.text ?? "";
    expect(JSON.parse(text).approval).toMatchObject({ url: `https://app.zapclaw.app/approvals/${HOLD_ID}`, code: HELD["code"] });
  });
});

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { InMemoryTransport, McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import type { ApiClient, ApiRequest, ApiResult, RequestContext } from "../../src/api/client.js";
import type { KeyInfo } from "../../src/api/keyInfo.js";
import type { Scope } from "../../src/api/operations.js";
import { SERVER_INSTRUCTIONS } from "../../src/instructions.js";
import { FOLLOW_UP_WITH_TEMPLATE_NAME } from "../../src/prompts/follow-up-with-template.js";
import { REPLY_TO_CONTACT_NAME } from "../../src/prompts/reply-to-contact.js";
import { MESSAGING_RULES_URI } from "../../src/resources/messaging-rules.js";
import { createHoldStateCodec, type HoldStateCodec } from "../../src/safety/state.js";
import {
  CALL_PROBE_TIMEOUT_MS,
  KEY_INFO_TTL_MS,
  KEY_SETUP_REASONS,
  LIST_TTL_MS,
  SERVER_ICONS,
  SERVER_NAME,
  SERVER_TITLE,
  SERVER_WEBSITE_URL,
  accessFromKeyInfo,
  createServerFactory,
  createZapclawServer,
  orderTools,
  serverAuthFromProbe,
  type CredentialBinding,
  type ServerAuth,
  type ServerToolContext,
  type ZapclawServerOptions,
} from "../../src/server.js";
import { TOOL_ORDER, type ToolName } from "../../src/toolOrder.js";
import {
  ASSISTANT_CONFIRMATION_META,
  META_MAX_RESULT_SIZE_CHARS,
  META_REQUIRES_USER_INTERACTION,
  READ_CONVERSATION_META,
  defineTool,
  markReadAnnotations,
  ok,
  readOnlyAnnotations,
  sendAnnotations,
  type ToolDefinition,
} from "../../src/tools/shared.js";

// ---------------------------------------------------------------------------------------------
// Fake tool definitions: the eleven names of TOOL_ORDER with the scopes of plan M4.2 and the
// annotations and _meta of plan M5.1. Each handler records the context it received.
// ---------------------------------------------------------------------------------------------

const SCOPE_OF: Record<ToolName, Scope> = {
  zapclaw_whoami: "account:read",
  whatsapp_list_numbers: "account:read",
  whatsapp_list_templates: "account:read",
  whatsapp_check_contact: "account:read",
  whatsapp_list_conversations: "conversations:read",
  whatsapp_read_conversation: "conversations:read",
  whatsapp_send_text: "messages:send",
  whatsapp_send_template: "messages:send",
  whatsapp_send_media: "messages:send",
  whatsapp_mark_read: "messages:send",
  whatsapp_get_send_status: "account:read",
};

const SEND_TOOLS: readonly ToolName[] = ["whatsapp_send_text", "whatsapp_send_template", "whatsapp_send_media"];

const annotationsOf = (name: ToolName) => {
  if (SEND_TOOLS.includes(name)) return sendAnnotations();
  if (name === "whatsapp_mark_read") return markReadAnnotations();
  return readOnlyAnnotations(name === "whatsapp_list_conversations" || name === "whatsapp_read_conversation");
};

interface Recorded {
  name: ToolName;
  args: unknown;
  ctx: ServerToolContext;
}

const makeTools = (calls: Recorded[]): ToolDefinition[] =>
  TOOL_ORDER.map((name) =>
    defineTool({
      name,
      title: `Title of ${name}`,
      description: `Description of ${name}.`,
      scope: SCOPE_OF[name],
      annotations: annotationsOf(name),
      ...(name === "whatsapp_read_conversation" ? { meta: READ_CONVERSATION_META } : {}),
      ...(SEND_TOOLS.includes(name) ? { assistantMeta: ASSISTANT_CONFIRMATION_META } : {}),
      inputSchema: z.strictObject({ note: z.string().max(20).optional() }),
      outputSchema: z.object({ tool: z.string(), mode: z.string() }),
      handler: async (args, ctx) => {
        calls.push({ name, args, ctx: ctx as ServerToolContext });
        return ok({ tool: name, mode: ctx.mode });
      },
    }),
  );

// ---------------------------------------------------------------------------------------------
// Fake API client and credential.
// ---------------------------------------------------------------------------------------------

const KEY_INFO = (mode: "assistant" | "autonomous", scopes: string[]): KeyInfo => ({
  client: { name: "Acme" },
  organization: { name: "Acme Org", type: "personal" },
  connection: { type: "api_key", name: "n8n", mode, scopes, expiresAt: null, dryRunOnly: false },
  numbers: [{ from: "14155550123", displayName: "Acme", label: null }],
  policy: {
    coldOutreach: "deny",
    marketingOutsideWindow: "deny",
    exposureGuard: "approval",
    yieldToHumanHours: null,
  },
  limits: {
    sendsPerHour: 1,
    sendsPerDay: 1,
    recipientsPerHour: 1,
    businessInitiatedPerDay: 1,
    newContactsPerDay: 1,
    sendsPerContactPerHour: 1,
    contactsReadPerHour: 1,
    contactsReadPerDay: 1,
  },
  remaining: null,
  paused: false,
});

type ScriptedAnswer = ApiResult<unknown> | (() => Promise<ApiResult<unknown>>);

const okAnswer = (body: unknown): ApiResult<unknown> => ({
  ok: true,
  status: 200,
  replayed: false,
  headers: new Headers(),
  body,
});

const httpFailure = (status: number, code: string | null, retryAfterSeconds: number | null = null): ApiResult<unknown> => ({
  ok: false,
  kind: "http",
  status,
  code,
  body: code === null ? {} : { error: "refused", code },
  headers: new Headers(),
  retryAfterSeconds,
  message: "HTTP error",
});

const networkFailure: ApiResult<unknown> = {
  ok: false,
  kind: "network",
  code: null,
  retryAfterSeconds: null,
  message: "network",
};

interface FakeCredential {
  binding: CredentialBinding;
  requests: ApiRequest[];
  contexts: RequestContext[];
  answers: ScriptedAnswer[];
  codec: HoldStateCodec;
  /** The state secret of the codec; serve mode shares one secret across every credential. */
  secret: Uint8Array;
}

const CREDENTIAL_ID = "credential-for-idempotency";

const fakeCredential = (answers: ScriptedAnswer[] = []): FakeCredential => {
  const requests: ApiRequest[] = [];
  const contexts: RequestContext[] = [];
  const secret = randomBytes(32);
  const codec = createHoldStateCodec({ secret, credential: { kind: "agent_key", id: "agent-key-1" } });
  const fake: FakeCredential = { requests, contexts, answers, codec, secret, binding: undefined as never };
  fake.binding = {
    credentialId: CREDENTIAL_ID,
    holdState: codec,
    createClient: (context: RequestContext): ApiClient => {
      contexts.push(context);
      return {
        baseUrl: "http://127.0.0.1:9",
        transport: "stdio",
        request: async <T>(request: ApiRequest): Promise<ApiResult<T>> => {
          requests.push(request);
          const next = fake.answers.shift();
          if (next === undefined) throw new Error(`Unexpected request ${request.method} ${request.path}`);
          return (typeof next === "function" ? await next() : next) as ApiResult<T>;
        },
      };
    },
  };
  return fake;
};

const options = (auth: ServerAuth, tools: ToolDefinition[], extra: Partial<ZapclawServerOptions> = {}): ZapclawServerOptions => ({
  version: "1.0.0",
  auth,
  transport: "stdio",
  approvalHostMode: "production",
  tools,
  ...extra,
});

// ---------------------------------------------------------------------------------------------
// Harness: a 2025 era client over an in memory pair (the stdio path of a hand wired server), and
// raw 2026-07-28 requests through createMcpHandler, which show the wire fields of the new era.
// ---------------------------------------------------------------------------------------------

const open: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (open.length > 0) await open.pop()?.();
});

const connectLegacy = async (server: McpServer, capabilities: Record<string, unknown> = {}): Promise<Client> => {
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "legacy-test-client", version: "9.9.9" }, { capabilities });
  await client.connect(clientSide as never);
  open.push(async () => {
    await client.close();
    await server.close();
  });
  return client;
};

const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "modern-test-client", version: "2.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

const modernCall = async (
  handler: ReturnType<typeof createMcpHandler>,
  method: string,
  params: Record<string, unknown> = {},
  name?: string,
): Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string } }> => {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
  };
  if (name !== undefined) headers["mcp-name"] = name;
  const res = await handler.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: ENVELOPE } }),
    }),
  );
  const text = await res.text();
  const json = text.startsWith("{") ? text : (text.split("\n").find((line) => line.startsWith("data: ")) ?? "").slice(6);
  return JSON.parse(json);
};

const errorOf = (result: Record<string, unknown>): { code: string; message: string; nextStep: string; retryable: boolean } => {
  expect(result["isError"]).toBe(true);
  expect(result["structuredContent"]).toBeUndefined();
  const text = (result["content"] as Array<{ text: string }>)[0]?.text ?? "";
  return JSON.parse(text).error;
};

const SENDS_META = { [META_REQUIRES_USER_INTERACTION]: true };

// ---------------------------------------------------------------------------------------------

describe("orderTools", () => {
  it("returns the definitions in TOOL_ORDER order whatever order they arrive in", () => {
    const tools = makeTools([]);
    const shuffled = [tools[6]!, tools[0]!, tools[10]!, tools[3]!, tools[1]!];
    expect(orderTools(shuffled).map((t) => t.name)).toEqual([
      "zapclaw_whoami",
      "whatsapp_list_numbers",
      "whatsapp_check_contact",
      "whatsapp_send_text",
      "whatsapp_get_send_status",
    ]);
  });

  it("fails fast on a definition missing from TOOL_ORDER", () => {
    const stray = { ...makeTools([])[0]!, name: "whatsapp_send_bulk" } as unknown as ToolDefinition;
    expect(() => orderTools([stray])).toThrow(/not in TOOL_ORDER/);
    expect(() => createServerFactory(options({ kind: "keyless" }, [...makeTools([]), stray]))).toThrow(/not in TOOL_ORDER/);
    expect(() => createZapclawServer(options({ kind: "keyless" }, [stray]))).toThrow(/not in TOOL_ORDER/);
  });

  it("fails fast on a name given twice, an unknown scope or a missing outputSchema", () => {
    const tools = makeTools([]);
    expect(() => orderTools([tools[0]!, tools[0]!])).toThrow(/twice/);
    const badScope = { ...tools[0]!, scope: "admin" } as unknown as ToolDefinition;
    expect(() => orderTools([badScope])).toThrow(/unknown scope/);
    const noOutput = { ...tools[0]!, outputSchema: undefined } as unknown as ToolDefinition;
    expect(() => orderTools([noOutput])).toThrow(/outputSchema/);
    const scalarOutput = { ...tools[0]!, outputSchema: z.string() } as unknown as ToolDefinition;
    expect(() => orderTools([scalarOutput])).toThrow(/outputSchema/);
  });
});

describe("keyless context (plan M12.2 startup step 2)", () => {
  it("lists all eleven in order with assistant _meta and an outputSchema on every tool", async () => {
    const client = await connectLegacy(createZapclawServer(options({ kind: "keyless" }, makeTools([]))));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([...TOOL_ORDER]);
    for (const tool of tools) {
      expect(tool.outputSchema?.type).toBe("object");
      const name = tool.name as ToolName;
      if (SEND_TOOLS.includes(name)) expect(tool._meta).toEqual(SENDS_META);
      else if (name === "whatsapp_read_conversation") expect(tool._meta).toEqual({ [META_MAX_RESULT_SIZE_CHARS]: 20_000 });
      else expect(tool._meta).toBeUndefined();
      // annotations.title repeats the title: Anthropic's directory reads the listing name there.
      expect(tool.annotations).toEqual({ ...annotationsOf(name), title: `Title of ${name}` });
      expect(tool.title).toBe(`Title of ${name}`);
    }
  });

  it("answers KEY_SETUP on every call and never runs a handler", async () => {
    const calls: Recorded[] = [];
    const client = await connectLegacy(createZapclawServer(options({ kind: "keyless" }, makeTools(calls))));
    for (const name of TOOL_ORDER) {
      const result = await client.callTool({ name, arguments: {} });
      const error = errorOf(result as Record<string, unknown>);
      expect(error.code).toBe("KEY_SETUP");
      expect(error.message).toBe("No usable ZapClaw AI agent key is set.");
    }
    expect(calls).toHaveLength(0);
  });

  it("carries the reason it was given, for example an expired key found at startup", async () => {
    const client = await connectLegacy(
      createZapclawServer(options({ kind: "keyless", reason: KEY_SETUP_REASONS.expired }, makeTools([]))),
    );
    const error = errorOf((await client.callTool({ name: "whatsapp_send_text", arguments: {} })) as Record<string, unknown>);
    expect(error).toMatchObject({ code: "KEY_SETUP", message: KEY_SETUP_REASONS.expired, retryable: false });
  });
});

describe("key context: scopes filter the list and the mode sets _meta", () => {
  it("assistant mode without conversations:read: those tools are gone, sends carry the confirmation hint", async () => {
    const fake = fakeCredential();
    const auth: ServerAuth = { kind: "key", credential: fake.binding, access: { mode: "assistant", scopes: ["account:read", "messages:send"] } };
    const client = await connectLegacy(createZapclawServer(options(auth, makeTools([]))));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(TOOL_ORDER.filter((n) => SCOPE_OF[n] !== "conversations:read"));
    for (const tool of tools) {
      if (SEND_TOOLS.includes(tool.name as ToolName)) expect(tool._meta).toEqual(SENDS_META);
      else expect(tool._meta).toBeUndefined();
    }
  });

  it("autonomous mode: no confirmation hint, the read cap stays", async () => {
    const fake = fakeCredential();
    const auth: ServerAuth = {
      kind: "key",
      credential: fake.binding,
      access: { mode: "autonomous", scopes: ["account:read", "conversations:read", "messages:send"] },
    };
    const client = await connectLegacy(createZapclawServer(options(auth, makeTools([]))));
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(11);
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const name of SEND_TOOLS) expect(byName[name]?._meta).toBeUndefined();
    expect(byName["whatsapp_read_conversation"]?._meta).toEqual({ [META_MAX_RESULT_SIZE_CHARS]: 20_000 });
  });

  it("only account:read: four read tools and send status, in order", async () => {
    const fake = fakeCredential();
    const auth: ServerAuth = { kind: "key", credential: fake.binding, access: { mode: "assistant", scopes: ["account:read"] } };
    const client = await connectLegacy(createZapclawServer(options(auth, makeTools([]))));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([
      "zapclaw_whoami",
      "whatsapp_list_numbers",
      "whatsapp_list_templates",
      "whatsapp_check_contact",
      "whatsapp_get_send_status",
    ]);
    const missing = await client.callTool({ name: "whatsapp_send_text", arguments: {} }).catch((e: unknown) => e);
    expect(String((missing as Error).message ?? missing)).toMatch(/not found/);
  });

  it("hands the handler a per call context: client, mode, scopes, credential id, signal and approval", async () => {
    const calls: Recorded[] = [];
    const fake = fakeCredential();
    const auth: ServerAuth = { kind: "key", credential: fake.binding, access: { mode: "assistant", scopes: ["account:read", "messages:send"] } };
    const client = await connectLegacy(createZapclawServer(options(auth, makeTools(calls))), { elicitation: { url: {} } });
    const result = await client.callTool({ name: "whatsapp_send_text", arguments: { note: "hi" } });
    expect(result.structuredContent).toEqual({ tool: "whatsapp_send_text", mode: "assistant" });
    expect(calls).toHaveLength(1);
    const { ctx, args } = calls[0]!;
    expect(args).toEqual({ note: "hi" });
    expect(ctx.mode).toBe("assistant");
    expect(ctx.scopes).toEqual(["account:read", "messages:send"]);
    expect(ctx.credentialId).toBe(CREDENTIAL_ID);
    expect(ctx.signal).toBeInstanceOf(AbortSignal);
    expect(typeof ctx.client.request).toBe("function");
    expect(ctx.sdk.mcpReq.method).toBe("tools/call");
    expect(ctx.approval.codec).toBe(fake.codec);
    expect(ctx.approval.hostMode).toBe("production");
    expect(ctx.approval.request).toEqual({ era: "legacy", transport: "stdio", clientCapabilities: { elicitation: { url: {} } } });
    expect(fake.contexts).toEqual([{ clientName: "legacy-test-client", clientVersion: "9.9.9", protocolVersion: expect.any(String) }]);
  });

  it("builds a fresh API client for every call", async () => {
    const fake = fakeCredential();
    const auth: ServerAuth = { kind: "key", credential: fake.binding, access: { mode: "assistant", scopes: ["account:read"] } };
    const client = await connectLegacy(createZapclawServer(options(auth, makeTools([]))));
    await client.callTool({ name: "zapclaw_whoami", arguments: {} });
    await client.callTool({ name: "whatsapp_list_numbers", arguments: {} });
    expect(fake.contexts).toHaveLength(2);
  });
});

describe("deferred context: the startup probe failed, so every call validates the key", () => {
  it("lists all eleven with assistant _meta", async () => {
    const fake = fakeCredential();
    const client = await connectLegacy(createZapclawServer(options({ kind: "deferred", credential: fake.binding }, makeTools([]))));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([...TOOL_ORDER]);
    for (const name of SEND_TOOLS) expect(tools.find((t) => t.name === name)?._meta).toEqual(SENDS_META);
    expect(fake.requests).toHaveLength(0);
  });

  it("probes GET /api/v1/key with the 5 second limit, then runs the tool with the probe's mode", async () => {
    const calls: Recorded[] = [];
    const fake = fakeCredential([okAnswer(KEY_INFO("autonomous", ["account:read", "messages:send"]))]);
    const client = await connectLegacy(createZapclawServer(options({ kind: "deferred", credential: fake.binding }, makeTools(calls))));
    const result = await client.callTool({ name: "whatsapp_send_text", arguments: {} });
    expect(result.structuredContent).toEqual({ tool: "whatsapp_send_text", mode: "autonomous" });
    expect(fake.requests).toEqual([{ method: "GET", path: "/api/v1/key", timeoutMs: CALL_PROBE_TIMEOUT_MS }]);
    expect(calls[0]?.ctx.scopes).toEqual(["account:read", "messages:send"]);
  });

  it("answers SCOPE_MISSING for a tool outside the key's scopes and never runs it", async () => {
    const calls: Recorded[] = [];
    const fake = fakeCredential([okAnswer(KEY_INFO("assistant", ["account:read"]))]);
    const client = await connectLegacy(createZapclawServer(options({ kind: "deferred", credential: fake.binding }, makeTools(calls))));
    const error = errorOf((await client.callTool({ name: "whatsapp_send_template", arguments: {} })) as Record<string, unknown>);
    expect(error.code).toBe("SCOPE_MISSING");
    expect(error.nextStep).toContain("messages:send");
    expect(error.nextStep).toContain("add it to the key");
    expect(calls).toHaveLength(0);
  });

  it("words SCOPE_MISSING for the kind of credential the API client carries", async () => {
    const fake = fakeCredential([okAnswer(KEY_INFO("assistant", ["account:read"]))]);
    const binding: CredentialBinding = {
      ...fake.binding,
      createClient: (context: RequestContext): ApiClient => ({ ...fake.binding.createClient(context), credential: "internalToken" }),
    };
    const client = await connectLegacy(createZapclawServer(options({ kind: "deferred", credential: binding }, makeTools([]))));
    const error = errorOf((await client.callTool({ name: "whatsapp_send_template", arguments: {} })) as Record<string, unknown>);
    expect(error.code).toBe("SCOPE_MISSING");
    expect(error.nextStep).toContain("messages:send");
    expect(error.nextStep).toContain("https://app.zapclaw.app/settings/connected-apps");
    expect(error.nextStep).not.toContain("add it to the key");
  });

  it("answers KEY_SETUP with the reason for an expired key and for a revoked key", async () => {
    const calls: Recorded[] = [];
    const fake = fakeCredential([httpFailure(401, "KEY_EXPIRED"), httpFailure(401, null)]);
    const client = await connectLegacy(createZapclawServer(options({ kind: "deferred", credential: fake.binding }, makeTools(calls))));
    const expired = errorOf((await client.callTool({ name: "zapclaw_whoami", arguments: {} })) as Record<string, unknown>);
    expect(expired).toMatchObject({ code: "KEY_SETUP", message: KEY_SETUP_REASONS.expired });
    const revoked = errorOf((await client.callTool({ name: "whatsapp_send_text", arguments: {} })) as Record<string, unknown>);
    expect(revoked).toMatchObject({ code: "KEY_SETUP", message: KEY_SETUP_REASONS.revoked });
    expect(calls).toHaveLength(0);
  });

  it("answers KEY_SETUP for a standard key and SCOPE_MISSING for a key without account:read", async () => {
    const fake = fakeCredential([httpFailure(403, "AGENT_CREDENTIAL_REQUIRED"), httpFailure(403, "KEY_SCOPE")]);
    const client = await connectLegacy(createZapclawServer(options({ kind: "deferred", credential: fake.binding }, makeTools([]))));
    const standard = errorOf((await client.callTool({ name: "zapclaw_whoami", arguments: {} })) as Record<string, unknown>);
    expect(standard).toMatchObject({ code: "KEY_SETUP", message: KEY_SETUP_REASONS.notAgentKey });
    const noAccount = errorOf((await client.callTool({ name: "whatsapp_send_text", arguments: {} })) as Record<string, unknown>);
    expect(noAccount.code).toBe("SCOPE_MISSING");
    expect(noAccount.nextStep).toContain("account:read");
  });

  it("still offline: answers the probe's own tool error and never runs a handler on an unknown mode", async () => {
    const calls: Recorded[] = [];
    const fake = fakeCredential([networkFailure, httpFailure(429, null, 7)]);
    const client = await connectLegacy(createZapclawServer(options({ kind: "deferred", credential: fake.binding }, makeTools(calls))));
    const offline = errorOf((await client.callTool({ name: "whatsapp_send_text", arguments: {} })) as Record<string, unknown>);
    expect(offline).toMatchObject({ code: "UNREACHABLE", retryable: true });
    const limited = errorOf((await client.callTool({ name: "whatsapp_send_text", arguments: {} })) as Record<string, unknown>);
    expect(limited).toMatchObject({ code: "RATE_LIMITED", retryable: true });
    expect(calls).toHaveLength(0);
  });

  it("reuses a successful probe for 60 seconds, never a failure", async () => {
    let clock = 1_000_000;
    const fake = fakeCredential([
      networkFailure,
      okAnswer(KEY_INFO("assistant", ["account:read"])),
      okAnswer(KEY_INFO("assistant", ["account:read"])),
    ]);
    const client = await connectLegacy(
      createZapclawServer(options({ kind: "deferred", credential: fake.binding }, makeTools([]), { now: () => clock })),
    );
    expect(errorOf((await client.callTool({ name: "zapclaw_whoami", arguments: {} })) as Record<string, unknown>).code).toBe(
      "UNREACHABLE",
    );
    await client.callTool({ name: "zapclaw_whoami", arguments: {} });
    await client.callTool({ name: "whatsapp_list_numbers", arguments: {} });
    expect(fake.requests).toHaveLength(2);
    clock += KEY_INFO_TTL_MS + 1;
    await client.callTool({ name: "zapclaw_whoami", arguments: {} });
    expect(fake.requests).toHaveLength(3);
  });

  it("concurrent calls share one probe in flight", async () => {
    let release: (value: ApiResult<unknown>) => void = () => undefined;
    const gate = new Promise<ApiResult<unknown>>((resolve) => {
      release = resolve;
    });
    const fake = fakeCredential([() => gate]);
    const client = await connectLegacy(createZapclawServer(options({ kind: "deferred", credential: fake.binding }, makeTools([]))));
    const both = Promise.all([
      client.callTool({ name: "zapclaw_whoami", arguments: {} }),
      client.callTool({ name: "whatsapp_list_numbers", arguments: {} }),
    ]);
    await vi.waitFor(() => expect(fake.requests).toHaveLength(1));
    release(okAnswer(KEY_INFO("assistant", ["account:read"])));
    const results = await both;
    expect(results.map((r) => r.structuredContent)).toEqual([
      { tool: "zapclaw_whoami", mode: "assistant" },
      { tool: "whatsapp_list_numbers", mode: "assistant" },
    ]);
    expect(fake.requests).toHaveLength(1);
  });
});

describe("serverAuthFromProbe (plan M12.2 startup step 3)", () => {
  const binding = fakeCredential().binding;

  it("success becomes a key context with the probe's mode and known scopes", () => {
    const auth = serverAuthFromProbe({ ok: true, info: KEY_INFO("autonomous", ["messages:send", "account:read", "admin:all"]) }, binding);
    expect(auth).toEqual({ kind: "key", credential: binding, access: { mode: "autonomous", scopes: ["account:read", "messages:send"] } });
    expect(accessFromKeyInfo(KEY_INFO("assistant", []))).toEqual({ mode: "assistant", scopes: [] });
  });

  it("an expired, revoked or standard key becomes keyless with the reason", () => {
    const failure = (kind: "credential_invalid" | "not_agent_key", code: string | null) => ({
      ok: false as const,
      failure: { kind, code, status: kind === "credential_invalid" ? 401 : 403, transient: false, retryAfterSeconds: null },
    });
    expect(serverAuthFromProbe(failure("credential_invalid", "KEY_EXPIRED"), binding)).toEqual({ kind: "keyless", reason: KEY_SETUP_REASONS.expired });
    expect(serverAuthFromProbe(failure("credential_invalid", null), binding)).toEqual({ kind: "keyless", reason: KEY_SETUP_REASONS.revoked });
    expect(serverAuthFromProbe(failure("not_agent_key", "AGENT_CREDENTIAL_REQUIRED"), binding)).toEqual({
      kind: "keyless",
      reason: KEY_SETUP_REASONS.notAgentKey,
    });
  });

  it("offline, a timeout, a 5xx, a 429 or a key without account:read becomes deferred", () => {
    for (const kind of ["unreachable", "rate_limited", "scope_missing", "restricted", "invalid_response", "unexpected"] as const) {
      const auth = serverAuthFromProbe({ ok: false, failure: { kind, code: null, transient: true, retryAfterSeconds: null } }, binding);
      expect(auth).toEqual({ kind: "deferred", credential: binding });
    }
  });
});

describe("server name and title", () => {
  it("shows the company's name alone as the title, while the technical name keeps WhatsApp", () => {
    expect(SERVER_TITLE).toBe("ZapClaw");
    expect(SERVER_NAME).toBe("zapclaw-whatsapp-mcp");
  });
});

describe("instructions, resource and prompts (MCPP-07)", () => {
  it("register on every context", async () => {
    for (const auth of [{ kind: "keyless" } as ServerAuth, { kind: "deferred", credential: fakeCredential().binding } as ServerAuth]) {
      const client = await connectLegacy(createZapclawServer(options(auth, makeTools([]))));
      expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);
      expect(client.getServerVersion()).toMatchObject({
        name: SERVER_NAME,
        title: SERVER_TITLE,
        version: "1.0.0",
        icons: SERVER_ICONS,
        websiteUrl: SERVER_WEBSITE_URL,
      });
      const { resources } = await client.listResources();
      expect(resources.map((r) => r.uri)).toEqual([MESSAGING_RULES_URI]);
      const { prompts } = await client.listPrompts();
      expect(prompts.map((p) => p.name).sort()).toEqual([FOLLOW_UP_WITH_TEMPLATE_NAME, REPLY_TO_CONTACT_NAME].sort());
    }
  });
});

describe("2026-07-28 era over HTTP (createMcpHandler, legacy stateless)", () => {
  const handlerFor = (auth: ServerAuth, tools: ToolDefinition[], transport: "stdio" | "http" = "http") =>
    createMcpHandler(createServerFactory(options(auth, tools, { transport })), { legacy: "stateless" });

  it("list results carry ttlMs of 5 minutes and a private cacheScope for a credential", async () => {
    const fake = fakeCredential();
    const handler = handlerFor({ kind: "key", credential: fake.binding, access: { mode: "assistant", scopes: ["account:read"] } }, makeTools([]));
    for (const method of ["tools/list", "prompts/list", "resources/list"]) {
      const answer = await modernCall(handler, method);
      expect(answer.error).toBeUndefined();
      expect(answer.result).toMatchObject({ ttlMs: LIST_TTL_MS, cacheScope: "private" });
    }
    const tools = (await modernCall(handler, "tools/list")).result?.["tools"] as Array<{ name: string; outputSchema?: { type: string } }>;
    expect(tools.map((t) => t.name)).toEqual(["zapclaw_whoami", "whatsapp_list_numbers", "whatsapp_list_templates", "whatsapp_check_contact", "whatsapp_get_send_status"]);
    for (const tool of tools) expect(tool.outputSchema?.type).toBe("object");
    expect(LIST_TTL_MS).toBe(300_000);
  });

  it("a keyless context, the same list for everyone, gets a public cacheScope", async () => {
    const handler = handlerFor({ kind: "keyless" }, makeTools([]));
    const answer = await modernCall(handler, "tools/list");
    expect(answer.result).toMatchObject({ ttlMs: LIST_TTL_MS, cacheScope: "public" });
    expect((answer.result?.["tools"] as unknown[]).length).toBe(11);
  });

  it("the deferred context lists privately too: the list may change once the key answers", async () => {
    const handler = handlerFor({ kind: "deferred", credential: fakeCredential().binding }, makeTools([]));
    expect((await modernCall(handler, "tools/list")).result).toMatchObject({ ttlMs: LIST_TTL_MS, cacheScope: "private" });
  });

  it("the envelope gives the era, the client identity for the headers and the approval facts", async () => {
    const calls: Recorded[] = [];
    const fake = fakeCredential();
    const handler = handlerFor({ kind: "key", credential: fake.binding, access: { mode: "autonomous", scopes: ["messages:send"] } }, makeTools(calls));
    const answer = await modernCall(handler, "tools/call", { name: "whatsapp_mark_read", arguments: {} }, "whatsapp_mark_read");
    expect(answer.error).toBeUndefined();
    expect(answer.result?.["structuredContent"]).toEqual({ tool: "whatsapp_mark_read", mode: "autonomous" });
    expect(fake.contexts).toEqual([{ clientName: "modern-test-client", clientVersion: "2.0.0", protocolVersion: "2026-07-28" }]);
    expect(calls[0]?.ctx.approval.request).toEqual({ era: "modern", transport: "http", clientCapabilities: {} });
  });

  it("requestState verify is wired: a tampered state answers -32602 before the handler runs", async () => {
    const calls: Recorded[] = [];
    const fake = fakeCredential();
    const handler = handlerFor({ kind: "key", credential: fake.binding, access: { mode: "assistant", scopes: ["messages:send"] } }, makeTools(calls));
    const state = await fake.codec.mint("0f0e0d0c-0b0a-4908-8706-050403020100");
    const tampered = state.slice(0, 8) + (state[8] === "A" ? "B" : "A") + state.slice(9);
    const refused = await modernCall(handler, "tools/call", { name: "whatsapp_send_text", arguments: {}, requestState: tampered }, "whatsapp_send_text");
    expect(refused.error?.code).toBe(-32602);
    expect(refused.error?.message).toBe("Invalid or expired requestState");
    expect(calls).toHaveLength(0);

    const accepted = await modernCall(handler, "tools/call", { name: "whatsapp_send_text", arguments: {}, requestState: state }, "whatsapp_send_text");
    expect(accepted.error).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.ctx.sdk.mcpReq.requestState()).toMatchObject({ holdId: "0f0e0d0c-0b0a-4908-8706-050403020100", credentialHash: fake.codec.credentialHash });
  });

  it("a state minted for another credential under the same secret is refused", async () => {
    // Serve mode shares MCP_STATE_SECRET across every instance, so the MAC alone accepts a state
    // minted for another credential: only the credentialHash check refuses it.
    const calls: Recorded[] = [];
    const fake = fakeCredential();
    const handler = handlerFor({ kind: "key", credential: fake.binding, access: { mode: "assistant", scopes: ["messages:send"] } }, makeTools(calls));
    const foreignCodec = createHoldStateCodec({ secret: fake.secret, credential: { kind: "agent_key", id: "agent-key-2" } });
    expect(foreignCodec.credentialHash).not.toBe(fake.codec.credentialHash);
    const foreign = await foreignCodec.mint("0f0e0d0c-0b0a-4908-8706-050403020100");
    const refused = await modernCall(handler, "tools/call", { name: "whatsapp_send_text", arguments: {}, requestState: foreign }, "whatsapp_send_text");
    expect(refused.error?.code).toBe(-32602);
    expect(refused.error?.message).toBe("Invalid or expired requestState");
    expect(calls).toHaveLength(0);
  });

  it("a state minted under another secret is refused", async () => {
    const calls: Recorded[] = [];
    const fake = fakeCredential();
    const handler = handlerFor({ kind: "key", credential: fake.binding, access: { mode: "assistant", scopes: ["messages:send"] } }, makeTools(calls));
    const foreign = await createHoldStateCodec({ secret: randomBytes(32), credential: { kind: "agent_key", id: "agent-key-1" } }).mint(
      "0f0e0d0c-0b0a-4908-8706-050403020100",
    );
    const refused = await modernCall(handler, "tools/call", { name: "whatsapp_send_text", arguments: {}, requestState: foreign }, "whatsapp_send_text");
    expect(refused.error?.code).toBe(-32602);
    expect(calls).toHaveLength(0);
  });

  it("a keyless context refuses every requestState", async () => {
    const handler = handlerFor({ kind: "keyless" }, makeTools([]));
    const state = await fakeCredential().codec.mint("0f0e0d0c-0b0a-4908-8706-050403020100");
    const refused = await modernCall(handler, "tools/call", { name: "zapclaw_whoami", arguments: {}, requestState: state }, "zapclaw_whoami");
    expect(refused.error?.code).toBe(-32602);
  });

  it("keyless over the new era: every call answers KEY_SETUP too", async () => {
    const handler = handlerFor({ kind: "keyless" }, makeTools([]));
    const answer = await modernCall(handler, "tools/call", { name: "whatsapp_send_media", arguments: {} }, "whatsapp_send_media");
    expect(errorOf(answer.result ?? {}).code).toBe("KEY_SETUP");
  });
});

describe("factory inputs", () => {
  it("refuses a credential without its codec, client builder or id", () => {
    const fake = fakeCredential();
    const access = { mode: "assistant" as const, scopes: ["account:read" as Scope] };
    const broken = [
      { ...fake.binding, holdState: undefined },
      { ...fake.binding, createClient: undefined },
      { ...fake.binding, credentialId: "" },
    ];
    for (const credential of broken) {
      expect(() => createServerFactory(options({ kind: "key", credential: credential as never, access }, makeTools([])))).toThrow(TypeError);
    }
    expect(() => createServerFactory(options({ kind: "nope" } as never, makeTools([])))).toThrow(TypeError);
    expect(() => createServerFactory({ ...options({ kind: "keyless" }, makeTools([])), transport: "ws" as never })).toThrow(TypeError);
  });

  it("defaults to TOOLS from toolOrder.ts", async () => {
    const { TOOLS } = await import("../../src/toolOrder.js");
    const client = await connectLegacy(createZapclawServer({ version: "1.0.0", auth: { kind: "keyless" }, transport: "stdio", approvalHostMode: "production" }));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(orderTools(TOOLS).map((t) => t.name));
    // The lane filled TOOLS with the eleven real definitions: all of them list, in order, each
    // with an object outputSchema.
    expect(tools.map((t) => t.name)).toEqual([...TOOL_ORDER]);
    for (const tool of tools) expect(tool.outputSchema?.type).toBe("object");
  });
});

describe("hygiene", () => {
  it("the owned files carry no em or en dash", () => {
    for (const relative of ["../../src/server.ts", "./server.test.ts"]) {
      const text = readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
      expect(text).not.toMatch(new RegExp(`[${String.fromCodePoint(0x2013)}${String.fromCodePoint(0x2014)}]`));
    }
  });
});

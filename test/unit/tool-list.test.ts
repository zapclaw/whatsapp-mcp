import { afterEach, describe, expect, it } from "vitest";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import type { ApiClient, ApiRequest, ApiResult, RequestContext } from "../../src/api/client.js";
import type { Scope } from "../../src/api/operations.js";
import { createHoldStateCodec } from "../../src/safety/state.js";
import { createZapclawServer, type CredentialBinding, type ServerAuth } from "../../src/server.js";
import { TOOLS, TOOL_ORDER, type ToolName } from "../../src/toolOrder.js";
import { META_MAX_RESULT_SIZE_CHARS, META_REQUIRES_USER_INTERACTION } from "../../src/tools/shared.js";

// The real catalog of eleven tools, served through the real server over an in memory pair
// (plan M15.1 "Tool list": fixed order snapshot; scopes filter the list; the mode sets _meta).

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

const binding = (): CredentialBinding => ({
  credentialId: "tool-list-test-credential",
  holdState: createHoldStateCodec({
    secret: new Uint8Array(32).fill(7),
    credential: { kind: "agent_key", id: "tool-list-key" },
  }),
  createClient: (_context: RequestContext): ApiClient => ({
    baseUrl: "http://127.0.0.1:9",
    transport: "stdio",
    request: async <T>(_request: ApiRequest): Promise<ApiResult<T>> => {
      throw new Error("The tool list never calls the API.");
    },
  }),
});

const keyAuth = (mode: "assistant" | "autonomous", scopes: Scope[]): ServerAuth => ({
  kind: "key",
  credential: binding(),
  access: { mode, scopes },
});

const open: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (open.length > 0) await open.pop()?.();
});

const list = async (auth: ServerAuth) => {
  const server: McpServer = createZapclawServer({
    version: "1.0.0",
    auth,
    transport: "stdio",
    approvalHostMode: "production",
  });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "tool-list-test-client", version: "1.0.0" }, { capabilities: {} });
  await client.connect(clientSide as never);
  open.push(async () => {
    await client.close();
    await server.close();
  });
  return (await client.listTools()).tools;
};

const ALL_SCOPES: Scope[] = ["account:read", "conversations:read", "messages:send"];

describe("the registered catalog", () => {
  it("holds eleven tools in the fixed TOOL_ORDER order, each with the scope of plan M4.2", () => {
    expect(TOOL_ORDER).toHaveLength(11);
    expect(TOOLS.map((t) => t.name)).toEqual([...TOOL_ORDER]);
    for (const tool of TOOLS) expect(tool.scope, tool.name).toBe(SCOPE_OF[tool.name]);
  });

  it("serves a stable snapshot of the whole list in the fixed order", async () => {
    const tools = await list(keyAuth("assistant", ALL_SCOPES));
    expect(tools.map((t) => t.name)).toEqual([...TOOL_ORDER]);
    expect(tools).toMatchSnapshot();
  });

  it("serves the same tools, in the same order, without a key", async () => {
    const tools = await list({ kind: "keyless" });
    expect(tools.map((t) => t.name)).toEqual([...TOOL_ORDER]);
  });
});

/** Every `pattern` string of a JSON Schema, at any depth. */
const patternsOf = (node: unknown, found: string[] = []): string[] => {
  if (Array.isArray(node)) {
    for (const item of node) patternsOf(item, found);
  } else if (node !== null && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      if (key === "pattern" && typeof value === "string") found.push(value);
      else patternsOf(value, found);
    }
  }
  return found;
};

describe("the published schemas", () => {
  it("keep every pattern to the regex syntax that the clients' engines share", async () => {
    // A client compiles a pattern with its own regex engine, not with JavaScript's. Python's re
    // refuses a Unicode property escape such as \p{Cc} ("bad escape \p"), Go's RE2 refuses \u
    // escapes and has no lookbehind, and (?<name>) is JavaScript's spelling of a named group.
    const tools = await list(keyAuth("assistant", ALL_SCOPES));
    const patterns = tools.flatMap((tool) => [...patternsOf(tool.inputSchema), ...patternsOf(tool.outputSchema)]);
    expect(patterns.length).toBeGreaterThan(0);
    for (const pattern of patterns) {
      expect(pattern, pattern).not.toMatch(/\\[pPu]|\(\?</);
      expect(() => new RegExp(pattern), pattern).not.toThrow();
      expect(() => new RegExp(pattern, "u"), pattern).not.toThrow();
    }
  });
});

describe("scope filtering", () => {
  const cases: Array<[string, Scope[]]> = [
    ["no scope", []],
    ["account:read", ["account:read"]],
    ["conversations:read", ["conversations:read"]],
    ["messages:send", ["messages:send"]],
    ["account:read and conversations:read", ["account:read", "conversations:read"]],
    ["account:read and messages:send", ["account:read", "messages:send"]],
    ["all three", ALL_SCOPES],
  ];
  for (const [label, scopes] of cases) {
    it(`lists exactly the tools of ${label}, in order`, async () => {
      const tools = await list(keyAuth("assistant", scopes));
      expect(tools.map((t) => t.name)).toEqual(TOOL_ORDER.filter((n) => scopes.includes(SCOPE_OF[n])));
    });
  }
});

describe("_meta by mode", () => {
  it("assistant mode: only the three send tools carry the confirmation hint; the read cap stays on read_conversation", async () => {
    const tools = await list(keyAuth("assistant", ALL_SCOPES));
    for (const tool of tools) {
      const name = tool.name as ToolName;
      if (SEND_TOOLS.includes(name)) expect(tool._meta, name).toEqual({ [META_REQUIRES_USER_INTERACTION]: true });
      else if (name === "whatsapp_read_conversation") expect(tool._meta, name).toEqual({ [META_MAX_RESULT_SIZE_CHARS]: 20_000 });
      else expect(tool._meta, name).toBeUndefined();
    }
  });

  it("autonomous mode: no confirmation hint anywhere, the read cap stays", async () => {
    const tools = await list(keyAuth("autonomous", ALL_SCOPES));
    for (const tool of tools) {
      const name = tool.name as ToolName;
      expect(tool._meta?.[META_REQUIRES_USER_INTERACTION], name).toBeUndefined();
      if (name === "whatsapp_read_conversation") expect(tool._meta).toEqual({ [META_MAX_RESULT_SIZE_CHARS]: 20_000 });
      else expect(tool._meta, name).toBeUndefined();
    }
  });
});

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient, ApiFailure, ApiRequest, ApiResult } from "../../src/api/client.js";
import { OPERATIONS } from "../../src/api/operations.js";
import { getSendStatusTool } from "../../src/tools/get-send-status.js";
import { listNumbersTool } from "../../src/tools/list-numbers.js";
import { listTemplatesTool } from "../../src/tools/list-templates.js";
import type { ToolContext, ToolDefinition } from "../../src/tools/shared.js";
import { whoamiTool } from "../../src/tools/whoami.js";
import { z } from "zod";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string): { path: string; status: number; body: unknown } =>
  JSON.parse(readFileSync(join(here, "..", "fixtures", "rest", name), "utf8"));

const success = (body: unknown): ApiResult<unknown> => ({
  ok: true,
  status: 200,
  replayed: false,
  headers: new Headers(),
  body,
});

const failure = (status: number, body: unknown): ApiFailure => ({
  ok: false,
  kind: "http",
  status,
  code: (body as { code?: string }).code ?? null,
  body,
  retryAfterSeconds: null,
  message: "HTTP error",
});

const harness = (answer: ApiResult<unknown>) => {
  const request = vi.fn(async (_req: ApiRequest) => answer);
  const client = { baseUrl: "https://api.example.test", transport: "stdio", request } as unknown as ApiClient;
  const ctx: ToolContext = {
    client,
    mode: "assistant",
    scopes: ["account:read"],
    credentialId: "test-credential",
  };
  return { request, ctx };
};

const call = async (tool: ToolDefinition, args: unknown, answer: ApiResult<unknown>) => {
  const { request, ctx } = harness(answer);
  const parsed = tool.inputSchema.parse(args);
  const result = await tool.handler(parsed, ctx);
  return { request, result };
};

const validates = (tool: ToolDefinition, result: unknown) => {
  const r = result as { isError?: boolean; structuredContent?: unknown; content: { text: string }[] };
  expect(r.isError).toBeUndefined();
  expect(() => tool.outputSchema.parse(r.structuredContent)).not.toThrow();
  expect(JSON.parse(r.content[0]!.text)).toEqual(r.structuredContent);
};

describe("account read tools", () => {
  const cases: Array<{
    tool: ToolDefinition;
    operationId: string;
    file: string;
    args: unknown;
    query?: Record<string, unknown>;
    path?: string;
  }> = [
    { tool: whoamiTool, operationId: "getAgentKey", file: "get-key-200.json", args: {} },
    { tool: listNumbersTool, operationId: "listNumbers", file: "list-numbers-200.json", args: {} },
    {
      tool: listTemplatesTool,
      operationId: "listTemplates",
      file: "list-templates-200.json",
      args: { from: "15550100001", language: "en_US", category: "UTILITY" },
      query: { from: "15550100001", name: undefined, language: "en_US", category: "UTILITY" },
    },
    {
      tool: getSendStatusTool,
      operationId: "getSendStatus",
      file: "get-send-status-hold-200.json",
      args: { id: "hold_5e3a1c9b-7d2f-4a6e-8b0c-1d3e5f7a9b2c" },
      path: "/api/v1/send/status/hold_5e3a1c9b-7d2f-4a6e-8b0c-1d3e5f7a9b2c",
    },
  ];

  for (const c of cases) {
    it(`${c.tool.name} calls its M4.2 route and its result validates`, async () => {
      const op = OPERATIONS.find((o) => o.id === c.operationId)!;
      expect(op.tools).toContain(c.tool.name);
      expect(c.tool.scope).toBe(op.scope);
      const fx = fixture(c.file);
      const { request, result } = await call(c.tool, c.args, success(fx.body));
      expect(request).toHaveBeenCalledTimes(1);
      const sent = request.mock.calls[0]![0];
      expect(sent.method).toBe("GET");
      expect(sent.path).toBe(c.path ?? op.path);
      expect(sent.tool).toBe(c.tool.name);
      if (c.query) expect(sent.query).toEqual(c.query);
      validates(c.tool, result);
    });
  }

  it("a message status fixture validates too", async () => {
    const fx = fixture("get-send-status-message-200.json");
    const { result } = await call(getSendStatusTool, { id: "msg_7d1f3c2a-4b5e-4c6d-8e9f-0a1b2c3d4e5f" }, success(fx.body));
    validates(getSendStatusTool, result);
  });

  it("drops REST fields the tool does not publish", async () => {
    const { result } = await call(listTemplatesTool, {}, success(fixture("list-templates-200.json").body));
    const t = (result as { structuredContent: { templates: Record<string, unknown>[] } }).structuredContent.templates[0]!;
    expect(t).not.toHaveProperty("bodyText");
    expect(t).not.toHaveProperty("id");
    expect(t["name"]).toBe("order_ready");
  });

  it("keeps a restricted number's reason", async () => {
    const { result } = await call(listNumbersTool, {}, success(fixture("list-numbers-200.json").body));
    const numbers = (result as { structuredContent: { numbers: { canSend: boolean; cannotSendReason: string | null }[] } })
      .structuredContent.numbers;
    expect(numbers[1]).toMatchObject({ canSend: false, cannotSendReason: "NUMBER_RESTRICTED" });
  });
});

describe("descriptions and annotations (plan M5.1, M5.3)", () => {
  it("quotes the M5.3 text", () => {
    expect(whoamiTool.description).toBe(
      "Shows what this ZapClaw connection can do: the client (business) it belongs to, the WhatsApp numbers it may use, its permissions, which sends need a person's approval, and how many sends remain this hour and today. Takes no input and changes nothing.",
    );
    expect(listNumbersTool.description.startsWith("Lists the WhatsApp numbers this connection may send from")).toBe(true);
    expect(listNumbersTool.description.endsWith("canSend is false, with a reason, when the number cannot send right now. Changes nothing.")).toBe(true);
    expect(listTemplatesTool.description.startsWith("Lists the message templates Meta approved for one of your numbers.")).toBe(true);
    expect(listTemplatesTool.description.endsWith("the longest value each variable accepts. Changes nothing.")).toBe(true);
    expect(getSendStatusTool.description).toBe(
      "Returns the current state of a message or held send returned by a ZapClaw send tool: held for approval, rejected, expired, sent, delivered, read or failed, with the reason when it failed. Changes nothing.",
    );
  });

  it("matches the M5.1 titles, scopes and annotations", () => {
    const rows: Array<[ToolDefinition, string, string]> = [
      [whoamiTool, "zapclaw_whoami", "Show ZapClaw connection"],
      [listNumbersTool, "whatsapp_list_numbers", "List WhatsApp numbers"],
      [listTemplatesTool, "whatsapp_list_templates", "List approved templates"],
      [getSendStatusTool, "whatsapp_get_send_status", "Check a send"],
    ];
    for (const [tool, name, title] of rows) {
      expect(tool.name).toBe(name);
      expect(tool.title).toBe(title);
      expect(tool.scope).toBe("account:read");
      expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
      expect(tool.meta).toBeUndefined();
      expect(tool.assistantMeta).toBeUndefined();
    }
  });
});

describe("input schemas", () => {
  it("refuse unknown fields", () => {
    expect(() => whoamiTool.inputSchema.parse({ extra: 1 })).toThrow();
    expect(() => listNumbersTool.inputSchema.parse({ extra: 1 })).toThrow();
    expect(() => listTemplatesTool.inputSchema.parse({ tenant: "x" })).toThrow();
  });

  it("validate the template filters", () => {
    expect(() => listTemplatesTool.inputSchema.parse({ language: "english" })).toThrow();
    expect(() => listTemplatesTool.inputSchema.parse({ category: "SPAM" })).toThrow();
    expect(() => listTemplatesTool.inputSchema.parse({ name: "x".repeat(513) })).toThrow();
    expect(() => listTemplatesTool.inputSchema.parse({ language: "es_MX", category: "MARKETING" })).not.toThrow();
  });

  it("restricts the status id to msg_ or hold_ followed by 36 id characters", () => {
    const good = "msg_7d1f3c2a-4b5e-4c6d-8e9f-0a1b2c3d4e5f";
    expect(() => getSendStatusTool.inputSchema.parse({ id: good })).not.toThrow();
    for (const id of ["wamid.ABC", "msg_../../key", `${good}/x`, "hold_short", "MSG_" + good.slice(4)]) {
      expect(() => getSendStatusTool.inputSchema.parse({ id }), id).toThrow();
    }
  });

  it("publish as strict JSON Schema objects", () => {
    for (const tool of [whoamiTool, listNumbersTool, listTemplatesTool, getSendStatusTool]) {
      expect(z.toJSONSchema(tool.inputSchema, { io: "input" }).additionalProperties).toBe(false);
    }
  });
});

describe("failures", () => {
  it("turns a REST error into an isError result without structuredContent", async () => {
    const fx = fixture("error-not-found-404.json");
    const { result } = await call(
      getSendStatusTool,
      { id: "hold_00000000-0000-4000-8000-000000000000" },
      failure(404, fx.body),
    );
    const r = result as { isError?: boolean; structuredContent?: unknown; content: { text: string }[] };
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toBeUndefined();
    expect(JSON.parse(r.content[0]!.text).error.code).toBe("NOT_FOUND");
  });

  it("maps a scope refusal and a network failure on the other tools", async () => {
    const scope = fixture("error-key-scope-403.json");
    const a = await call(whoamiTool, {}, failure(403, scope.body));
    expect((a.result as { isError?: boolean }).isError).toBe(true);
    const net: ApiFailure = {
      ok: false,
      kind: "network",
      code: null,
      retryAfterSeconds: null,
      message: "No answer.",
    };
    const b = await call(listNumbersTool, {}, net);
    const text = JSON.parse((b.result as { content: { text: string }[] }).content[0]!.text);
    expect(text.error.code).toBe("UNREACHABLE");
    const c = await call(listTemplatesTool, {}, net);
    expect((c.result as { isError?: boolean }).isError).toBe(true);
  });

  it("answers UNREACHABLE when a 2xx body does not match the contract", async () => {
    const { result } = await call(whoamiTool, {}, success({ nope: true }));
    const r = result as { isError?: boolean; content: { text: string }[] };
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.content[0]!.text).error.code).toBe("UNREACHABLE");
  });
});

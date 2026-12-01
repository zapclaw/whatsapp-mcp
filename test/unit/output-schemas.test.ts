import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ApiClient, ApiRequest, ApiResult } from "../../src/api/client.js";
import { TOOLS, TOOL_ORDER, type ToolName } from "../../src/toolOrder.js";
import type { ToolContext, ToolDefinition } from "../../src/tools/shared.js";

// Plan M15.1 "Schemas": every tool result, driven by the recorded REST fixtures, validates
// against the tool's own outputSchema, both as structuredContent and as the text block.

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string): { status: number; headers?: Record<string, string>; body: any } =>
  JSON.parse(readFileSync(join(here, "..", "fixtures", "rest", name), "utf8"));

const FROM = "15550100001";
const CONTACT = "15550100042";
const LINK = "https://files.example.test/invoice-4410.pdf";
const WAMID = "wamid.HBgLFIXTURE0000000001";
const HOLD = "hold_5e3a1c9b-7d2f-4a6e-8b0c-1d3e5f7a9b2c";
const MSG = "msg_7d1f3c2a-4b5e-4c6d-8e9f-0a1b2c3d4e5f";

const toolOf = (name: ToolName): ToolDefinition => TOOLS.find((t) => t.name === name)!;

const answer = (body: unknown, status = 200, replayed = false): ApiResult<unknown> => ({
  ok: true,
  status,
  replayed,
  headers: new Headers(),
  body,
});

const fromFixture = (name: string): ApiResult<unknown> => {
  const fx = fixture(name);
  return answer(fx.body, fx.status, fx.headers?.["Idempotency-Replayed"] === "true");
};

const run = async (name: ToolName, args: unknown, respond: (req: ApiRequest) => ApiResult<unknown>) => {
  const tool = toolOf(name);
  const request = vi.fn(async (req: ApiRequest) => respond(req));
  const client = { baseUrl: "https://api.example.test", transport: "stdio", request } as unknown as ApiClient;
  const ctx: ToolContext = {
    client,
    mode: "assistant",
    scopes: ["account:read", "conversations:read", "messages:send"],
    credentialId: "output-schema-test-credential",
  };
  return tool.handler(tool.inputSchema.parse(args), ctx);
};

interface Case {
  tool: ToolName;
  label: string;
  args: unknown;
  respond: (req: ApiRequest) => ApiResult<unknown>;
}

const sentFrom = (kind: "template" | "media") => {
  const f = fixture("send-text-201.json").body;
  return answer({ ...f, message: { ...f.message, type: kind }, agent: { ...f.agent, kind } }, 201);
};

const TEMPLATE_ARGS = {
  from: FROM,
  contact: CONTACT,
  templateName: "order_ready",
  language: "en_US",
  variables: { body: ["Sam", "4410", "Store 2"] },
};
const MEDIA_ARGS = { from: FROM, contact: CONTACT, mediaType: "document", url: LINK, filename: "invoice-4410.pdf" };
const TEXT_ARGS = { from: FROM, contact: CONTACT, text: "Your order 4410 left our warehouse today." };

const CASES: Case[] = [
  { tool: "zapclaw_whoami", label: "key", args: {}, respond: () => fromFixture("get-key-200.json") },
  { tool: "whatsapp_list_numbers", label: "numbers", args: {}, respond: () => fromFixture("list-numbers-200.json") },
  { tool: "whatsapp_list_templates", label: "templates", args: {}, respond: () => fromFixture("list-templates-200.json") },
  { tool: "whatsapp_check_contact", label: "known contact", args: { contact: CONTACT }, respond: () => fromFixture("check-contact-200.json") },
  { tool: "whatsapp_check_contact", label: "new contact", args: { contact: CONTACT }, respond: () => fromFixture("check-contact-new-200.json") },
  { tool: "whatsapp_list_conversations", label: "conversations", args: {}, respond: () => fromFixture("list-conversations-200.json") },
  { tool: "whatsapp_read_conversation", label: "conversation", args: { contact: CONTACT }, respond: () => fromFixture("read-conversation-200.json") },
  { tool: "whatsapp_send_text", label: "sent", args: TEXT_ARGS, respond: () => fromFixture("send-text-201.json") },
  { tool: "whatsapp_send_text", label: "sent, replayed", args: TEXT_ARGS, respond: () => fromFixture("send-text-201-replayed.json") },
  { tool: "whatsapp_send_text", label: "held", args: TEXT_ARGS, respond: () => fromFixture("send-template-202-held.json") },
  { tool: "whatsapp_send_text", label: "dry run would send", args: { ...TEXT_ARGS, dryRun: true }, respond: () => fromFixture("preflight-would-send-200.json") },
  { tool: "whatsapp_send_text", label: "dry run would hold", args: { ...TEXT_ARGS, dryRun: true }, respond: () => fromFixture("preflight-would-hold-200.json") },
  { tool: "whatsapp_send_text", label: "dry run would refuse", args: { ...TEXT_ARGS, dryRun: true }, respond: () => fromFixture("preflight-would-refuse-200.json") },
  { tool: "whatsapp_send_template", label: "sent", args: TEMPLATE_ARGS, respond: () => sentFrom("template") },
  { tool: "whatsapp_send_template", label: "held", args: TEMPLATE_ARGS, respond: () => fromFixture("send-template-202-held.json") },
  { tool: "whatsapp_send_template", label: "held, duplicate", args: TEMPLATE_ARGS, respond: () => fromFixture("send-template-202-held-duplicate.json") },
  { tool: "whatsapp_send_template", label: "held, replayed", args: TEMPLATE_ARGS, respond: () => fromFixture("send-template-202-held-replayed.json") },
  { tool: "whatsapp_send_template", label: "dry run would hold", args: { ...TEMPLATE_ARGS, dryRun: true }, respond: () => fromFixture("preflight-would-hold-200.json") },
  { tool: "whatsapp_send_media", label: "sent", args: MEDIA_ARGS, respond: () => sentFrom("media") },
  { tool: "whatsapp_send_media", label: "indeterminate", args: MEDIA_ARGS, respond: () => fromFixture("send-media-202-indeterminate.json") },
  { tool: "whatsapp_send_media", label: "dry run would send", args: { ...MEDIA_ARGS, dryRun: true }, respond: () => fromFixture("preflight-would-send-200.json") },
  { tool: "whatsapp_mark_read", label: "read", args: { from: FROM, messageId: WAMID }, respond: () => answer({ status: "read" }) },
  { tool: "whatsapp_mark_read", label: "read with typing", args: { from: FROM, messageId: MSG, typing: true }, respond: () => answer({ status: "read" }) },
  { tool: "whatsapp_get_send_status", label: "held", args: { id: HOLD }, respond: () => fromFixture("get-send-status-hold-200.json") },
  { tool: "whatsapp_get_send_status", label: "message", args: { id: MSG }, respond: () => fromFixture("get-send-status-message-200.json") },
];

describe("every tool result validates against its outputSchema", () => {
  for (const c of CASES) {
    it(`${c.tool}: ${c.label}`, async () => {
      const tool = toolOf(c.tool);
      const result = (await run(c.tool, c.args, c.respond)) as {
        isError?: boolean;
        structuredContent?: unknown;
        content: Array<{ type: string; text: string }>;
      };
      expect(result.isError).toBeUndefined();
      const parsed = tool.outputSchema.safeParse(result.structuredContent);
      expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues)).toBe(true);
      expect(result.content).toHaveLength(1);
      expect(result.content[0]!.type).toBe("text");
      expect(JSON.parse(result.content[0]!.text)).toEqual(result.structuredContent);
    });
  }

  it("covers all eleven tools", () => {
    expect([...new Set(CASES.map((c) => c.tool))].sort()).toEqual([...TOOL_ORDER].sort());
  });
});

describe("the published outputSchema", () => {
  for (const tool of TOOLS) {
    it(`${tool.name} is a JSON Schema 2020-12 object`, () => {
      const json = z.toJSONSchema(tool.outputSchema, { io: "output" }) as Record<string, unknown>;
      expect(json["type"]).toBe("object");
      expect(json["$schema"]).toBe("https://json-schema.org/draft/2020-12/schema");
      expect(Object.keys((json["properties"] as object) ?? {}).length).toBeGreaterThan(0);
    });

    it(`${tool.name} refuses a result that is not its shape`, () => {
      expect(tool.outputSchema.safeParse({ unrelated: true }).success).toBe(false);
      expect(tool.outputSchema.safeParse(null).success).toBe(false);
    });
  }
});

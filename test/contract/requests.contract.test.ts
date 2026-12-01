/**
 * Contract test 2 (plan M15.2 item 1, MCP-080): the requests the eleven tools make validate against
 * the request schemas of the pinned `openapi/openapi.yaml`.
 *
 * Each case calls a tool through the real handler with a recording client (test/helpers/recording-
 * client.ts), then checks every recorded request with `validateRequest` (test/helpers/openapi.ts):
 * the route exists, path and query parameters are declared and fit their schemas, the idempotency
 * key is declared for the route, and the body names only declared fields and validates with ajv.
 * The last block proves the harness is not vacuous: requests with a drift in them are refused.
 */
import { describe, expect, it } from "vitest";
import { OPERATIONS } from "../../src/api/operations.js";
import { TOOL_ORDER, TOOLS } from "../../src/toolOrder.js";
import type { ToolContext, ToolDefinition } from "../../src/tools/shared.js";
import { validateRequest } from "../helpers/openapi.js";
import { createRecordingClient, type RecordedCall } from "../helpers/recording-client.js";

const FROM = "15550100001";
const FROM_SPELLED = "+1 (555) 010-0001";
const CONTACT = "15550100042";
const CONTACT_SPELLED = "+1 (555) 010-0042";
const BSUID = "US.13491208655302741918";
const MSG_ID = "msg_7d1f3c2a-4b5e-4c6d-8e9f-0a1b2c3d4e5f";
const HOLD_ID = "hold_5e3a1c9b-7d2f-4a6e-8b0c-1d3e5f7a9b2c";
const WAMID = "wamid.HBgLFIXTURE0000000001";

interface Case {
  readonly name: string;
  readonly tool: ToolDefinition["name"];
  readonly args: Record<string, unknown>;
  /** The operations the call is expected to reach, in order. */
  readonly operations: readonly string[];
}

const CASES: readonly Case[] = [
  { name: "whoami", tool: "zapclaw_whoami", args: {}, operations: ["getAgentKey"] },
  { name: "list numbers", tool: "whatsapp_list_numbers", args: {}, operations: ["listNumbers"] },
  { name: "list templates, no filter", tool: "whatsapp_list_templates", args: {}, operations: ["listTemplates"] },
  {
    name: "list templates, every filter",
    tool: "whatsapp_list_templates",
    args: { from: FROM_SPELLED, name: "order", language: "en_US", category: "UTILITY" },
    operations: ["listTemplates"],
  },
  {
    name: "check contact, spelled phone",
    tool: "whatsapp_check_contact",
    args: { from: FROM_SPELLED, contact: CONTACT_SPELLED },
    operations: ["checkContact"],
  },
  {
    name: "check contact, BSUID without a number",
    tool: "whatsapp_check_contact",
    args: { contact: BSUID },
    operations: ["checkContact"],
  },
  {
    name: "list conversations, defaults",
    tool: "whatsapp_list_conversations",
    args: { from: FROM },
    operations: ["listConversations"],
  },
  {
    name: "list conversations, every argument",
    tool: "whatsapp_list_conversations",
    args: { from: FROM_SPELLED, limit: 50, waitingReplyOnly: true, cursor: "eyJiZWZvcmUiOjEsImlkIjoyfQ" },
    operations: ["listConversations"],
  },
  {
    name: "read conversation, defaults",
    tool: "whatsapp_read_conversation",
    args: { from: FROM, contact: CONTACT },
    operations: ["readConversation"],
  },
  {
    name: "read conversation, BSUID with cursor and limit",
    tool: "whatsapp_read_conversation",
    args: { from: FROM, contact: BSUID, limit: 1, cursor: "eyJiZWZvcmUiOjEsImlkIjoyfQ" },
    operations: ["readConversation"],
  },
  { name: "send status of a message", tool: "whatsapp_get_send_status", args: { id: MSG_ID }, operations: ["getSendStatus"] },
  { name: "send status of a hold", tool: "whatsapp_get_send_status", args: { id: HOLD_ID }, operations: ["getSendStatus"] },
  {
    name: "send text",
    tool: "whatsapp_send_text",
    args: { from: FROM_SPELLED, contact: CONTACT_SPELLED, text: "Your order 4410 left our warehouse today." },
    operations: ["sendText"],
  },
  {
    name: "send text, quoting a message",
    tool: "whatsapp_send_text",
    args: { from: FROM, contact: CONTACT, text: "Thanks.", replyToMessageId: MSG_ID },
    operations: ["sendText"],
  },
  {
    name: "send text, number looked up",
    tool: "whatsapp_send_text",
    args: { contact: CONTACT, text: "Hello." },
    operations: ["getAgentKey", "sendText"],
  },
  {
    name: "send text, dry run",
    tool: "whatsapp_send_text",
    args: { from: FROM, contact: CONTACT, text: "Hello.", replyToMessageId: WAMID, dryRun: true },
    operations: ["preflightSend"],
  },
  {
    name: "send template, no variables",
    tool: "whatsapp_send_template",
    args: { from: FROM, contact: CONTACT, templateName: "order_update", language: "en_US" },
    operations: ["sendTemplate"],
  },
  {
    name: "send template, header, positional body and button variables",
    tool: "whatsapp_send_template",
    args: {
      from: FROM,
      contact: CONTACT,
      templateName: "order_update",
      language: "pt_BR",
      variables: { header: ["Acme"], body: ["Ana", "4410"], buttons: [{ index: 0, value: "4410" }] },
      headerMediaUrl: "https://files.example.test/header.png",
    },
    operations: ["sendTemplate"],
  },
  {
    name: "send template, named body variables",
    tool: "whatsapp_send_template",
    args: {
      from: FROM,
      contact: BSUID,
      templateName: "order_update",
      language: "es",
      variables: { body: { name: "Ana", order: "4410" } },
    },
    operations: ["sendTemplate"],
  },
  {
    name: "send template, dry run",
    tool: "whatsapp_send_template",
    args: { from: FROM, contact: CONTACT, templateName: "order_update", language: "en_US", variables: { body: ["Ana"] }, dryRun: true },
    operations: ["preflightSend"],
  },
  {
    name: "send media, image with caption",
    tool: "whatsapp_send_media",
    args: { from: FROM, contact: CONTACT, mediaType: "image", url: "https://files.example.test/photo.jpg", caption: "Your parcel" },
    operations: ["sendMedia"],
  },
  {
    name: "send media, document with file name, quoting a message",
    tool: "whatsapp_send_media",
    args: {
      from: FROM,
      contact: CONTACT,
      mediaType: "document",
      url: "https://files.example.test/invoice.pdf",
      filename: "invoice-4410.pdf",
      replyToMessageId: MSG_ID,
    },
    operations: ["sendMedia"],
  },
  {
    name: "send media, audio",
    tool: "whatsapp_send_media",
    args: { from: FROM, contact: CONTACT, mediaType: "audio", url: "https://files.example.test/voice.ogg" },
    operations: ["sendMedia"],
  },
  {
    name: "send media, dry run",
    tool: "whatsapp_send_media",
    args: { from: FROM, contact: CONTACT, mediaType: "video", url: "https://files.example.test/clip.mp4", caption: "Demo", dryRun: true },
    operations: ["preflightSend"],
  },
  {
    name: "mark read by message id",
    tool: "whatsapp_mark_read",
    args: { from: FROM_SPELLED, messageId: MSG_ID },
    operations: ["markRead"],
  },
  {
    name: "mark read by wamid, number looked up",
    tool: "whatsapp_mark_read",
    args: { messageId: WAMID },
    operations: ["getAgentKey", "markRead"],
  },
  {
    name: "typing indicator",
    tool: "whatsapp_mark_read",
    args: { from: FROM, messageId: WAMID, typing: true },
    operations: ["sendTyping"],
  },
];

const toolNamed = (name: string): ToolDefinition => {
  const found = TOOLS.find((tool) => tool.name === name);
  if (found === undefined) throw new Error(`No tool ${name}`);
  return found;
};

/** Runs one case and returns what the tool asked the client to send. */
const record = async (c: Case): Promise<{ calls: RecordedCall[]; isError: boolean }> => {
  const client = createRecordingClient();
  const tool = toolNamed(c.tool);
  const ctx: ToolContext = {
    client,
    mode: "assistant",
    scopes: ["account:read", "conversations:read", "messages:send"],
    credentialId: "contract-test-credential",
  };
  const result = (await tool.handler(tool.inputSchema.parse(c.args), ctx)) as { isError?: boolean };
  return { calls: client.calls, isError: result.isError === true };
};

describe("tool requests against the request schemas of openapi.yaml", () => {
  const reached = new Set<string>();
  const tools = new Set<string>();

  for (const c of CASES) {
    it(`${c.tool}: ${c.name}`, async () => {
      const { calls, isError } = await record(c);
      expect(isError, "the tool accepted the fixture answers").toBe(false);
      expect(calls.map((call) => call.operationId)).toEqual([...c.operations]);
      tools.add(c.tool);
      for (const call of calls) {
        expect(call.operationId, `${call.request.method} ${call.request.path} reaches a route`).not.toBeNull();
        const verdict = validateRequest(call.request);
        expect(verdict.problems, `${call.request.method} ${call.request.path}`).toEqual([]);
        reached.add(call.operationId as string);
        // The tool header of a call names a tool that owns the route.
        const operation = OPERATIONS.find((op) => op.id === call.operationId);
        expect(operation, `${call.operationId} is in operations.ts`).toBeDefined();
        if (call.request.tool !== undefined && operation !== undefined) {
          expect(operation.tools as readonly string[], `${call.request.tool} may reach ${operation.id}`).toContain(call.request.tool);
        }
      }
    });
  }

  it("exercises all eleven tools and all thirteen operations", () => {
    expect([...tools].sort()).toEqual([...TOOL_ORDER].sort());
    expect([...reached].sort()).toEqual(OPERATIONS.map((op) => op.id).sort());
  });

  it("sends an Idempotency-Key on the three real sends only", async () => {
    const withKey = new Set<string>();
    for (const c of CASES) {
      const { calls } = await record(c);
      for (const call of calls) {
        if (call.request.idempotencyKey !== undefined) withKey.add(call.operationId as string);
      }
    }
    expect([...withKey].sort()).toEqual(["sendMedia", "sendTemplate", "sendText"]);
  });

  it("never puts the dry run flag or a media id in a send body", async () => {
    for (const c of CASES) {
      const { calls } = await record(c);
      for (const call of calls) {
        const body = (call.request.body ?? {}) as Record<string, unknown>;
        expect(Object.keys(body), c.name).not.toContain("dryRun");
        expect(Object.keys(body), c.name).not.toContain("mediaId");
        expect(Object.keys(body), c.name).not.toContain("id");
      }
    }
  });

  it("fills the kind specific fields of each dry run body (plan M7.11)", async () => {
    const dry = CASES.filter((c) => c.args["dryRun"] === true);
    expect(dry).toHaveLength(3);
    const kinds: Record<string, readonly string[]> = {
      whatsapp_send_text: ["text"],
      whatsapp_send_template: ["templateName", "language"],
      whatsapp_send_media: ["type", "link"],
    };
    const kindOf: Record<string, string> = {
      whatsapp_send_text: "text",
      whatsapp_send_template: "template",
      whatsapp_send_media: "media",
    };
    for (const c of dry) {
      const { calls } = await record(c);
      const body = calls[0]?.request.body as Record<string, unknown>;
      expect(body["kind"], c.name).toBe(kindOf[c.tool]);
      for (const field of kinds[c.tool] ?? []) expect(body, `${c.name}: ${field}`).toHaveProperty(field);
    }
  });
});

describe("the harness refuses a request that drifted from the spec", () => {
  const good = { method: "POST", path: "/api/v1/send/text", body: { from: FROM, to: CONTACT, text: "Hi" } } as const;

  it("accepts a valid request", () => {
    expect(validateRequest(good).problems).toEqual([]);
  });

  it("refuses a route the spec does not have", () => {
    expect(validateRequest({ method: "POST", path: "/api/v1/send/textual", body: {} }).problems[0]).toMatch(/not a route/);
    expect(validateRequest({ method: "GET", path: "/api/v1/send/text" }).problems[0]).toMatch(/not a route/);
  });

  it("refuses a body field the spec does not declare, even where ajv would let it pass", () => {
    const verdict = validateRequest({ ...good, body: { ...good.body, mediaId: "123" } });
    expect(verdict.problems.join("\n")).toMatch(/mediaId is not declared/);
  });

  it("refuses a missing required field and a value of the wrong type or size", () => {
    expect(validateRequest({ ...good, body: { from: FROM, to: CONTACT } }).problems.join("\n")).toMatch(/required property 'text'/);
    expect(validateRequest({ ...good, body: { ...good.body, text: 5 } }).problems.join("\n")).toMatch(/must be string/);
    expect(validateRequest({ ...good, body: { ...good.body, text: "x".repeat(4097) } }).problems.join("\n")).toMatch(/4096/);
  });

  it("refuses a missing body, and a body on a GET", () => {
    expect(validateRequest({ method: "POST", path: "/api/v1/send/text" }).problems.join("\n")).toMatch(/needs a body/);
    expect(validateRequest({ method: "GET", path: "/api/v1/key", body: {} }).problems.join("\n")).toMatch(/takes no body/);
  });

  it("refuses an undeclared query parameter and a query value outside its schema", () => {
    const path = "/api/v1/send/conversations";
    expect(validateRequest({ method: "GET", path, query: { colour: "red" } }).problems.join("\n")).toMatch(/colour is not declared/);
    expect(validateRequest({ method: "GET", path, query: { limit: 51 } }).problems.join("\n")).toMatch(/<= 50/);
    expect(validateRequest({ method: "GET", path, query: { limit: "20" } }).problems.join("\n")).toMatch(/must be integer/);
    expect(validateRequest({ method: "GET", path, query: { from: "abc" } }).problems.join("\n")).toMatch(/query from/);
  });

  it("refuses a path parameter outside its pattern, such as a contact list", () => {
    expect(validateRequest({ method: "GET", path: "/api/v1/send/contacts/1555%2C1556" }).problems.join("\n")).toMatch(/path contact/);
    expect(validateRequest({ method: "GET", path: "/api/v1/send/status/abc" }).problems.join("\n")).toMatch(/path id/);
  });

  it("refuses an Idempotency-Key on a route that does not declare it", () => {
    const verdict = validateRequest({ method: "POST", path: "/api/v1/send/preflight", body: { kind: "text", from: FROM, to: CONTACT, text: "Hi" }, idempotencyKey: "a".repeat(64) });
    expect(verdict.problems.join("\n")).toMatch(/Idempotency-Key is sent but not declared/);
  });

  it("matches a literal path segment before a parameter", () => {
    expect(validateRequest({ method: "GET", path: "/api/v1/send/messages/export" }).operation?.id).not.toBe(
      validateRequest({ method: "GET", path: "/api/v1/send/messages/abc" }).operation?.id,
    );
  });
});

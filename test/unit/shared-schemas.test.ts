import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  ASSISTANT_CONFIRMATION_META,
  READ_CONVERSATION_META,
  contactSchema,
  cursorSchema,
  defineTool,
  dryRunSchema,
  fromSchema,
  isToolAllowed,
  limitSchema,
  markReadAnnotations,
  ok,
  readOnlyAnnotations,
  replyToMessageIdSchema,
  sendAnnotations,
  toolMeta,
  type ToolContext,
  type ToolDefinition,
} from "../../src/tools/shared.js";

/** An input shaped like whatsapp_send_text, built from the shared fields. */
const sendTextInput = z.strictObject({
  from: fromSchema.optional(),
  contact: contactSchema,
  text: z.string().min(1).max(4096),
  replyToMessageId: replyToMessageIdSchema.optional(),
  dryRun: dryRunSchema,
});

// Built from code points so this file itself holds no dash character.
const dashPattern = new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`);

describe("contact", () => {
  it("accepts a phone number with spaces and hyphens", () => {
    expect(contactSchema.parse("+55 11 99999-9999")).toBe("+55 11 99999-9999");
  });

  it.each(["14155550123", "(415) 555-0123", "415.555.0123", "US.13491208655302741918", "abc"])(
    "accepts %s",
    (value) => {
      expect(contactSchema.safeParse(value).success).toBe(true);
    },
  );

  it("refuses arrays of any kind", () => {
    expect(contactSchema.safeParse(["+5511999999999"]).success).toBe(false);
    expect(contactSchema.safeParse(["+5511999999999", "+5511888888888"]).success).toBe(false);
    expect(contactSchema.safeParse([]).success).toBe(false);
    expect(contactSchema.safeParse({}).success).toBe(false);
    expect(contactSchema.safeParse(5511999999999).success).toBe(false);
    expect(contactSchema.safeParse(null).success).toBe(false);
    expect(contactSchema.safeParse(undefined).success).toBe(false);
  });

  it.each([
    ["comma", "+5511999999999,+5511888888888"],
    ["semicolon", "+5511999999999;+5511888888888"],
    ["pipe", "+5511999999999|+5511888888888"],
    ["slash", "+5511999999999/+5511888888888"],
    ["line feed", "+5511999999999\n+5511888888888"],
    ["carriage return", "+5511999999999\r+5511888888888"],
    ["trailing line feed", "+5511999999999\n"],
    ["leading line break", "\n+5511999999999"],
    ["tab", "+5511999999999\t"],
    ["line separator U+2028", "+5511999999999\u2028+5511888888888"],
    ["paragraph separator U+2029", "+5511999999999\u2029+5511888888888"],
    ["next line U+0085", "+5511999999999\u0085+5511888888888"],
    ["vertical tab", "+5511999999999\v+5511888888888"],
    ["form feed", "+5511999999999\f+5511888888888"],
    ["NUL", "+5511999999999\0+5511888888888"],
    ["fullwidth comma U+FF0C", "+5511999999999\uFF0C+5511888888888"],
    ["fullwidth semicolon U+FF1B", "+5511999999999\uFF1B+5511888888888"],
    ["fullwidth solidus U+FF0F", "+5511999999999\uFF0F+5511888888888"],
    ["no-break space U+00A0", "+5511999999999\u00A0+5511888888888"],
    ["plain space", "+5511999999999 +5511888888888"],
    ["plain space and hyphens", "+55 11 99999-9999 +55 11 88888-8888"],
    ["backslash", "+5511999999999\\+5511888888888"],
  ])("refuses a list written with a %s", (_label, value) => {
    expect(contactSchema.safeParse(value).success).toBe(false);
  });

  it.each(["%2e%2e", "%2e", "%2E%2E", "%2f", "..", ".", "...", ".5511999999999", "-5511999999999", " 5511999999999"])(
    "refuses %s, which could resolve as a dot segment or escape the path",
    (value) => {
      expect(contactSchema.safeParse(value).success).toBe(false);
    },
  );

  it("refuses a phone number outside 8 to 15 digits", () => {
    expect(contactSchema.safeParse("1234567").success).toBe(false);
    expect(contactSchema.safeParse("12345678").success).toBe(true);
    expect(contactSchema.safeParse("123456789012345").success).toBe(true);
    expect(contactSchema.safeParse("1234567890123456").success).toBe(false);
  });

  it("refuses a plus that is not the first character", () => {
    expect(contactSchema.safeParse("5511+999999999").success).toBe(false);
    expect(contactSchema.safeParse("++5511999999999").success).toBe(false);
  });

  it("refuses spaces and parentheses inside a contactUserId", () => {
    expect(contactSchema.safeParse("US.1349 1208655302741918").success).toBe(false);
    expect(contactSchema.safeParse("US(1349)").success).toBe(false);
  });

  it("refuses strings that are too short or too long", () => {
    expect(contactSchema.safeParse("12").success).toBe(false);
    expect(contactSchema.safeParse("").success).toBe(false);
    expect(contactSchema.safeParse("a".repeat(160)).success).toBe(true);
    expect(contactSchema.safeParse("a".repeat(161)).success).toBe(false);
    expect(contactSchema.safeParse("1".repeat(100_000)).success).toBe(false);
  });
});

describe("from", () => {
  it.each(["14155550123", "+55 11 99999-9999", "+1 (415) 555-0123", "415.555.0123"])("accepts %s", (value) => {
    expect(fromSchema.safeParse(value).success).toBe(true);
  });

  it.each([
    ["letters", "number-one"],
    ["an array", ["14155550123"]],
    ["too short", "1234567"],
    ["too long", "1".repeat(25)],
    ["a comma", "14155550123,14155550124"],
    ["a line break", "14155550123\n"],
    ["two plus signs", "++14155550123"],
    ["a plus in the middle", "1415+5550123"],
  ])("refuses %s", (_label, value) => {
    expect(fromSchema.safeParse(value).success).toBe(false);
  });

  it("is optional once the tool says so", () => {
    expect(sendTextInput.safeParse({ contact: "+5511999999999", text: "hi" }).success).toBe(true);
  });
});

describe("input objects built from the shared fields", () => {
  const valid = { from: "14155550123", contact: "+55 11 99999-9999", text: "Hello" };

  it("accepts a normal call and applies the dryRun default", () => {
    expect(sendTextInput.parse(valid)).toEqual({ ...valid, dryRun: false });
  });

  it("refuses unknown fields", () => {
    expect(sendTextInput.safeParse({ ...valid, to: "+5511888888888" }).success).toBe(false);
    expect(sendTextInput.safeParse({ ...valid, contacts: ["+5511888888888"] }).success).toBe(false);
  });

  it("refuses a contact written as an array or a list", () => {
    expect(sendTextInput.safeParse({ ...valid, contact: ["+5511999999999"] }).success).toBe(false);
    expect(sendTextInput.safeParse({ ...valid, contact: "+5511999999999, +5511888888888" }).success).toBe(false);
  });

  it("refuses an oversized text, an empty text and a non boolean dryRun", () => {
    expect(sendTextInput.safeParse({ ...valid, text: "x".repeat(4097) }).success).toBe(false);
    expect(sendTextInput.safeParse({ ...valid, text: "" }).success).toBe(false);
    expect(sendTextInput.safeParse({ ...valid, dryRun: "true" }).success).toBe(false);
  });
});

describe("published JSON Schema", () => {
  const published = z.toJSONSchema(sendTextInput, { io: "input" }) as {
    required?: string[];
    additionalProperties?: boolean;
    properties: Record<string, { type?: string; minLength?: number; maxLength?: number; pattern?: string; description?: string; default?: unknown }>;
  };

  it("says what M5.2 says", () => {
    const contact = published.properties.contact;
    const from = published.properties.from;
    expect(contact).toMatchObject({ type: "string", minLength: 3, maxLength: 160, pattern: "^[A-Za-z0-9+(][A-Za-z0-9+ .()-]*$" });
    expect(from).toMatchObject({ type: "string", minLength: 8, maxLength: 24, pattern: "^\\+?[0-9 ().-]+$" });
    expect(published.additionalProperties).toBe(false);
    expect(published.required).toEqual(expect.arrayContaining(["contact", "text"]));
    expect(published.required).not.toContain("from");
    expect(published.required).not.toContain("dryRun");
    expect(published.properties.dryRun).toMatchObject({ type: "boolean", default: false });
  });

  it("describes every shared field and keeps dashes out of the text", () => {
    for (const field of [fromSchema, contactSchema, cursorSchema, replyToMessageIdSchema]) {
      const text = field.description ?? "";
      expect(text.length).toBeGreaterThan(10);
      expect(dashPattern.test(text)).toBe(false);
      expect(text).not.toMatch(/\balways\b|\bmust\b|\bignore\b/i);
    }
  });
});

describe("limit and cursor", () => {
  it("defaults the limit to 20 and keeps it between 1 and 50", () => {
    expect(limitSchema.parse(undefined)).toBe(20);
    expect(limitSchema.parse(1)).toBe(1);
    expect(limitSchema.parse(50)).toBe(50);
    expect(limitSchema.safeParse(0).success).toBe(false);
    expect(limitSchema.safeParse(51).success).toBe(false);
    expect(limitSchema.safeParse(2.5).success).toBe(false);
    expect(limitSchema.safeParse("20").success).toBe(false);
  });

  it("caps the cursor at 200 characters", () => {
    expect(cursorSchema.safeParse("c".repeat(200)).success).toBe(true);
    expect(cursorSchema.safeParse("c".repeat(201)).success).toBe(false);
  });
});

describe("ok", () => {
  it("returns structuredContent plus the same JSON as one text block", () => {
    const result = ok({ numbers: [{ from: "14155550123", label: null }], truncated: false });
    expect(result.content).toHaveLength(1);
    const block = result.content[0];
    expect(block?.type).toBe("text");
    const text = (block as { text: string }).text;
    expect(JSON.parse(text)).toEqual(result.structuredContent);
    expect(result.structuredContent).toEqual({ numbers: [{ from: "14155550123", label: null }], truncated: false });
    expect(result.isError).toBeUndefined();
  });

  it("drops what JSON cannot hold from both copies alike", () => {
    const result = ok({ kept: 1, dropped: undefined, nested: { gone: undefined, here: "x" } });
    expect(result.structuredContent).toEqual({ kept: 1, nested: { here: "x" } });
    expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual(result.structuredContent);
  });

  it("does not share objects with the caller", () => {
    const input = { list: [1, 2] };
    const result = ok(input);
    input.list.push(3);
    expect(result.structuredContent).toEqual({ list: [1, 2] });
  });

  it.each([null, [], "text", 4])("refuses %j, which is not an object", (value) => {
    expect(() => ok(value as unknown as Record<string, unknown>)).toThrow(TypeError);
  });
});

describe("annotations", () => {
  it("match the table of M5.1", () => {
    expect(readOnlyAnnotations(false)).toEqual({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    expect(readOnlyAnnotations(true)).toEqual({ readOnlyHint: true, destructiveHint: false, openWorldHint: true });
    expect(sendAnnotations()).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
    // A read receipt cannot be taken back and the contact sees it.
    expect(markReadAnnotations()).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    });
  });

  it("state readOnlyHint, destructiveHint and openWorldHint in every set, as OpenAI's directory requires", () => {
    for (const set of [readOnlyAnnotations(false), readOnlyAnnotations(true), sendAnnotations(), markReadAnnotations()]) {
      for (const hint of ["readOnlyHint", "destructiveHint", "openWorldHint"] as const) {
        expect(typeof set[hint], hint).toBe("boolean");
      }
    }
  });

  it("are frozen, so a tool cannot change a shared set by accident", () => {
    expect(Object.isFrozen(sendAnnotations())).toBe(true);
    expect(Object.isFrozen(ASSISTANT_CONFIRMATION_META)).toBe(true);
    expect(Object.isFrozen(READ_CONVERSATION_META)).toBe(true);
  });
});

describe("ToolDefinition", () => {
  const output = z.object({ messageId: z.string(), duplicate: z.boolean() });
  const calls: Array<{ args: z.output<typeof sendTextInput>; ctx: ToolContext }> = [];

  const sendText = defineTool({
    name: "whatsapp_send_text",
    title: "Send a WhatsApp text",
    description: "Sends one WhatsApp text message.",
    scope: "messages:send",
    annotations: sendAnnotations(),
    assistantMeta: ASSISTANT_CONFIRMATION_META,
    inputSchema: sendTextInput,
    outputSchema: output,
    async handler(args, ctx) {
      calls.push({ args, ctx });
      return ok({ messageId: "msg_1", duplicate: false });
    },
  });

  const readConversation = defineTool({
    name: "whatsapp_read_conversation",
    title: "Read a conversation",
    description: "Returns the latest messages.",
    scope: "conversations:read",
    annotations: readOnlyAnnotations(true),
    meta: READ_CONVERSATION_META,
    inputSchema: z.strictObject({ contact: contactSchema, limit: limitSchema }),
    outputSchema: z.object({ messages: z.array(z.string()) }),
    async handler() {
      return ok({ messages: [] });
    },
  });

  it("carries name, title, scope, annotations, schemas and a handler", () => {
    expect(sendText).toMatchObject({
      name: "whatsapp_send_text",
      title: "Send a WhatsApp text",
      scope: "messages:send",
    });
    expect(sendText.annotations.destructiveHint).toBe(true);
    expect(sendText.inputSchema).toBe(sendTextInput);
    expect(sendText.outputSchema).toBe(output);
    expect(typeof sendText.handler).toBe("function");
  });

  it("plugs into one array type, whatever the schemas", () => {
    const tools: ToolDefinition[] = [sendText, readConversation];
    expect(tools.map((tool) => tool.name)).toEqual(["whatsapp_send_text", "whatsapp_read_conversation"]);
  });

  it("calls the handler with the parsed arguments and the per request context", async () => {
    const ctx: ToolContext = {
      client: { baseUrl: "https://api.zapclaw.app", transport: "http", request: async () => { throw new Error("unused"); } },
      mode: "assistant",
      scopes: ["messages:send"],
      credentialId: "credential-a",
    };
    const args = sendText.inputSchema.parse({ contact: "+5511999999999", text: "hi" });
    const result = await sendText.handler(args, ctx);
    expect(result).toMatchObject({ structuredContent: { messageId: "msg_1", duplicate: false } });
    expect(calls.at(-1)?.ctx).toBe(ctx);
    expect(calls.at(-1)?.args.dryRun).toBe(false);
  });

  it("validates a result against its outputSchema", () => {
    const result = ok({ messageId: "msg_1", duplicate: false }) as { structuredContent: unknown };
    expect(sendText.outputSchema.safeParse(result.structuredContent).success).toBe(true);
    expect(sendText.outputSchema.safeParse({ messageId: 1 }).success).toBe(false);
  });

  it("refuses at definition time an input schema that accepts unknown fields", () => {
    expect(() =>
      defineTool({
        name: "whatsapp_mark_read",
        title: "Mark a message as read",
        description: "Marks one message as read.",
        scope: "messages:send",
        annotations: markReadAnnotations(),
        inputSchema: z.object({ messageId: z.string() }),
        outputSchema: z.object({ ok: z.boolean() }),
        async handler() {
          return ok({ ok: true });
        },
      }),
    ).toThrow(/strict object/);
  });

  it("sets _meta by mode: the confirmation hint only in assistant mode", () => {
    expect(toolMeta(sendText, "assistant")).toEqual({ "anthropic/requiresUserInteraction": true });
    expect(toolMeta(sendText, "autonomous")).toBeUndefined();
  });

  it("keeps the read size meta in both modes and adds no confirmation hint", () => {
    expect(toolMeta(readConversation, "assistant")).toEqual({ "anthropic/maxResultSizeChars": 20_000 });
    expect(toolMeta(readConversation, "autonomous")).toEqual({ "anthropic/maxResultSizeChars": 20_000 });
  });

  it("is allowed only inside the scopes of the credential", () => {
    expect(isToolAllowed(sendText, ["account:read", "messages:send"])).toBe(true);
    expect(isToolAllowed(sendText, ["account:read", "conversations:read"])).toBe(false);
    expect(isToolAllowed(readConversation, [])).toBe(false);
  });
});

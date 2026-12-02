/** Tool 3, whatsapp_list_templates (plan M5.3). REST: GET /api/v1/send/templates. */
import { z } from "zod";
import { mapApiFailure, toolError } from "../errors.js";
import { defineTool, fromSchema, ok, readOnlyAnnotations } from "./shared.js";

const variables = z.array(
  z.object({ key: z.string(), example: z.string().nullable(), maxLength: z.number() }),
);

export const listTemplatesOutputSchema = z.object({
  templates: z.array(
    z.object({
      name: z.string(),
      language: z.string(),
      category: z.string(),
      pendingCategory: z.string().nullable(),
      header: z.object({
        format: z.enum(["NONE", "TEXT", "IMAGE", "VIDEO", "DOCUMENT"]),
        text: z.string().nullable(),
        variables,
      }),
      body: z.object({ text: z.string(), variables }),
      footer: z.string().nullable(),
      buttons: z.array(
        z.object({ index: z.number().int(), type: z.string(), text: z.string(), variables }),
      ),
      variableFormat: z.enum(["positional", "named"]),
    }),
  ),
  truncated: z.boolean(),
});

export const listTemplatesTool = defineTool({
  name: "whatsapp_list_templates",
  title: "List approved templates",
  description:
    "Lists the message templates Meta approved for one of your numbers. A template is the only kind of message that can start a conversation or reach a contact whose 24-hour window is closed. Each template shows its category (MARKETING costs more than UTILITY in most countries), its language, its text, the variables to fill in whatsapp_send_template and the longest value each variable accepts. Changes nothing.",
  scope: "account:read",
  annotations: readOnlyAnnotations(false),
  inputSchema: z.strictObject({
    from: fromSchema.optional(),
    name: z.string().max(512).describe("Only templates whose name contains this text.").optional(),
    language: z
      .string()
      .regex(/^[a-z]{2,3}(_[A-Z]{2})?$/)
      .describe("Only this language code, for example en_US or es_MX.")
      .optional(),
    category: z
      .enum(["MARKETING", "UTILITY", "AUTHENTICATION"])
      .describe("Only templates of this category: MARKETING, UTILITY or AUTHENTICATION.")
      .optional(),
  }),
  outputSchema: listTemplatesOutputSchema,
  async handler(args, ctx) {
    const res = await ctx.client.request<unknown>({
      method: "GET",
      path: "/api/v1/send/templates",
      query: { from: args.from, name: args.name, language: args.language, category: args.category },
      tool: "whatsapp_list_templates",
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    });
    if (!res.ok) return { ...mapApiFailure(res, { args }).result };
    const parsed = listTemplatesOutputSchema.safeParse(res.body);
    if (!parsed.success) return { ...toolError("UNREACHABLE").result };
    return ok(parsed.data);
  },
});

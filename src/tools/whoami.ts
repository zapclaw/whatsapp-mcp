/**
 * Tool 1, zapclaw_whoami (plan M5.3): what this connection can do. REST: GET /api/v1/key.
 *
 * Field names follow the frozen REST contract (CT-16, AgentKeyInfo): the limits are
 * recipientsPerHour and sendsPerContactPerHour, and `remaining` is null when the
 * backend cannot compute it.
 */
import { z } from "zod";
import { mapApiFailure, toolError } from "../errors.js";
import { defineTool, ok, readOnlyAnnotations } from "./shared.js";

const nullableString = z.string().nullable();

export const whoamiOutputSchema = z.object({
  client: z.object({ name: z.string() }),
  organization: z.object({ name: z.string(), type: z.enum(["personal", "agency"]) }),
  connection: z.object({
    type: z.enum(["api_key", "oauth"]),
    name: z.string(),
    mode: z.enum(["assistant", "autonomous"]),
    scopes: z.array(z.string()),
    expiresAt: nullableString,
    dryRunOnly: z.boolean(),
  }),
  numbers: z.array(z.object({ from: z.string(), displayName: nullableString, label: nullableString })),
  policy: z.object({
    coldOutreach: z.enum(["deny", "approval", "allow"]),
    marketingOutsideWindow: z.enum(["deny", "approval", "allow"]),
    exposureGuard: z.enum(["deny", "approval", "off"]),
    yieldToHumanHours: z.number().int().nullable(),
    trustedRecipientCount: z.number().int().optional(),
  }),
  limits: z.object({
    sendsPerHour: z.number(),
    sendsPerDay: z.number(),
    recipientsPerHour: z.number(),
    businessInitiatedPerDay: z.number(),
    newContactsPerDay: z.number(),
    sendsPerContactPerHour: z.number(),
    contactsReadPerHour: z.number(),
    contactsReadPerDay: z.number(),
  }),
  remaining: z
    .object({
      sendsThisHour: z.number(),
      sendsToday: z.number(),
      recipientsThisHour: z.number(),
      businessInitiatedToday: z.number(),
      newContactsToday: z.number(),
      contactsReadThisHour: z.number(),
      resetsAt: z.object({ hour: z.string(), day: z.string() }),
    })
    .nullable(),
  paused: z.boolean(),
});

export const whoamiTool = defineTool({
  name: "zapclaw_whoami",
  title: "Show ZapClaw connection",
  description:
    "Shows what this ZapClaw connection can do: the client (business) it belongs to, the WhatsApp numbers it may use, its permissions, which sends need a person's approval, and how many sends remain this hour and today. Takes no input and changes nothing.",
  scope: "account:read",
  annotations: readOnlyAnnotations(false),
  inputSchema: z.strictObject({}),
  outputSchema: whoamiOutputSchema,
  async handler(_args, ctx) {
    const res = await ctx.client.request<unknown>({
      method: "GET",
      path: "/api/v1/key",
      tool: "zapclaw_whoami",
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    });
    if (!res.ok) return { ...mapApiFailure(res).result };
    const parsed = whoamiOutputSchema.safeParse(res.body);
    if (!parsed.success) return { ...toolError("UNREACHABLE").result };
    return ok(parsed.data);
  },
});

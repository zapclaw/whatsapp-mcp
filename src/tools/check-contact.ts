/**
 * Tool 4, whatsapp_check_contact (plan M5.3). REST: GET /api/v1/send/contacts/{contact}?from=.
 *
 * Reports what a send to one contact would meet right now: window, relationship, opt-out, a
 * person replying from the WhatsApp Business app, the verdict per kind of message and the limits
 * left. It sends nothing, consumes no cap and records no exposure (plan 7.5), so it needs only
 * `account:read` and carries no contact written text: there is no untrusted envelope here.
 *
 * This module also exports the few small schemas that the two conversation tools
 * (list-conversations.ts, read-conversation.ts) share with it: the shape of a contact id and a
 * timestamp as the REST API returns them. They are checked on the way in, so a body that does
 * not look like the contract is never passed on to the model.
 */
import { z } from "zod";
import { mapApiFailure, toolError } from "../errors.js";
import { sanitizeUntrustedText } from "../safety/untrusted.js";
import { contactSchema, defineTool, fromSchema, ok, readOnlyAnnotations } from "./shared.js";

/** A contact id as the REST API returns it: a phone number or a contactUserId (BSUID). */
export const restContactIdSchema = z
  .string()
  .min(3)
  .max(160)
  .regex(/^[A-Za-z0-9+][A-Za-z0-9+ .()-]*$/);

/** The two kinds of contact id. */
export const contactKindSchema = z.enum(["phone", "contactUserId"]);

/** An ISO 8601 timestamp such as 2026-11-02T13:20:00Z. Free text never passes this. */
export const timestampSchema = z
  .string()
  .max(40)
  .regex(/^\d{4}-\d{2}-\d{2}T[0-9:.]+(?:Z|[+-]\d{2}:\d{2})$/);

/** A timestamp or null. */
export const nullableTimestampSchema = timestampSchema.nullable();

/** The 24-hour customer service window. */
export const windowSchema = z.object({
  open: z.boolean(),
  closesAt: nullableTimestampSchema,
});

const verdictSchema = z.enum(["yes", "needs_approval", "no"]);

const MAX_REASONS = 20;
const MAX_REASON_MESSAGE = 300;

const reasonCodeSchema = z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/);

const checkShape = {
  contact: z.object({
    id: restContactIdSchema,
    kind: contactKindSchema,
    trusted: z.boolean(),
  }),
  relationship: z.enum(["in_window", "known", "new"]),
  window: z.object({
    open: z.boolean(),
    lastInboundAt: nullableTimestampSchema,
    closesAt: nullableTimestampSchema,
  }),
  marketingOptOut: z.boolean(),
  humanActive: z.object({
    active: z.boolean(),
    lastHumanReplyAt: nullableTimestampSchema,
    until: nullableTimestampSchema,
  }),
  canSend: z.object({
    text: verdictSchema,
    media: verdictSchema,
    template: verdictSchema,
  }),
  // Null when the backend cannot compute the limits (the REST schema allows it).
  remaining: z
    .object({
      thisContactThisHour: z.number().int().min(0),
      sendsThisHour: z.number().int().min(0),
      businessInitiatedToday: z.number().int().min(0),
      newContactsToday: z.number().int().min(0),
    })
    .nullable(),
};

export const checkContactOutputSchema = z.object({
  ...checkShape,
  reasons: z.array(z.object({ code: reasonCodeSchema, message: z.string().max(MAX_REASON_MESSAGE) })).max(MAX_REASONS),
});

/** What the REST body may hold before the reason texts are cleaned and cut. */
const checkContactRestSchema = z.object({
  ...checkShape,
  reasons: z.array(z.object({ code: reasonCodeSchema, message: z.string() })).max(MAX_REASONS),
});

/** Reason texts are business text, but invisible characters and long runs are removed anyway. */
const cleanReasonMessage = (message: string): string => {
  const flat = sanitizeUntrustedText(message).replace(/\s+/g, " ").trim();
  return flat.length > MAX_REASON_MESSAGE ? `${flat.slice(0, MAX_REASON_MESSAGE - 3)}...` : flat;
};

export const checkContactTool = defineTool({
  name: "whatsapp_check_contact",
  title: "Check a contact before sending",
  description:
    "Reports, for one contact and one of your numbers, what can be sent right now: whether the 24-hour customer service window is open and when it closes, whether a template is required, whether the contact has written to this number before, whether the contact opted out of marketing messages, whether someone from the business replied from the WhatsApp Business app recently, and the sending limits left for this contact. Sends nothing.",
  scope: "account:read",
  annotations: readOnlyAnnotations(false),
  inputSchema: z.strictObject({
    from: fromSchema.optional(),
    contact: contactSchema,
  }),
  outputSchema: checkContactOutputSchema,
  async handler(args, ctx) {
    // The schema admits parentheses, spaces and a plus; the path carries them percent encoded.
    const res = await ctx.client.request<unknown>({
      method: "GET",
      path: `/api/v1/send/contacts/${encodeURIComponent(args.contact)}`,
      query: { from: args.from },
      tool: "whatsapp_check_contact",
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    });
    if (!res.ok) return { ...mapApiFailure(res, { args }).result };
    const rest = checkContactRestSchema.safeParse(res.body);
    if (!rest.success) return { ...toolError("UNREACHABLE").result };
    const built = {
      ...rest.data,
      reasons: rest.data.reasons.map((reason) => ({
        code: reason.code,
        message: cleanReasonMessage(reason.message),
      })),
    };
    const parsed = checkContactOutputSchema.safeParse(built);
    if (!parsed.success) return { ...toolError("UNREACHABLE").result };
    return ok(parsed.data);
  },
});

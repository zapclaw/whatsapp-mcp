/** Tool 2, whatsapp_list_numbers (plan M5.3). REST: GET /api/v1/send/numbers. */
import { z } from "zod";
import { mapApiFailure, toolError } from "../errors.js";
import { defineTool, ok, readOnlyAnnotations } from "./shared.js";

const QUALITY_RATINGS = ["GREEN", "YELLOW", "RED", "UNKNOWN"] as const;

const numberFields = <R extends z.ZodTypeAny>(qualityRating: R) => ({
  from: z.string(),
  phoneNumberId: z.string(),
  displayName: z.string().nullable(),
  label: z.string().nullable(),
  status: z.enum(["active", "in_review"]),
  qualityRating,
  messagingTier: z.string().nullable(),
  coexistence: z.boolean(),
  registrationPending: z.boolean(),
  restriction: z.object({
    active: z.boolean(),
    until: z.string().nullable(),
    blocks: z.array(z.enum(["free_form", "templates", "all"])),
  }),
  canSend: z.boolean(),
  cannotSendReason: z.string().nullable(),
});

/** What the tool answers: the rating is always one of the four words. */
export const listNumbersOutputSchema = z.object({
  numbers: z.array(z.object(numberFields(z.enum(QUALITY_RATINGS)))),
});

/**
 * What the REST API may send. A number whose Meta health was never read has
 * qualityRating null; the tool shows it as UNKNOWN (the API stays as it is).
 */
const listNumbersApiSchema = z.object({
  numbers: z.array(
    z.object(
      numberFields(
        z
          .enum(QUALITY_RATINGS)
          .nullable()
          .transform((rating) => rating ?? "UNKNOWN"),
      ),
    ),
  ),
});

export const listNumbersTool = defineTool({
  name: "whatsapp_list_numbers",
  title: "List WhatsApp numbers",
  description:
    "Lists the WhatsApp numbers this connection may send from, with each number's health: status, Meta quality rating (GREEN, YELLOW, RED), messaging tier, whether the number also runs in the WhatsApp Business app (Coexistence), and any Meta restriction with its end date. canSend is false, with a reason, when the number cannot send right now. Changes nothing.",
  scope: "account:read",
  annotations: readOnlyAnnotations(false),
  inputSchema: z.strictObject({}),
  outputSchema: listNumbersOutputSchema,
  async handler(_args, ctx) {
    const res = await ctx.client.request<unknown>({
      method: "GET",
      path: "/api/v1/send/numbers",
      tool: "whatsapp_list_numbers",
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    });
    if (!res.ok) return { ...mapApiFailure(res).result };
    const parsed = listNumbersApiSchema.safeParse(res.body);
    if (!parsed.success) return { ...toolError("UNREACHABLE").result };
    return ok(parsed.data);
  },
});

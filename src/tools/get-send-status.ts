/** Tool 11, whatsapp_get_send_status (plan M5.3). REST: GET /api/v1/send/status/{id}. */
import { z } from "zod";
import { mapApiFailure, toolError } from "../errors.js";
import { defineTool, ok, readOnlyAnnotations } from "./shared.js";

export const getSendStatusOutputSchema = z.object({
  id: z.string(),
  kind: z.enum(["message", "held_send"]),
  status: z.enum([
    "held",
    "rejected",
    "expired",
    "superseded",
    "cancelled",
    "sent",
    "delivered",
    "read",
    "failed",
    "indeterminate",
  ]),
  messageId: z.string().nullable(),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
  updatedAt: z.string(),
});

export const getSendStatusTool = defineTool({
  name: "whatsapp_get_send_status",
  title: "Check a send",
  description:
    "Returns the current state of a message or held send returned by a ZapClaw send tool: held for approval, rejected, expired, sent, delivered, read or failed, with the reason when it failed. Changes nothing.",
  scope: "account:read",
  annotations: readOnlyAnnotations(false),
  inputSchema: z.strictObject({
    id: z
      .string()
      .regex(/^(msg|hold)_[0-9a-f-]{36}$/)
      .describe("The id returned by a send tool: msg_... for a message or hold_... for a held send."),
  }),
  outputSchema: getSendStatusOutputSchema,
  async handler(args, ctx) {
    // The pattern admits only the prefix, hex digits and hyphens, so the id is safe in a path.
    const res = await ctx.client.request<unknown>({
      method: "GET",
      path: `/api/v1/send/status/${args.id}`,
      tool: "whatsapp_get_send_status",
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    });
    if (!res.ok) return { ...mapApiFailure(res, { args }).result };
    const parsed = getSendStatusOutputSchema.safeParse(res.body);
    if (!parsed.success) return { ...toolError("UNREACHABLE").result };
    return ok(parsed.data);
  },
});

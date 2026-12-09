/**
 * Tool 10, whatsapp_mark_read (plan M5.3). REST: `POST /api/v1/send/read`, or
 * `POST /api/v1/send/typing` when `typing` is true.
 *
 * It is a write that is safe to repeat: a read receipt for a message already read changes
 * nothing, so the tool is annotated idempotent and sends no Idempotency-Key. It is visible to the
 * contact and cannot be taken back, so it is annotated destructive too. It is never billed, and it
 * counts toward a fixed 600 per hour per credential instead of the send caps (plan M5.3). It
 * carries no confirmation hint in assistant mode.
 *
 * The REST routes take the sending number as `from`, the number that received the message. When
 * the model leaves it out, `resolveFrom` of send-text.ts looks it up the same way the send tools do.
 *
 * `messageId` is either a stored message id (`msg_` and a UUID) or a WhatsApp message id
 * (`wamid.` and its characters). It travels in the JSON body, never in a path, and the pattern
 * admits no character that could end a JSON string or leave the field. For an agent key the
 * backend resolves it to an inbound message of the same client and number, or answers NOT_FOUND.
 */
import { z } from "zod";
import { mapApiFailure } from "../errors.js";
import { resolveFrom } from "./send-text.js";
import { defineTool, fromSchema, markReadAnnotations, ok } from "./shared.js";

/** The ids the tool accepts: msg_<uuid> or a wamid (plan M5.3 tool 10). */
export const MESSAGE_ID_PATTERN = /^(msg_[0-9a-f-]{36}|wamid\.[A-Za-z0-9+/=_-]{10,190})$/;

export const markReadOutputSchema = z.object({
  ok: z.literal(true),
  messageId: z.string(),
  typing: z.boolean(),
});

export const markReadTool = defineTool({
  name: "whatsapp_mark_read",
  title: "Mark a message as read",
  description:
    "Marks one message from a contact as read (blue ticks on the contact's phone) and can also show a typing indicator, which disappears after about 25 seconds or when a reply is sent. Takes the id from whatsapp_read_conversation or the WhatsApp message id (wamid) from a ZapClaw webhook. Visible to the contact and not billed.",
  scope: "messages:send",
  annotations: markReadAnnotations(),
  inputSchema: z.strictObject({
    from: fromSchema.optional(),
    messageId: z
      .string()
      .max(200)
      .regex(MESSAGE_ID_PATTERN)
      .describe(
        "The message to mark as read: its msg_... id from whatsapp_read_conversation, or the WhatsApp message id (wamid.) of an inbound message.",
      ),
    typing: z
      .boolean()
      .default(false)
      .describe("When true, also show the typing indicator to the contact; it clears after about 25 seconds."),
  }),
  outputSchema: markReadOutputSchema,
  async handler(args, ctx) {
    const resolved = await resolveFrom(args.from, ctx);
    if ("result" in resolved) return resolved.result;
    const res = await ctx.client.request<unknown>({
      method: "POST",
      path: args.typing ? "/api/v1/send/typing" : "/api/v1/send/read",
      body: { from: resolved.from, messageId: args.messageId },
      tool: "whatsapp_mark_read",
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    });
    if (!res.ok) return { ...mapApiFailure(res, { args }).result };
    return ok({ ok: true, messageId: args.messageId, typing: args.typing });
  },
});

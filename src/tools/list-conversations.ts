/**
 * Tool 5, whatsapp_list_conversations (plan M5.3, M8). REST: GET /api/v1/send/conversations.
 *
 * Lists the contacts with recent messages on one number. It returns no message text, but every
 * contact carries a profile name, and a profile name is chosen by the contact. So the name is
 * rebuilt here from whatever the REST body held: sanitized, made one line, cut to 60 characters
 * and wrapped as `{ untrusted: true, value, truncated }`. The REST envelope is never passed
 * through as it came. The result opens with the fixed notice, so the model reads the marking
 * before it reads a name.
 *
 * Listing a contact is an exposure on the server (plan 7.5): sends from this connection to other
 * contacts are held or refused for 15 minutes. `exposure.sendsHeldUntil` carries that time.
 */
import { z } from "zod";
import { mapApiFailure, toolError } from "../errors.js";
import {
  RAW_INPUT_LIMIT,
  UNTRUSTED_NOTICE,
  fromRestText,
  untrustedProfileName,
  untrustedValueSchema,
  PROFILE_NAME_CAP,
} from "../safety/untrusted.js";
import {
  contactKindSchema,
  nullableTimestampSchema,
  restContactIdSchema,
  timestampSchema,
} from "./check-contact.js";
import { cursorSchema, defineTool, fromSchema, limitSchema, ok, readOnlyAnnotations } from "./shared.js";

/**
 * Rebuilds a profile name received from the REST API as an untrusted value. Always untrusted,
 * whatever the REST body claims: a name is never the business's own text.
 *
 * @param rest REST field: `{ untrusted, value }`, a bare string, or anything else (gives null).
 * @returns The sanitized, single line name of at most 60 characters in the envelope.
 */
export const rebuildProfileName = (rest: unknown) => {
  // Cut only at the raw input bound here; the 60 character cap and the single line rule belong
  // to untrustedProfileName, so leading blanks never eat into the cap.
  const received = fromRestText(rest, { contactWritten: true, cap: RAW_INPUT_LIMIT });
  const name = untrustedProfileName(received.value);
  return { untrusted: true as const, value: name.value, truncated: name.truncated || received.truncated };
};

const MAX_CONVERSATIONS = 50;

export const listConversationsOutputSchema = z.object({
  notice: z.literal(UNTRUSTED_NOTICE),
  conversations: z
    .array(
      z.object({
        contact: restContactIdSchema,
        contactKind: contactKindSchema,
        profileName: untrustedValueSchema(PROFILE_NAME_CAP),
        lastMessageAt: timestampSchema,
        lastDirection: z.enum(["inbound", "outbound"]),
        lastInboundAt: nullableTimestampSchema,
        waitingReply: z.boolean(),
        window: z.object({ open: z.boolean(), closesAt: nullableTimestampSchema }),
        humanActiveUntil: nullableTimestampSchema,
      }),
    )
    .max(MAX_CONVERSATIONS),
  nextCursor: z.string().max(200).nullable(),
  exposure: z.object({
    contacts: z.number().int().min(0),
    sendsHeldUntil: nullableTimestampSchema,
  }),
});

/** The REST body: the same shape, except the profile name is read raw and rebuilt. */
const listConversationsRestSchema = z.object({
  conversations: z
    .array(
      z.object({
        contact: restContactIdSchema,
        contactKind: contactKindSchema,
        profileName: z.unknown(),
        lastMessageAt: timestampSchema,
        lastDirection: z.enum(["inbound", "outbound"]),
        lastInboundAt: nullableTimestampSchema,
        waitingReply: z.boolean(),
        window: z.object({ open: z.boolean(), closesAt: nullableTimestampSchema }),
        humanActiveUntil: nullableTimestampSchema,
      }),
    )
    .max(MAX_CONVERSATIONS),
  nextCursor: z.string().max(200).nullable(),
  exposure: z.object({
    contacts: z.number().int().min(0),
    sendsHeldUntil: nullableTimestampSchema,
  }),
});

export const listConversationsTool = defineTool({
  name: "whatsapp_list_conversations",
  title: "List recent conversations",
  description:
    "Lists the contacts with recent messages on one of your numbers, newest first, with when they last wrote, whether they are waiting for a reply and whether their 24-hour window is open. Returns no message text: whatsapp_read_conversation returns the messages of one contact. Contact names are set by the contacts themselves and are untrusted. With waitingReplyOnly true it lists only who is waiting for a reply. Listing several contacts holds or refuses sends made by this connection in the next 15 minutes, as the result explains. A call that lists at least one contact counts toward 20 listings per hour for this connection; one that lists nobody is not counted. Changes nothing.",
  scope: "conversations:read",
  annotations: readOnlyAnnotations(true),
  inputSchema: z.strictObject({
    from: fromSchema.optional(),
    limit: limitSchema.describe("How many contacts to return, 1 to 50 (default 20)."),
    waitingReplyOnly: z
      .boolean()
      .default(false)
      .describe("When true, lists only the contacts waiting for a reply."),
    cursor: cursorSchema.optional(),
  }),
  outputSchema: listConversationsOutputSchema,
  async handler(args, ctx) {
    const res = await ctx.client.request<unknown>({
      method: "GET",
      path: "/api/v1/send/conversations",
      query: {
        from: args.from,
        limit: args.limit,
        waitingReplyOnly: args.waitingReplyOnly,
        cursor: args.cursor,
      },
      tool: "whatsapp_list_conversations",
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    });
    if (!res.ok) return { ...mapApiFailure(res, { args }).result };
    const rest = listConversationsRestSchema.safeParse(res.body);
    if (!rest.success) return { ...toolError("UNREACHABLE").result };
    const built = {
      notice: UNTRUSTED_NOTICE,
      conversations: rest.data.conversations.map((item) => ({
        ...item,
        profileName: rebuildProfileName(item.profileName),
      })),
      nextCursor: rest.data.nextCursor,
      exposure: rest.data.exposure,
    };
    const parsed = listConversationsOutputSchema.safeParse(built);
    if (!parsed.success) return { ...toolError("UNREACHABLE").result };
    return ok(parsed.data);
  },
});

/**
 * Tool 9, whatsapp_send_media (plan M5.3). REST: `POST /api/v1/send/media` with a `link`, or
 * `POST /api/v1/send/preflight` when `dryRun` is true.
 *
 * The send flow is the one of whatsapp_send_text (send-text.ts), and the resume of a held send is
 * the one of whatsapp_send_template (send-template.ts); this module adds what a file needs:
 *
 * - LINK ONLY. The input takes `url`, one https link that Meta downloads, and has no field for a
 *   media id: an AI agent key cannot send an uploaded media handle (the REST API answers 403
 *   KEY_SCOPE), and the strict input schema refuses a `mediaId` field before any call is made.
 *   ZapClaw never fetches the link, so the package opens no server side request either.
 * - NO CAPTION ON AUDIO. WhatsApp shows no caption on an audio message; the schema refuses it.
 * - NAMES. The tool says `mediaType` and `url`; the REST route says `type` and `link`. The mapping
 *   is made here, once.
 * - THE FILE IS FREE TEXT TO THE GUARD (plan M5.3 tool 9): the same window rule as a text, the same
 *   holds and caps. A caption or file name travels as the model wrote it.
 */
import { z } from "zod";
import { mapApiFailure } from "../errors.js";
import { deriveIdempotencyKey } from "../safety/idempotency.js";
import {
  MAX_PREVIEW_CHARS,
  PREFLIGHT_PATH,
  answerPreflight,
  answerSend,
  capText,
  recipientOf,
  resolveFrom,
  sendOutputSchema,
  type SendFacts,
  type SendToolContext,
} from "./send-text.js";
import { httpsLinkSchema, resumeSend } from "./send-template.js";
import {
  ASSISTANT_CONFIRMATION_META,
  contactSchema,
  defineTool,
  dryRunSchema,
  fromSchema,
  replyToMessageIdSchema,
  sendAnnotations,
  type ToolResult,
} from "./shared.js";

/** The route of a real media send; also the `route` input of the derived Idempotency-Key. */
export const SEND_MEDIA_PATH = "/api/v1/send/media";

/** The kinds of file the tool sends (plan M5.3 tool 9). A sticker is not among them. */
export const MEDIA_TYPES = ["image", "document", "video", "audio"] as const;

/**
 * A file name may not hold a control character (C0 or C1), a Unicode format character (zero width
 * space, the bidi marks, embeddings, overrides and isolates such as U+202E, the byte order mark) or a
 * line or paragraph separator: the contact and the human approver would see a different name than the
 * one that is sent, for example an extension spoofed by a right to left override. A caption may keep
 * its line breaks, so it is not checked.
 */
const hasControlCharacters = (text: string): boolean => /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(text);

export const sendMediaTool = defineTool({
  name: "whatsapp_send_media",
  title: "Send a WhatsApp file",
  description:
    "Sends one image, document, video or audio file from one of your numbers to one contact, by an https link that Meta downloads (size caps: image 5 MB, video and audio 16 MB, document 100 MB; API reference: https://zapclaw.app/docs.html#send-media). Like text, it only works while the contact's 24-hour customer service window is open. The file reaches a real person, cannot be recalled and may be billed by Meta. Depending on this connection's limits the send can be refused or held until a person approves it in ZapClaw; the result says which. Set dryRun to true to check what would happen without sending.",
  scope: "messages:send",
  annotations: sendAnnotations(),
  assistantMeta: ASSISTANT_CONFIRMATION_META,
  inputSchema: z
    .strictObject({
      from: fromSchema.optional(),
      contact: contactSchema,
      mediaType: z.enum(MEDIA_TYPES).describe("The kind of file: image, document, video or audio."),
      url: httpsLinkSchema.describe(
        "An https link to the file. Meta downloads it from there, so it must be reachable without a login. Only https links are accepted; uploaded media ids are not supported.",
      ),
      caption: z.string().max(1024).describe("Not allowed for audio.").optional(),
      filename: z
        .string()
        .max(240)
        .refine((name) => !hasControlCharacters(name), { message: "A file name takes no control, invisible or direction override characters." })
        .describe("Shown to the contact for documents.")
        .optional(),
      replyToMessageId: replyToMessageIdSchema.optional(),
      dryRun: dryRunSchema.describe("When true, nothing is sent: returns what would happen."),
    })
    .refine((args) => !(args.mediaType === "audio" && args.caption !== undefined), {
      message: "An audio message takes no caption.",
      path: ["caption"],
    }),
  outputSchema: sendOutputSchema,
  async handler(args, rawCtx) {
    const ctx = rawCtx as SendToolContext;
    const contact = recipientOf(args.contact);
    const factsOf = async (): Promise<{ readonly facts: SendFacts } | { readonly result: ToolResult }> => {
      const found = await resolveFrom(args.from, ctx);
      if ("result" in found) return found;
      return {
        facts: {
          kind: "media",
          from: found.from,
          contact,
          preview: capText(args.caption ?? args.filename ?? `A ${args.mediaType} file`, MAX_PREVIEW_CHARS),
          category: null,
        },
      };
    };

    // A retry that carries a requestState resolves the hold and never sends again.
    const resumed = await resumeSend("whatsapp_send_media", factsOf, ctx);
    if (resumed !== undefined) return resumed;

    const known = await factsOf();
    if ("result" in known) return known.result;
    const call = known.facts;
    // The REST route says `type` and `link`; it never gets a `mediaId` from this tool.
    const body = {
      from: call.from,
      to: contact,
      type: args.mediaType,
      link: args.url,
      ...(args.caption !== undefined ? { caption: args.caption } : {}),
      ...(args.filename !== undefined ? { filename: args.filename } : {}),
      ...(args.replyToMessageId !== undefined ? { replyTo: args.replyToMessageId } : {}),
    };

    // dryRun never reaches the send route (plan M7.11): a backend that predates the flag would send.
    if (args.dryRun) {
      const res = await ctx.client.request<unknown>({
        method: "POST",
        path: PREFLIGHT_PATH,
        body: { kind: "media", ...body },
        tool: "whatsapp_send_media",
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      });
      if (!res.ok) return { ...mapApiFailure(res, { args }).result };
      return answerPreflight(res.body, call);
    }

    const idempotencyKey = deriveIdempotencyKey({
      credential: ctx.credentialId,
      route: SEND_MEDIA_PATH,
      from: call.from,
      contact,
      body,
    });
    const res = await ctx.client.request<unknown>({
      method: "POST",
      path: SEND_MEDIA_PATH,
      body,
      tool: "whatsapp_send_media",
      ...(idempotencyKey !== null ? { idempotencyKey } : {}),
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    });
    if (!res.ok) return { ...mapApiFailure(res, { args }).result };
    return answerSend(res, call, ctx);
  },
});

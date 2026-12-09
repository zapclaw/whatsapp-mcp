/**
 * Tool 8, whatsapp_send_template (plan M5.3). REST: `POST /api/v1/send/template`, or
 * `POST /api/v1/send/preflight` when `dryRun` is true.
 *
 * The send flow is the one of whatsapp_send_text (send-text.ts): a dry run goes to the preflight
 * route and never to the send route; a real send carries the derived Idempotency-Key; a 202 held
 * answer is validated by approval.ts and answered with `inputRequired` or with the approval link
 * and code; a refusal is a tool error from errors.ts; a retry that carries a requestState resolves
 * the hold and never sends again. This module reuses send-text.ts for the answers and adds what a
 * template needs:
 *
 * - WHAT THE MODEL NEVER WRITES. Meta's raw `components` format. The tool takes `variables`, and
 *   the backend builds the components from the stored template. The per variable length cap is
 *   the template's (plan M7.8); whatsapp_list_templates returns it as `maxLength` and the backend
 *   refuses a violation with TEMPLATE_VARIABLES_INVALID. The schema maxima below are outer bounds.
 * - THE HEADER LINK. `headerMediaUrl` must be one https link without credentials in it. Meta
 *   downloads it; ZapClaw never does.
 * - THE PREVIEW. The rendered message comes back in `preview` from the preflight (dry run) and
 *   from the send answer. When an answer has no summary, the preview names the template.
 *
 * This module also exports `httpsLinkSchema` and `resumeSend`, which whatsapp_send_media shares.
 */
import { z } from "zod";
import type { ApiResult } from "../api/client.js";
import { resumeHold } from "../approval.js";
import { mapApiFailure, toolError, type MappedError } from "../errors.js";
import { deriveIdempotencyKey } from "../safety/idempotency.js";
import { getSendStatusOutputSchema } from "./get-send-status.js";
import {
  MAX_PREVIEW_CHARS,
  PREFLIGHT_PATH,
  answerPreflight,
  answerSend,
  baseOutput,
  capText,
  messageToolId,
  recipientOf,
  resolveFrom,
  sendOutputSchema,
  type SendFacts,
  type SendOutput,
  type SendToolContext,
} from "./send-text.js";
import {
  ASSISTANT_CONFIRMATION_META,
  contactSchema,
  defineTool,
  dryRunSchema,
  fromSchema,
  hasControlCharacters,
  ok,
  sendAnnotations,
  type ToolResult,
} from "./shared.js";

/** The route of a real template send; also the `route` input of the derived Idempotency-Key. */
export const SEND_TEMPLATE_PATH = "/api/v1/send/template";

/** The longest file or header link, in characters (plan M5.3 tools 8 and 9). */
export const LINK_MAX_LENGTH = 2000;

/** True when the text is one https link with a host and no user name or password in it. */
const isPlainHttpsLink = (text: string): boolean => {
  try {
    const url = new URL(text);
    return url.protocol === "https:" && url.hostname !== "" && url.username === "" && url.password === "";
  } catch {
    return false;
  }
};

/**
 * An https link that Meta downloads (plan M7.8): https only, no space or control character, no
 * user name or password inside, at most 2,000 characters. ZapClaw never fetches it.
 */
export const httpsLinkSchema = z
  // Not z.url(): it silently drops tabs and line breaks from the value, so the text that was
  // checked would not be the text that is sent. The checks below refuse them instead.
  .string()
  .max(LINK_MAX_LENGTH)
  // The pattern is published in the tool's schema and each client compiles it with its own regex
  // engine, so it keeps to syntax they all share and refuses spaces only. The refinement after it,
  // which the schema does not carry, refuses control characters (C0 or C1), Unicode format
  // characters (zero width, bidi override and isolate marks such as U+202E) and line or paragraph
  // separators: the checked text is the sent text.
  .regex(/^https:\/\/\S+$/)
  .refine((text) => !hasControlCharacters(text), {
    message: "Expected a link without control, invisible or direction override characters.",
  })
  .refine(isPlainHttpsLink, { message: "Expected an https link without a user name or password." })
  .meta({ format: "uri" });

/**
 * A template variable value (plan M7.8): no control character (C0 or C1, so no newline or tab), no
 * line or paragraph separator and no run of more than four spaces (the ASCII space and the Unicode
 * spaces). The same rule as the backend renderer (templateRenderService CONTROL_RE and
 * SPACE_RUN_RE), refused here so the model gets the fault before any call is made.
 */
const VARIABLE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const VARIABLE_SPACE_RUN_RE = /[ \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]{5,}/;
const variableValue = (max: number) =>
  z
    .string()
    .max(max)
    .refine((value) => !VARIABLE_CONTROL_RE.test(value) && !VARIABLE_SPACE_RUN_RE.test(value), {
      message: "A variable value takes no newline, tab or other control character and no run of more than four spaces.",
    });

/** Plan M5.3 tool 8 `variables`: the outer bounds only; the template's own caps apply (plan M7.8). */
export const templateVariablesSchema = z
  .strictObject({
    header: z.array(variableValue(60)).max(1).optional(),
    body: z
      .union([
        z.array(variableValue(1024)).max(20),
        z
          .record(z.string().min(1).max(64), variableValue(1024))
          .refine((named) => Object.keys(named).length <= 20, { message: "At most 20 named variables." }),
      ])
      .optional(),
    buttons: z
      .array(
        z.strictObject({
          index: z.number().int().min(0).max(9),
          value: variableValue(2000),
        }),
      )
      .max(10)
      .optional(),
  })
  .describe(
    "The values of the template's variables, as listed by whatsapp_list_templates. header: the header variable, if any. body: one value per body variable, in order, or an object keyed by name for a template with named variables. buttons: the value of a button variable by button index. Each value must fit the maxLength listed for it, with no newline, tab or run of more than four spaces.",
  );

/** Maps the fault of a hold that ended without a send to a tool error. */
const endedHoldError = (status: string, error: { code: string; message: string } | null): MappedError => {
  const code = error === null ? "" : ` (${capText(error.code.replace(/[^A-Za-z0-9_.-]/g, ""), 64)})`;
  const text =
    status === "rejected"
      ? "A person rejected this send in ZapClaw. Nothing was sent."
      : status === "expired"
        ? "The approval time ran out before a person decided. Nothing was sent."
        : status === "failed"
          ? `The send was approved but failed${code}. Nothing was delivered.`
          : "This send was replaced or cancelled in ZapClaw. Nothing was sent.";
  return toolError("INVALID_ARGUMENT", { message: text, values: { error: text } });
};

/**
 * Resolves a retry that carries a requestState (approval.ts `resumeHold`): the hold's status now,
 * never a second send. Returns undefined when the request carries no state, so the caller goes on
 * with a normal call. `facts` is read only when there is something to answer. The same shape as
 * the resume of whatsapp_send_text, with the calling tool named for the X-ZapClaw-Tool header.
 */
export const resumeSend = async (
  tool: "whatsapp_send_template" | "whatsapp_send_media",
  facts: () => Promise<{ readonly facts: SendFacts } | { readonly result: ToolResult }>,
  ctx: SendToolContext,
): Promise<ToolResult | undefined> => {
  if (ctx.sdk === undefined || ctx.approval === undefined) return undefined;
  const resumed = await resumeHold<ApiResult<unknown>>(ctx.sdk, {
    codec: ctx.approval.codec,
    lookup: (holdId) =>
      ctx.client.request<unknown>({
        method: "GET",
        path: `/api/v1/send/status/hold_${holdId}`,
        tool,
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      }),
  });
  if (resumed === undefined) return undefined;
  const current = resumed.current;
  if (!current.ok) return { ...mapApiFailure(current).result };
  const status = getSendStatusOutputSchema.safeParse(current.body);
  if (!status.success) return { ...toolError("UNREACHABLE").result };
  const known = await facts();
  if ("result" in known) return known.result;
  const { status: state, messageId, error } = status.data;
  if (state === "held") {
    return ok({
      outcome: "held_for_approval",
      id: `hold_${resumed.holdId}`,
      ...baseOutput(known.facts, null, true),
      message:
        resumed.elicitation === "accept"
          ? "Still waiting for a person's approval in ZapClaw. Nothing was sent. Check again later with whatsapp_get_send_status."
          : "Still waiting for a person's approval in ZapClaw; the link and code were shown with the first answer. Nothing was sent. Check again later with whatsapp_get_send_status.",
    } satisfies SendOutput);
  }
  if (state === "sent" || state === "delivered" || state === "read" || state === "indeterminate") {
    return ok({
      outcome: state === "indeterminate" ? "indeterminate" : "sent",
      id: messageToolId(messageId),
      ...baseOutput(known.facts, null, true),
      message:
        state === "indeterminate"
          ? "The approved send may or may not have been delivered. Do not send it again; check whatsapp_get_send_status."
          : "A person approved this send and it went out.",
    } satisfies SendOutput);
  }
  return { ...endedHoldError(state, error).result };
};

export const sendTemplateTool = defineTool({
  name: "whatsapp_send_template",
  title: "Send a WhatsApp template",
  description:
    "Sends one approved template from one of your numbers to one contact. Templates are the only messages allowed outside the 24-hour window and the only way to message someone who has not written to this number. Fill every variable listed by whatsapp_list_templates within its maxLength; language is required. The message reaches a real person, cannot be recalled and is billed by Meta according to the template's category. Depending on this connection's limits the send can be refused or held until a person approves it in ZapClaw; the result says which. Set dryRun to true to see the rendered message and what would happen without sending.",
  scope: "messages:send",
  annotations: sendAnnotations(),
  assistantMeta: ASSISTANT_CONFIRMATION_META,
  inputSchema: z.strictObject({
    from: fromSchema.optional(),
    contact: contactSchema,
    templateName: z
      .string()
      .min(1)
      .max(512)
      .describe("The name of an approved template, as returned by whatsapp_list_templates."),
    language: z
      .string()
      .regex(/^[a-z]{2,3}(_[A-Z]{2})?$/)
      .describe("The template's language code, for example en_US or es_MX. Required."),
    variables: templateVariablesSchema.optional(),
    headerMediaUrl: httpsLinkSchema
      .describe(
        "An https link to the image, video or document of a template whose header is media. Meta downloads it; ZapClaw never does.",
      )
      .optional(),
    dryRun: dryRunSchema.describe("When true, nothing is sent: returns the rendered message and what would happen."),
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
          kind: "template",
          from: found.from,
          contact,
          preview: capText(`Template ${args.templateName} (${args.language})`, MAX_PREVIEW_CHARS),
          category: null,
        },
      };
    };

    // A retry that carries a requestState resolves the hold and never sends again.
    const resumed = await resumeSend("whatsapp_send_template", factsOf, ctx);
    if (resumed !== undefined) return resumed;

    const known = await factsOf();
    if ("result" in known) return known.result;
    const call = known.facts;
    const body = {
      from: call.from,
      to: contact,
      templateName: args.templateName,
      language: args.language,
      ...(args.variables !== undefined ? { variables: args.variables } : {}),
      ...(args.headerMediaUrl !== undefined ? { headerMediaUrl: args.headerMediaUrl } : {}),
    };

    // dryRun never reaches the send route (plan M7.11): a backend that predates the flag would send.
    if (args.dryRun) {
      const res = await ctx.client.request<unknown>({
        method: "POST",
        path: PREFLIGHT_PATH,
        body: { kind: "template", ...body },
        tool: "whatsapp_send_template",
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      });
      if (!res.ok) return { ...mapApiFailure(res, { args }).result };
      return answerPreflight(res.body, call);
    }

    const idempotencyKey = deriveIdempotencyKey({
      credential: ctx.credentialId,
      route: SEND_TEMPLATE_PATH,
      from: call.from,
      contact,
      body,
    });
    const res = await ctx.client.request<unknown>({
      method: "POST",
      path: SEND_TEMPLATE_PATH,
      body,
      tool: "whatsapp_send_template",
      ...(idempotencyKey !== null ? { idempotencyKey } : {}),
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    });
    if (!res.ok) return { ...mapApiFailure(res, { args }).result };
    return answerSend(res, call, ctx);
  },
});

/**
 * Tool 7, whatsapp_send_text (plan M5.3). REST: `POST /api/v1/send/text`, or
 * `POST /api/v1/send/preflight` when `dryRun` is true.
 *
 * A send reaches a real person and cannot be recalled, so this handler is built around five rules:
 *
 * 1. DRY RUN NEVER SENDS. `dryRun: true` goes to the preflight route with `kind: "text"` and no
 *    `Idempotency-Key`. The flag never travels in the send body: a backend that predates it would
 *    ignore the unknown field and send (plan M7.11).
 * 2. THE KEY IS DERIVED. A real send carries `Idempotency-Key` from safety/idempotency.ts
 *    (credential, route, number, contact, body), so a model that repeats itself, or a client that
 *    retries after a dropped connection, sends once. A replayed answer says `duplicate: true`.
 * 3. A HOLD IS NOT A FAILURE. A 202 held body is validated by approval.ts and answered with the
 *    approval link and code, or with `inputRequired` when the client can open the link itself.
 *    Nothing was sent. A retry that carries a requestState is resolved first, through the hold's
 *    status, and never sends again (M7.9).
 * 4. A REFUSAL IS A TOOL ERROR. A closed window, a cap, a restriction or an opt-out comes back as
 *    an `isError` result from errors.ts. Only a dry run reports `would_refuse` as an outcome.
 * 5. NOTHING IS GUESSED AFTER A SEND. When the answer of a send that went out lacks a field, the
 *    result is filled from the call's own arguments instead of failing, because an error after a
 *    send invites a second one. An unknown delivery that names no message has `id: null`.
 *
 * `from` is optional for the model. The REST send routes need it, so when it is missing the
 * handler asks `GET /api/v1/key` and uses the number only if the connection has exactly one.
 *
 * This module also exports the pieces the other send-side tools share: `SendToolContext`,
 * `resolveFrom`, `sendOutputSchema` and `parseAgentSummary`.
 */
import { z } from "zod";
import type { ApiResult } from "../api/client.js";
import { fetchKeyInfo } from "../api/keyInfo.js";
import {
  HeldBodyError,
  approvalFromHold,
  approvalHostModeFor,
  parseHeldForApproval,
  respondToHold,
  resumeHold,
  type Approval,
  type HeldForApproval,
} from "../approval.js";
import { mapApiFailure, toolError, type MappedError } from "../errors.js";
import { deriveIdempotencyKey } from "../safety/idempotency.js";
import type { ToolApproval } from "../server.js";
import { getSendStatusOutputSchema } from "./get-send-status.js";
import {
  ASSISTANT_CONFIRMATION_META,
  dryRunSchema,
  defineTool,
  fromSchema,
  contactSchema,
  ok,
  replyToMessageIdSchema,
  sendAnnotations,
  type ToolContext,
  type ToolResult,
} from "./shared.js";

/** The route of a real text send; also the `route` input of the derived Idempotency-Key. */
export const SEND_TEXT_PATH = "/api/v1/send/text";

/** The route of every dry run (plan M7.11). */
export const PREFLIGHT_PATH = "/api/v1/send/preflight";

/** The longest preview a result carries, in characters (plan M5.3, output of tools 7 to 9). */
export const MAX_PREVIEW_CHARS = 1000;

/** The longest refusal or note text a result carries, in characters. */
const MAX_NOTE_CHARS = 400;

/**
 * What a send-side tool handler may find on its context: the approval wiring that the server
 * factory adds (server.ts `ToolApproval`). Unit tests of a tool may leave it out, and the tool
 * then answers a hold with the approval link and code, never with an elicitation.
 */
export type SendToolContext = ToolContext & { readonly approval?: ToolApproval | undefined };

const holdReasonSchema = z.object({ code: z.string(), message: z.string() });

/** The output of tools 7, 8 and 9 (plan M5.3), published as JSON Schema 2020-12. */
export const sendOutputSchema = z.object({
  outcome: z.enum(["sent", "held_for_approval", "indeterminate", "would_send", "would_hold", "would_refuse"]),
  id: z.string().nullable(),
  duplicate: z.boolean(),
  from: z.string(),
  contact: z.string(),
  kind: z.enum(["text", "template", "media"]),
  preview: z.string().max(MAX_PREVIEW_CHARS),
  category: z.enum(["MARKETING", "UTILITY", "AUTHENTICATION"]).nullable(),
  // Null when the answer did not say (a held send has not been judged against the window).
  window: z.object({ open: z.boolean(), closesAt: z.string().nullable() }).nullable(),
  approval: z
    .object({
      url: z.string(),
      code: z.string(),
      expiresAt: z.string(),
      reasons: z.array(holdReasonSchema),
    })
    .nullable(),
  refusal: holdReasonSchema.nullable(),
  remaining: z
    .object({
      sendsThisHour: z.number(),
      sendsToday: z.number(),
      businessInitiatedToday: z.number(),
      newContactsToday: z.number(),
      thisContactThisHour: z.number(),
    })
    .nullable(),
  // Additive fields: why a dry run would hold, and one sentence on what happened and what to do.
  reasons: z.array(holdReasonSchema).optional(),
  message: z.string().optional(),
});

export type SendOutput = z.infer<typeof sendOutputSchema>;

const agentSummarySchema = z.object({
  kind: z.enum(["text", "template", "media"]),
  from: z.string(),
  contact: z.string(),
  preview: z.string(),
  category: z.enum(["MARKETING", "UTILITY", "AUTHENTICATION"]).nullable(),
  window: z.object({ open: z.boolean(), closesAt: z.string().nullable() }),
  remaining: sendOutputSchema.shape.remaining,
});

export type AgentSummary = z.infer<typeof agentSummarySchema>;

/** The `agent` object of a send or preflight answer, or null when it is absent or malformed. */
export const parseAgentSummary = (body: unknown): AgentSummary | null => {
  if (!isRecord(body)) return null;
  const parsed = agentSummarySchema.safeParse(body["agent"]);
  return parsed.success ? parsed.data : null;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Cuts a text to `max` characters, keeping whole code points. */
export const capText = (text: string, max: number): string => {
  const points = Array.from(text);
  return points.length <= max ? text : points.slice(0, max).join("");
};

const NOTE_CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

/** Server text for a model: control characters out, cut short. */
const cleanNote = (text: string): string => capText(text.replace(NOTE_CONTROL, " ").replace(/\s+/g, " ").trim(), MAX_NOTE_CHARS);

const invalidArgument = (message: string): { readonly result: ToolResult } => ({
  result: { ...toolError("INVALID_ARGUMENT", { message, values: { error: message } }).result },
});

/** The digits of a number written with spaces, dots, hyphens, parentheses and a leading plus. */
export const digitsOf = (value: string): string => value.replace(/[^0-9]/g, "");

/**
 * The recipient as the REST routes take it: a phone number as digits (the backend would strip
 * the separators anyway, and one spelling makes the derived key stable), a BSUID as it is.
 */
export const recipientOf = (contact: string): string => (/[A-Za-z]/.test(contact) ? contact.trim() : digitsOf(contact));

/** The wait for the key lookup that `resolveFrom` may need, in milliseconds. */
const KEY_LOOKUP_TIMEOUT_MS = 5000;

/**
 * The sending number as digits. A given `from` must hold 8 to 15 digits. When it is missing the
 * connection's own number list decides: exactly one number is used, anything else is an
 * INVALID_ARGUMENT that tells the model to pick from whatsapp_list_numbers.
 */
export const resolveFrom = async (
  given: string | undefined,
  ctx: ToolContext,
): Promise<{ readonly from: string } | { readonly result: ToolResult }> => {
  if (given !== undefined) {
    const digits = digitsOf(given);
    if (digits.length < 8 || digits.length > 15) {
      return invalidArgument("from must be a phone number of 8 to 15 digits in international format.");
    }
    return { from: digits };
  }
  const lookup = await fetchKeyInfo(ctx.client, {
    timeoutMs: KEY_LOOKUP_TIMEOUT_MS,
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
  });
  if (!lookup.ok) {
    if (lookup.failure.kind === "credential_invalid") {
      return { result: { ...toolError("CREDENTIAL_INVALID", { credential: ctx.client.credential }).result } };
    }
    if (lookup.failure.transient) return { result: { ...toolError("UNREACHABLE").result } };
    return invalidArgument("from is required: list the numbers with whatsapp_list_numbers and pass one.");
  }
  const numbers = lookup.info.numbers;
  if (numbers.length === 1) return { from: (numbers[0] as { from: string }).from };
  if (numbers.length === 0) return invalidArgument("This connection has no WhatsApp number it may send from.");
  return invalidArgument("from is required: this connection can use several numbers; pick one from whatsapp_list_numbers.");
};

/** `msg_` followed by the id of a stored message (the REST API writes the bare UUID). */
export const messageToolId = (id: unknown): string | null => {
  if (typeof id !== "string" || id === "") return null;
  return id.startsWith("msg_") ? id : `msg_${id}`;
};

/** The facts of a call that fill a result when the answer did not carry them. */
export interface SendFacts {
  readonly kind: "text" | "template" | "media";
  readonly from: string;
  readonly contact: string;
  readonly preview: string;
  readonly category: SendOutput["category"];
}

/** The common part of every result: the answer's own summary when it has one, the call's facts otherwise. */
export const baseOutput = (facts: SendFacts, summary: AgentSummary | null, duplicate: boolean) => ({
  duplicate,
  from: summary?.from ?? facts.from,
  contact: summary?.contact ?? facts.contact,
  kind: summary?.kind ?? facts.kind,
  preview: capText(summary?.preview ?? facts.preview, MAX_PREVIEW_CHARS),
  category: summary === null ? facts.category : summary.category,
  window: summary?.window ?? null,
  remaining: summary?.remaining ?? null,
  approval: null as SendOutput["approval"],
  refusal: null as SendOutput["refusal"],
});

const HELD_BODY_MESSAGE =
  "The held send answer did not meet the contract, so no approval link is shown. Nothing is known to have been sent; check whatsapp_get_send_status before trying again.";

const heldBodyError = (): ToolResult => ({ ...toolError("UNREACHABLE", { message: HELD_BODY_MESSAGE }).result });

/**
 * The answer of a send tool to a 202 held body: `inputRequired` when approval.ts says the client
 * can open the link itself, the approval link and code in the result otherwise.
 */
export const answerHold = async (
  body: unknown,
  facts: SendFacts,
  replayed: boolean,
  ctx: SendToolContext,
): Promise<ToolResult> => {
  let hold: HeldForApproval;
  let approval: Approval;
  try {
    if (ctx.approval !== undefined) {
      const response = await respondToHold({
        body,
        request: ctx.approval.request,
        codec: ctx.approval.codec,
        hostMode: ctx.approval.hostMode,
      });
      if (response.kind === "input_required") return response.result;
      hold = response.hold;
      approval = response.approval;
    } else {
      hold = parseHeldForApproval(body, approvalHostModeFor(ctx.client.baseUrl));
      approval = approvalFromHold(hold);
    }
  } catch (error) {
    if (error instanceof HeldBodyError) return heldBodyError();
    throw error;
  }
  const duplicate = hold.duplicate === true || replayed;
  return ok({
    outcome: "held_for_approval",
    id: `hold_${hold.holdId}`,
    ...baseOutput(facts, parseAgentSummary(body), duplicate),
    approval: { ...approval, reasons: approval.reasons.map((r) => ({ code: r.code, message: r.message })) },
    message: duplicate
      ? "This send is already waiting for a person's approval in ZapClaw. Show the user the approval link and the code; nothing was sent."
      : "Nothing was sent: a person must approve this send in ZapClaw. Show the user the approval link and the code, and ask them to check that the page shows the same code.",
  } satisfies SendOutput);
};

/** Maps the fault of a hold that ended without a send to a tool error. */
const endedHoldError = (status: string, error: { code: string; message: string } | null): MappedError => {
  const text =
    status === "rejected"
      ? "A person rejected this send in ZapClaw. Nothing was sent."
      : status === "expired"
        ? "The approval time ran out before a person decided. Nothing was sent."
        : status === "failed"
          ? `The send was approved but failed${error === null ? "" : ` (${cleanNote(error.code)})`}. Nothing was delivered.`
          : "This send was replaced or cancelled in ZapClaw. Nothing was sent.";
  return toolError("INVALID_ARGUMENT", { message: text, values: { error: text } });
};

/**
 * What a resumed retry knows about the held send. A requestState binds the hold id, the credential
 * and the expiry, not the tool or the payload, so the arguments of the retry may differ from the
 * send that was held (changed text, another contact, a state minted by another send tool). They
 * are therefore never shown as the held send's content: the strings are empty and the message
 * says the details are not repeated.
 */
const RESUMED_FACTS: SendFacts = { kind: "text", from: "", contact: "", preview: "", category: null };

const RESUME_NOTE =
  " This answer is about the earlier held send only; the arguments of this retry were not used and nothing from them was sent.";

/**
 * Resolves a retry that carries a requestState: the hold's status now, never a second send. The
 * answer carries the hold's status and id and leaves out the retry's own arguments (see
 * RESUMED_FACTS). Returns undefined when the request carries no state (a normal call).
 */
const resumeFromState = async (ctx: SendToolContext): Promise<ToolResult | undefined> => {
  if (ctx.sdk === undefined || ctx.approval === undefined) return undefined;
  const resumed = await resumeHold<ApiResult<unknown>>(ctx.sdk, {
    codec: ctx.approval.codec,
    lookup: (holdId) =>
      ctx.client.request<unknown>({
        method: "GET",
        path: `/api/v1/send/status/hold_${holdId}`,
        tool: "whatsapp_send_text",
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      }),
  });
  if (resumed === undefined) return undefined;
  const current = resumed.current;
  if (!current.ok) return { ...mapApiFailure(current).result };
  const status = getSendStatusOutputSchema.safeParse(current.body);
  if (!status.success) return { ...toolError("UNREACHABLE").result };
  const { status: state, messageId, error } = status.data;
  if (state === "held") {
    return ok({
      outcome: "held_for_approval",
      id: `hold_${resumed.holdId}`,
      ...baseOutput(RESUMED_FACTS, null, true),
      message:
        (resumed.elicitation === "accept"
          ? "Still waiting for a person's approval in ZapClaw. Nothing was sent. Check again later with whatsapp_get_send_status."
          : "Still waiting for a person's approval in ZapClaw; the link and code were shown with the first answer. Nothing was sent. Check again later with whatsapp_get_send_status.") +
        RESUME_NOTE,
    } satisfies SendOutput);
  }
  if (state === "sent" || state === "delivered" || state === "read" || state === "indeterminate") {
    return ok({
      outcome: state === "indeterminate" ? "indeterminate" : "sent",
      id: messageToolId(messageId),
      ...baseOutput(RESUMED_FACTS, null, true),
      message:
        (state === "indeterminate"
          ? "The approved send may or may not have been delivered. Do not send it again; check whatsapp_get_send_status."
          : "A person approved the held send and it went out.") + RESUME_NOTE,
    } satisfies SendOutput);
  }
  return { ...endedHoldError(state, error).result };
};

const WOULD_OUTCOMES = ["would_send", "would_hold", "would_refuse"] as const;

const isWouldOutcome = (value: unknown): value is (typeof WOULD_OUTCOMES)[number] =>
  typeof value === "string" && (WOULD_OUTCOMES as readonly string[]).includes(value);

/** The result of a preflight answer (or of a send route that answered as a dry run). */
export const answerPreflight = (body: unknown, facts: SendFacts): ToolResult => {
  if (!isRecord(body) || !isWouldOutcome(body["outcome"])) return { ...toolError("UNREACHABLE").result };
  const outcome = body["outcome"];
  const summary = parseAgentSummary(body);
  const reasonCodes = Array.isArray(body["reasons"]) ? body["reasons"].filter((r): r is string => typeof r === "string") : [];
  const refusalBody = isRecord(body["refusal"]) ? body["refusal"] : null;
  const refusalCode = refusalBody !== null && typeof refusalBody["code"] === "string" ? refusalBody["code"] : null;
  const refusalText = refusalBody !== null && typeof refusalBody["error"] === "string" ? cleanNote(refusalBody["error"]) : "";
  const out: SendOutput = {
    outcome,
    id: null,
    ...baseOutput(facts, summary, false),
    refusal:
      outcome === "would_refuse"
        ? { code: refusalCode ?? "REFUSED", message: refusalText === "" ? "The send would be refused." : refusalText }
        : null,
    message:
      outcome === "would_send"
        ? "Dry run: nothing was sent. This call would be sent."
        : outcome === "would_hold"
          ? "Dry run: nothing was sent. This call would wait for a person's approval in ZapClaw."
          : "Dry run: nothing was sent. This call would be refused.",
  };
  if (outcome === "would_hold") {
    out.reasons = reasonCodes.map((code) => ({ code, message: holdReasonText(code) }));
  }
  return ok(out);
};

const HOLD_REASON_TEXT: Readonly<Record<string, string>> = {
  CROSS_CONTACT: "This connection read another contact's conversation in the last 15 minutes.",
  NEW_CONTACT: "This contact never wrote to this number.",
  MARKETING_OUTSIDE_WINDOW: "A MARKETING template outside the 24-hour window.",
  TEMPLATE_MOSTLY_VARIABLES: "Most of this template's text comes from variables.",
};

const holdReasonText = (code: string): string => HOLD_REASON_TEXT[code] ?? "A rule of this connection holds the send for a person.";

/**
 * What a model reads about a 202 DELIVERY_INDETERMINATE. The answer names no message when ZapClaw
 * could not record the send, so there is no id to look up; it names the wamid only when Meta had
 * accepted the message before that.
 */
const indeterminateText = (id: string | null, wamid: unknown): string => {
  if (id !== null) {
    return "Meta neither accepted nor refused this message, so it may have been delivered. Do not send it again; check whatsapp_get_send_status with this id.";
  }
  return typeof wamid === "string" && wamid !== ""
    ? "Meta accepted this message, but ZapClaw could not record it, so there is no id to check. Do not send it again: the contact would receive it twice."
    : "Meta neither accepted nor refused this message, so it may have been delivered. ZapClaw could not record it, so there is no id to check. Do not send it again: the contact could receive it twice.";
};

/** The answer of a real send (201, 200 or 202) turned into a result. */
export const answerSend = async (
  res: ApiResult<unknown> & { readonly ok: true },
  facts: SendFacts,
  ctx: SendToolContext,
): Promise<ToolResult> => {
  const body = res.body;
  if (isRecord(body) && isWouldOutcome(body["outcome"])) {
    // A dry-run-only credential: the route itself answers as a preflight.
    return answerPreflight(body, facts);
  }
  if (res.status === 202 && isRecord(body) && body["outcome"] === "held") {
    return answerHold(body, facts, res.replayed, ctx);
  }
  const message = isRecord(body) && isRecord(body["message"]) ? body["message"] : null;
  const id = message === null ? null : messageToolId(message["id"]);
  const summary = parseAgentSummary(body);
  // Before the check on the id: this answer may name no message, and an error would invite a second send.
  if (res.status === 202 && isRecord(body) && body["code"] === "DELIVERY_INDETERMINATE") {
    return ok({
      outcome: "indeterminate",
      id,
      ...baseOutput(facts, summary, res.replayed),
      message: indeterminateText(id, body["wamid"]),
    } satisfies SendOutput);
  }
  if (id === null) return { ...toolError("UNREACHABLE").result };
  // A text that went out was inside the window: the fallback says so when the answer did not.
  const base = baseOutput(facts, summary, res.replayed);
  return ok({
    outcome: "sent",
    id,
    ...base,
    window: base.window ?? { open: true, closesAt: null },
  } satisfies SendOutput);
};

export const sendTextOutputSchema = sendOutputSchema;

export const sendTextTool = defineTool({
  name: "whatsapp_send_text",
  title: "Send a WhatsApp text",
  description:
    "Sends one WhatsApp text message from one of your numbers to one contact. It only works while the contact's 24-hour customer service window is open (the contact wrote to this number in the last 24 hours); otherwise use whatsapp_send_template. The message reaches a real person's phone, cannot be recalled and may be billed by Meta. Depending on the limits set for this connection, the send can be refused or held until a person approves it in ZapClaw; the result says which. Set dryRun to true to check what would happen without sending.",
  scope: "messages:send",
  annotations: sendAnnotations(),
  assistantMeta: ASSISTANT_CONFIRMATION_META,
  inputSchema: z.strictObject({
    from: fromSchema.optional(),
    contact: contactSchema,
    text: z.string().min(1).max(4096).describe("The message text, 1 to 4,096 characters."),
    replyToMessageId: replyToMessageIdSchema.optional(),
    dryRun: dryRunSchema.describe("When true, nothing is sent: returns what would happen."),
  }),
  outputSchema: sendOutputSchema,
  async handler(args, rawCtx) {
    const ctx = rawCtx as SendToolContext;
    const contact = recipientOf(args.contact);
    const factsOf = async (): Promise<{ readonly facts: SendFacts } | { readonly result: ToolResult }> => {
      const found = await resolveFrom(args.from, ctx);
      if ("result" in found) return found;
      return {
        facts: { kind: "text", from: found.from, contact, preview: capText(args.text, MAX_PREVIEW_CHARS), category: null },
      };
    };

    // A retry that carries a requestState resolves the hold and never sends again.
    const resumed = await resumeFromState(ctx);
    if (resumed !== undefined) return resumed;

    const known = await factsOf();
    if ("result" in known) return known.result;
    const call = known.facts;
    const resolved = { from: call.from };
    const body = {
      from: resolved.from,
      to: contact,
      text: args.text,
      ...(args.replyToMessageId !== undefined ? { replyTo: args.replyToMessageId } : {}),
    };

    if (args.dryRun) {
      const res = await ctx.client.request<unknown>({
        method: "POST",
        path: PREFLIGHT_PATH,
        body: { kind: "text", ...body },
        tool: "whatsapp_send_text",
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      });
      if (!res.ok) return { ...mapApiFailure(res, { args }).result };
      return answerPreflight(res.body, call);
    }

    const idempotencyKey = deriveIdempotencyKey({
      credential: ctx.credentialId,
      route: SEND_TEXT_PATH,
      from: resolved.from,
      contact,
      body,
    });
    const res = await ctx.client.request<unknown>({
      method: "POST",
      path: SEND_TEXT_PATH,
      body,
      tool: "whatsapp_send_text",
      ...(idempotencyKey !== null ? { idempotencyKey } : {}),
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    });
    if (!res.ok) return { ...mapApiFailure(res, { args }).result };
    return answerSend(res, call, ctx);
  },
});

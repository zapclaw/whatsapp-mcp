/**
 * What a send tool answers when the REST API holds the send for a person's approval (plan M3,
 * M7.9, M14).
 *
 * The decision itself happens only in the ZapClaw dashboard. This module chooses how the client
 * learns about it, by protocol era and transport:
 *
 * | Era    | Transport | Client declared URL elicitation | Answer                                      |
 * |--------|-----------|---------------------------------|---------------------------------------------|
 * | modern | stdio     | yes                             | inputRequired with an elicitUrl request     |
 * | modern | http      | yes                             | inputRequired with an elicitUrl request     |
 * | legacy | stdio     | yes                             | inputRequired; the SDK legacy shim turns it |
 * |        |           |                                 | into a real URL mode elicitation/create     |
 * | legacy | http      | any                             | approval (url and code), never elicitation  |
 * | any    | any       | no                              | approval (url and code)                     |
 *
 * Legacy HTTP is served stateless (`legacy: 'stateless'`), so no session can carry a server to
 * client request: the server never attempts one there. Elsewhere the declared capabilities are
 * checked first, because the SDK answers an undeclared input request with -32021 (modern) or an
 * error result (legacy shim), and the approval link must reach the model either way.
 *
 * The inputRequired answer carries a requestState minted by ./safety/state.ts. When the client
 * comes back with it (the modern retry, or the shim's re-entry after the elicitation), the tool
 * handler calls {@link resumeHold}, which resolves the hold's state at that moment through a
 * lookup the caller supplies (GET /api/v1/send/status/hold_<id> with the same credential).
 *
 * The approval URL is never taken on trust: in production it must be exactly
 * https://app.zapclaw.app/approvals/<holdId> (APPROVAL_URL_PUBLIC_PATTERN of the send-guard
 * contract); a local API run also accepts the developer hosts of the internal pattern. A body
 * that does not meet the contract is refused with {@link HeldBodyError}, so a look-alike link
 * never reaches the person through this package.
 */
import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  inputRequired,
  type ClientCapabilities,
  type InputRequiredResult,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { HOLD_ID_PATTERN, type HoldStateCodec } from "./safety/state.js";

/** The protocol era of a request: 2025 family (`legacy`) or 2026-07-28 and later (`modern`). */
export type ProtocolEra = "legacy" | "modern";

/** How the client reaches this server. */
export type ApprovalTransport = "stdio" | "http";

/** Which approval URLs are accepted: production only, or also developer hosts. */
export type ApprovalHostMode = "production" | "local";

/** The only origin of a production approval URL. */
export const APPROVAL_ORIGIN = "https://app.zapclaw.app";

/** The first protocol revision of the modern era; revisions are ISO dates, so they sort. */
export const FIRST_MODERN_PROTOCOL_VERSION = "2026-07-28";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** The public approval URL: production host only (send-guard APPROVAL_URL_PUBLIC_PATTERN). */
export const APPROVAL_URL_PUBLIC_PATTERN = new RegExp(`^https://app\\.zapclaw\\.app/approvals/${UUID}$`);

/**
 * The developer branches of the send-guard internal APPROVAL_URL_PATTERN: http or https on
 * localhost, 127.0.0.1 or [::1], with no port or a port other than the scheme default.
 */
export const APPROVAL_URL_LOCAL_PATTERN = new RegExp(
  "^(http://(localhost|127\\.0\\.0\\.1|\\[::1\\])(:([1-9]|[1-79][0-9]|8[1-9]|[1-9][0-9]{2,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5]))?" +
    "|https://(localhost|127\\.0\\.0\\.1|\\[::1\\])(:([1-9][0-9]?|[1-35-9][0-9]{2}|4[0-35-9][0-9]|44[0-24-9]|[1-9][0-9]{3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5]))?)" +
    `/approvals/${UUID}$`,
);

/** A hold code: four characters from a 32 letter alphabet without 0, 1, I and O. */
export const HOLD_CODE_PATTERN = /^[2-9A-HJ-NP-Z]{4}$/;

/** ISO 8601 UTC, as the REST API writes times. */
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** Every rule that can hold a send, in step order (send-guard HOLD_REASONS). */
export const HOLD_REASON_CODES = [
  "CROSS_CONTACT",
  "NEW_CONTACT",
  "MARKETING_OUTSIDE_WINDOW",
  "TEMPLATE_MOSTLY_VARIABLES",
] as const;

export type HoldReasonCode = (typeof HOLD_REASON_CODES)[number];

/** Plain language for each hold reason, shown to the model next to the code. */
export const HOLD_REASON_MESSAGES: Readonly<Record<HoldReasonCode, string>> = {
  CROSS_CONTACT:
    "This connection read another contact's conversation in the last 15 minutes, so a person checks this send before it goes out.",
  NEW_CONTACT: "This contact never wrote to this number, so a first message waits for a person's approval.",
  MARKETING_OUTSIDE_WINDOW:
    "A MARKETING template outside the 24-hour customer service window waits for a person's approval.",
  TEMPLATE_MOSTLY_VARIABLES:
    "Most of this template's text comes from variables, so outside the 24-hour window a person approves it.",
};

/** The key of the single input request of an approval inputRequired answer. */
export const APPROVAL_INPUT_KEY = "approval";

/** The 202 body of a held send (send-guard HeldForApproval), after validation. */
export interface HeldForApproval {
  readonly outcome: "held";
  readonly holdId: string;
  readonly code: string;
  readonly approvalUrl: string;
  readonly expiresAt: string;
  readonly reasons: readonly HoldReasonCode[];
  readonly duplicate?: boolean;
}

/** The `approval` field of the send tools' output (plan M5.3, tools 7 to 9). */
export interface Approval {
  readonly url: string;
  readonly code: string;
  readonly expiresAt: string;
  readonly reasons: readonly { readonly code: HoldReasonCode; readonly message: string }[];
}

/** Why a held body was refused. Never carries a value from the body. */
export type HeldBodyErrorReason =
  | "not_object"
  | "outcome"
  | "hold_id"
  | "code"
  | "approval_url"
  | "expires_at"
  | "reasons"
  | "duplicate";

/** Thrown when a 202 held body does not meet the contract. The send tool reports it as an error. */
export class HeldBodyError extends Error {
  readonly code = "HELD_BODY_INVALID";
  readonly reason: HeldBodyErrorReason;

  constructor(reason: HeldBodyErrorReason) {
    super(`The held send answer does not meet the contract (${reason}).`);
    this.name = "HeldBodyError";
    this.reason = reason;
  }
}

/** The facts about one request that decide the approval path. */
export interface ApprovalRequest {
  readonly era: ProtocolEra;
  readonly transport: ApprovalTransport;
  /** The capabilities the client declared, or undefined when none are known. */
  readonly clientCapabilities: ClientCapabilities | undefined;
}

/** How the client learns about a hold. */
export type ApprovalPath = "elicit_url" | "approval";

/** What a send tool answers for a held send. */
export type HoldResponse =
  | {
      /** Return `result` from the tool handler as it is. */
      readonly kind: "input_required";
      readonly result: InputRequiredResult;
      readonly approval: Approval;
      readonly hold: HeldForApproval;
    }
  | {
      /** Put `approval` in the tool result (structuredContent and the text block). */
      readonly kind: "approval";
      readonly approval: Approval;
      readonly hold: HeldForApproval;
    };

/** What the client did with the approval elicitation, when it answered one. */
export type ElicitationAction = "accept" | "decline" | "cancel";

/** A retry that carried a valid requestState, resolved to the hold's current state. */
export interface ResumedHold<T> {
  readonly holdId: string;
  /** What the caller's lookup returned for the hold, now. */
  readonly current: T;
  /** The client's answer to the elicitation, or null when the retry carried none. */
  readonly elicitation: ElicitationAction | null;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Local developer hosts: only these make an API run local. */
const LOCAL_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** `local` when the REST API base URL is on a developer host, `production` otherwise. */
export const approvalHostModeFor = (apiUrl: string): ApprovalHostMode => {
  try {
    return LOCAL_HOSTS.has(new URL(apiUrl).hostname) ? "local" : "production";
  } catch {
    return "production";
  }
};

/** Whether `url` is an acceptable approval URL of `holdId` in this host mode. */
export const isValidApprovalUrl = (url: unknown, holdId: string, hostMode: ApprovalHostMode): boolean => {
  if (typeof url !== "string" || !HOLD_ID_PATTERN.test(holdId)) return false;
  const suffix = `/approvals/${holdId}`;
  if (url === `${APPROVAL_ORIGIN}${suffix}`) return APPROVAL_URL_PUBLIC_PATTERN.test(url);
  return hostMode === "local" && url.endsWith(suffix) && APPROVAL_URL_LOCAL_PATTERN.test(url);
};

/**
 * Validates a 202 held body and keeps only the contract's fields. Unknown extra fields are
 * dropped (public contracts grow additively), never forwarded.
 */
export const parseHeldForApproval = (body: unknown, hostMode: ApprovalHostMode = "production"): HeldForApproval => {
  if (!isPlainObject(body)) throw new HeldBodyError("not_object");
  if (body["outcome"] !== "held") throw new HeldBodyError("outcome");
  const holdId = body["holdId"];
  if (typeof holdId !== "string" || !HOLD_ID_PATTERN.test(holdId)) throw new HeldBodyError("hold_id");
  const code = body["code"];
  if (typeof code !== "string" || !HOLD_CODE_PATTERN.test(code)) throw new HeldBodyError("code");
  const approvalUrl = body["approvalUrl"];
  if (!isValidApprovalUrl(approvalUrl, holdId, hostMode)) throw new HeldBodyError("approval_url");
  const expiresAt = body["expiresAt"];
  if (typeof expiresAt !== "string" || !ISO_UTC_PATTERN.test(expiresAt) || Number.isNaN(Date.parse(expiresAt))) {
    throw new HeldBodyError("expires_at");
  }
  const rawReasons = body["reasons"];
  if (!Array.isArray(rawReasons) || rawReasons.length === 0) throw new HeldBodyError("reasons");
  const seen = new Set<string>();
  for (const reason of rawReasons) {
    if (typeof reason !== "string" || !(HOLD_REASON_CODES as readonly string[]).includes(reason) || seen.has(reason)) {
      throw new HeldBodyError("reasons");
    }
    seen.add(reason);
  }
  const reasons = HOLD_REASON_CODES.filter((r) => seen.has(r));
  const duplicate = body["duplicate"];
  if (duplicate !== undefined && typeof duplicate !== "boolean") throw new HeldBodyError("duplicate");
  return {
    outcome: "held",
    holdId,
    code,
    approvalUrl: approvalUrl as string,
    expiresAt,
    reasons,
    ...(duplicate === undefined ? {} : { duplicate }),
  };
};

/** The tool output's `approval` field for a validated hold. */
export const approvalFromHold = (hold: HeldForApproval): Approval => ({
  url: hold.approvalUrl,
  code: hold.code,
  expiresAt: hold.expiresAt,
  reasons: hold.reasons.map((code) => ({ code, message: HOLD_REASON_MESSAGES[code] })),
});

/** The text of the URL elicitation: what to do, and the code to check on the page. */
export const approvalElicitationMessage = (code: string): string =>
  `A WhatsApp send is waiting for a person's approval in ZapClaw. Open the page to approve or reject it, and check that the page shows the code ${code} before you decide.`;

/** The envelope keys of a modern request, read without trusting their shape. */
const envelopeOf = (ctx: ServerContext): Record<string, unknown> | undefined => {
  const envelope: unknown = ctx.mcpReq.envelope;
  return isPlainObject(envelope) ? envelope : undefined;
};

/**
 * The era of the request being handled: modern when its per-request envelope names a protocol
 * version of 2026-07-28 or later, legacy otherwise. The SDK validates the envelope before the
 * handler runs; a caller that already knows the era (the HTTP factory gets it) may skip this.
 */
export const requestEra = (ctx: ServerContext): ProtocolEra => {
  const version = envelopeOf(ctx)?.[PROTOCOL_VERSION_META_KEY];
  return typeof version === "string" && version >= FIRST_MODERN_PROTOCOL_VERSION ? "modern" : "legacy";
};

/**
 * The client capabilities that apply to this request. Modern: the request's own envelope, never
 * a connection value. Legacy: what the client declared at `initialize`, which the caller reads
 * from the server instance (`server.server.getClientCapabilities()`).
 */
export const declaredClientCapabilities = (
  ctx: ServerContext,
  era: ProtocolEra,
  legacyCapabilities?: ClientCapabilities,
): ClientCapabilities | undefined => {
  if (era === "legacy") return isPlainObject(legacyCapabilities) ? legacyCapabilities : undefined;
  const declared = envelopeOf(ctx)?.[CLIENT_CAPABILITIES_META_KEY];
  return isPlainObject(declared) ? (declared as ClientCapabilities) : undefined;
};

/**
 * Whether the client declared URL mode elicitation: `elicitation.url` present as an object. A
 * bare `elicitation: {}` means form mode only (the 2025 reading), so it does not count.
 */
export const supportsUrlElicitation = (capabilities: ClientCapabilities | undefined): boolean => {
  if (!isPlainObject(capabilities)) return false;
  const elicitation: unknown = (capabilities as Record<string, unknown>)["elicitation"];
  return isPlainObject(elicitation) && isPlainObject(elicitation["url"]);
};

/** Builds the request facts from a handler context. */
export const approvalRequestFor = (
  ctx: ServerContext,
  options: { transport: ApprovalTransport; era?: ProtocolEra; legacyCapabilities?: ClientCapabilities },
): ApprovalRequest => {
  const era = options.era ?? requestEra(ctx);
  return {
    era,
    transport: options.transport,
    clientCapabilities: declaredClientCapabilities(ctx, era, options.legacyCapabilities),
  };
};

/** The approval path of a request (the table of the module comment). */
export const chooseApprovalPath = (request: ApprovalRequest): ApprovalPath => {
  const { era, transport } = request;
  // Legacy HTTP is stateless: no session can carry the round trip, whatever was declared.
  const canElicit = (era === "modern" && (transport === "stdio" || transport === "http")) ||
    (era === "legacy" && transport === "stdio");
  return canElicit && supportsUrlElicitation(request.clientCapabilities) ? "elicit_url" : "approval";
};

/**
 * The answer of a send tool to a 202 held body. Validates the body (throws HeldBodyError), then
 * either returns an inputRequired result with an elicitUrl request and a requestState minted
 * for this credential, or the approval link and code for the tool result.
 */
export const respondToHold = async (options: {
  readonly body: unknown;
  readonly request: ApprovalRequest;
  readonly codec: HoldStateCodec;
  readonly hostMode?: ApprovalHostMode;
}): Promise<HoldResponse> => {
  const hold = parseHeldForApproval(options.body, options.hostMode ?? "production");
  const approval = approvalFromHold(hold);
  if (chooseApprovalPath(options.request) !== "elicit_url") {
    return { kind: "approval", approval, hold };
  }
  const requestState = await options.codec.mint(hold.holdId);
  const result = inputRequired({
    inputRequests: {
      [APPROVAL_INPUT_KEY]: inputRequired.elicitUrl({
        message: approvalElicitationMessage(hold.code),
        url: hold.approvalUrl,
      }),
    },
    requestState,
  });
  return { kind: "input_required", result, approval, hold };
};

/** Reads the client's answer to the approval elicitation, accepting only the three actions. */
const elicitationActionOf = (ctx: ServerContext): ElicitationAction | null => {
  const responses: unknown = ctx.mcpReq.inputResponses;
  if (!isPlainObject(responses)) return null;
  const response = responses[APPROVAL_INPUT_KEY];
  if (!isPlainObject(response)) return null;
  const action = response["action"];
  return action === "accept" || action === "decline" || action === "cancel" ? action : null;
};

/**
 * Handles a retry that carries a requestState: verifies it (again, if the SDK seam already did)
 * against this credential and resolves the hold's current state through `lookup`. Returns
 * undefined when the request carries no state, so the handler goes on with a normal call. Any
 * invalid state throws the -32602 ProtocolError of ./safety/state.ts.
 *
 * Call it first in a send tool handler: a retry must never send again.
 */
export const resumeHold = async <T>(
  ctx: ServerContext,
  options: { readonly codec: HoldStateCodec; readonly lookup: (holdId: string) => Promise<T> },
): Promise<ResumedHold<T> | undefined> => {
  const raw: unknown = ctx.mcpReq.requestState<unknown>();
  if (raw === undefined) return undefined;
  // With the verify hook configured the seam hands over the decoded payload; without it the raw
  // wire string arrives and is verified here. Either way the payload is checked again.
  const state = typeof raw === "string" ? await options.codec.verify(raw, ctx) : options.codec.checkPayload(raw);
  const current = await options.lookup(state.holdId);
  return { holdId: state.holdId, current, elicitation: elicitationActionOf(ctx) };
};

/**
 * REST error to MCP tool error (plan M9, contract CT-16 `errors.json`).
 *
 * TWO RULES.
 * 1. A problem with the MCP credential itself is the only HTTP level failure. On the remote
 *    endpoint the caller answers 401 for the `credential` surface; this module only names it
 *    (`surface: "credential"`), it never produces an HTTP status. Over stdio it is a tool error
 *    with the same code.
 * 2. Everything else is a tool result with `isError: true` whose text is
 *    `{ "error": { code, message, retryable, retryAfter?, nextStep } }` and no
 *    `structuredContent`.
 *
 * WHY STATUSES ARE REMAPPED. Passed through, a REST 401 for Meta's code 190 (the customer's Meta
 * token expired), a 403 ACCOUNT_RESTRICTED or a 403 KEY_SCOPE would read to an MCP client as
 * "sign in again" or `insufficient_scope`. Here they become tool errors.
 *
 * HOW A REST ANSWER MAPS. By the pair (status, code): the first row whose `rest` list holds the
 * pair wins (code `null` stands for a body without a code). A pair listed nowhere is tried by
 * Meta's numeric code when the body carries one, and then falls back by status class: 5xx is
 * UNREACHABLE (retryable), 4xx is INVALID_ARGUMENT.
 *
 * WHOSE MESSAGE. The message is the error text of the REST body when it has one, and the row's
 * own message otherwise. A row marked `ownMessage` keeps its own over the REST text: the billing
 * refusals of the REST API invite an upgrade or a top up, and no text of this package does.
 *
 * WHICH CREDENTIAL. A failure of the API client names the kind of credential its request carried.
 * For an OAuth connection (the internal token of a grant) a row may give its own texts, because
 * the fix is not the one of an AI agent key: a grant widens only by authorizing the app again, and
 * connections are managed in Connected apps.
 *
 * The table below is the package's own copy of `contracts/mcp-rest/errors.json` (the package
 * never imports the monorepo). A contract test keeps both in step.
 *
 * Nothing here reads a header, URL or credential into its output: only the error text of the
 * body (cleaned and cut short) and fixed strings leave this module.
 */
import type { ApiFailure, Credential } from "./api/client.js";

/** Where an error shows up: a tool result, the credential check, or package startup. */
export type ErrorSurface = "tool_error" | "credential" | "package";

/** The fields of the error a model reads. */
export interface ToolErrorFields {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  /** Seconds (RATE_LIMITED) or an ISO 8601 UTC time (every other code). */
  readonly retryAfter?: number | string;
  readonly nextStep: string;
}

/** The JSON text of an error result. */
export interface ToolErrorBody {
  readonly error: ToolErrorFields;
}

/** An MCP tool result with `isError: true`. It never has `structuredContent`. */
export interface ToolErrorResult {
  readonly isError: true;
  readonly content: [{ readonly type: "text"; readonly text: string }];
}

export interface MappedError {
  readonly code: string;
  readonly surface: ErrorSurface;
  readonly body: ToolErrorBody;
  readonly result: ToolErrorResult;
}

export interface MapContext {
  /** The tool arguments, a second source for `{placeholders}` of a next step. */
  readonly args?: Readonly<Record<string, unknown>>;
  /** Test seam for the clock used to turn seconds into a time. */
  readonly now?: () => Date;
}

interface RestPair {
  readonly status: number;
  readonly code: string | null;
  readonly metaCode?: number;
}

interface ErrorRow {
  readonly code: string;
  readonly surface: ErrorSurface;
  readonly message: string;
  readonly retryable: boolean;
  /** Where the retry time comes from: a body field, the Retry-After header, or nothing. */
  readonly retryAt: "retryAfter" | "until" | "restrictedUntil" | "Retry-After" | null;
  readonly nextStep: string;
  /** Used when a `{placeholder}` of `nextStep` has no value. */
  readonly fallbackNextStep?: string;
  /** True when this message, not the error text of the REST body, is the one shown (see WHOSE MESSAGE). */
  readonly ownMessage?: boolean;
  /** The texts for an OAuth connection, when its fix differs from an agent key's (see WHICH CREDENTIAL). */
  readonly oauth?: OAuthTexts;
  readonly rest: readonly RestPair[];
}

/** What an OAuth connection reads instead of a row's texts. */
interface OAuthTexts {
  /** The message when the REST body gives none; the row's own message when absent. */
  readonly message?: string;
  readonly nextStep: string;
  /** Used when a `{placeholder}` of `nextStep` has no value; never the agent key's fallback. */
  readonly fallbackNextStep?: string;
}

const HOURS_24_SECONDS = 24 * 60 * 60;

const ROWS: readonly ErrorRow[] = [
  {
    code: "KEY_SETUP",
    surface: "package",
    message: "No usable ZapClaw AI agent key is set.",
    retryable: false,
    retryAt: null,
    nextStep:
      "Create an AI agent key at https://app.zapclaw.app/api-keys and set ZAPCLAW_API_KEY or ZAPCLAW_API_KEY_FILE.",
    rest: [{ status: 403, code: "AGENT_CREDENTIAL_REQUIRED" }],
  },
  {
    code: "CREDENTIAL_INVALID",
    surface: "credential",
    message: "The AI agent key is missing, invalid, revoked or expired.",
    retryable: false,
    retryAt: null,
    nextStep:
      "This AI agent key is missing, revoked or expired; create a new one or extend it at https://app.zapclaw.app/api-keys.",
    oauth: {
      message: "This OAuth connection was revoked or has expired.",
      nextStep:
        "Sign in to ZapClaw again from the MCP client. Connected apps are managed at https://app.zapclaw.app/settings/connected-apps.",
    },
    rest: [
      { status: 401, code: null },
      { status: 401, code: "KEY_EXPIRED" },
      { status: 401, code: "KEY_IN_URL" },
    ],
  },
  {
    code: "SCOPE_MISSING",
    surface: "tool_error",
    message: "This connection lacks a scope the tool needs.",
    retryable: false,
    retryAt: null,
    nextStep: "This connection lacks the scope {scope}; the account owner can add it to the key.",
    fallbackNextStep: "This connection lacks a scope this tool needs; the account owner can add it to the key.",
    // Connected apps only narrows a grant; the app widens it by authorizing again.
    oauth: {
      nextStep:
        "This connection lacks the scope {scope}; sign in to ZapClaw again from the MCP client and allow that permission. Connected apps at https://app.zapclaw.app/settings/connected-apps shows what each connection may do.",
      fallbackNextStep:
        "This connection lacks a scope this tool needs; sign in to ZapClaw again from the MCP client and allow that permission. Connected apps at https://app.zapclaw.app/settings/connected-apps shows what each connection may do.",
    },
    rest: [{ status: 403, code: "KEY_SCOPE" }],
  },
  {
    code: "CLIENT_ARCHIVED",
    surface: "tool_error",
    message: "This client is archived.",
    retryable: false,
    retryAt: null,
    nextStep:
      "This client is archived; the account owner can restore it at https://app.zapclaw.app, and the key works again at once.",
    rest: [{ status: 403, code: "CLIENT_ARCHIVED" }],
  },
  {
    code: "CLIENT_SUSPENDED",
    surface: "tool_error",
    message: "This client is suspended: the plan has no room for it.",
    retryable: false,
    retryAt: null,
    nextStep:
      "This client is suspended because the organization is over its plan's client limit; the account owner can see why in the ZapClaw dashboard.",
    rest: [{ status: 403, code: "CLIENT_SUSPENDED" }],
  },
  {
    code: "WINDOW_CLOSED",
    surface: "tool_error",
    message: "The 24-hour customer service window is closed.",
    retryable: false,
    retryAt: null,
    nextStep: "Send an approved template with whatsapp_send_template; list them with whatsapp_list_templates.",
    rest: [{ status: 422, code: "WINDOW_CLOSED", metaCode: 131047 }],
  },
  {
    code: "TEMPLATE_NOT_APPROVED",
    surface: "tool_error",
    message: "The template is not approved for sending.",
    retryable: false,
    retryAt: null,
    nextStep: "Pick a template from whatsapp_list_templates for this number and language.",
    rest: [
      { status: 400, code: "TEMPLATE_NOT_APPROVED" },
      { status: 400, code: "TEMPLATE_PAUSED", metaCode: 132015 },
      { status: 400, code: "TEMPLATE_DISABLED", metaCode: 132016 },
    ],
  },
  {
    code: "TEMPLATE_NOT_FOUND",
    surface: "tool_error",
    message: "No template with this name and language exists for this number.",
    retryable: false,
    retryAt: null,
    nextStep: "Pick a template from whatsapp_list_templates for this number and language.",
    rest: [{ status: 400, code: "TEMPLATE_NOT_FOUND", metaCode: 132001 }],
  },
  {
    code: "TEMPLATE_VARIABLES_INVALID",
    surface: "tool_error",
    message: "A template variable is missing or invalid.",
    retryable: false,
    retryAt: null,
    nextStep:
      "Template variable {variable} is invalid ({problem}); the longest value it accepts is {maxLength} characters, with no newline, tab or run of more than four spaces.",
    fallbackNextStep:
      "A template variable is missing or invalid; values have a length cap and take no newline, tab or run of more than four spaces.",
    rest: [
      { status: 400, code: "TEMPLATE_VARIABLES_INVALID" },
      { status: 400, code: "TEMPLATE_PARAMETER_COUNT_MISMATCH", metaCode: 132000 },
      { status: 400, code: "TEMPLATE_PARAMETER_FORMAT_MISMATCH", metaCode: 132012 },
    ],
  },
  {
    code: "TEMPLATE_SYNCING",
    surface: "tool_error",
    message: "Meta is still preparing this template.",
    retryable: true,
    retryAt: null,
    nextStep:
      "Meta is still preparing this template, because it is new or was not used for a week. Nothing was sent. Send it again in a few minutes.",
    rest: [{ status: 503, code: "TEMPLATE_SYNCING", metaCode: 134101 }],
  },
  {
    code: "CONTACT_OPTED_OUT",
    surface: "tool_error",
    message: "The contact stopped marketing messages from the business.",
    retryable: false,
    retryAt: null,
    nextStep:
      "This contact stopped marketing messages from the business; only UTILITY or AUTHENTICATION templates, or replies inside the window, can reach them.",
    rest: [{ status: 400, code: "CONTACT_OPTED_OUT", metaCode: 131050 }],
  },
  {
    code: "MARKETING_HELD_BY_META",
    surface: "tool_error",
    message: "Meta is holding marketing messages to this contact.",
    retryable: true,
    retryAt: "retryAfter",
    nextStep: "Meta is holding marketing messages to this contact; do not resend before {retryAfter}.",
    fallbackNextStep: "Meta is holding marketing messages to this contact; do not resend for 24 hours.",
    rest: [{ status: 400, code: "MARKETING_HELD_BY_META", metaCode: 131049 }],
  },
  {
    code: "MARKETING_MESSAGES_UNAVAILABLE",
    surface: "tool_error",
    message: "Meta takes the marketing templates of this account only through its Marketing Messages API.",
    retryable: false,
    retryAt: null,
    nextStep:
      "Meta takes the marketing templates of this account only through its Marketing Messages API, which needs the business to accept its terms. If that is not done, someone with full control of the business portfolio accepts them in WhatsApp Manager, in Overview, under Alerts. Then send again.",
    rest: [{ status: 400, code: "MARKETING_MESSAGES_UNAVAILABLE", metaCode: 131063 }],
  },
  {
    code: "MARKETING_FILTERED_BY_META",
    surface: "tool_error",
    message: "Meta did not deliver this marketing message because of the quality of the template.",
    retryable: false,
    retryAt: null,
    nextStep:
      "Meta did not deliver this marketing message to this person because of the quality of the template. A template that more people read and tap reaches more people. Do not repeat the same template to this person right away.",
    rest: [{ status: 400, code: "MARKETING_FILTERED_BY_META", metaCode: 131066 }],
  },
  {
    code: "HUMAN_ACTIVE",
    surface: "tool_error",
    message: "A person from the business is handling this conversation.",
    retryable: true,
    retryAt: "until",
    nextStep: "A person from the business is handling this conversation until {until}.",
    fallbackNextStep: "A person from the business is handling this conversation; try again later.",
    rest: [{ status: 422, code: "HUMAN_ACTIVE" }],
  },
  {
    code: "CROSS_CONTACT",
    surface: "tool_error",
    message: "This connection recently saw another contact's data.",
    retryable: true,
    retryAt: "retryAfter",
    nextStep:
      "This connection saw another contact's data in the last 15 minutes; sends to other contacts resume at {retryAfter}.",
    fallbackNextStep:
      "This connection saw another contact's data in the last 15 minutes; sends to other contacts resume after that.",
    rest: [{ status: 403, code: "CROSS_CONTACT" }],
  },
  {
    code: "NEW_CONTACT",
    surface: "tool_error",
    message: "This connection may not start a conversation with a new contact.",
    retryable: false,
    retryAt: null,
    nextStep:
      "This connection may not start a conversation with a contact who never wrote to this number; the account owner can change the rule in ZapClaw.",
    rest: [{ status: 403, code: "NEW_CONTACT" }],
  },
  {
    code: "MARKETING_OUTSIDE_WINDOW",
    surface: "tool_error",
    message: "This connection may not send marketing outside the 24-hour window.",
    retryable: false,
    retryAt: null,
    nextStep:
      "This connection may not send a MARKETING template outside the 24-hour window; the account owner can change the rule in ZapClaw.",
    rest: [{ status: 403, code: "MARKETING_OUTSIDE_WINDOW" }],
  },
  {
    code: "TEMPLATE_MOSTLY_VARIABLES",
    surface: "tool_error",
    message: "The template text is mostly variables.",
    retryable: false,
    retryAt: null,
    nextStep:
      "Outside the 24-hour window this connection may not send a template whose text is mostly variables; the account owner decides in ZapClaw.",
    rest: [{ status: 403, code: "TEMPLATE_MOSTLY_VARIABLES" }],
  },
  {
    code: "CAP_REACHED",
    surface: "tool_error",
    message: "A usage cap of this connection is reached.",
    retryable: true,
    retryAt: "retryAfter",
    nextStep: "The {scope} cap {cap} of {limit} is reached; it resets at {retryAfter}.",
    fallbackNextStep: "A usage cap of this connection is reached; try again later.",
    rest: [{ status: 429, code: "CAP_REACHED" }],
  },
  {
    code: "AGENT_SENDS_PAUSED",
    surface: "tool_error",
    message: "AI sends are paused.",
    retryable: false,
    retryAt: null,
    nextStep: "The account owner paused AI sends for this client.",
    rest: [
      { status: 403, code: "AGENT_SENDS_PAUSED" },
      { status: 503, code: "AGENT_SENDS_PAUSED" },
    ],
  },
  {
    code: "NUMBER_NOT_ALLOWED",
    surface: "tool_error",
    message: "This connection may not send from this number.",
    retryable: false,
    retryAt: null,
    nextStep:
      "This connection may not send from this number; zapclaw_whoami and whatsapp_list_numbers show the numbers it may use.",
    rest: [{ status: 403, code: "NUMBER_NOT_ALLOWED" }],
  },
  {
    code: "NUMBER_RESTRICTED",
    surface: "tool_error",
    message: "Meta restricted this number.",
    retryable: true,
    retryAt: "restrictedUntil",
    nextStep: "Meta restricted this number until {restrictedUntil}; it cannot send this kind of message until then.",
    fallbackNextStep: "Meta restricted this number; it cannot send this kind of message and no end date is known.",
    rest: [
      { status: 403, code: "NUMBER_RESTRICTED" },
      { status: 403, code: "ACCOUNT_RESTRICTED" },
      { status: 403, code: "TEMPLATES_NOT_ALLOWED" },
    ],
  },
  {
    code: "NUMBER_QUALITY_LOW",
    surface: "tool_error",
    message: "The quality rating of this number is too low for this send.",
    retryable: false,
    retryAt: null,
    nextStep:
      "The number's quality is {rating}; at YELLOW cold outreach and MARKETING outside the window are refused, at RED only replies inside the window are allowed.",
    fallbackNextStep:
      "The number's quality is low; at YELLOW cold outreach and MARKETING outside the window are refused, at RED only replies inside the window are allowed.",
    rest: [{ status: 403, code: "NUMBER_QUALITY_LOW" }],
  },
  {
    code: "NUMBER_NOT_REGISTERED",
    surface: "tool_error",
    message: "The number has not finished setup.",
    retryable: false,
    retryAt: null,
    nextStep: "The number needs to finish setup in the ZapClaw dashboard.",
    rest: [{ status: 400, code: "NUMBER_NOT_REGISTERED", metaCode: 133010 }],
  },
  {
    code: "ACCESS_TOKEN_INVALID",
    surface: "tool_error",
    message: "The business's Meta access token is no longer valid.",
    retryable: false,
    retryAt: null,
    nextStep: "The business must reconnect the number in the ZapClaw dashboard.",
    rest: [{ status: 401, code: "ACCESS_TOKEN_INVALID", metaCode: 190 }],
  },
  {
    code: "QUOTA_EXCEEDED",
    surface: "tool_error",
    message: "The plan's allowance is used up.",
    retryable: false,
    retryAt: null,
    nextStep:
      "The plan's message allowance for this period is used up. The account owner can see the options in the ZapClaw dashboard.",
    ownMessage: true,
    rest: [{ status: 402, code: "message_quota_exceeded" }],
  },
  {
    code: "CREDIT_DEPLETED",
    surface: "tool_error",
    message: "The credit balance is used up.",
    retryable: false,
    retryAt: null,
    nextStep: "The prepaid credit is used up. The account owner can see the balance in the ZapClaw dashboard.",
    ownMessage: true,
    rest: [{ status: 402, code: "credit_balance_depleted" }],
  },
  {
    code: "RATE_LIMITED",
    surface: "tool_error",
    message: "Too many requests.",
    retryable: true,
    retryAt: "Retry-After",
    nextStep: "Wait {retryAfter} seconds.",
    fallbackNextStep: "Wait a few seconds and retry.",
    rest: [{ status: 429, code: null }],
  },
  {
    code: "IDEMPOTENCY_IN_PROGRESS",
    surface: "tool_error",
    message: "The same send is still in progress.",
    retryable: true,
    retryAt: null,
    nextStep: "The same send is still in progress; check whatsapp_get_send_status.",
    rest: [{ status: 409, code: "IDEMPOTENCY_IN_PROGRESS" }],
  },
  {
    code: "GUARD_UNAVAILABLE",
    surface: "tool_error",
    message: "The send guard is temporarily unavailable.",
    retryable: true,
    retryAt: null,
    nextStep: "Temporary; retry with the same arguments (safe, deduplicated).",
    rest: [{ status: 503, code: "GUARD_UNAVAILABLE" }],
  },
  {
    code: "UNREACHABLE",
    surface: "tool_error",
    message: "The ZapClaw API could not be reached or failed.",
    retryable: true,
    retryAt: null,
    nextStep: "Temporary; retry with the same arguments (safe, deduplicated).",
    rest: [
      { status: 503, code: null },
      { status: 503, code: "IDEMPOTENCY_UNAVAILABLE" },
      { status: 502, code: null },
    ],
  },
  {
    code: "INVALID_ARGUMENT",
    surface: "tool_error",
    message: "The request was refused as invalid.",
    retryable: false,
    retryAt: null,
    nextStep: "{error}",
    fallbackNextStep: "Check the arguments against the tool's input schema and try again.",
    rest: [
      { status: 400, code: "INVALID_ARGUMENT" },
      { status: 400, code: null },
      { status: 400, code: "INVALID_RECIPIENT" },
      { status: 400, code: "RECIPIENT_IS_SENDER" },
      { status: 422, code: "IDEMPOTENCY_KEY_REUSED" },
    ],
  },
  {
    code: "NOT_FOUND",
    surface: "tool_error",
    message: "Nothing with this id exists for this connection.",
    retryable: false,
    retryAt: null,
    nextStep: "Nothing with this id exists for this connection.",
    rest: [
      { status: 404, code: "NOT_FOUND" },
      { status: 404, code: null },
      { status: 409, code: "MESSAGE_ID_NOT_VISIBLE" },
    ],
  },
];

const ROW_BY_CODE: ReadonlyMap<string, ErrorRow> = new Map(ROWS.map((row) => [row.code, row]));

/** Every tool error code this module can produce, in table order. For the contract test. */
export const MAPPED_ERROR_CODES: readonly string[] = ROWS.map((row) => row.code);

/** Every (status, code) pair of the table; `code: null` is a body without a code. */
export const MAPPED_REST_PAIRS: readonly { readonly status: number; readonly code: string | null }[] =
  ROWS.flatMap((row) => row.rest.map((pair) => ({ status: pair.status, code: pair.code })));

/** The Meta error codes the table knows, with the tool error code each becomes. */
export const MAPPED_META_CODES: Readonly<Record<number, string>> = Object.freeze(
  Object.fromEntries(
    ROWS.flatMap((row) =>
      row.rest.flatMap((pair) => (pair.metaCode === undefined ? [] : [[pair.metaCode, row.code] as const])),
    ),
  ),
);

/** The fallback code by status class. */
export const FALLBACK_CODES = { "4xx": "INVALID_ARGUMENT", "5xx": "UNREACHABLE" } as const;

/** True when the pair has its own row; false means the status class fallback applies. */
export const isMappedPair = (status: number, code: string | null): boolean =>
  MAPPED_REST_PAIRS.some((pair) => pair.status === status && pair.code === code);

const MAX_MESSAGE_CHARS = 300;
const MAX_VALUE_CHARS = 120;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g;

/** Text from a peer: control and invisible characters out, cut short. */
const clean = (value: string, max: number): string => {
  const flat = value.replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The body fields a next step and the retry time may read: top level plus a `details` object. */
const bodyFields = (body: unknown): Record<string, unknown> => {
  if (!isRecord(body)) return {};
  const details = isRecord(body["details"]) ? body["details"] : {};
  return { ...details, ...body };
};

const scalar = (value: unknown): string | null => {
  if (typeof value === "string") {
    const text = clean(value, MAX_VALUE_CHARS);
    return text === "" ? null : text;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
};

const bodyMessage = (fields: Record<string, unknown>): string | null => {
  for (const key of ["error", "message"]) {
    const value = fields[key];
    if (typeof value === "string") {
      const text = clean(value, MAX_MESSAGE_CHARS);
      if (text !== "") return text;
    }
  }
  return null;
};

const metaCodeOf = (fields: Record<string, unknown>): number | null => {
  const direct = fields["metaCode"];
  if (typeof direct === "number" && Number.isInteger(direct)) return direct;
  const meta = fields["meta"];
  if (isRecord(meta) && typeof meta["code"] === "number" && Number.isInteger(meta["code"])) return meta["code"];
  return null;
};

const rowForFailure = (status: number, code: string | null, fields: Record<string, unknown>): ErrorRow => {
  const exact = ROWS.find((row) => row.rest.some((pair) => pair.status === status && pair.code === code));
  if (exact !== undefined) return exact;
  const meta = metaCodeOf(fields);
  if (meta !== null) {
    const byMeta = ROWS.find((row) => row.rest.some((pair) => pair.metaCode === meta));
    if (byMeta !== undefined) return byMeta;
  }
  const fallback = status >= 500 ? FALLBACK_CODES["5xx"] : FALLBACK_CODES["4xx"];
  return ROW_BY_CODE.get(fallback) as ErrorRow;
};

const toIso = (value: unknown): string | null => {
  if (typeof value !== "string" || value.trim() === "") return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
};

/** The retry time of a row: seconds for RATE_LIMITED, an ISO time for the others. */
const retryAfterFor = (
  row: ErrorRow,
  fields: Record<string, unknown>,
  headerSeconds: number | null,
  now: Date,
): number | string | null => {
  if (row.retryAt === null) return null;
  if (row.code === "RATE_LIMITED") {
    const body = fields["retryAfter"];
    if (typeof body === "number" && Number.isFinite(body) && body >= 0) return Math.ceil(body);
    return headerSeconds;
  }
  const fromBody = toIso(fields[row.retryAt === "Retry-After" ? "retryAfter" : row.retryAt]);
  if (fromBody !== null) return fromBody;
  const seconds =
    headerSeconds ?? (row.code === "MARKETING_HELD_BY_META" ? HOURS_24_SECONDS : null);
  if (seconds === null) return null;
  return new Date(now.getTime() + seconds * 1000).toISOString();
};

const PLACEHOLDER = /\{([A-Za-z]+)\}/g;

/** Fills `{name}` from the retry time, the body and the tool arguments; null when one is unknown. */
const fillNextStep = (
  template: string,
  values: Record<string, string | null>,
  fields: Record<string, unknown>,
  args: Readonly<Record<string, unknown>>,
): string | null => {
  let missing = false;
  const text = template.replace(PLACEHOLDER, (_whole, name: string) => {
    const value = values[name] ?? scalar(fields[name]) ?? scalar(args[name]);
    if (value === null || value === undefined) {
      missing = true;
      return "";
    }
    return value;
  });
  return missing ? null : text;
};

const makeResult = (body: ToolErrorBody): ToolErrorResult => ({
  isError: true,
  content: [{ type: "text", text: JSON.stringify(body) }],
});

const build = (
  row: ErrorRow,
  fields: Record<string, unknown>,
  headerSeconds: number | null,
  ctx: MapContext,
  messageFromBody: boolean,
  credential: Credential["kind"] | undefined,
): MappedError => {
  const now = (ctx.now ?? (() => new Date()))();
  const retryAfter = retryAfterFor(row, fields, headerSeconds, now);
  // NUMBER_RESTRICTED is retryable only when Meta gave an end date; a blocked account has none.
  const retryable = row.code === "NUMBER_RESTRICTED" ? retryAfter !== null : row.retryable;
  const values: Record<string, string | null> = {
    retryAfter: retryAfter === null ? null : String(retryAfter),
    [row.retryAt ?? "retryAfter"]: retryAfter === null ? null : String(retryAfter),
  };
  const oauth = credential === "internalToken" ? row.oauth : undefined;
  const template = oauth?.nextStep ?? row.nextStep;
  const fallback = oauth === undefined ? row.fallbackNextStep : oauth.fallbackNextStep;
  const filled = fillNextStep(template, values, fields, ctx.args ?? {});
  const nextStep = filled ?? fallback ?? template.replace(PLACEHOLDER, "");
  const message = (messageFromBody ? bodyMessage(fields) : null) ?? oauth?.message ?? row.message;
  const error: ToolErrorFields = {
    code: row.code,
    message,
    retryable,
    ...(retryAfter === null ? {} : { retryAfter }),
    nextStep: clean(nextStep, 600),
  };
  const body: ToolErrorBody = { error };
  return { code: row.code, surface: row.surface, body, result: makeResult(body) };
};

/**
 * Maps a failed API call to a tool error. Network, timeout and unreadable answers are
 * UNREACHABLE; a non-2xx answer maps by (status, code), then by Meta code, then by status class.
 * The texts follow the kind of credential the failure names (see WHICH CREDENTIAL). Never throws
 * and never returns an HTTP status.
 */
export const mapApiFailure = (failure: ApiFailure, ctx: MapContext = {}): MappedError => {
  if (failure.kind !== "http" || failure.status === undefined || failure.status < 400) {
    return build(ROW_BY_CODE.get("UNREACHABLE") as ErrorRow, {}, null, ctx, false, failure.credential);
  }
  const fields = bodyFields(failure.body);
  const code = typeof failure.code === "string" && failure.code !== "" ? failure.code : null;
  const row = rowForFailure(failure.status, code, fields);
  return build(row, fields, failure.retryAfterSeconds, ctx, row.ownMessage !== true, failure.credential);
};

/**
 * A tool error built by the package itself (argument validation, startup): the row of `code`
 * with an optional message and placeholder values. `credential` is the kind of credential of the
 * connection (the API client's `credential`); left out, the texts are an agent key's.
 */
export const toolError = (
  code: string,
  options: {
    readonly message?: string;
    readonly values?: Readonly<Record<string, unknown>>;
    readonly now?: () => Date;
    readonly credential?: Credential["kind"] | undefined;
  } = {},
): MappedError => {
  const row = ROW_BY_CODE.get(code);
  if (row === undefined) throw new TypeError(`Unknown tool error code: ${code}`);
  const fields: Record<string, unknown> = { ...(options.values ?? {}) };
  if (options.message !== undefined) fields["message"] = options.message;
  const ctx: MapContext = options.now === undefined ? { args: options.values ?? {} } : { args: options.values ?? {}, now: options.now };
  return build(row, fields, null, ctx, options.message !== undefined, options.credential);
};

/** The error every tool call answers when the package started without a usable key. */
export const keySetupError = (): MappedError => toolError("KEY_SETUP");

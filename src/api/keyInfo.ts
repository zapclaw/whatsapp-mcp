/**
 * The startup probe: `GET /api/v1/key` describes the calling AI agent key (plan
 * M12.2, startup step 3; M12.3 for the 60 second cache of the remote endpoint).
 *
 * It answers with a typed value, never an exception: the caller decides what a
 * failure means. Offline or a timeout means "register all eleven tools and let
 * each call answer"; a rejected key means "every call answers KEY_SETUP". This
 * module only tells the two apart.
 *
 * The probe carries no `X-ZapClaw-Tool` header, because it is not a tool call.
 * The body is validated, not trusted: a field the package reads must have the
 * shape the contract (CT-16, `AgentKeyInfo`) promises, and a field it does not
 * know is dropped, so an additive change of the backend never breaks startup.
 */
import { z } from "zod";
import { assertTimeoutMs, type ApiClient, type ApiFailure } from "./client.js";

const nullableString = z.string().nullable();

const keyInfoSchema = z.object({
  client: z.object({ name: z.string() }),
  organization: z.object({ name: z.string(), type: z.enum(["personal", "agency"]) }),
  connection: z.object({
    type: z.enum(["api_key", "oauth"]),
    name: z.string(),
    mode: z.enum(["assistant", "autonomous"]),
    scopes: z.array(z.string()),
    expiresAt: nullableString,
    dryRunOnly: z.boolean(),
  }),
  numbers: z.array(
    z.object({
      from: z.string().regex(/^[0-9]{8,15}$/),
      displayName: nullableString,
      label: nullableString,
    }),
  ),
  policy: z.object({
    coldOutreach: z.enum(["deny", "approval", "allow"]),
    marketingOutsideWindow: z.enum(["deny", "approval", "allow"]),
    exposureGuard: z.enum(["deny", "approval", "off"]),
    yieldToHumanHours: z.number().int().nullable(),
    trustedRecipientCount: z.number().int().optional(),
  }),
  limits: z.object({
    sendsPerHour: z.number(),
    sendsPerDay: z.number(),
    recipientsPerHour: z.number(),
    businessInitiatedPerDay: z.number(),
    newContactsPerDay: z.number(),
    sendsPerContactPerHour: z.number(),
    contactsReadPerHour: z.number(),
    contactsReadPerDay: z.number(),
  }),
  remaining: z
    .object({
      sendsThisHour: z.number(),
      sendsToday: z.number(),
      recipientsThisHour: z.number(),
      businessInitiatedToday: z.number(),
      newContactsToday: z.number(),
      contactsReadThisHour: z.number(),
      resetsAt: z.object({ hour: z.string(), day: z.string() }),
    })
    .nullable(),
  paused: z.boolean(),
});

/** What `GET /api/v1/key` says about the calling key. */
export type KeyInfo = z.infer<typeof keyInfoSchema>;

/**
 * Why the probe gave no key info.
 *
 * - `credential_invalid`: 401, the key is missing, revoked or expired.
 * - `not_agent_key`: 403 AGENT_CREDENTIAL_REQUIRED, a standard key.
 * - `scope_missing`: 403 KEY_SCOPE, the key lacks account:read.
 * - `restricted`: any other 403 (an account restriction).
 * - `rate_limited`: 429.
 * - `unreachable`: no answer in time, or no connection, or a 5xx.
 * - `invalid_response`: a 2xx answer that does not match the contract.
 * - `unexpected`: any other answer.
 */
export type KeyInfoFailureKind =
  | "credential_invalid"
  | "not_agent_key"
  | "scope_missing"
  | "restricted"
  | "rate_limited"
  | "unreachable"
  | "invalid_response"
  | "unexpected";

export interface KeyInfoFailure {
  readonly kind: KeyInfoFailureKind;
  /** The HTTP status, when the server answered. */
  readonly status?: number;
  /** The `code` of the REST error body, when it had one. */
  readonly code: string | null;
  /** True when the failure says nothing about the key itself (offline, timeout, 5xx, 429). */
  readonly transient: boolean;
  /** Seconds from `Retry-After`, when the server gave them. */
  readonly retryAfterSeconds: number | null;
}

export type KeyInfoResult =
  | { readonly ok: true; readonly info: KeyInfo }
  | { readonly ok: false; readonly failure: KeyInfoFailure };

const classify = (failure: ApiFailure): KeyInfoFailure => {
  const base = {
    code: failure.code,
    retryAfterSeconds: failure.retryAfterSeconds,
    ...(failure.status !== undefined ? { status: failure.status } : {}),
  };
  const result = (kind: KeyInfoFailureKind, transient: boolean): KeyInfoFailure => ({
    kind,
    transient,
    ...base,
  });
  if (failure.kind === "timeout" || failure.kind === "network" || failure.kind === "aborted") {
    return result("unreachable", true);
  }
  if (failure.kind === "invalid_body" || failure.kind === "too_large") {
    return result("invalid_response", true);
  }
  const status = failure.status ?? 0;
  if (status === 401) return result("credential_invalid", false);
  if (status === 403) {
    if (failure.code === "AGENT_CREDENTIAL_REQUIRED") return result("not_agent_key", false);
    if (failure.code === "KEY_SCOPE") return result("scope_missing", false);
    return result("restricted", false);
  }
  if (status === 429) return result("rate_limited", true);
  if (status >= 500) return result("unreachable", true);
  return result("unexpected", false);
};

/**
 * Asks the REST API what the client's key can do.
 *
 * @param client a client built for the credential being probed
 * @param options.timeoutMs the caller's limit for each attempt (5000 at
 *   startup, plan M12.2). A 503 is retried once by the client, so the call may
 *   take up to two attempts plus a short pause.
 */
export const fetchKeyInfo = async (
  client: ApiClient,
  options: { readonly timeoutMs: number; readonly signal?: AbortSignal },
): Promise<KeyInfoResult> => {
  assertTimeoutMs(options.timeoutMs);
  const response = await client.request<unknown>({
    method: "GET",
    path: "/api/v1/key",
    timeoutMs: options.timeoutMs,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
  if (!response.ok) return { ok: false, failure: classify(response) };
  const parsed = keyInfoSchema.safeParse(response.body);
  if (!parsed.success) {
    return {
      ok: false,
      failure: {
        kind: "invalid_response",
        status: response.status,
        code: null,
        transient: false,
        retryAfterSeconds: null,
      },
    };
  }
  return { ok: true, info: parsed.data };
};

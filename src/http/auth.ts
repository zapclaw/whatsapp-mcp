/**
 * Authentication of the remote endpoint: AI agent keys (stage 1, plan M12.3, M9 rule 1) and, once
 * switched on, OAuth access tokens (stage 2, plan M13.2; see STAGE 2 below).
 *
 * WHERE THE KEY COMES FROM. `X-API-Key: zc_agent_...` or `Authorization: Bearer zc_agent_...`.
 * Both may be sent only when they carry the same key. A credential in the URL query string is
 * refused even when a header also carries a valid key: URLs end up in proxy logs, browser
 * histories and analytics, so the request is turned away and the answer says to rotate the key.
 * The check runs before anything else and stays linear: a query string longer than
 * {@link MAX_QUERY_LENGTH} is refused unread, and every parameter name and value is scanned on its
 * own, after tolerant percent decoding repeated until the text stops changing (at most
 * {@link MAX_DECODE_ROUNDS} rounds), so a stray malformed escape or a third encoding round hides
 * nothing.
 *
 * HOW IT IS VALIDATED. `GET /api/v1/key` on the public REST API, with that key and transport
 * http, answered within 5 seconds. The answer is cached for 60 seconds (never beyond the key's
 * own `expiresAt`) under the SHA-256 of the key; concurrent requests with the same key share one
 * probe. The cache shapes only the tool list: every tool call still reaches the REST API with the
 * caller's own key, where a revocation is immediate.
 *
 * WHAT A PROBE ANSWER MEANS.
 * - 200: the key is valid; its mode and scopes shape the tool list. Cached.
 * - 401, or 403 AGENT_CREDENTIAL_REQUIRED: the credential itself is the problem, the only HTTP
 *   level failure (M9 rule 1). The request gets 401. Cached, so a refused key does not reach the
 *   REST API again for 60 seconds.
 * - 403 KEY_SCOPE, or a 403 whose body carries another code of the error table (errors.ts, for
 *   example ACCOUNT_RESTRICTED): the key is known to the API, so the request goes on with no
 *   access facts (the server lists all eleven tools and every call validates). Cached.
 * - A 403 without a code, or with a code outside the contract (a WAF or CDN block page), and also
 *   offline, timeout, 429, 5xx, 404, an answer outside the contract: nothing is known about the
 *   key. The request goes on with no access facts and `verified: false`, exactly like the stdio
 *   package at startup (M12.2 step 3), and nothing is cached, so the next request asks again.
 *
 * ACCEPTED RISK: FAIL OPEN WHILE THE API IS DEGRADED. When the probe cannot reach a verdict, a well
 * formed key that nobody issued also gets past the 401 and receives the deferred tool list. This is
 * deliberate (plan M12.3: the cache shapes only the tool list). That list is the public tool list
 * of the package, and every tool call still reaches the REST API with the caller's key, where an
 * unknown key is refused. Refusing with 503 instead would lock every tenant out during a blip of
 * GET /api/v1/key while their own tool calls could still succeed.
 *
 * PROBE LIMIT PER CLIENT ADDRESS. Every new key costs one upstream probe (two on a 503) and a cache
 * slot, and the edge limit of http/app.ts is keyed by key hash, so rotating made up keys would
 * dodge it. A cache miss therefore takes a slot from the budget of the client address
 * ({@link AuthRequest.clientIp}, IPv6 grouped by /64) before probing: at most
 * {@link PROBE_LIMIT_PER_CLIENT} probes per {@link PROBE_LIMIT_WINDOW_MS} that did not end with a
 * key the API recognized (refused, unknown, or still in flight). A probe that ends with a valid or
 * known key gives its slot back, so real keys never use up the budget, and a cache hit takes none.
 * Over the budget, a cache miss answers 429 with `Retry-After` and is not probed. Refused keys are
 * held in their own, smaller cache, so they can never push a valid answer out.
 *
 * A REFUSAL is 401 with `WWW-Authenticate: Bearer realm="zapclaw"`, `Cache-Control: no-store` and
 * a JSON body `{ "error": { code, reason, message, retryable, nextStep } }` whose next step names
 * the fix. Stage 1 publishes no Protected Resource Metadata, so an OAuth only client does not start
 * a sign in that cannot finish. The one other refusal is the probe limit: 429 with `Retry-After`,
 * `Cache-Control: no-store` and the same body shape, code RATE_LIMITED.
 *
 * STAGE 2 SWITCH. `ServeConfig.oauth` (ZAPCLAW_INTERNAL_API_URL plus MCP_INTROSPECT_SECRET) is the
 * only switch of stage 2 (plan M13.2). Stage 2 code here branches on it and nothing else: with
 * both variables unset, {@link authenticatorFromServeConfig} builds exactly the stage 1
 * authenticator ({@link createAgentKeyAuthenticator}), the challenge stays the realm challenge and
 * http/app.ts serves no metadata route, so a 1.x release can be cut from a tree that already holds
 * stage 2 code.
 *
 * STAGE 2 ({@link createServeAuthenticator} with `oauth`).
 * - Agent keys behave exactly as in stage 1: same headers, probe, cache, probe limit and texts.
 * - `Authorization: Bearer zc_oat_...` is an OAuth access token. It is read from that header only
 *   (`bearer_methods_supported: ["header"]`); next to an X-API-Key it is a second credential
 *   (`conflicting`), a query string credential is refused first as in stage 1, and a token of the
 *   wrong shape is refused (`token_malformed`) without any call. A well formed token goes through
 *   the introspection verifier (http/introspection.ts: 60 second cache by token hash, never beyond
 *   the internal token's expiry) and then through the SDK's verifyBearerToken, which refuses a
 *   token without `expiresAt`, an expired one (`token_expired`) and one issued for another
 *   resource (`token_audience`; `expectedResource` is config.ts `resourceUrl`, and a trailing
 *   slash, a fragment, host case and a default port are canonicalized).
 * - Every 401 carries `WWW-Authenticate: Bearer resource_metadata="<PRM URL>", scope="account:read
 *   conversations:read messages:send"`, the challenge on which Claude starts its sign in (plan
 *   M13.2), and so does a refused agent key (M9 rule 1).
 * - Introspection answers that are not about the token are not a 401, so a client is never sent to
 *   sign in for a fault of ours: an account the backend refuses (AGENTS_NOT_ENABLED,
 *   CLIENT_SUSPENDED, an archived client) answers 403 with that code, and an introspection that
 *   cannot answer (offline, timeout, 429, 5xx, a refused secret, switched off) answers 503 with
 *   `Retry-After`. Neither carries a challenge.
 * - A live token becomes an {@link OAuthSuccess}: the internal token (`zc_int_`) every REST call of
 *   the request carries as `Authorization: Bearer`, the grant, and its mode and granted scopes,
 *   which shape the tool list like an agent key's (plan M13.2: only the tools of the granted
 *   scopes). The key hash of an OAuth caller is the SHA-256 of `oauth_grant:<grant id>`, so the
 *   edge limit and the log follow the connection across token refreshes, and the grant id is the
 *   stable credential id of the derived Idempotency-Key and of the requestState codec.
 * - A cache miss takes a slot of the client address's probe budget and a slot of the process's
 *   introspection budget (below); a token the backend recognized (live or refused) gives both back.
 *   For a token the client bucket groups IPv6 by /48 ({@link OAUTH_IPV6_BUCKET_PREFIX}), not /64:
 *   made up tokens spend a budget every tenant shares, and one network commonly holds a whole /48.
 *   An IPv4 address is one bucket for agent keys and tokens alike.
 *
 * INTROSPECTION BUDGET (stage 2). The backend allows this service
 * {@link BACKEND_INTROSPECTION_LIMIT} introspections a minute (backend
 * src/internal/oauth/introspect.js, counted per source address), and the token refreshes of every
 * tenant go through that one allowance. So the whole process lets at most {@link OAUTH_MISS_LIMIT}
 * introspections per {@link PROBE_LIMIT_WINDOW_MS} end without a recognized token (inactive,
 * unavailable or still in flight). Once those are used up, a client bucket may still start
 * {@link OAUTH_RESERVE_PER_CLIENT} more from the {@link OAUTH_RESERVE_LIMIT} slots of a reserve, so
 * a flood from a few networks never shuts out the others. Past both, a cache miss answers 503 with
 * `Retry-After` (introspection `saturated`) and is not introspected: the flood stops here and never
 * spends the backend's allowance. The two limits together stay at half of that allowance, and a
 * live or refused token gives its slot back, so live tokens and refreshes always find room
 * upstream. One serve process holds one authenticator, so the budget is the process's; the backend
 * counts per source address, so the arithmetic holds for one process per address.
 *
 * SECRECY. The raw key or token lives only in a {@link Secret} and in the closure of the call that
 * needs it. Cache keys, in flight keys, events and refusal bodies carry the SHA-256 hex (events
 * only its first 12 characters) and never the key, the token, the internal token or the
 * introspection secret. Nothing here writes to stdout or stderr.
 */
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import type { Request, RequestHandler, Response } from "express";
import { verifyBearerToken, type OAuthTokenVerifier } from "@modelcontextprotocol/server";
import { createApiClient } from "../api/client.js";
import { fetchKeyInfo, type KeyInfo, type KeyInfoFailureKind, type KeyInfoResult } from "../api/keyInfo.js";
import type { Scope } from "../api/operations.js";
import {
  AGENT_KEY_PREFIX,
  API_KEYS_URL,
  MAX_KEY_LENGTH,
  MIN_KEY_BODY,
  Secret,
  type ServeConfig,
} from "../config.js";
import { isMappedPair, toolError } from "../errors.js";
import type { AgentMode } from "../tools/shared.js";
import type { HttpAuthenticator } from "./app.js";
import {
  ACCESS_TOKEN_PATTERN,
  ACCESS_TOKEN_PREFIX,
  OAUTH_SCOPES,
  UNAVAILABLE_RETRY_SECONDS,
  authInfoOf,
  canonicalResource,
  createIntrospectionVerifier,
  protectedResourceMetadataUrlOf,
  type AccountRefusalCode,
  type IntrospectionFailureKind,
  type IntrospectionOutcome,
  type IntrospectionVerifier,
  type IntrospectionVerifierOptions,
} from "./introspection.js";

/** The realm of the stage 1 challenge. */
export const AUTH_REALM = "zapclaw";

/** The `WWW-Authenticate` value of every stage 1 refusal. */
export const STAGE1_CHALLENGE = `Bearer realm="${AUTH_REALM}"`;

/** How long a probe answer is reused (plan M12.3). Also the upper bound of a custom ttlMs. */
export const KEY_CACHE_TTL_MS = 60_000;

/** Time limit of one probe attempt, the same as the stdio startup probe (plan M12.2). */
export const KEY_PROBE_TIMEOUT_MS = 5_000;

/** Most answers held at once; the oldest goes first when the cache is full. */
export const MAX_CACHE_ENTRIES = 10_000;

/** Most refused keys held at once, apart from the answers above so they never evict one. */
export const MAX_REFUSED_ENTRIES = 2_000;

/** Longest query string the endpoint reads; a longer one is refused without being scanned. */
export const MAX_QUERY_LENGTH = 2_048;

/** Most rounds of percent decoding a query part gets while looking for a credential. */
export const MAX_DECODE_ROUNDS = 8;

/** Probes per client address and window that may end without a recognized key. */
export const PROBE_LIMIT_PER_CLIENT = 30;

/** The window of the probe limit, in milliseconds. */
export const PROBE_LIMIT_WINDOW_MS = 60_000;

/** Most client addresses the probe limit tracks before it drops the oldest. */
export const MAX_TRACKED_CLIENTS = 10_000;

/**
 * Introspections a minute the backend allows this service (backend src/internal/oauth/introspect.js,
 * RATE_LIMIT). The introspection budget below stays at half of it.
 */
export const BACKEND_INTROSPECTION_LIMIT = 1_200;

/** Introspections per window, process wide, that may end without a recognized token. */
export const OAUTH_MISS_LIMIT = 400;

/** Further introspections a window allows once OAUTH_MISS_LIMIT is used up, shared by every client. */
export const OAUTH_RESERVE_LIMIT = 200;

/** Reserve slots one client bucket may hold at once. */
export const OAUTH_RESERVE_PER_CLIENT = 2;

/** The IPv6 prefix lengths a client bucket can group by. */
export type Ipv6BucketPrefix = 48 | 56 | 64;

/** The IPv6 prefix of the client bucket of an OAuth token's cache miss. */
export const OAUTH_IPV6_BUCKET_PREFIX: Ipv6BucketPrefix = 48;

/** Characters of the key hash an event may carry. */
const EVENT_KEY_ID_LENGTH = 12;

/** The three scopes of an agent key (plan M4.2). */
const KNOWN_SCOPES: readonly Scope[] = ["account:read", "conversations:read", "messages:send"];

/** Where the credential came from. */
export type CredentialSource = "x-api-key" | "authorization";

/** Why the request headers or target were refused before any probe. Each answers 401. */
export type ExtractRefusalReason =
  /** No credential at all. */
  | "missing"
  /** A credential in the URL query string, refused whatever the headers carry. */
  | "credential_in_query"
  /** A query string longer than MAX_QUERY_LENGTH, refused without being scanned. */
  | "query_too_long"
  /** An Authorization header with a scheme other than Bearer. */
  | "unsupported_scheme"
  /** An agent key that is truncated, too long or holds characters a key never has. */
  | "malformed"
  /** A credential that is not an AI agent key, for example a zc_live_ key. */
  | "not_agent_key"
  /** X-API-Key and Authorization carry two different credentials. */
  | "conflicting";

/** Why an OAuth access token was refused (stage 2 only). Each answers 401. */
export type OAuthRefusalReason =
  /** A zc_oat_ token of the wrong shape; nothing was called. */
  | "token_malformed"
  /** Introspection said the token is not live: unknown, expired, revoked or another kind. */
  | "token_inactive"
  /** The token was issued for another resource than this endpoint. */
  | "token_audience"
  /** The token's own expiry has passed. */
  | "token_expired";

/** Why stage 2 refused the request headers or target before any call. Each answers 401. */
export type Stage2ExtractRefusalReason = ExtractRefusalReason | "token_malformed";

/**
 * Why a request was refused. Every reason answers 401 except `too_many_attempts` (429),
 * `account_refused` (403, stage 2) and `auth_unavailable` (503, stage 2).
 */
export type AuthRefusalReason =
  | ExtractRefusalReason
  /** The REST API refused the key: unknown, revoked or expired. */
  | "invalid"
  /** The client address used up its probe budget; the key was not probed. */
  | "too_many_attempts"
  | OAuthRefusalReason
  /** The backend knows the token but refuses its account now (AGENTS_NOT_ENABLED and the like). */
  | "account_refused"
  /**
   * Introspection could not answer, or the introspection budget of the process is used up;
   * nothing is known about the token.
   */
  | "auth_unavailable";

/** The reasons that answer 401 with the challenge (the realm one in stage 1). */
export type CredentialRefusalReason = Exclude<AuthRefusalReason, "too_many_attempts" | "account_refused" | "auth_unavailable">;

/** The parts of an HTTP request this module reads. Express and node:http requests fit. */
export interface AuthRequest {
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  /** The request target (path and query), for example Express `originalUrl`. */
  readonly url?: string | undefined;
  /**
   * The client address, the key of the probe limit. Express `req.ip`, which follows the app's
   * `trust proxy` setting. Without it every caller shares one budget.
   */
  readonly clientIp?: string | undefined;
}

/** The access facts of a key, from GET /api/v1/key. */
export interface KeyAccessFacts {
  readonly mode: AgentMode;
  readonly scopes: readonly Scope[];
}

/** An accepted request with an AI agent key. */
export interface AuthSuccess {
  readonly ok: true;
  readonly kind: "agent_key";
  /** The caller's key. Redacted in JSON, String() and inspect; reveal() only for the API client. */
  readonly key: Secret;
  readonly source: CredentialSource;
  /** SHA-256 hex of the key: the cache key, the edge rate limit key and a stable credential id. */
  readonly keyHash: string;
  /**
   * Mode and scopes when the API answered 200; null when nothing is known yet (offline, timeout,
   * 429, 5xx) or the key cannot read its own facts (403). With null the server lists all eleven
   * tools and every call validates the key (server.ts, auth kind `deferred`).
   */
  readonly access: KeyAccessFacts | null;
  /** The whole probe answer when the API answered 200, otherwise null. */
  readonly keyInfo: KeyInfo | null;
  /** True when the API recognized the key (fresh or cached answer), false when it was not reached. */
  readonly verified: boolean;
}

/** The grant of an accepted OAuth access token. Ids only; never a policy or a token. */
export interface OAuthGrantRef {
  readonly id: string;
  readonly organizationId: string;
  readonly tenantId: string;
  /** The public OAuth client id. */
  readonly clientId: string;
}

/** An accepted request with an OAuth access token (stage 2). */
export interface OAuthSuccess {
  readonly ok: true;
  readonly kind: "oauth";
  readonly source: "authorization";
  /**
   * SHA-256 hex of `oauth_grant:<grant id>`: the edge limit key and the log's credential id. It
   * stays the same across token refreshes, so one connection keeps one budget.
   */
  readonly keyHash: string;
  /** The internal token (`zc_int_`) every REST call of this request carries. Redacted everywhere. */
  readonly internalToken: Secret;
  readonly grant: OAuthGrantRef;
  /** The grant's mode and granted scopes: the tool list shows only the tools of those scopes. */
  readonly access: KeyAccessFacts;
  /** The access token's expiry, in seconds since the epoch. */
  readonly expiresAt: number;
  /** Always true: introspection answered for this token. */
  readonly verified: true;
}

/** Either kind of accepted request. */
export type AcceptedAuth = AuthSuccess | OAuthSuccess;

/** The code of a 403 refusal: the account state the backend named. */
export type { AccountRefusalCode } from "./introspection.js";

/** The JSON body of a refusal. */
export interface AuthErrorBody {
  readonly error: {
    /**
     * CREDENTIAL_INVALID for a 401, RATE_LIMITED for the 429 of the probe limit; in stage 2 also
     * the account code of a 403 and UNREACHABLE for a 503.
     */
    readonly code: "CREDENTIAL_INVALID" | "RATE_LIMITED" | "UNREACHABLE" | AccountRefusalCode;
    readonly reason: AuthRefusalReason;
    readonly message: string;
    /** False for a 401 and a 403, true for a 429 and a 503. */
    readonly retryable: boolean;
    /** Seconds to wait, on a 429 and a 503 only. */
    readonly retryAfter?: number;
    readonly nextStep: string;
  };
}

/** A refused request: send `status`, `headers` and `body` as they are. */
export interface AuthRefusal {
  readonly ok: false;
  /** 401 for a credential refusal, 429 for the probe limit; 403 and 503 in stage 2 only. */
  readonly status: 401 | 403 | 429 | 503;
  readonly reason: AuthRefusalReason;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: AuthErrorBody;
}

export type AuthOutcome = AuthSuccess | OAuthSuccess | AuthRefusal;

/**
 * What an introspection ended with, on an OAuth event. `saturated`: the introspection budget of the
 * process was used up, so the token was not introspected.
 */
export type IntrospectionEventKind = "active" | "inactive" | "refused" | "saturated" | IntrospectionFailureKind;

/** Metadata of one authentication, for the caller's log. Never a key, a token or a body. */
export interface AuthEvent {
  readonly outcome: "accepted" | "refused";
  readonly reason?: AuthRefusalReason;
  readonly source?: CredentialSource;
  /** Set on the events of an OAuth access token only (stage 2). */
  readonly credential?: "oauth";
  /**
   * The first 12 hex characters of the key hash; for an OAuth token, of the grant's hash once it
   * is known and of the token's hash before that.
   */
  readonly keyId?: string;
  /** hit: cached answer; miss: a new probe; shared: joined a probe in flight; none: no probe. */
  readonly cache: "hit" | "miss" | "shared" | "none";
  readonly verified?: boolean;
  /** Why the probe gave no key facts, when it did not. */
  readonly probe?: KeyInfoFailureKind;
  /** What the introspection of an OAuth token ended with. */
  readonly introspection?: IntrospectionEventKind;
}

export interface AgentKeyAuthenticatorOptions {
  /** The public REST API origin, `https://api.zapclaw.app` in production. */
  readonly apiUrl: string;
  /** The package version, for the probe's User-Agent. */
  readonly packageVersion: string;
  /** Test seam for the probe's HTTP call. Default: the global fetch, read at call time. */
  readonly fetch?: typeof fetch;
  /** Test seam for the clock, in milliseconds. */
  readonly now?: () => number;
  /** How long an answer is reused, from 1 to KEY_CACHE_TTL_MS. Default KEY_CACHE_TTL_MS. */
  readonly ttlMs?: number;
  /** Most answers held at once, at least 1. Default MAX_CACHE_ENTRIES. */
  readonly maxEntries?: number;
  /** Most refused keys held at once, at least 1. Default MAX_REFUSED_ENTRIES. */
  readonly maxRefusedEntries?: number;
  /** Probes per client address and window that may end without a recognized key. Default 30. */
  readonly probeLimitPerClient?: number;
  /** Receives one event per authentication; a throwing callback is ignored. */
  readonly onEvent?: (event: AuthEvent) => void;
}

/** The OAuth side of a stage 2 authenticator. */
export interface OAuthAuthenticatorOptions {
  /** The introspection verifier (http/introspection.ts). */
  readonly verifier: IntrospectionVerifier;
  /** The protected resource, config.ts `resourceUrl`: the audience a token must carry. */
  readonly resourceUrl: string;
  /** Introspections per window that may end without a recognized token, at least 1. Default OAUTH_MISS_LIMIT. */
  readonly missLimit?: number | undefined;
  /** Slots of the reserve, 0 or more. Default OAUTH_RESERVE_LIMIT. */
  readonly reserveLimit?: number | undefined;
  /** Reserve slots one client bucket may hold, at least 1. Default OAUTH_RESERVE_PER_CLIENT. */
  readonly reservePerClient?: number | undefined;
}

/** Options of {@link createServeAuthenticator}: stage 1 options, plus `oauth` for stage 2. */
export interface ServeAuthenticatorOptions extends AgentKeyAuthenticatorOptions {
  /** Present: stage 2. Absent: exactly {@link createAgentKeyAuthenticator}. */
  readonly oauth?: OAuthAuthenticatorOptions | undefined;
}

export interface AgentKeyAuthenticator {
  /** Resolves one request. Never throws and never rejects. */
  authenticate(request: AuthRequest): Promise<AuthOutcome>;
  /** The `WWW-Authenticate` value of a refusal. */
  readonly challenge: string;
  /** 1: agent keys only, the realm challenge. 2: agent keys and OAuth access tokens. */
  readonly stage: 1 | 2;
  /** The hashes the caches hold now (keys, and tokens in stage 2), for tests and diagnostics. */
  cachedKeyHashes(): string[];
  /** Drops every cached answer. */
  clear(): void;
}

/** The result of reading the credential headers. */
export type ExtractResult =
  | { readonly ok: true; readonly key: Secret; readonly source: CredentialSource }
  | { readonly ok: false; readonly reason: ExtractRefusalReason };

/** The result of reading the credential headers in stage 2. */
export type Stage2ExtractResult =
  | { readonly ok: true; readonly kind: "agent_key"; readonly key: Secret; readonly source: CredentialSource }
  | { readonly ok: true; readonly kind: "oauth"; readonly token: Secret; readonly source: "authorization" }
  | { readonly ok: false; readonly reason: Stage2ExtractRefusalReason };

/** The stage 2 additions of a challenge (plan M13.2). Stage 1 never passes them. */
export interface Stage2Challenge {
  readonly resourceMetadataUrl: string;
  readonly scopes: readonly string[];
}

const KEY_SHAPE = new RegExp(`^${AGENT_KEY_PREFIX}[A-Za-z0-9_-]{${MIN_KEY_BODY},}$`);

/** Hex SHA-256 of a key. The only form of a key that may be stored or compared. */
export const hashKey = (key: string | Secret): string =>
  createHash("sha256")
    .update(typeof key === "string" ? key : key.reveal(), "utf8")
    .digest("hex");

/**
 * The `WWW-Authenticate` value of a refusal. Without arguments, the stage 1 realm challenge.
 * Stage 2 passes its resource metadata URL and scopes (plan M13.2); stage 1 code never does.
 */
export const authChallenge = (stage2?: Stage2Challenge): string => {
  if (stage2 === undefined) return STAGE1_CHALLENGE;
  return `Bearer resource_metadata="${stage2.resourceMetadataUrl}", scope="${stage2.scopes.join(" ")}"`;
};

/** Query parameter names that carry a credential, compared lower case without punctuation. */
const QUERY_CREDENTIAL_NAMES: ReadonlySet<string> = new Set([
  "key",
  "auth",
  "jwt",
  "pwd",
  "pass",
  "sig",
  "signature",
]);

/** Parts of a normalized parameter name that mark a credential wherever they appear. */
const QUERY_CREDENTIAL_NAME_PARTS: readonly string[] = [
  "apikey",
  "token",
  "secret",
  "passw",
  "credential",
  "bearer",
  "authoriz",
  "authkey",
];

/**
 * A ZapClaw credential (zc_agent_, zc_live_, zc_oat_, zc_int_, zcl_, zcd_ and friends). The prefix
 * is bounded and the body is matched for a fixed length, so a scan stays linear in the text: an
 * unbounded `[a-z]*` backtracks from every "zc" and makes a long "zczc..." quadratic.
 */
const ZAPCLAW_CREDENTIAL = /zc[a-z]{0,12}_[A-Za-z0-9_-]{8}/i;

/** A Bearer value at the start of a part or after a separator. */
const BEARER_VALUE = /(^|[=&;\s])bearer(\s|%20|\+)/i;

/** A percent escape of an ASCII character; every character of a credential is ASCII. */
const ASCII_ESCAPE = /%([0-7][0-9a-f])/gi;

/**
 * Every spelling of a query part a server or a later hop could read: the text as it is, then each
 * round of percent decoding until the text stops changing, at most MAX_DECODE_ROUNDS rounds. The
 * decoding is tolerant: an escape that is malformed or outside ASCII stays as it is, so it can
 * never stop the other escapes from being decoded. The first round also reads `+` as a space,
 * as a form decoder would.
 */
const spellings = (text: string): string[] => {
  let current = text.replace(/\+/g, " ");
  const all = current === text ? [text] : [text, current];
  for (let round = 0; round < MAX_DECODE_ROUNDS; round += 1) {
    const next = current.replace(ASCII_ESCAPE, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    if (next === current) break;
    all.push(next);
    current = next;
  }
  return all;
};

const holdsCredential = (text: string): boolean => ZAPCLAW_CREDENTIAL.test(text) || BEARER_VALUE.test(text);

const isCredentialName = (name: string): boolean => {
  const normalized = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (normalized === "") return false;
  if (QUERY_CREDENTIAL_NAMES.has(normalized) || normalized.endsWith("key")) return true;
  return QUERY_CREDENTIAL_NAME_PARTS.some((part) => normalized.includes(part));
};

/** The raw query string of a request target (without `?` and fragment), or null without one. */
const rawQueryOf = (url: string | undefined): string | null => {
  if (typeof url !== "string") return null;
  const start = url.indexOf("?");
  if (start === -1) return null;
  const hash = url.indexOf("#", start);
  const raw = url.slice(start + 1, hash === -1 ? undefined : hash);
  return raw === "" ? null : raw;
};

/** True when the request target has a query string longer than MAX_QUERY_LENGTH. */
export const isQueryTooLong = (url: string | undefined): boolean => {
  const raw = rawQueryOf(url);
  return raw !== null && raw.length > MAX_QUERY_LENGTH;
};

/**
 * True when the request target carries a credential in its query string: a parameter named like
 * one (api_key, api_token, token, access_token, key, secret...) or any name or value holding a
 * ZapClaw credential or a Bearer value. Each part between `&` or `;` is split at its first `=`,
 * and its name and value are each checked in every spelling (see {@link spellings}), so one
 * malformed escape elsewhere or a third encoding round hides nothing. A query string longer than
 * MAX_QUERY_LENGTH is not scanned and counts as carrying one, since it cannot be ruled out cheaply.
 * Linear in the length of the query string.
 *
 * @param url The request target, for example `/mcp?api_key=...`, or an absolute URL.
 */
export const hasQueryCredential = (url: string | undefined): boolean => {
  const raw = rawQueryOf(url);
  if (raw === null) return false;
  if (raw.length > MAX_QUERY_LENGTH) return true;
  for (const text of spellings(raw)) if (holdsCredential(text)) return true;
  for (const part of raw.split(/[&;]/)) {
    if (part === "") continue;
    const equals = part.indexOf("=");
    const name = equals === -1 ? part : part.slice(0, equals);
    const value = equals === -1 ? "" : part.slice(equals + 1);
    for (const text of spellings(name)) if (isCredentialName(text) || holdsCredential(text)) return true;
    for (const text of spellings(value)) if (holdsCredential(text)) return true;
  }
  return false;
};

/** One header as a single string, or a marker for a repeated header. */
const singleHeader = (value: string | readonly string[] | undefined): string | undefined | "repeated" => {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    if (value.length === 0) return undefined;
    return value.length === 1 ? value[0] : "repeated";
  }
  return value;
};

const checkKeyText = (text: string): ExtractRefusalReason | null => {
  if (!text.startsWith(AGENT_KEY_PREFIX)) return "not_agent_key";
  if (text.length > MAX_KEY_LENGTH || !KEY_SHAPE.test(text)) return "malformed";
  return null;
};

/**
 * Reads the agent key from `X-API-Key` or `Authorization: Bearer`, and refuses a credential in the
 * query string first. Never calls the API.
 */
export const extractAgentKey = (request: AuthRequest): ExtractResult => {
  if (isQueryTooLong(request.url)) return { ok: false, reason: "query_too_long" };
  if (hasQueryCredential(request.url)) return { ok: false, reason: "credential_in_query" };
  const headers = request.headers ?? {};

  const apiKeyHeader = singleHeader(headers["x-api-key"]);
  if (apiKeyHeader === "repeated") return { ok: false, reason: "conflicting" };
  const apiKey = apiKeyHeader?.trim() === "" ? undefined : apiKeyHeader?.trim();
  // Node joins a repeated custom header with ", "; a key never holds a comma or a space.
  if (apiKey !== undefined && /[,\s]/.test(apiKey)) {
    return { ok: false, reason: apiKey.includes(",") ? "conflicting" : "malformed" };
  }

  const authHeader = singleHeader(headers["authorization"]);
  if (authHeader === "repeated") return { ok: false, reason: "conflicting" };
  let bearer: string | undefined;
  const authorization = authHeader?.trim();
  if (authorization !== undefined && authorization !== "") {
    const scheme = /^(\S+)(?:\s+(.*))?$/.exec(authorization);
    if (scheme === null || scheme[1]?.toLowerCase() !== "bearer") {
      // Another scheme next to a usable X-API-Key is not a second credential for this realm.
      if (apiKey === undefined) return { ok: false, reason: "unsupported_scheme" };
    } else {
      const token = (scheme[2] ?? "").trim();
      if (token === "" || /\s/.test(token)) return { ok: false, reason: "malformed" };
      bearer = token;
    }
  }

  if (apiKey !== undefined && bearer !== undefined && apiKey !== bearer) {
    return { ok: false, reason: "conflicting" };
  }
  const text = apiKey ?? bearer;
  if (text === undefined) return { ok: false, reason: "missing" };
  const problem = checkKeyText(text);
  if (problem !== null) return { ok: false, reason: problem };
  return { ok: true, key: new Secret(text), source: apiKey !== undefined ? "x-api-key" : "authorization" };
};

/**
 * The token of a single `Authorization: Bearer zc_oat_...` header, or undefined when the header is
 * absent, repeated, of another scheme, or carries anything else (those go the agent key way).
 */
const oauthBearerOf = (headers: AuthRequest["headers"]): string | undefined => {
  const header = singleHeader(headers["authorization"]);
  if (header === undefined || header === "repeated") return undefined;
  const parts = /^(\S+)\s+(\S+)$/.exec(header.trim());
  if (parts === null || parts[1]?.toLowerCase() !== "bearer") return undefined;
  const token = parts[2] ?? "";
  return token.startsWith(ACCESS_TOKEN_PREFIX) ? token : undefined;
};

/**
 * Reads the credential of a stage 2 request: an OAuth access token from `Authorization: Bearer
 * zc_oat_...`, else an agent key exactly as {@link extractAgentKey} reads it. The query string is
 * checked first either way; a token next to an X-API-Key is `conflicting`, and a zc_oat_ token of
 * the wrong shape is `token_malformed`. Never calls anything.
 */
export const extractStage2Credential = (request: AuthRequest): Stage2ExtractResult => {
  const headers = request.headers ?? {};
  const token = oauthBearerOf(headers);
  if (token === undefined) {
    const extracted = extractAgentKey(request);
    return extracted.ok ? { ok: true, kind: "agent_key", key: extracted.key, source: extracted.source } : extracted;
  }
  if (isQueryTooLong(request.url)) return { ok: false, reason: "query_too_long" };
  if (hasQueryCredential(request.url)) return { ok: false, reason: "credential_in_query" };
  const apiKey = singleHeader(headers["x-api-key"]);
  if (apiKey === "repeated" || (apiKey !== undefined && apiKey.trim() !== "")) return { ok: false, reason: "conflicting" };
  if (!ACCESS_TOKEN_PATTERN.test(token)) return { ok: false, reason: "token_malformed" };
  return { ok: true, kind: "oauth", token: new Secret(token), source: "authorization" };
};

const HOW_TO_SEND = "Send the key in the X-API-Key header or as Authorization: Bearer zc_agent_...";

/** Where a person manages the OAuth connections of the account (plan M13.3, Connected apps). */
const CONNECTED_APPS_URL = "https://app.zapclaw.app/settings/connected-apps";

const SIGN_IN_AGAIN = "Sign in to ZapClaw again from the MCP client";

const HOW_TO_CONNECT = `Sign in to ZapClaw from the MCP client (OAuth), or send an AI agent key in the X-API-Key header or as Authorization: Bearer zc_agent_...`;

const REFUSAL_TEXT: Readonly<Record<ExtractRefusalReason, { message: string; nextStep: string }>> = {
  missing: {
    message: "No ZapClaw AI agent key was sent.",
    nextStep: `${HOW_TO_SEND}; create an AI agent key at ${API_KEYS_URL}.`,
  },
  credential_in_query: {
    message: "A credential was found in the URL query string, and this endpoint never reads one there.",
    nextStep: `Remove the key from the URL. ${HOW_TO_SEND}. A key that was in a URL may sit in logs and histories, so revoke it and create a new one at ${API_KEYS_URL}.`,
  },
  query_too_long: {
    message: `The URL query string is longer than ${MAX_QUERY_LENGTH} characters, and this endpoint reads nothing there.`,
    nextStep: `Remove the query string from the URL. ${HOW_TO_SEND}. Keys are managed at ${API_KEYS_URL}.`,
  },
  unsupported_scheme: {
    message: "The Authorization header uses a scheme other than Bearer.",
    nextStep: `${HOW_TO_SEND}; create an AI agent key at ${API_KEYS_URL}.`,
  },
  malformed: {
    message: "The AI agent key is truncated or holds characters a key never has.",
    nextStep: `Copy the whole key again (it starts with zc_agent_). ${HOW_TO_SEND}. Keys are managed at ${API_KEYS_URL}.`,
  },
  not_agent_key: {
    message: "This is not an AI agent key; the MCP endpoint accepts only AI agent keys.",
    nextStep: `Create an AI agent key at ${API_KEYS_URL} (standard API keys do not work here). ${HOW_TO_SEND}.`,
  },
  conflicting: {
    message: "The request carries more than one credential, and they differ.",
    nextStep: `Send one AI agent key only. ${HOW_TO_SEND}, not both with different values.`,
  },
};

/** The texts of the OAuth reasons, stage 2 only. */
const OAUTH_REFUSAL_TEXT: Readonly<Record<OAuthRefusalReason, { message: string; nextStep: string }>> = {
  token_malformed: {
    message: "The OAuth access token is truncated or holds characters a ZapClaw token never has.",
    nextStep: `${SIGN_IN_AGAIN} to get a new token.`,
  },
  token_inactive: {
    message: "The OAuth access token is not active: it expired, was revoked or is unknown.",
    nextStep: `${SIGN_IN_AGAIN}. Connected apps are managed at ${CONNECTED_APPS_URL}.`,
  },
  token_audience: {
    message: "The OAuth access token was not issued for this MCP endpoint.",
    nextStep: `${SIGN_IN_AGAIN}, so ZapClaw issues a token for this endpoint.`,
  },
  token_expired: {
    message: "The OAuth access token has expired.",
    nextStep: "Refresh the token, or sign in to ZapClaw again from the MCP client.",
  },
};

/** Stage 2 texts of the stage 1 reasons whose stage 1 wording names agent keys as the only way in. */
const STAGE2_REFUSAL_TEXT: Readonly<Partial<Record<ExtractRefusalReason, { message: string; nextStep: string }>>> = {
  missing: {
    message: "No ZapClaw credential was sent.",
    nextStep: `${HOW_TO_CONNECT}; AI agent keys are created at ${API_KEYS_URL}.`,
  },
  unsupported_scheme: {
    message: "The Authorization header uses a scheme other than Bearer.",
    nextStep: `${HOW_TO_CONNECT}.`,
  },
  not_agent_key: {
    message: "This credential is neither a ZapClaw OAuth access token nor an AI agent key.",
    nextStep: `${HOW_TO_CONNECT}; standard API keys do not work here, and AI agent keys are created at ${API_KEYS_URL}.`,
  },
};

const isOAuthReason = (reason: CredentialRefusalReason): reason is OAuthRefusalReason => reason in OAUTH_REFUSAL_TEXT;

const refusalText = (reason: CredentialRefusalReason, stage: 1 | 2): { message: string; nextStep: string } => {
  if (isOAuthReason(reason)) return OAUTH_REFUSAL_TEXT[reason];
  if (reason !== "invalid") return (stage === 2 ? STAGE2_REFUSAL_TEXT[reason] : undefined) ?? REFUSAL_TEXT[reason];
  // The wording of the credential row of the error table (errors.ts, contract CT-16).
  const { message, nextStep } = toolError("CREDENTIAL_INVALID").body.error;
  return { message, nextStep };
};

/**
 * Builds the 401 answer for a reason.
 *
 * @param reason Why the request is refused.
 * @param challenge The `WWW-Authenticate` value; the stage 1 realm challenge by default.
 * @param stage 2 picks the stage 2 wording of the reasons whose stage 1 text names agent keys as
 *   the only credential; 1 (the default) keeps every stage 1 text.
 */
export const authRefusal = (
  reason: CredentialRefusalReason,
  challenge: string = STAGE1_CHALLENGE,
  stage: 1 | 2 = 1,
): AuthRefusal => {
  const { message, nextStep } = refusalText(reason, stage);
  return {
    ok: false,
    status: 401,
    reason,
    headers: { "WWW-Authenticate": challenge, "Cache-Control": "no-store" },
    body: { error: { code: "CREDENTIAL_INVALID", reason, message, retryable: false, nextStep } },
  };
};

/**
 * Builds the 429 answer of the probe limit: the client address used up its budget, so the key was
 * not probed. No challenge, since the credential was not judged.
 *
 * @param retryAfterSeconds Whole seconds until the budget has a slot again, at least 1.
 */
export const probeLimitRefusal = (retryAfterSeconds: number): AuthRefusal => {
  const seconds = Math.max(1, Math.ceil(Number.isFinite(retryAfterSeconds) ? retryAfterSeconds : 1));
  return {
    ok: false,
    status: 429,
    reason: "too_many_attempts",
    headers: { "Retry-After": String(seconds), "Cache-Control": "no-store" },
    body: {
      error: {
        code: "RATE_LIMITED",
        reason: "too_many_attempts",
        message: "Too many keys this endpoint could not recognize came from this address.",
        retryable: true,
        retryAfter: seconds,
        nextStep: `Wait ${seconds} seconds, then send one AI agent key that works. ${HOW_TO_SEND}. Keys are managed at ${API_KEYS_URL}.`,
      },
    },
  };
};

/** The texts of a 403 per account code (stage 2). */
const ACCOUNT_TEXT: Readonly<Record<AccountRefusalCode, { message: string; nextStep: string }>> = {
  AGENTS_NOT_ENABLED: {
    message: "ZapClaw Agents is not available for this account.",
    nextStep: "Nothing needs to change in the MCP client: this connection works once ZapClaw Agents is available for the account.",
  },
  CLIENT_SUSPENDED: {
    message: "This client is suspended: the plan has no room for it.",
    nextStep: "The account owner can upgrade the plan or free a client at https://app.zapclaw.app.",
  },
  CLIENT_ARCHIVED: {
    message: "This client is archived.",
    nextStep: "The account owner can restore the client, or authorize again for another client, at https://app.zapclaw.app.",
  },
  ACCOUNT_REFUSED: {
    message: "ZapClaw refused this connection for its account.",
    nextStep: "The account owner can check the account at https://app.zapclaw.app.",
  },
};

/**
 * Builds the 403 answer of stage 2: the token is live but the backend refuses its account now.
 * Signing in again would not help, so there is no challenge.
 *
 * @param code The account state the introspection named.
 */
export const accountRefusal = (code: AccountRefusalCode): AuthRefusal => {
  const { message, nextStep } = ACCOUNT_TEXT[code];
  return {
    ok: false,
    status: 403,
    reason: "account_refused",
    headers: { "Cache-Control": "no-store" },
    body: { error: { code, reason: "account_refused", message, retryable: false, nextStep } },
  };
};

/**
 * Builds the 503 answer of stage 2: introspection could not answer, or the introspection budget of
 * the process is used up, so nothing is known about the token. Never a 401, because the client
 * must not be sent to sign in for a fault of ours.
 *
 * @param retryAfterSeconds Whole seconds to wait, at least 1.
 */
export const authUnavailableRefusal = (retryAfterSeconds: number = UNAVAILABLE_RETRY_SECONDS): AuthRefusal => {
  const seconds = Math.max(1, Math.ceil(Number.isFinite(retryAfterSeconds) ? retryAfterSeconds : UNAVAILABLE_RETRY_SECONDS));
  return {
    ok: false,
    status: 503,
    reason: "auth_unavailable",
    headers: { "Retry-After": String(seconds), "Cache-Control": "no-store" },
    body: {
      error: {
        code: "UNREACHABLE",
        reason: "auth_unavailable",
        message: "ZapClaw could not check the OAuth access token right now.",
        retryable: true,
        retryAfter: seconds,
        nextStep: `Temporary; retry in ${seconds} seconds with the same token, without signing in again.`,
      },
    },
  };
};

/** Sends a refusal on an Express response. */
export const sendAuthRefusal = (res: Response, refusal: AuthRefusal): void => {
  res.status(refusal.status).set(refusal.headers).json(refusal.body);
};

/** What one probe concluded, as the cache holds it. */
type Verdict =
  | { readonly kind: "valid"; readonly keyInfo: KeyInfo; readonly access: KeyAccessFacts }
  | { readonly kind: "known"; readonly probe: KeyInfoFailureKind }
  | { readonly kind: "unknown"; readonly probe: KeyInfoFailureKind }
  | { readonly kind: "invalid"; readonly reason: "invalid" | "not_agent_key"; readonly probe: KeyInfoFailureKind };

interface ProbeResult {
  readonly verdict: Verdict;
  /** Milliseconds the verdict may be reused; 0 means not at all. */
  readonly ttlMs: number;
}

interface CacheEntry {
  readonly verdict: Verdict;
  readonly expiresAt: number;
}

/** A bounded map of key hash to verdict: expired entries go first, then the oldest. */
interface VerdictCache {
  lookup(hash: string): Verdict | undefined;
  store(hash: string, verdict: Verdict, ttlMs: number): void;
  delete(hash: string): void;
  hashes(): string[];
  clear(): void;
}

const createVerdictCache = (maxEntries: number, now: () => number): VerdictCache => {
  /** Key hash to answer. Never keyed by the key itself. */
  const entries = new Map<string, CacheEntry>();
  return {
    lookup: (hash) => {
      const entry = entries.get(hash);
      if (entry === undefined) return undefined;
      if (entry.expiresAt <= now()) {
        entries.delete(hash);
        return undefined;
      }
      return entry.verdict;
    },
    store: (hash, verdict, ttlMs) => {
      entries.delete(hash);
      if (entries.size >= maxEntries) {
        const time = now();
        for (const [key, entry] of entries) if (entry.expiresAt <= time) entries.delete(key);
      }
      while (entries.size >= maxEntries) {
        const oldest = entries.keys().next();
        if (oldest.done === true) break;
        entries.delete(oldest.value);
      }
      entries.set(hash, { verdict, expiresAt: now() + ttlMs });
    },
    delete: (hash) => void entries.delete(hash),
    hashes: () => {
      const time = now();
      return [...entries.entries()].filter(([, entry]) => entry.expiresAt > time).map(([hash]) => hash);
    },
    clear: () => entries.clear(),
  };
};

/**
 * The bucket of the probe limit for a client address: an IPv4 address as it is (also when it
 * comes IPv4 mapped), an IPv6 address by its prefix, /64 by default since one host commonly holds
 * a whole /64 (an OAuth token's miss groups by {@link OAUTH_IPV6_BUCKET_PREFIX}). Anything else,
 * or no address, shares the bucket `unknown`.
 *
 * @param address The client address, for example Express `req.ip`.
 * @param ipv6Prefix The prefix length an IPv6 address is grouped by: 48, 56 or 64 (the default).
 */
export const clientBucketOf = (address: string | undefined, ipv6Prefix: Ipv6BucketPrefix = 64): string => {
  if (typeof address !== "string") return "unknown";
  let text = address.trim();
  if (text.startsWith("[") && text.endsWith("]")) text = text.slice(1, -1);
  const zone = text.indexOf("%");
  if (zone !== -1) text = text.slice(0, zone);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(text);
  if (mapped !== null && isIP(mapped[1] ?? "") === 4) return mapped[1] ?? "unknown";
  const family = isIP(text);
  if (family === 4) return text;
  if (family !== 6) return "unknown";
  const groupsOf = (part: string): string[] =>
    part === "" ? [] : part.split(":").flatMap((group) => (group.includes(".") ? ["0", "0"] : [group]));
  const gap = text.indexOf("::");
  const head = groupsOf(gap === -1 ? text : text.slice(0, gap));
  const tail = gap === -1 ? [] : groupsOf(text.slice(gap + 2));
  const full = gap === -1 ? head : [...head, ...new Array<string>(Math.max(0, 8 - head.length - tail.length)).fill("0"), ...tail];
  const prefix: Ipv6BucketPrefix = ipv6Prefix === 48 || ipv6Prefix === 56 ? ipv6Prefix : 64;
  const whole = Math.floor(prefix / 16);
  const bits = prefix % 16;
  const kept = full.slice(0, whole).map((group) => parseInt(group, 16));
  if (bits > 0) kept.push(parseInt(full[whole] ?? "0", 16) & ((0xffff << (16 - bits)) & 0xffff));
  return `${kept.map((group) => group.toString(16)).join(":")}::/${prefix}`;
};

/** One slot of a client's probe budget, taken when a probe starts. */
interface ProbeSlot {
  readonly at: number;
}

/** The probe budget of every client address (see the module comment). */
interface ProbeLimiter {
  /** Takes a slot, or says how many seconds until one is free. */
  take(bucket: string): { readonly slot: ProbeSlot } | { readonly retryAfterSeconds: number };
  /** Gives a slot back: its probe ended with a key the API recognized. */
  release(bucket: string, slot: ProbeSlot): void;
}

const createProbeLimiter = (limit: number, now: () => number): ProbeLimiter => {
  const clients = new Map<string, ProbeSlot[]>();
  const live = (bucket: string, time: number): ProbeSlot[] => {
    const slots = (clients.get(bucket) ?? []).filter((slot) => slot.at > time - PROBE_LIMIT_WINDOW_MS);
    clients.delete(bucket);
    if (slots.length > 0) clients.set(bucket, slots);
    return slots;
  };
  return {
    take: (bucket) => {
      const time = now();
      const slots = live(bucket, time);
      if (slots.length >= limit) {
        const oldest = slots[0]?.at ?? time;
        return { retryAfterSeconds: Math.max(1, Math.ceil((oldest + PROBE_LIMIT_WINDOW_MS - time) / 1000)) };
      }
      if (slots.length === 0 && clients.size >= MAX_TRACKED_CLIENTS) {
        const oldest = clients.keys().next();
        if (oldest.done !== true) clients.delete(oldest.value);
      }
      const slot: ProbeSlot = { at: time };
      clients.delete(bucket);
      clients.set(bucket, [...slots, slot]);
      return { slot };
    },
    release: (bucket, slot) => {
      const slots = clients.get(bucket);
      if (slots === undefined) return;
      const rest = slots.filter((held) => held !== slot);
      if (rest.length === 0) clients.delete(bucket);
      else clients.set(bucket, rest);
    },
  };
};

/** One slot of the introspection budget of the process, taken when an OAuth miss starts its call. */
interface IntrospectionSlot {
  readonly at: number;
  readonly bucket: string;
  /** True for a slot of the reserve, taken once the shared part was used up. */
  readonly reserve: boolean;
}

/** The introspection budget of the whole process (see the module comment, INTROSPECTION BUDGET). */
interface IntrospectionBudget {
  /** Takes a slot for a client bucket, or says how many seconds until the shared part has one. */
  take(bucket: string): { readonly slot: IntrospectionSlot } | { readonly retryAfterSeconds: number };
  /** Gives a slot back: its introspection ended with a token the backend recognized. */
  release(slot: IntrospectionSlot): void;
}

const createIntrospectionBudget = (
  sharedLimit: number,
  reserveLimit: number,
  reservePerClient: number,
  now: () => number,
): IntrospectionBudget => {
  // Both lists stay at most sharedLimit and reserveLimit long, so filtering them stays cheap.
  let shared: IntrospectionSlot[] = [];
  let reserve: IntrospectionSlot[] = [];
  const prune = (time: number): void => {
    const from = time - PROBE_LIMIT_WINDOW_MS;
    shared = shared.filter((slot) => slot.at > from);
    reserve = reserve.filter((slot) => slot.at > from);
  };
  return {
    take: (bucket) => {
      const time = now();
      prune(time);
      if (shared.length < sharedLimit) {
        const slot: IntrospectionSlot = { at: time, bucket, reserve: false };
        shared.push(slot);
        return { slot };
      }
      const held = reserve.reduce((count, slot) => count + (slot.bucket === bucket ? 1 : 0), 0);
      if (reserve.length < reserveLimit && held < reservePerClient) {
        const slot: IntrospectionSlot = { at: time, bucket, reserve: true };
        reserve.push(slot);
        return { slot };
      }
      const oldest = shared.reduce((least, slot) => Math.min(least, slot.at), time);
      const seconds = Math.ceil((oldest + PROBE_LIMIT_WINDOW_MS - time) / 1000);
      return { retryAfterSeconds: Math.min(Math.ceil(PROBE_LIMIT_WINDOW_MS / 1000), Math.max(1, seconds)) };
    },
    release: (slot) => {
      if (slot.reserve) reserve = reserve.filter((held) => held !== slot);
      else shared = shared.filter((held) => held !== slot);
    },
  };
};

const accessOf = (info: KeyInfo): KeyAccessFacts => ({
  mode: info.connection.mode,
  scopes: KNOWN_SCOPES.filter((scope) => info.connection.scopes.includes(scope)),
});

const assertWhole = (name: string, value: number, min: number, max: number): number => {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`${name} must be a whole number from ${min} to ${max}.`);
  }
  return value;
};

/**
 * What the SDK gate's verifier throws when the introspection gave no live token. It only stops
 * verifyBearerToken; the outcome the gate kept decides the answer (see authenticateOAuth).
 */
class GateClosedError extends Error {
  constructor() {
    super("The introspection gave no live token.");
    this.name = "GateClosedError";
  }
}

/** The stage 2 facts an authenticator needs, checked once at build time. */
interface OAuthSide {
  readonly verifier: IntrospectionVerifier;
  readonly expectedResource: URL;
  readonly canonicalExpected: string;
  readonly resourceMetadataUrl: string;
  readonly budget: IntrospectionBudget;
}

const oauthSideOf = (oauth: OAuthAuthenticatorOptions, now: () => number): OAuthSide => {
  if (typeof oauth.verifier?.introspect !== "function" || typeof oauth.verifier.lookup !== "function") {
    throw new TypeError("Stage 2 needs an introspection verifier.");
  }
  const canonicalExpected = canonicalResource(oauth.resourceUrl);
  if (canonicalExpected === null) throw new TypeError("Stage 2 needs the resource URL of this endpoint.");
  const ceiling = Math.floor(BACKEND_INTROSPECTION_LIMIT / 2);
  const missLimit = assertWhole("missLimit", oauth.missLimit ?? OAUTH_MISS_LIMIT, 1, ceiling);
  const reserveLimit = assertWhole("reserveLimit", oauth.reserveLimit ?? OAUTH_RESERVE_LIMIT, 0, ceiling);
  const reservePerClient = assertWhole(
    "reservePerClient",
    oauth.reservePerClient ?? OAUTH_RESERVE_PER_CLIENT,
    1,
    Number.MAX_SAFE_INTEGER,
  );
  if (missLimit + reserveLimit > ceiling) {
    throw new TypeError(`missLimit and reserveLimit must add up to at most ${ceiling}, half of the backend's limit.`);
  }
  return {
    verifier: oauth.verifier,
    expectedResource: new URL(oauth.resourceUrl),
    canonicalExpected,
    resourceMetadataUrl: protectedResourceMetadataUrlOf(oauth.resourceUrl),
    budget: createIntrospectionBudget(missLimit, reserveLimit, reservePerClient, now),
  };
};

/**
 * The authenticator of both stages. With `oauthOptions` undefined it is exactly the stage 1
 * authenticator; every stage 2 branch below tests `oauth` and nothing else.
 */
const buildAuthenticator = (
  options: AgentKeyAuthenticatorOptions,
  oauthOptions: OAuthAuthenticatorOptions | undefined,
): AgentKeyAuthenticator => {
  const ttlMs = assertWhole("ttlMs", options.ttlMs ?? KEY_CACHE_TTL_MS, 1, KEY_CACHE_TTL_MS);
  const maxEntries = assertWhole("maxEntries", options.maxEntries ?? MAX_CACHE_ENTRIES, 1, Number.MAX_SAFE_INTEGER);
  const maxRefused = assertWhole(
    "maxRefusedEntries",
    options.maxRefusedEntries ?? MAX_REFUSED_ENTRIES,
    1,
    Number.MAX_SAFE_INTEGER,
  );
  const probeLimit = assertWhole(
    "probeLimitPerClient",
    options.probeLimitPerClient ?? PROBE_LIMIT_PER_CLIENT,
    1,
    Number.MAX_SAFE_INTEGER,
  );
  const now = options.now ?? Date.now;
  const oauth = oauthOptions === undefined ? undefined : oauthSideOf(oauthOptions, now);
  const stage: 1 | 2 = oauth === undefined ? 1 : 2;
  const challenge =
    oauth === undefined
      ? STAGE1_CHALLENGE
      : authChallenge({ resourceMetadataUrl: oauth.resourceMetadataUrl, scopes: OAUTH_SCOPES });
  /** Valid and known keys. */
  const cache = createVerdictCache(maxEntries, now);
  /** Refused keys, apart so that made up keys can never push a valid answer out. */
  const refusedCache = createVerdictCache(maxRefused, now);
  const limiter = createProbeLimiter(probeLimit, now);
  /** Key hash to the probe in flight for it. */
  const inflight = new Map<string, Promise<ProbeResult>>();

  const emit = (event: AuthEvent): void => {
    if (options.onEvent === undefined) return;
    try {
      options.onEvent(event);
    } catch {
      // A failing log callback never changes the outcome.
    }
  };

  const lookup = (hash: string): Verdict | undefined => cache.lookup(hash) ?? refusedCache.lookup(hash);

  const store = (hash: string, result: ProbeResult): void => {
    if (result.ttlMs <= 0) return;
    const refused = result.verdict.kind === "invalid";
    (refused ? cache : refusedCache).delete(hash);
    (refused ? refusedCache : cache).store(hash, result.verdict, result.ttlMs);
  };

  const probe = async (key: Secret): Promise<ProbeResult> => {
    let answer: KeyInfoResult;
    try {
      const client = createApiClient({
        baseUrl: options.apiUrl,
        credential: { kind: "agentKey", key: key.reveal() },
        transport: { kind: "http" },
        packageVersion: options.packageVersion,
        ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      });
      answer = await fetchKeyInfo(client, { timeoutMs: KEY_PROBE_TIMEOUT_MS });
    } catch {
      return { verdict: { kind: "unknown", probe: "unexpected" }, ttlMs: 0 };
    }
    if (answer.ok) {
      const verdict: Verdict = { kind: "valid", keyInfo: answer.info, access: accessOf(answer.info) };
      const expiresAt = answer.info.connection.expiresAt === null ? NaN : Date.parse(answer.info.connection.expiresAt);
      const untilExpiry = Number.isFinite(expiresAt) ? expiresAt - now() : Infinity;
      return { verdict, ttlMs: Math.max(0, Math.min(ttlMs, untilExpiry)) };
    }
    const { kind, code } = answer.failure;
    switch (kind) {
      case "credential_invalid":
        return { verdict: { kind: "invalid", reason: "invalid", probe: kind }, ttlMs };
      case "not_agent_key":
        return { verdict: { kind: "invalid", reason: "not_agent_key", probe: kind }, ttlMs };
      case "scope_missing":
        return { verdict: { kind: "known", probe: kind }, ttlMs };
      case "restricted":
        // Only a code of the contract proves the ZapClaw API answered; a 403 without one, or with
        // a code nobody documented, may be a WAF or CDN block page that knows nothing of the key.
        if (code !== null && isMappedPair(403, code)) return { verdict: { kind: "known", probe: kind }, ttlMs };
        return { verdict: { kind: "unknown", probe: "unexpected" }, ttlMs: 0 };
      default:
        return { verdict: { kind: "unknown", probe: kind }, ttlMs: 0 };
    }
  };

  const outcomeOf = (
    verdict: Verdict,
    key: Secret,
    source: CredentialSource,
    keyHash: string,
    cacheState: AuthEvent["cache"],
  ): AuthOutcome => {
    const keyId = keyHash.slice(0, EVENT_KEY_ID_LENGTH);
    if (verdict.kind === "invalid") {
      emit({ outcome: "refused", reason: verdict.reason, source, keyId, cache: cacheState, probe: verdict.probe });
      return authRefusal(verdict.reason, challenge, stage);
    }
    const valid = verdict.kind === "valid";
    const verified = verdict.kind !== "unknown";
    emit({
      outcome: "accepted",
      source,
      keyId,
      cache: cacheState,
      verified,
      ...(valid ? {} : { probe: verdict.probe }),
    });
    return {
      ok: true,
      kind: "agent_key",
      key,
      source,
      keyHash,
      access: valid ? verdict.access : null,
      keyInfo: valid ? verdict.keyInfo : null,
      verified,
    };
  };

  /** Resolves an agent key: the whole of stage 1 after the headers were read. */
  const authenticateKey = async (key: Secret, source: CredentialSource, request: AuthRequest): Promise<AuthOutcome> => {
    const keyHash = hashKey(key);
    const cached = lookup(keyHash);
    if (cached !== undefined) return outcomeOf(cached, key, source, keyHash, "hit");

    let pending = inflight.get(keyHash);
    const shared = pending !== undefined;
    if (pending === undefined) {
      const bucket = clientBucketOf(request.clientIp);
      const taken = limiter.take(bucket);
      if (!("slot" in taken)) {
        emit({
          outcome: "refused",
          reason: "too_many_attempts",
          source,
          keyId: keyHash.slice(0, EVENT_KEY_ID_LENGTH),
          cache: "none",
        });
        return probeLimitRefusal(taken.retryAfterSeconds);
      }
      pending = probe(key).then((result) => {
        const kind = result.verdict.kind;
        if (kind === "valid" || kind === "known") limiter.release(bucket, taken.slot);
        store(keyHash, result);
        return result;
      });
      inflight.set(keyHash, pending);
      const own = pending;
      void own.finally(() => {
        if (inflight.get(keyHash) === own) inflight.delete(keyHash);
      });
    }
    const result = await pending;
    return outcomeOf(result.verdict, key, source, keyHash, shared ? "shared" : "miss");
  };

  /**
   * Resolves an OAuth access token (stage 2): introspection through the verifier, then the SDK's
   * verifyBearerToken over the answer, so the audience and expiry checks are the SDK's own. The
   * gate hands the SDK the outcome of the one introspection of this request; it never asks twice.
   */
  const authenticateOAuth = async (side: OAuthSide, token: Secret, request: AuthRequest): Promise<AuthOutcome> => {
    const tokenId = hashKey(token).slice(0, EVENT_KEY_ID_LENGTH);
    const base = { credential: "oauth", source: "authorization" } as const;

    let cacheState: AuthEvent["cache"];
    let held: { readonly bucket: string; readonly slot: ProbeSlot; readonly budget: IntrospectionSlot } | undefined;
    if (side.verifier.lookup(token) !== undefined) {
      cacheState = "hit";
    } else if (side.verifier.pending(token)) {
      cacheState = "shared";
    } else {
      const bucket = clientBucketOf(request.clientIp, OAUTH_IPV6_BUCKET_PREFIX);
      const taken = limiter.take(bucket);
      if (!("slot" in taken)) {
        emit({ outcome: "refused", reason: "too_many_attempts", ...base, keyId: tokenId, cache: "none" });
        return probeLimitRefusal(taken.retryAfterSeconds);
      }
      const budgeted = side.budget.take(bucket);
      if (!("slot" in budgeted)) {
        // Nothing is called, so the client's own slot goes back.
        limiter.release(bucket, taken.slot);
        emit({ outcome: "refused", reason: "auth_unavailable", ...base, keyId: tokenId, cache: "none", introspection: "saturated" });
        return authUnavailableRefusal(budgeted.retryAfterSeconds);
      }
      held = { bucket, slot: taken.slot, budget: budgeted.slot };
      cacheState = "miss";
    }

    const seen: { outcome?: IntrospectionOutcome } = {};
    const gate: OAuthTokenVerifier = {
      verifyAccessToken: async (text) => {
        const outcome = await side.verifier.introspect(text);
        seen.outcome = outcome;
        if (outcome.kind === "active") return authInfoOf(outcome, text);
        throw new GateClosedError();
      },
    };
    let passed = false;
    try {
      await verifyBearerToken(`Bearer ${token.reveal()}`, {
        verifier: gate,
        expectedResource: side.expectedResource,
        resourceMetadataUrl: side.resourceMetadataUrl,
      });
      passed = true;
    } catch {
      passed = false;
    }
    const outcome = seen.outcome;
    if (held !== undefined && (outcome?.kind === "active" || outcome?.kind === "refused")) {
      limiter.release(held.bucket, held.slot);
      side.budget.release(held.budget);
    }

    const refuse = (reason: AuthRefusalReason, refusal: AuthRefusal, introspection?: IntrospectionEventKind): AuthRefusal => {
      emit({ outcome: "refused", reason, ...base, keyId: tokenId, cache: cacheState, ...(introspection ? { introspection } : {}) });
      return refusal;
    };

    if (outcome === undefined) return refuse("auth_unavailable", authUnavailableRefusal(), "unexpected");
    if (outcome.kind === "inactive") {
      return refuse("token_inactive", authRefusal("token_inactive", challenge, stage), "inactive");
    }
    if (outcome.kind === "refused") return refuse("account_refused", accountRefusal(outcome.code), "refused");
    if (outcome.kind === "unavailable") {
      return refuse("auth_unavailable", authUnavailableRefusal(outcome.retryAfterSeconds), outcome.failure);
    }
    if (!passed) {
      // The answer is live, so the SDK refused it for its audience or its expiry.
      const reason = canonicalResource(outcome.resource) === side.canonicalExpected ? "token_expired" : "token_audience";
      return refuse(reason, authRefusal(reason, challenge, stage), "active");
    }

    const keyHash = hashKey(`oauth_grant:${outcome.grant.id}`);
    emit({ outcome: "accepted", ...base, keyId: keyHash.slice(0, EVENT_KEY_ID_LENGTH), cache: cacheState, verified: true, introspection: "active" });
    return {
      ok: true,
      kind: "oauth",
      source: "authorization",
      keyHash,
      internalToken: outcome.internalToken,
      grant: {
        id: outcome.grant.id,
        organizationId: outcome.grant.organizationId,
        tenantId: outcome.grant.tenantId,
        clientId: outcome.clientId,
      },
      access: { mode: outcome.grant.mode, scopes: outcome.grant.scopes },
      expiresAt: Math.floor(outcome.accessTokenExpiresAt / 1000),
      verified: true,
    };
  };

  const authenticate = async (request: AuthRequest): Promise<AuthOutcome> => {
    try {
      if (oauth !== undefined) {
        const extracted = extractStage2Credential(request);
        if (!extracted.ok) {
          emit({ outcome: "refused", reason: extracted.reason, cache: "none" });
          return authRefusal(extracted.reason, challenge, stage);
        }
        if (extracted.kind === "oauth") return await authenticateOAuth(oauth, extracted.token, request);
        return await authenticateKey(extracted.key, extracted.source, request);
      }
      const extracted = extractAgentKey(request);
      if (!extracted.ok) {
        emit({ outcome: "refused", reason: extracted.reason, cache: "none" });
        return authRefusal(extracted.reason, challenge);
      }
      return await authenticateKey(extracted.key, extracted.source, request);
    } catch {
      // Nothing above should throw; if it does, the credential is not trusted.
      emit({ outcome: "refused", reason: "invalid", cache: "none" });
      return authRefusal("invalid", challenge, stage);
    }
  };

  return Object.freeze({
    authenticate,
    challenge,
    stage,
    cachedKeyHashes: () => [...cache.hashes(), ...refusedCache.hashes(), ...(oauth?.verifier.cachedTokenHashes() ?? [])],
    clear: () => {
      cache.clear();
      refusedCache.clear();
      oauth?.verifier.clear();
    },
  });
};

/**
 * Builds the stage 1 authenticator: AI agent keys only, the realm challenge.
 *
 * @throws TypeError when ttlMs, maxEntries, maxRefusedEntries or probeLimitPerClient is out of
 *   range. A bad apiUrl is found at the first probe and treated like an unreachable API.
 */
export const createAgentKeyAuthenticator = (options: AgentKeyAuthenticatorOptions): AgentKeyAuthenticator =>
  buildAuthenticator(options, undefined);

/**
 * Builds the authenticator of serve mode: stage 2 when `options.oauth` is present (agent keys as
 * in stage 1, plus OAuth access tokens and the resource metadata challenge), else exactly
 * {@link createAgentKeyAuthenticator}.
 *
 * @throws TypeError as {@link createAgentKeyAuthenticator} does, and when `oauth` has no verifier,
 *   no usable resource URL, or budget limits out of range (missLimit and reserveLimit add up to at
 *   most half of {@link BACKEND_INTROSPECTION_LIMIT}).
 */
export const createServeAuthenticator = (options: ServeAuthenticatorOptions): AgentKeyAuthenticator => {
  const { oauth, ...stage1 } = options;
  return buildAuthenticator(stage1, oauth);
};

/** Dependencies of {@link authenticatorFromServeConfig}. */
export type ServeAuthenticatorDeps = Omit<AgentKeyAuthenticatorOptions, "apiUrl"> & {
  /** Test seams of the stage 2 verifier (its fetch and clock default to `fetch` and `now`). */
  readonly introspection?: Omit<IntrospectionVerifierOptions, "internalApiUrl" | "secret" | "packageVersion"> | undefined;
};

/**
 * Builds the authenticator of serve mode from its configuration. With ZAPCLAW_INTERNAL_API_URL and
 * MCP_INTROSPECT_SECRET unset (`config.oauth` undefined) this is exactly stage 1; with both, stage
 * 2 over an introspection verifier of `config.oauth`, with `config.resourceUrl` as the audience.
 * Stage 2 code branches on `config.oauth` only (see the module comment).
 */
export const authenticatorFromServeConfig = (
  config: Pick<ServeConfig, "apiUrl" | "oauth" | "resourceUrl">,
  deps: ServeAuthenticatorDeps,
): AgentKeyAuthenticator => {
  const { introspection, ...keyDeps } = deps;
  if (config.oauth === undefined) return createAgentKeyAuthenticator({ ...keyDeps, apiUrl: config.apiUrl });
  const verifier = createIntrospectionVerifier({
    ...(keyDeps.fetch === undefined ? {} : { fetch: keyDeps.fetch }),
    ...(keyDeps.now === undefined ? {} : { now: keyDeps.now }),
    ...introspection,
    internalApiUrl: config.oauth.internalApiUrl,
    secret: config.oauth.introspectSecret,
    packageVersion: keyDeps.packageVersion,
  });
  return createServeAuthenticator({ ...keyDeps, apiUrl: config.apiUrl, oauth: { verifier, resourceUrl: config.resourceUrl } });
};

/**
 * The client address of an Express request: `req.ip`, which follows the app's `trust proxy`
 * setting (behind the platform proxy the app must trust that hop, or every caller shares the
 * proxy's budget), else the socket's remote address. Never throws.
 */
const clientIpOf = (req: Request): string | undefined => {
  try {
    const ip: unknown = req.ip;
    if (typeof ip === "string" && ip !== "") return ip;
    const remote: unknown = (req as { socket?: { remoteAddress?: unknown } }).socket?.remoteAddress;
    return typeof remote === "string" && remote !== "" ? remote : undefined;
  } catch {
    return undefined;
  }
};

/** What {@link AgentKeyAuthenticator.authenticate} reads from an Express request. */
const authRequestOf = (req: Request): AuthRequest => ({
  headers: req.headers,
  url: req.originalUrl ?? req.url,
  clientIp: clientIpOf(req),
});

/**
 * Adapts the authenticator to the `authenticate` dependency of `createServeApp` (http/app.ts).
 * A refusal goes through as it is (status, challenge, JSON body). An agent key success becomes the
 * caller: the key hash, the agent key credential of this request only, and the access facts, where
 * null (nothing known, or a 403) becomes undefined so the server serves the `deferred` auth kind.
 * An OAuth success (stage 2) becomes the caller of the internal token: the REST calls carry
 * `Authorization: Bearer zc_int_...` and never the access token, the grant id is the credential id
 * and the requestState identity, and the granted scopes shape the tool list. The target is read
 * from `originalUrl`, so a query string credential is refused under any mount path.
 */
export const toHttpAuthenticator =
  (authenticator: AgentKeyAuthenticator): HttpAuthenticator =>
  async (req) => {
    const outcome = await authenticator.authenticate(authRequestOf(req));
    if (!outcome.ok) return outcome;
    if (outcome.kind === "oauth") {
      return {
        ok: true,
        caller: {
          keyHash: outcome.keyHash,
          credential: { kind: "internalToken", token: outcome.internalToken.reveal() },
          access: outcome.access,
          credentialId: outcome.grant.id,
          credentialRef: { kind: "oauth_grant", id: outcome.grant.id },
        },
      };
    }
    return {
      ok: true,
      caller: {
        keyHash: outcome.keyHash,
        credential: { kind: "agentKey", key: outcome.key.reveal() },
        access: outcome.access ?? undefined,
      },
    };
  };

/** Where {@link requireAgentKey} puts the {@link AcceptedAuth} of an accepted request. */
export const AUTH_LOCALS_KEY = "zapclawAuth";

/**
 * Express middleware: refuses with the refusal's status (401 for a credential) or stores the
 * {@link AcceptedAuth} in `res.locals[AUTH_LOCALS_KEY]` and calls next. The target is read from
 * `originalUrl`, so a query string survives any mount path.
 */
export const requireAgentKey = (authenticator: AgentKeyAuthenticator): RequestHandler => (req, res, next) => {
  authenticator
    .authenticate(authRequestOf(req))
    .then((outcome) => {
      if (!outcome.ok) {
        sendAuthRefusal(res, outcome);
        return;
      }
      res.locals[AUTH_LOCALS_KEY] = outcome;
      next();
    })
    .catch(next);
};

/** The {@link AcceptedAuth} that {@link requireAgentKey} stored, or undefined. */
export const authOf = (res: Response): AcceptedAuth | undefined => {
  const value: unknown = res.locals[AUTH_LOCALS_KEY];
  return value !== null && typeof value === "object" && (value as AcceptedAuth).ok === true
    ? (value as AcceptedAuth)
    : undefined;
};

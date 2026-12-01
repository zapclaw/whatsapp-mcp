/**
 * Stage 2 of the remote endpoint (plan M13.1, M13.2): the OAuth access token verifier, and the
 * protected resource facts that the 401 challenge (http/auth.ts) and the metadata route
 * (http/app.ts) share. Nothing here runs unless ZAPCLAW_INTERNAL_API_URL and
 * MCP_INTROSPECT_SECRET are set (config.ts `ServeConfig.oauth`).
 *
 * NO TOKEN PASSTHROUGH. An OAuth access token (`zc_oat_`) is issued for the MCP resource
 * (https://mcp.zapclaw.app/mcp) and never reaches the REST API. The verifier posts it to the
 * backend's internal listener, `POST ZAPCLAW_INTERNAL_API_URL/internal/mcp/introspect` with
 * `Authorization: Bearer MCP_INTROSPECT_SECRET` and the JSON body `{ "token": ... }`, and gets
 * back the summary of the grant and an internal token (`zc_int_`, 5 minutes, bound to the grant).
 * Every REST call of the request then carries `Authorization: Bearer zc_int_...` (http/auth.ts
 * builds that credential); the access token itself goes nowhere else, neither in a header nor in a
 * URL. The secret alone grants nothing: without a live access token there is nothing to exchange.
 *
 * THE CACHE. An answer is reused for at most {@link INTROSPECTION_CACHE_TTL_MS} under the SHA-256
 * of the access token, and never beyond the internal token's expiry less
 * {@link INTERNAL_TOKEN_MARGIN_MS}, so no request starts with an internal token about to die; that
 * expiry is the earlier of the answer's `expiresAt` and the time of the answer plus `expiresIn`,
 * which also bounds a clock that runs behind the backend's. Concurrent requests with one token share
 * one introspection. A dead token (401 TOKEN_INACTIVE) and an account the backend refuses (403) are
 * held in their own smaller cache for the same 60 seconds, so made up tokens can never push a live
 * answer out. Anything else (offline, timeout, 429, 5xx, a refused secret, introspection switched
 * off, an answer outside the recorded shape) is not cached, so the next request asks again. A
 * revocation therefore reaches this service within 60 seconds and the REST API at once (plan
 * M13.3, Connected apps).
 *
 * WHAT AN ANSWER MEANS (backend src/internal/oauth/introspect.js; recorded examples in
 * test/fixtures/introspect, copied from the backend's tests).
 * - 200 with the recorded shape: `active`, with the internal token, its expiry, the access token's
 *   expiry, the resource, the client id, the granted scopes and the grant (id, organization,
 *   tenant, mode, scopes).
 * - 401 TOKEN_INACTIVE: `inactive`. The token is unknown, expired, revoked or not an access token:
 *   the client must sign in again.
 * - 403: `refused`, the account state the REST API gives an AI agent key (AGENTS_NOT_ENABLED,
 *   CLIENT_SUSPENDED, the archived body without a code). Signing in again does not help.
 * - Everything else is `unavailable` with its cause: `secret_refused` (401 UNAUTHENTICATED, a
 *   configuration problem of this service, never a reason to send the user to sign in), `disabled`
 *   (404, introspection is off), `invalid_request` (400, 413, 415), `rate_limited` (429, with the
 *   backend's wait), `server_error` (5xx), `timeout`, `offline`, `invalid_response` and
 *   `unexpected`.
 *
 * THE SDK CONTRACT. {@link IntrospectionVerifier.verifyAccessToken} implements the SDK's
 * OAuthTokenVerifier: it always sets `expiresAt` (the access token's expiry in seconds; the SDK's
 * verifyBearerToken answers 401 without it) and `resource` (the resource the token was issued for,
 * so verifyBearerToken can check the audience), throws an OAuthError `invalid_token` for an
 * inactive token, and an {@link IntrospectionError} for the rest.
 *
 * SECRECY. The secret, the access token and the internal token live in a {@link Secret} or in the
 * closure of one call. Cache keys and in flight keys are SHA-256 hex digests. An outcome serializes
 * without the internal token; nothing here logs, and no error carries a token, the secret or a body.
 */
import { createHash } from "node:crypto";
import {
  OAuthError,
  OAuthErrorCode,
  getOAuthProtectedResourceMetadataUrl,
  type AuthInfo,
  type OAuthTokenVerifier,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Scope } from "../api/operations.js";
import { INTROSPECT_SECRET_PATTERN, Secret } from "../config.js";
import type { AgentMode } from "../tools/shared.js";

/** Where the backend's internal listener answers introspection (plan M13.4). */
export const INTROSPECTION_PATH = "/internal/mcp/introspect";

/** How long an answer is reused at most (plan M13.2). Also the upper bound of a custom ttlMs. */
export const INTROSPECTION_CACHE_TTL_MS = 60_000;

/** Time limit of one introspection, the answer's body included. */
export const INTROSPECTION_TIMEOUT_MS = 5_000;

/** Least life a cached internal token keeps: a cached answer goes this long before its expiry. */
export const INTERNAL_TOKEN_MARGIN_MS = 30_000;

/** Most live answers held at once; the oldest goes first when the cache is full. */
export const MAX_INTROSPECTION_ENTRIES = 10_000;

/** Most inactive or refused tokens held at once, apart from the live answers. */
export const MAX_INACTIVE_ENTRIES = 2_000;

/** Largest answer body read. A real answer is under 1 KB. */
export const MAX_INTROSPECTION_BODY_BYTES = 16_384;

/** Seconds a caller is told to wait when introspection cannot answer and the backend named none. */
export const UNAVAILABLE_RETRY_SECONDS = 10;

/** Longest wait passed on from the backend, in seconds. */
export const MAX_RETRY_AFTER_SECONDS = 60;

/** Every ZapClaw OAuth access token starts with this prefix (plan M13.3). */
export const ACCESS_TOKEN_PREFIX = "zc_oat_";

/** Every internal token the introspection hands out starts with this prefix. */
export const INTERNAL_TOKEN_PREFIX = "zc_int_";

/** An access token: the prefix and 43 base64url characters, 32 random bytes (plan M13.3). */
export const ACCESS_TOKEN_PATTERN = /^zc_oat_[A-Za-z0-9_-]{43}$/;

/** An internal token, the same format with its own prefix. */
const INTERNAL_TOKEN_PATTERN = /^zc_int_[A-Za-z0-9_-]{43}$/;

/** A lowercase UUID, the form of every id the backend answers. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The three scopes of a grant, in the order of plan M4.2, M13.2 and M13.3. */
export const OAUTH_SCOPES: readonly Scope[] = Object.freeze(["account:read", "conversations:read", "messages:send"]);

/** How the Protected Resource Metadata says a token travels: in the Authorization header only. */
export const BEARER_METHODS: readonly string[] = Object.freeze(["header"]);

// ---------------------------------------------------------------------------------------------
// Protected resource facts
// ---------------------------------------------------------------------------------------------

/**
 * The URL of the Protected Resource Metadata of a resource (RFC 9728, path aware): for
 * https://mcp.zapclaw.app/mcp it is https://mcp.zapclaw.app/.well-known/oauth-protected-resource/mcp.
 * Built with the SDK's own helper, so the challenge and the route always agree with it.
 */
export const protectedResourceMetadataUrlOf = (resourceUrl: string): string =>
  getOAuthProtectedResourceMetadataUrl(new URL(resourceUrl));

/** The Protected Resource Metadata document, with exactly the fields of plan M13.2. */
export interface ProtectedResourceMetadata {
  readonly resource: string;
  readonly authorization_servers: readonly string[];
  readonly scopes_supported: readonly string[];
  readonly bearer_methods_supported: readonly string[];
}

/**
 * Builds the Protected Resource Metadata of serve mode: the resource is the MCP endpoint
 * (config.ts `resourceUrl`), the one authorization server is the public REST API origin (Claude
 * reads only the first entry), the scopes are the three grant scopes, and a token travels only in
 * the Authorization header.
 *
 * @throws TypeError when the authorization server is not https (http only for localhost or
 *   127.0.0.1) or carries a query or a fragment.
 */
export const protectedResourceMetadataOf = (config: {
  readonly resourceUrl: string;
  readonly apiUrl: string;
}): ProtectedResourceMetadata => {
  const issuer = new URL(config.apiUrl);
  const local = issuer.hostname === "localhost" || issuer.hostname === "127.0.0.1";
  if (issuer.protocol !== "https:" && !(issuer.protocol === "http:" && local)) {
    throw new TypeError("The authorization server must be https (http only for localhost or 127.0.0.1).");
  }
  if (issuer.search !== "" || issuer.hash !== "" || issuer.username !== "" || issuer.password !== "") {
    throw new TypeError("The authorization server must not carry credentials, a query or a fragment.");
  }
  return Object.freeze({
    resource: config.resourceUrl,
    authorization_servers: Object.freeze([config.apiUrl]),
    scopes_supported: OAUTH_SCOPES,
    bearer_methods_supported: BEARER_METHODS,
  });
};

/**
 * The comparable form of a resource identifier, the way the SDK's verifyBearerToken compares an
 * audience: the URL as parsed (scheme and host lower case, default port dropped), without its
 * fragment and without one trailing slash. Null for a value that is not an http or https URL.
 */
export const canonicalResource = (value: string | URL): string | null => {
  let url: URL;
  try {
    url = new URL(String(value));
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  url.hash = "";
  return url.href.replace(/\/$/, "");
};

// ---------------------------------------------------------------------------------------------
// Outcomes
// ---------------------------------------------------------------------------------------------

/** The grant behind a live access token, from the answer's principal summary. */
export interface GrantSummary {
  /** The grant id: the stable credential id of the connection. */
  readonly id: string;
  readonly organizationId: string;
  readonly tenantId: string;
  readonly mode: AgentMode;
  /** The known scopes that both the answer and its principal grant, in the M4.2 order. */
  readonly scopes: readonly Scope[];
  readonly dryRunOnly: boolean;
}

/** A live access token, exchanged for an internal token. */
export interface ActiveIntrospection {
  readonly kind: "active";
  /** The `zc_int_` token every REST call of the request carries. Redacted in every serialization. */
  readonly internalToken: Secret;
  /** Epoch milliseconds after which the internal token is never used from the cache. */
  readonly internalTokenExpiresAt: number;
  /** Epoch milliseconds of the access token's own expiry (the internal expiry when not answered). */
  readonly accessTokenExpiresAt: number;
  /** The resource the access token was issued for, as answered. */
  readonly resource: string;
  /** The public OAuth client id. */
  readonly clientId: string;
  /** The granted scopes as answered, for AuthInfo. */
  readonly scopes: readonly string[];
  readonly grant: GrantSummary;
}

/** The token is not a live access token: the client must sign in again. */
export interface InactiveIntrospection {
  readonly kind: "inactive";
}

/** The account state codes a 403 of the introspection can carry. */
export type AccountRefusalCode = "AGENTS_NOT_ENABLED" | "CLIENT_SUSPENDED" | "CLIENT_ARCHIVED" | "ACCOUNT_REFUSED";

/** A live token whose account cannot use the endpoint now (403). Signing in again does not help. */
export interface RefusedIntrospection {
  readonly kind: "refused";
  readonly code: AccountRefusalCode;
}

/** Why the introspection gave no verdict. */
export type IntrospectionFailureKind =
  | "secret_refused"
  | "disabled"
  | "invalid_request"
  | "rate_limited"
  | "server_error"
  | "timeout"
  | "offline"
  | "invalid_response"
  | "unexpected";

/** No verdict: nothing is known about the token, and nothing is cached. */
export interface UnavailableIntrospection {
  readonly kind: "unavailable";
  readonly failure: IntrospectionFailureKind;
  /** Whole seconds to wait before asking again, from 1 to MAX_RETRY_AFTER_SECONDS. */
  readonly retryAfterSeconds: number;
}

export type IntrospectionOutcome =
  | ActiveIntrospection
  | InactiveIntrospection
  | RefusedIntrospection
  | UnavailableIntrospection;

/** What {@link IntrospectionVerifier.verifyAccessToken} throws for a refused or unavailable answer. */
export class IntrospectionError extends Error {
  readonly outcome: RefusedIntrospection | UnavailableIntrospection;

  constructor(outcome: RefusedIntrospection | UnavailableIntrospection) {
    super(
      outcome.kind === "refused"
        ? "The account of this access token cannot use the MCP endpoint now."
        : "The access token could not be introspected now.",
    );
    this.name = "IntrospectionError";
    this.outcome = outcome;
  }
}

/**
 * The SDK AuthInfo of a live token: `expiresAt` is always set (the access token's expiry, whole
 * seconds) and so is `resource`, the URL the token was issued for. `extra` names the grant; it
 * never carries the internal token.
 *
 * @param outcome A live answer.
 * @param token The access token the answer is for; AuthInfo needs it, nothing here keeps it.
 */
export const authInfoOf = (outcome: ActiveIntrospection, token: string): AuthInfo => ({
  token,
  clientId: outcome.clientId,
  scopes: [...outcome.scopes],
  expiresAt: Math.floor(outcome.accessTokenExpiresAt / 1000),
  resource: new URL(outcome.resource),
  extra: {
    grantId: outcome.grant.id,
    organizationId: outcome.grant.organizationId,
    tenantId: outcome.grant.tenantId,
    mode: outcome.grant.mode,
  },
});

// ---------------------------------------------------------------------------------------------
// The answer's shape
// ---------------------------------------------------------------------------------------------

const boundedText = (max: number) => z.string().min(1).max(max);

/** The 200 body (fixture introspect-200.json). Unknown fields are dropped. */
const activeBodySchema = z.object({
  token: z.string().regex(INTERNAL_TOKEN_PATTERN),
  expiresAt: boundedText(64),
  expiresIn: z.number().min(0).optional(),
  accessTokenExpiresAt: boundedText(64).optional(),
  scopes: z.array(boundedText(64)).max(16),
  resource: boundedText(2_048),
  clientId: boundedText(512),
  principal: z.object({
    kind: z.literal("oauth_grant"),
    credentialType: z.literal("oauth_grant").optional(),
    credentialId: z.string().regex(UUID_PATTERN),
    organizationId: z.string().regex(UUID_PATTERN),
    tenantId: z.string().regex(UUID_PATTERN),
    mode: z.enum(["assistant", "autonomous"]),
    scopes: z.array(boundedText(64)).max(16),
    dryRunOnly: z.boolean().optional(),
  }),
});

/** The code of an error body (`{ error, code }`), or null without one. */
const codeOf = (body: unknown): string | null => {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const code = (body as Record<string, unknown>)["code"];
  return typeof code === "string" ? code : null;
};

/** Whole seconds from 1 to MAX_RETRY_AFTER_SECONDS, or the default. */
const boundedSeconds = (value: unknown): number => {
  const seconds = typeof value === "string" && /^\d{1,6}$/.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 1) return UNAVAILABLE_RETRY_SECONDS;
  return Math.min(MAX_RETRY_AFTER_SECONDS, Math.ceil(seconds));
};

const unavailable = (failure: IntrospectionFailureKind, retryAfterSeconds = UNAVAILABLE_RETRY_SECONDS): UnavailableIntrospection =>
  Object.freeze({ kind: "unavailable", failure, retryAfterSeconds: boundedSeconds(retryAfterSeconds) });

const INACTIVE: InactiveIntrospection = Object.freeze({ kind: "inactive" });

/** The account code of a 403: the backend's code, the archived body (no code), or a generic one. */
const accountCodeOf = (code: string | null): AccountRefusalCode => {
  if (code === "AGENTS_NOT_ENABLED" || code === "CLIENT_SUSPENDED") return code;
  return code === null ? "CLIENT_ARCHIVED" : "ACCOUNT_REFUSED";
};

class BodyTooLargeError extends Error {
  constructor() {
    super("The introspection answer is larger than this service reads.");
    this.name = "BodyTooLargeError";
  }
}

/** Reads at most `limit` bytes of a body; a longer one is cancelled and refused. */
const readBounded = async (response: Response, limit: number): Promise<string> => {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw new BodyTooLargeError();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
};

const isTimeout = (error: unknown): boolean =>
  error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");

/** Hex SHA-256 of a token: the only form of a token a cache or a map may hold. */
const hashToken = (token: string): string => createHash("sha256").update(token, "utf8").digest("hex");

// ---------------------------------------------------------------------------------------------
// The verifier
// ---------------------------------------------------------------------------------------------

/** Options of {@link createIntrospectionVerifier}. */
export interface IntrospectionVerifierOptions {
  /** The backend's internal listener (config.ts `oauth.internalApiUrl`). */
  readonly internalApiUrl: string;
  /** MCP_INTROSPECT_SECRET (config.ts `oauth.introspectSecret`). */
  readonly secret: Secret;
  /** The package version, for the User-Agent. */
  readonly packageVersion: string;
  /** Test seam for the HTTP call. Default: the global fetch, read at call time. */
  readonly fetch?: typeof fetch | undefined;
  /** Test seam for the clock of the cache, in milliseconds. */
  readonly now?: (() => number) | undefined;
  /** How long an answer is reused, from 1 to INTROSPECTION_CACHE_TTL_MS. */
  readonly ttlMs?: number | undefined;
  /** Time limit of one introspection, from 1 to 60000 milliseconds. Default 5000. */
  readonly timeoutMs?: number | undefined;
  /** Least life a cached internal token keeps, from 0 to 240000 milliseconds. Default 30000. */
  readonly internalTokenMarginMs?: number | undefined;
  /** Most live answers held at once, at least 1. */
  readonly maxEntries?: number | undefined;
  /** Most inactive or refused tokens held at once, at least 1. */
  readonly maxInactiveEntries?: number | undefined;
}

/** The token verifier of stage 2. Implements the SDK's OAuthTokenVerifier. */
export interface IntrospectionVerifier extends OAuthTokenVerifier {
  /** Resolves a token to its outcome: from the cache, a shared call in flight, or a new call. Never rejects. */
  introspect(token: string | Secret): Promise<IntrospectionOutcome>;
  /** The cached outcome of a token, without any call; undefined when none is held. */
  lookup(token: string | Secret): IntrospectionOutcome | undefined;
  /** True while an introspection of this token is in flight. */
  pending(token: string | Secret): boolean;
  /** The token hashes the caches hold now, for tests and diagnostics. Never a token. */
  cachedTokenHashes(): string[];
  /** Drops every cached answer. */
  clear(): void;
}

interface CacheEntry {
  readonly outcome: IntrospectionOutcome;
  readonly expiresAt: number;
}

/** A bounded map of token hash to outcome: expired entries go first, then the oldest. */
const createOutcomeCache = (maxEntries: number, now: () => number) => {
  const entries = new Map<string, CacheEntry>();
  return {
    lookup: (hash: string): IntrospectionOutcome | undefined => {
      const entry = entries.get(hash);
      if (entry === undefined) return undefined;
      if (entry.expiresAt <= now()) {
        entries.delete(hash);
        return undefined;
      }
      return entry.outcome;
    },
    store: (hash: string, outcome: IntrospectionOutcome, ttlMs: number): void => {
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
      entries.set(hash, { outcome, expiresAt: now() + ttlMs });
    },
    delete: (hash: string): void => void entries.delete(hash),
    hashes: (): string[] => {
      const time = now();
      return [...entries.entries()].filter(([, entry]) => entry.expiresAt > time).map(([hash]) => hash);
    },
    clear: (): void => entries.clear(),
  };
};

const assertWhole = (name: string, value: number, min: number, max: number): number => {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`${name} must be a whole number from ${min} to ${max}.`);
  }
  return value;
};

/** The introspection URL of an internal listener origin. */
const introspectionUrlOf = (internalApiUrl: string): string => {
  let url: URL;
  try {
    url = new URL(internalApiUrl);
  } catch {
    throw new TypeError("The internal API URL is not a valid URL.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new TypeError("The internal API URL must be http or https.");
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new TypeError("The internal API URL must not carry credentials, a query or a fragment.");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}${INTROSPECTION_PATH}`;
};

/** A call's verdict and how long it may be reused (0: not at all). */
interface CallResult {
  readonly outcome: IntrospectionOutcome;
  readonly ttlMs: number;
}

/**
 * Builds the stage 2 token verifier.
 *
 * @throws TypeError when the internal API URL or the secret is unusable, or a number option is out
 *   of range. config.ts has already refused both bad values at startup.
 */
export const createIntrospectionVerifier = (options: IntrospectionVerifierOptions): IntrospectionVerifier => {
  const url = introspectionUrlOf(options.internalApiUrl);
  if (!(options.secret instanceof Secret) || !INTROSPECT_SECRET_PATTERN.test(options.secret.reveal())) {
    throw new TypeError("The introspection secret is not usable.");
  }
  const secret = options.secret;
  const ttlMs = assertWhole("ttlMs", options.ttlMs ?? INTROSPECTION_CACHE_TTL_MS, 1, INTROSPECTION_CACHE_TTL_MS);
  const timeoutMs = assertWhole("timeoutMs", options.timeoutMs ?? INTROSPECTION_TIMEOUT_MS, 1, 60_000);
  const marginMs = assertWhole("internalTokenMarginMs", options.internalTokenMarginMs ?? INTERNAL_TOKEN_MARGIN_MS, 0, 240_000);
  const maxEntries = assertWhole("maxEntries", options.maxEntries ?? MAX_INTROSPECTION_ENTRIES, 1, Number.MAX_SAFE_INTEGER);
  const maxInactive = assertWhole(
    "maxInactiveEntries",
    options.maxInactiveEntries ?? MAX_INACTIVE_ENTRIES,
    1,
    Number.MAX_SAFE_INTEGER,
  );
  const now = options.now ?? Date.now;
  const userAgent = `zapclaw-whatsapp-mcp/${String(options.packageVersion).replace(/[^\x21-\x7e]/g, "")}`;
  /** Live answers. */
  const cache = createOutcomeCache(maxEntries, now);
  /** Inactive and refused tokens, apart so that made up tokens never evict a live answer. */
  const inactiveCache = createOutcomeCache(maxInactive, now);
  /** Token hash to the call in flight for it. */
  const inflight = new Map<string, Promise<IntrospectionOutcome>>();

  const textOf = (token: string | Secret): string => (typeof token === "string" ? token : token.reveal());

  const lookupHash = (hash: string): IntrospectionOutcome | undefined => cache.lookup(hash) ?? inactiveCache.lookup(hash);

  const activeOf = (body: z.infer<typeof activeBodySchema>, receivedAt: number): CallResult => {
    const absolute = Date.parse(body.expiresAt);
    const relative = body.expiresIn === undefined ? Number.NaN : receivedAt + body.expiresIn * 1000;
    const bounds = [absolute, relative].filter((value) => Number.isFinite(value));
    if (bounds.length === 0) return { outcome: unavailable("invalid_response"), ttlMs: 0 };
    const internalTokenExpiresAt = Math.min(...bounds);
    let accessTokenExpiresAt = internalTokenExpiresAt;
    if (body.accessTokenExpiresAt !== undefined) {
      const parsed = Date.parse(body.accessTokenExpiresAt);
      if (!Number.isFinite(parsed)) return { outcome: unavailable("invalid_response"), ttlMs: 0 };
      accessTokenExpiresAt = parsed;
    }
    if (canonicalResource(body.resource) === null) return { outcome: unavailable("invalid_response"), ttlMs: 0 };
    const granted = OAUTH_SCOPES.filter((scope) => body.scopes.includes(scope) && body.principal.scopes.includes(scope));
    const outcome: ActiveIntrospection = Object.freeze({
      kind: "active",
      internalToken: new Secret(body.token),
      internalTokenExpiresAt,
      accessTokenExpiresAt,
      resource: body.resource,
      clientId: body.clientId,
      scopes: Object.freeze([...body.scopes]),
      grant: Object.freeze({
        id: body.principal.credentialId,
        organizationId: body.principal.organizationId,
        tenantId: body.principal.tenantId,
        mode: body.principal.mode,
        scopes: Object.freeze(granted),
        dryRunOnly: body.principal.dryRunOnly ?? false,
      }),
    });
    const untilExpiry = internalTokenExpiresAt - marginMs - receivedAt;
    return { outcome, ttlMs: Math.max(0, Math.min(ttlMs, untilExpiry)) };
  };

  const call = async (token: string): Promise<CallResult> => {
    let response: Response;
    try {
      response = await (options.fetch ?? globalThis.fetch)(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${secret.reveal()}`,
          "content-type": "application/json",
          accept: "application/json",
          "user-agent": userAgent,
        },
        body: JSON.stringify({ token }),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      return { outcome: unavailable(isTimeout(error) ? "timeout" : "offline"), ttlMs: 0 };
    }
    const receivedAt = now();
    let body: unknown;
    try {
      const text = await readBounded(response, MAX_INTROSPECTION_BODY_BYTES);
      body = text === "" ? undefined : JSON.parse(text);
    } catch (error) {
      if (isTimeout(error)) return { outcome: unavailable("timeout"), ttlMs: 0 };
      if (response.status === 200 || error instanceof BodyTooLargeError) {
        return { outcome: unavailable("invalid_response"), ttlMs: 0 };
      }
      body = undefined;
    }
    const { status } = response;
    if (status === 200) {
      const parsed = activeBodySchema.safeParse(body);
      return parsed.success ? activeOf(parsed.data, receivedAt) : { outcome: unavailable("invalid_response"), ttlMs: 0 };
    }
    const code = codeOf(body);
    if (status === 401) {
      if (code === "TOKEN_INACTIVE") return { outcome: INACTIVE, ttlMs };
      return { outcome: unavailable(code === "UNAUTHENTICATED" ? "secret_refused" : "unexpected"), ttlMs: 0 };
    }
    if (status === 403) {
      const refused: RefusedIntrospection = Object.freeze({ kind: "refused", code: accountCodeOf(code) });
      return { outcome: refused, ttlMs };
    }
    if (status === 404) return { outcome: unavailable("disabled"), ttlMs: 0 };
    if (status === 400 || status === 413 || status === 415) return { outcome: unavailable("invalid_request"), ttlMs: 0 };
    if (status === 429) {
      const fromBody =
        body !== null && typeof body === "object" ? (body as Record<string, unknown>)["retryAfterSeconds"] : undefined;
      return { outcome: unavailable("rate_limited", boundedSeconds(response.headers.get("retry-after") ?? fromBody)), ttlMs: 0 };
    }
    if (status >= 500 && status <= 599) return { outcome: unavailable("server_error"), ttlMs: 0 };
    return { outcome: unavailable("unexpected"), ttlMs: 0 };
  };

  const store = (hash: string, result: CallResult): void => {
    if (result.ttlMs <= 0) return;
    const live = result.outcome.kind === "active";
    (live ? inactiveCache : cache).delete(hash);
    (live ? cache : inactiveCache).store(hash, result.outcome, result.ttlMs);
  };

  const introspect = async (token: string | Secret): Promise<IntrospectionOutcome> => {
    try {
      const text = textOf(token);
      // A text that is not an access token is never sent anywhere.
      if (typeof text !== "string" || !ACCESS_TOKEN_PATTERN.test(text)) return INACTIVE;
      const hash = hashToken(text);
      const cached = lookupHash(hash);
      if (cached !== undefined) return cached;
      let pending = inflight.get(hash);
      if (pending === undefined) {
        const own = call(text).then(
          (result) => {
            store(hash, result);
            return result.outcome;
          },
          () => unavailable("unexpected"),
        );
        pending = own;
        inflight.set(hash, own);
        void own.finally(() => {
          if (inflight.get(hash) === own) inflight.delete(hash);
        });
      }
      return await pending;
    } catch {
      return unavailable("unexpected");
    }
  };

  const verifyAccessToken = async (token: string): Promise<AuthInfo> => {
    const outcome = await introspect(token);
    if (outcome.kind === "active") return authInfoOf(outcome, token);
    if (outcome.kind === "inactive") throw new OAuthError(OAuthErrorCode.InvalidToken, "The access token is not active.");
    throw new IntrospectionError(outcome);
  };

  const hashOf = (token: string | Secret): string | undefined => {
    const text = textOf(token);
    return typeof text === "string" && ACCESS_TOKEN_PATTERN.test(text) ? hashToken(text) : undefined;
  };

  return Object.freeze({
    verifyAccessToken,
    introspect,
    lookup: (token: string | Secret) => {
      const hash = hashOf(token);
      return hash === undefined ? undefined : lookupHash(hash);
    },
    pending: (token: string | Secret) => {
      const hash = hashOf(token);
      return hash !== undefined && inflight.has(hash);
    },
    cachedTokenHashes: () => [...cache.hashes(), ...inactiveCache.hashes()],
    clear: () => {
      cache.clear();
      inactiveCache.clear();
    },
  });
};

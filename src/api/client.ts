/**
 * The REST client of the package: one small fetch wrapper per credential.
 *
 * WHY IT IS A FACTORY. The stdio process serves one person, but the remote
 * endpoint serves many in one process. A module level client or a default key
 * would let one caller's request run with another caller's credential. So
 * nothing here is module state: `createApiClient` closes over its own
 * credential, headers and options, and two clients built for two credentials
 * share nothing (plan M12.3, isolation in one process).
 *
 * WHAT IT SENDS (plan M12.2). On every call: the credential, `User-Agent`,
 * `X-ZapClaw-Client`, `X-ZapClaw-Tool`, `X-ZapClaw-MCP-Protocol` and
 * `X-ZapClaw-Transport`. Over stdio also `X-ZapClaw-Run`; over http never,
 * because the stateless endpoint has no run identity. `Idempotency-Key` goes
 * out only on a POST that the caller gave a key. The analytics headers are
 * normalized by the backend and never used for authorization, so values that
 * come from the MCP client (its name and version) are cleaned here and cut
 * short; they cannot break the header syntax.
 *
 * THE CREDENTIAL. An agent key travels as `X-API-Key`. An internal token
 * (stage 2, `zc_int_`) travels as `Authorization: Bearer`. Either way the value
 * is held in a closure: the returned object has no field, method or
 * serialization that gives it back, and no failure carries it. The client and
 * each of its failures name only the kind (`agentKey` or `internalToken`), so a
 * refusal can tell an OAuth connection where its fix is.
 *
 * RUNTIME RULES. 15 seconds per attempt, body read included; a limit set by the
 * caller is a whole number of milliseconds from 1 to 2147483647. One retry of an
 * idempotent GET on 503, never of a POST (a send must not be repeated by the
 * transport; the caller owns that decision through the idempotency key). A
 * redirect is an error, so a credential never follows a redirect to another
 * host. The credential is refused on a plain http URL unless the host is
 * localhost or 127.0.0.1.
 */

/** The only credentials the REST API accepts from this package. */
export type Credential =
  | { readonly kind: "agentKey"; readonly key: string }
  | { readonly kind: "internalToken"; readonly token: string };

/** What the MCP client told us about itself, known only after `initialize`. */
export interface RequestContext {
  readonly clientName?: string | undefined;
  readonly clientVersion?: string | undefined;
  /** The negotiated MCP protocol version. */
  readonly protocolVersion?: string | undefined;
}

/**
 * Stdio carries a run id (32 lowercase hex characters, one per process). Http
 * has none by design, so the type has no place to put one.
 */
export type Transport =
  | { readonly kind: "stdio"; readonly runId: string }
  | { readonly kind: "http" };

export interface ApiClientOptions {
  /** `https://api.zapclaw.app`, or `http://localhost` / `http://127.0.0.1` for tests. */
  readonly baseUrl: string;
  readonly credential: Credential;
  readonly transport: Transport;
  /** The package version, for `User-Agent`. */
  readonly packageVersion: string;
  /** The MCP client's identity and protocol version; may be a function read on each call. */
  readonly context?: RequestContext | (() => RequestContext);
  /** Per attempt, in milliseconds. Default 15000. */
  readonly timeoutMs?: number;
  /** Test seam. Default: the global `fetch`, read at call time. */
  readonly fetch?: typeof fetch;
  /** Test seam for the pause before the GET retry. */
  readonly sleep?: (ms: number) => Promise<void>;
}

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface ApiRequest {
  readonly method: HttpMethod;
  /** Starts with a single `/`, for example `/api/v1/key`. */
  readonly path: string;
  readonly query?: Readonly<Record<string, string | number | boolean | undefined>>;
  /** Sent as JSON. */
  readonly body?: unknown;
  /** The tool name for `X-ZapClaw-Tool`; absent for the startup probe. */
  readonly tool?: string;
  /** Sent as `Idempotency-Key`, and only on a POST. */
  readonly idempotencyKey?: string;
  /** Overrides the client's per-attempt timeout for this call. */
  readonly timeoutMs?: number;
  /** The caller's own cancellation, for example the MCP request being cancelled. */
  readonly signal?: AbortSignal;
}

export interface ApiSuccess<T> {
  readonly ok: true;
  readonly status: number;
  /** `Idempotency-Replayed: true` on the answer: the backend replayed a stored answer. */
  readonly replayed: boolean;
  readonly headers: Headers;
  /** The parsed JSON body; undefined when the answer had no body. */
  readonly body: T | undefined;
}

export type ApiFailureKind =
  /** The server answered with a non-2xx status. */
  | "http"
  /** No answer within the time limit. */
  | "timeout"
  /** The caller cancelled. */
  | "aborted"
  /** No answer at all: DNS, connection, TLS, a refused redirect. */
  | "network"
  /** A 2xx answer whose body is not JSON. */
  | "invalid_body"
  /** The answer is larger than the client reads. */
  | "too_large";

export interface ApiFailure {
  readonly ok: false;
  readonly kind: ApiFailureKind;
  /** The HTTP status, when the server answered. */
  readonly status?: number;
  /** The `code` field of a JSON error body, when it has one. */
  readonly code: string | null;
  /** The parsed JSON error body, when there was one. */
  readonly body?: unknown;
  readonly headers?: Headers;
  /** From `Retry-After` when it is a whole number of seconds. */
  readonly retryAfterSeconds: number | null;
  /** A short fixed description. Never carries a header, a URL or a credential. */
  readonly message: string;
  /**
   * The kind of credential the request carried, never the credential itself: errors.ts words the
   * fix of a refused credential or scope after it. Every failure of {@link createApiClient} sets
   * it; a failure built anywhere else may leave it out, which reads as an agent key.
   */
  readonly credential?: Credential["kind"];
}

export type ApiResult<T> = ApiSuccess<T> | ApiFailure;

export interface ApiClient {
  readonly baseUrl: string;
  readonly transport: Transport["kind"];
  /** The kind of credential the client carries, never the credential itself. */
  readonly credential: Credential["kind"];
  request<T = unknown>(request: ApiRequest): Promise<ApiResult<T>>;
}

/** 15 seconds per attempt (plan M12.2). */
export const DEFAULT_TIMEOUT_MS = 15_000;
/** The largest timer delay Node honors; above it `setTimeout` fires after 1 ms. */
export const MAX_TIMEOUT_MS = 2_147_483_647;
/** The largest answer body the client reads. */
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
/** The longest pause before the one GET retry. */
const MAX_RETRY_PAUSE_MS = 2_000;
const DEFAULT_RETRY_PAUSE_MS = 250;
const RUN_ID_PATTERN = /^[0-9a-f]{32}$/;
const TOKEN_PATTERN = /^[\x21-\x7e]+$/;
const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{1,255}$/;
const MAX_HEADER_TEXT = 64;

/** Keeps printable ASCII, trims and cuts: a header value taken from a peer. */
const cleanHeaderText = (value: string | undefined): string => {
  if (typeof value !== "string") return "";
  return value.replace(/[^\x20-\x7e]/g, "").trim().slice(0, MAX_HEADER_TEXT);
};

/**
 * A per attempt time limit: a whole number of milliseconds from 1 to the largest
 * delay a Node timer accepts. Anything else is a caller fault.
 *
 * @throws TypeError when the value cannot be used
 */
export const assertTimeoutMs = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_TIMEOUT_MS) {
    throw new TypeError(`timeoutMs must be a whole number of milliseconds from 1 to ${MAX_TIMEOUT_MS}.`);
  }
  return value;
};

const assertBaseUrl =(raw: string): string => {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new TypeError("The API URL is not a valid URL.");
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  const allowed = url.protocol === "https:" || (url.protocol === "http:" && loopback);
  if (!allowed) {
    throw new TypeError("The API URL must be https (http only for localhost or 127.0.0.1).");
  }
  if (url.username !== "" || url.password !== "") {
    throw new TypeError("The API URL must not carry credentials.");
  }
  // Only the origin matters: a path, query or fragment in the base would be a trap.
  return url.origin;
};

const credentialHeader = (credential: Credential): [string, string] => {
  if (credential.kind === "agentKey") {
    if (!TOKEN_PATTERN.test(credential.key)) throw new TypeError("The agent key is not usable.");
    return ["X-API-Key", credential.key];
  }
  if (!TOKEN_PATTERN.test(credential.token)) throw new TypeError("The internal token is not usable.");
  return ["Authorization", `Bearer ${credential.token}`];
};

const buildUrl = (origin: string, request: ApiRequest): string => {
  const { path } = request;
  if (!path.startsWith("/") || path.startsWith("//") || /[\\\s#?]/.test(path)) {
    throw new TypeError("The request path must start with a single / and hold no query or fragment.");
  }
  // A dot segment, written plainly or percent encoded, would let a value that
  // came from the model move the call to another route once the URL resolves it.
  for (const segment of path.split("/")) {
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      // A malformed escape stays as written; the URL parser keeps it literal.
    }
    if (decoded === "." || decoded === "..") {
      throw new TypeError("The request path must not hold a dot segment.");
    }
  }
  const url = new URL(origin + path);
  if (url.origin !== origin) throw new TypeError("The request path leaves the API origin.");
  for (const [name, value] of Object.entries(request.query ?? {})) {
    if (value !== undefined) url.searchParams.set(name, String(value));
  }
  return url.toString();
};

const parseRetryAfter = (headers: Headers): number | null => {
  const raw = headers.get("retry-after");
  if (raw === null || !/^\d{1,5}$/.test(raw.trim())) return null;
  return Number.parseInt(raw.trim(), 10);
};

/** Reads the body up to the limit; null when it is larger. */
const readBounded = async (response: Response): Promise<string | null> => {
  const declared = Number.parseInt(response.headers.get("content-length") ?? "", 10);
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
};

const codeOf = (body: unknown): string | null => {
  if (body === null || typeof body !== "object") return null;
  const code = (body as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
};

const failure = (
  kind: ApiFailureKind,
  message: string,
  extra: Partial<Omit<ApiFailure, "ok" | "kind" | "message">> = {},
): ApiFailure => ({ ok: false, kind, code: null, retryAfterSeconds: null, message, ...extra });

/**
 * Builds a client for one credential.
 *
 * @throws TypeError when the URL, credential or run id cannot be used. These
 *   are programming or configuration faults, found at construction, before any
 *   request leaves.
 */
export const createApiClient = (options: ApiClientOptions): ApiClient => {
  const origin = assertBaseUrl(options.baseUrl);
  const [credentialName, credentialValue] = credentialHeader(options.credential);
  const credentialKind = options.credential.kind;
  /** A failure of this client: it names the kind of credential the request carried. */
  const failed = (
    kind: ApiFailureKind,
    message: string,
    extra: Partial<Omit<ApiFailure, "ok" | "kind" | "message" | "credential">> = {},
  ): ApiFailure => failure(kind, message, { ...extra, credential: credentialKind });
  const transport = options.transport;
  if (transport.kind === "stdio" && !RUN_ID_PATTERN.test(transport.runId)) {
    throw new TypeError("The run id must be 32 lowercase hex characters.");
  }
  const userAgent = `zapclaw-whatsapp-mcp/${cleanHeaderText(options.packageVersion) || "0"}`;
  const defaultTimeout =
    options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : assertTimeoutMs(options.timeoutMs);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const readContext = (): RequestContext => {
    const context = options.context;
    return typeof context === "function" ? context() : (context ?? {});
  };

  const headersFor = (request: ApiRequest): Headers => {
    const headers = new Headers();
    headers.set(credentialName, credentialValue);
    headers.set("Accept", "application/json");
    headers.set("User-Agent", userAgent);
    const context = readContext();
    const clientName = cleanHeaderText(context.clientName);
    if (clientName !== "") {
      const clientVersion = cleanHeaderText(context.clientVersion);
      headers.set("X-ZapClaw-Client", clientVersion === "" ? clientName : `${clientName}/${clientVersion}`);
    }
    const tool = cleanHeaderText(request.tool);
    if (tool !== "") headers.set("X-ZapClaw-Tool", tool);
    const protocol = cleanHeaderText(context.protocolVersion);
    if (protocol !== "") headers.set("X-ZapClaw-MCP-Protocol", protocol);
    headers.set("X-ZapClaw-Transport", transport.kind);
    if (transport.kind === "stdio") headers.set("X-ZapClaw-Run", transport.runId);
    if (request.body !== undefined) headers.set("Content-Type", "application/json");
    if (request.method === "POST" && request.idempotencyKey !== undefined) {
      if (!IDEMPOTENCY_KEY_PATTERN.test(request.idempotencyKey)) {
        throw new TypeError("The idempotency key is not usable.");
      }
      headers.set("Idempotency-Key", request.idempotencyKey);
    }
    return headers;
  };

  const attempt = async <T>(url: string, headers: Headers, request: ApiRequest): Promise<ApiResult<T>> => {
    const timeoutMs = request.timeoutMs ?? defaultTimeout;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onCallerAbort = (): void => controller.abort();
    const callerAborted = (): boolean => request.signal?.aborted === true;
    if (callerAborted()) {
      clearTimeout(timer);
      return failed("aborted", "The call was cancelled.");
    }
    request.signal?.addEventListener("abort", onCallerAbort, { once: true });
    try {
      const init: RequestInit = {
        method: request.method,
        headers,
        redirect: "error",
        signal: controller.signal,
      };
      if (request.body !== undefined) init.body = JSON.stringify(request.body);
      const response = await (options.fetch ?? globalThis.fetch)(url, init);
      const text = await readBounded(response);
      if (text === null) {
        return failed("too_large", "The answer is larger than this client reads.", {
          status: response.status,
        });
      }
      const retryAfterSeconds = parseRetryAfter(response.headers);
      let parsed: unknown;
      let parseFailed = false;
      if (text.trim() !== "") {
        try {
          parsed = JSON.parse(text);
        } catch {
          parseFailed = true;
        }
      }
      if (response.status >= 200 && response.status < 300) {
        if (parseFailed) {
          return failed("invalid_body", "The answer is not valid JSON.", {
            status: response.status,
            headers: response.headers,
          });
        }
        return {
          ok: true,
          status: response.status,
          replayed: response.headers.get("idempotency-replayed")?.toLowerCase() === "true",
          headers: response.headers,
          body: parsed as T | undefined,
        };
      }
      return failed("http", `The server answered ${response.status}.`, {
        status: response.status,
        code: parseFailed ? null : codeOf(parsed),
        ...(parseFailed || parsed === undefined ? {} : { body: parsed }),
        headers: response.headers,
        retryAfterSeconds,
      });
    } catch (error) {
      if (timedOut) return failed("timeout", `No answer within ${timeoutMs} ms.`);
      if (callerAborted()) return failed("aborted", "The call was cancelled.");
      // Only the error class is kept: its message can name the URL or the peer.
      return failed("network", "The API could not be reached.");
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onCallerAbort);
    }
  };

  const request = async <T = unknown>(req: ApiRequest): Promise<ApiResult<T>> => {
    // Built before any attempt: a bad path or key is a caller fault and throws.
    const url = buildUrl(origin, req);
    if (req.timeoutMs !== undefined) assertTimeoutMs(req.timeoutMs);
    const headers = headersFor(req);
    const first = await attempt<T>(url, headers, req);
    if (req.method !== "GET" || first.ok || first.kind !== "http" || first.status !== 503) {
      return first;
    }
    const pause = Math.min(
      first.retryAfterSeconds !== null ? first.retryAfterSeconds * 1000 : DEFAULT_RETRY_PAUSE_MS,
      MAX_RETRY_PAUSE_MS,
    );
    await sleep(pause);
    if (req.signal?.aborted === true) return failed("aborted", "The call was cancelled.");
    return attempt<T>(url, headers, req);
  };

  return Object.freeze({ baseUrl: origin, transport: transport.kind, credential: credentialKind, request });
};

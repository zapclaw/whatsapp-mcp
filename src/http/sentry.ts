/**
 * Sentry setup of the remote endpoint (plan M12.3, operations).
 *
 * Rules:
 * - Without SENTRY_DSN, initSentry does nothing: no init call, no transport, nothing sent.
 * - Events never carry request bodies, cookies, query strings, URL fragments, client
 *   addresses (forwarding headers included) or credential headers (Authorization, X-API-Key,
 *   Idempotency-Key, Cookie and friends). The scrubbing runs in beforeSend,
 *   beforeSendTransaction and beforeBreadcrumb. The HTTP integration is told not to collect
 *   bodies (maxRequestBodySize none), traceLifecycle is static so the transaction hook is
 *   honoured, and console breadcrumbs are dropped because log lines may hold content.
 * - No log line and no error here ever carries the DSN or any header value.
 */
import * as Sentry from "@sentry/node";
import type { Breadcrumb, ErrorEvent, Event } from "@sentry/node";

/** Lowercase names of the request headers that never leave the process. */
export const SCRUBBED_HEADERS: readonly string[] = [
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "idempotency-key",
  "cookie",
  "set-cookie",
  "x-forwarded-for",
  "x-real-ip",
  "forwarded",
  "cf-connecting-ip",
  "true-client-ip",
  "x-client-ip",
];

const SCRUBBED_HEADER_SET: ReadonlySet<string> = new Set(SCRUBBED_HEADERS);

function dropSensitiveHeaders(headers: unknown): Record<string, unknown> | undefined {
  if (headers === null || typeof headers !== "object" || Array.isArray(headers)) return undefined;
  const kept: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
    if (!SCRUBBED_HEADER_SET.has(name.toLowerCase())) kept[name] = value;
  }
  return kept;
}

/** Keeps origin and path of a URL (or a bare path); drops query and fragment. */
function stripQuery(value: string): string {
  const cut = value.search(/[?#]/);
  return cut === -1 ? value : value.slice(0, cut);
}

/**
 * Removes credentials and content from an event, in place, and returns it. Request bodies,
 * cookies and query strings are deleted, the URL loses query and fragment; sensitive headers are dropped by name (any case);
 * the same headers are dropped from breadcrumb data; the client address is deleted.
 */
export function scrubEvent<T extends Event>(event: T): T {
  const request = event.request;
  if (request) {
    delete request.data;
    delete request.cookies;
    delete request.query_string;
    if (typeof request.url === "string") request.url = stripQuery(request.url);
    if (request.headers !== undefined) {
      const kept = dropSensitiveHeaders(request.headers);
      if (kept) request.headers = kept as typeof request.headers;
      else delete request.headers;
    }
  }
  const meta = event.sdkProcessingMetadata as Record<string, unknown> | undefined;
  if (meta) delete meta["normalizedRequest"];
  if (event.user) delete event.user.ip_address;
  if (Array.isArray(event.breadcrumbs)) {
    event.breadcrumbs = event.breadcrumbs
      .map((crumb) => scrubBreadcrumb(crumb))
      .filter((crumb): crumb is Breadcrumb => crumb !== null);
  }
  return event;
}

/** Removes headers, bodies and query strings from a breadcrumb's data; console crumbs are dropped (null). */
export function scrubBreadcrumb(crumb: Breadcrumb): Breadcrumb | null {
  if (crumb.category === "console") return null;
  const data = crumb.data;
  if (data && typeof data === "object") {
    const next: Record<string, unknown> = { ...data };
    delete next["body"];
    delete next["request_body"];
    delete next["response_body"];
    delete next["query"];
    delete next["http.query"];
    delete next["http.fragment"];
    delete next["arguments"];
    for (const key of ["url", "to", "from"]) {
      if (typeof next[key] === "string") next[key] = stripQuery(next[key] as string);
    }
    if ("headers" in next) {
      const kept = dropSensitiveHeaders(next["headers"]);
      if (kept) next["headers"] = kept;
      else delete next["headers"];
    }
    crumb.data = next;
  }
  return crumb;
}

/** The SDK surface initSentry uses, so tests can pass a recording fake. */
export interface SentryLike {
  init(options: Record<string, unknown>): unknown;
}

/** Options of initSentry. */
export interface InitSentryOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly sdk?: SentryLike;
  readonly release?: string;
}

/**
 * Starts Sentry when SENTRY_DSN is set to a non empty value. Returns true when the SDK was
 * initialised, false when the call was a no-op.
 */
export function initSentry(options: InitSentryOptions = {}): boolean {
  const env = options.env ?? process.env;
  const dsn = (env["SENTRY_DSN"] ?? "").trim();
  if (dsn === "") return false;
  const sdk: SentryLike = options.sdk ?? Sentry;
  sdk.init({
    dsn,
    environment: env["NODE_ENV"] ?? "production",
    ...(options.release ? { release: options.release } : {}),
    sendDefaultPii: false,
    maxBreadcrumbs: 20,
    tracesSampleRate: 0,
    traceLifecycle: "static",
    integrations: [Sentry.httpIntegration({ maxRequestBodySize: "none" })],
    beforeSend: (event: ErrorEvent) => scrubEvent(event),
    beforeSendTransaction: (event: Event) => scrubEvent(event),
    beforeBreadcrumb: (crumb: Breadcrumb) => scrubBreadcrumb(crumb),
  });
  return true;
}

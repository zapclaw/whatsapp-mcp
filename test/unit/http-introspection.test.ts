/**
 * The stage 2 introspection verifier (plan M13.1, M13.2; src/http/introspection.ts), driven by the
 * backend's recorded answers in test/fixtures/introspect: byte copies of the MCP-119 recordings of
 * backend tests/mcp/fixtures/introspect, which backend tests/mcp/oauthIntrospect.test.js proves
 * against the live handler. Every secret and token is a FAKE_FIXTURE placeholder of the right
 * shape; none is a real credential. No test reaches the network: the backend and the REST API are
 * fake fetch functions.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { OAuthError } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Secret, loadServeConfig } from "../../src/config.js";
import { createServeApp, listenServeApp, MCP_PATH, type ListeningServeApp } from "../../src/http/app.js";
import { authenticatorFromServeConfig, toHttpAuthenticator } from "../../src/http/auth.js";
import {
  INTERNAL_TOKEN_MARGIN_MS,
  INTROSPECTION_CACHE_TTL_MS,
  INTROSPECTION_PATH,
  IntrospectionError,
  MAX_INTROSPECTION_BODY_BYTES,
  authInfoOf,
  createIntrospectionVerifier,
  type ActiveIntrospection,
  type IntrospectionOutcome,
  type IntrospectionVerifierOptions,
} from "../../src/http/introspection.js";
import { createServerFactory } from "../../src/server.js";
import { TOOLS } from "../../src/toolOrder.js";

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(here, "..", "fixtures", "introspect");
/** The backend's own copy, when the monorepo sits next to the package (local runs only). */
const BACKEND_FIXTURES = join(here, "..", "..", "..", "..", "zapclaw", "backend", "tests", "mcp", "fixtures", "introspect");

interface Recording {
  readonly name: string;
  readonly request: { method: string; path: string; headers: Record<string, string>; body: unknown };
  readonly response: { status: number; headers: Record<string, string>; body: unknown };
}

const recording = (name: string): Recording => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8")) as Recording;

const INDEX = JSON.parse(readFileSync(join(FIXTURES, "index.json"), "utf8")) as {
  placeholders: Record<string, string>;
  files: string[];
};
const P = INDEX.placeholders as Record<"secret" | "accessToken" | "internalToken" | "clientId" | "grantId" | "organizationId" | "tenantId", string>;

const INTERNAL_URL = "http://zapclaw-api:3101";
const RESOURCE = "https://mcp.zapclaw.app/mcp";
const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
/** Another access token of the right shape, built from a tag. */
const accessToken = (tag: string): string => `zc_oat_${(tag + "A".repeat(43)).slice(0, 43)}`;
const iso = (ms: number): string => new Date(ms).toISOString();

type Body = Record<string, unknown> & { principal: Record<string, unknown> };

/** The recorded 200 body with its times moved next to `at` (real time, so the SDK gate agrees). */
const liveBody = (at: number, overrides: Partial<Record<string, unknown>> = {}, principal: Record<string, unknown> = {}): Body => {
  const body = structuredClone(recording("introspect-200").response.body) as Body;
  body["expiresAt"] = iso(at + 300_000);
  body["expiresIn"] = 300;
  body["accessTokenExpiresAt"] = iso(at + 3_600_000);
  Object.assign(body, overrides);
  body.principal = { ...body.principal, ...principal };
  return body;
};

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });

/** A recorded answer as a Response. */
const replay = (name: string, body?: unknown): Response => {
  const rec = recording(name);
  return json(rec.response.status, body ?? rec.response.body, rec.response.headers);
};

interface Call {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string;
  readonly redirect: string | undefined;
  readonly hasSignal: boolean;
}

/** A fake backend: records every call and answers through `answer`. */
const fakeBackend = (answer: (call: Call, init: RequestInit | undefined) => Response | Promise<Response>) => {
  const calls: Call[] = [];
  const impl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      headers,
      body: typeof init?.body === "string" ? init.body : "",
      redirect: init?.redirect,
      hasSignal: init?.signal instanceof AbortSignal,
    };
    calls.push(call);
    return answer(call, init);
  });
  return { calls, fetch: impl as unknown as typeof fetch };
};

const clock = (start = Date.now()) => {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms), at: () => t };
};

const build = (
  answer: (call: Call, init: RequestInit | undefined) => Response | Promise<Response>,
  extra: Partial<IntrospectionVerifierOptions> = {},
  start = Date.now(),
) => {
  const backend = fakeBackend(answer);
  const time = clock(start);
  const verifier = createIntrospectionVerifier({
    internalApiUrl: INTERNAL_URL,
    secret: new Secret(P.secret),
    packageVersion: "2.0.0-test",
    fetch: backend.fetch,
    now: time.now,
    ...extra,
  });
  return { verifier, backend, time };
};

const active = (outcome: IntrospectionOutcome): ActiveIntrospection => {
  expect(outcome.kind).toBe("active");
  return outcome as ActiveIntrospection;
};

// ---------------------------------------------------------------------------------------------
// The request
// ---------------------------------------------------------------------------------------------

describe("the introspection request", () => {
  it("posts the token to ZAPCLAW_INTERNAL_API_URL/internal/mcp/introspect with MCP_INTROSPECT_SECRET, as the backend recorded it", async () => {
    const { verifier, backend } = build(() => json(200, liveBody(Date.now())));
    active(await verifier.introspect(P.accessToken));

    const recorded = recording("introspect-200").request;
    expect(backend.calls).toHaveLength(1);
    const call = backend.calls[0] as Call;
    expect(call.url).toBe(`${INTERNAL_URL}${INTROSPECTION_PATH}`);
    expect(new URL(call.url).pathname).toBe(recorded.path);
    expect(call.method).toBe(recorded.method);
    expect(call.headers["authorization"]).toBe(recorded.headers["authorization"]);
    expect(call.headers["content-type"]).toBe(recorded.headers["content-type"]);
    expect(call.headers["user-agent"]).toBe("zapclaw-whatsapp-mcp/2.0.0-test");
    // The body holds exactly the access token in token, nothing else.
    expect(JSON.parse(call.body)).toEqual(recorded.body);
    expect(Object.keys(JSON.parse(call.body) as object)).toEqual(["token"]);
    // Never follow a redirect with the secret, and always bound the call.
    expect(call.redirect).toBe("error");
    expect(call.hasSignal).toBe(true);
    // The token travels in the body only; the secret in the Authorization header only.
    expect(call.url).not.toContain(P.accessToken);
    for (const [name, value] of Object.entries(call.headers)) {
      expect(value, name).not.toContain(P.accessToken);
      if (name !== "authorization") expect(value, name).not.toContain(P.secret);
    }
    expect(call.body).not.toContain(P.secret);
  });

  it("keeps a path prefix of the internal URL and drops its trailing slashes", async () => {
    const backend = fakeBackend(() => json(200, liveBody(Date.now())));
    const verifier = createIntrospectionVerifier({
      internalApiUrl: "http://10.0.4.2:3101/",
      secret: new Secret(P.secret),
      packageVersion: "2.0.0",
      fetch: backend.fetch,
    });
    await verifier.introspect(P.accessToken);
    expect(backend.calls[0]?.url).toBe(`http://10.0.4.2:3101${INTROSPECTION_PATH}`);
  });

  it("sends nothing for a text that is not an access token", async () => {
    const { verifier, backend } = build(() => json(200, liveBody(Date.now())));
    for (const text of [
      "",
      P.internalToken,
      P.accessToken.replace("zc_oat_", "zc_ort_"),
      `${P.accessToken}A`,
      P.accessToken.slice(0, -1),
      `zc_agent_${"A".repeat(40)}`,
      `${P.accessToken.slice(0, -1)}!`,
    ]) {
      expect(await verifier.introspect(text), text).toEqual({ kind: "inactive" });
      expect(verifier.lookup(text)).toBeUndefined();
      expect(verifier.pending(text)).toBe(false);
    }
    expect(backend.calls).toHaveLength(0);
  });

  it("refuses an unusable internal URL, secret or option when it is built", () => {
    const base = { internalApiUrl: INTERNAL_URL, secret: new Secret(P.secret), packageVersion: "2.0.0" };
    expect(() => createIntrospectionVerifier({ ...base, internalApiUrl: "not a url" })).toThrow(TypeError);
    expect(() => createIntrospectionVerifier({ ...base, internalApiUrl: "ftp://zapclaw-api" })).toThrow(TypeError);
    expect(() => createIntrospectionVerifier({ ...base, internalApiUrl: "http://user:pw@zapclaw-api:3101" })).toThrow(TypeError);
    expect(() => createIntrospectionVerifier({ ...base, internalApiUrl: "http://zapclaw-api:3101?x=1" })).toThrow(TypeError);
    expect(() => createIntrospectionVerifier({ ...base, secret: new Secret("short") })).toThrow(TypeError);
    expect(() => createIntrospectionVerifier({ ...base, secret: P.secret as unknown as Secret })).toThrow(TypeError);
    expect(() => createIntrospectionVerifier({ ...base, ttlMs: 0 })).toThrow(TypeError);
    expect(() => createIntrospectionVerifier({ ...base, ttlMs: INTROSPECTION_CACHE_TTL_MS + 1 })).toThrow(TypeError);
    expect(() => createIntrospectionVerifier({ ...base, timeoutMs: 0 })).toThrow(TypeError);
    expect(() => createIntrospectionVerifier({ ...base, internalTokenMarginMs: -1 })).toThrow(TypeError);
    expect(() => createIntrospectionVerifier({ ...base, maxEntries: 0 })).toThrow(TypeError);
  });
});

// ---------------------------------------------------------------------------------------------
// A live token
// ---------------------------------------------------------------------------------------------

describe("a live token", () => {
  it("answers active with the internal token, its expiry, the resource and the grant", async () => {
    const at = Date.now();
    const { verifier, time } = build(() => json(200, liveBody(at)));
    const outcome = active(await verifier.introspect(new Secret(P.accessToken)));
    expect(outcome.internalToken).toBeInstanceOf(Secret);
    expect(outcome.internalToken.reveal()).toBe(P.internalToken);
    expect(outcome.internalTokenExpiresAt).toBe(Math.min(at + 300_000, time.at() + 300_000));
    expect(outcome.accessTokenExpiresAt).toBe(at + 3_600_000);
    expect(outcome.resource).toBe(RESOURCE);
    expect(outcome.clientId).toBe(P.clientId);
    expect(outcome.scopes).toEqual(["account:read", "conversations:read", "messages:send"]);
    expect(outcome.grant).toEqual({
      id: P.grantId,
      organizationId: P.organizationId,
      tenantId: P.tenantId,
      mode: "assistant",
      scopes: ["account:read", "conversations:read", "messages:send"],
      dryRunOnly: false,
    });
  });

  it("verifyAccessToken always sets expiresAt and resource, and names the grant without its internal token", async () => {
    const at = Date.now();
    const { verifier } = build(() => json(200, liveBody(at)));
    const info = await verifier.verifyAccessToken(P.accessToken);
    expect(typeof info.expiresAt).toBe("number");
    expect(info.expiresAt).toBe(Math.floor((at + 3_600_000) / 1000));
    expect(info.resource).toBeInstanceOf(URL);
    expect(info.resource?.href).toBe(RESOURCE);
    expect(info.token).toBe(P.accessToken);
    expect(info.clientId).toBe(P.clientId);
    expect(info.scopes).toEqual(["account:read", "conversations:read", "messages:send"]);
    expect(info.extra).toEqual({ grantId: P.grantId, organizationId: P.organizationId, tenantId: P.tenantId, mode: "assistant" });
    expect(JSON.stringify(info)).not.toContain(P.internalToken);
  });

  it("sets expiresAt from the internal token when the answer has no accessTokenExpiresAt", async () => {
    const at = Date.now();
    const body = liveBody(at);
    delete body["accessTokenExpiresAt"];
    const { verifier } = build(() => json(200, body));
    const outcome = active(await verifier.introspect(P.accessToken));
    expect(outcome.accessTokenExpiresAt).toBe(outcome.internalTokenExpiresAt);
    expect(authInfoOf(outcome, P.accessToken).expiresAt).toBe(Math.floor(outcome.internalTokenExpiresAt / 1000));
  });

  it("keeps only the known scopes both the answer and its principal grant, in the fixed order", async () => {
    const body = liveBody(Date.now(), { scopes: ["messages:send", "account:read", "offline_access"] }, { scopes: ["account:read", "messages:send", "conversations:read"] });
    const { verifier } = build(() => json(200, body));
    const outcome = active(await verifier.introspect(P.accessToken));
    expect(outcome.grant.scopes).toEqual(["account:read", "messages:send"]);
    expect(outcome.scopes).toEqual(["messages:send", "account:read", "offline_access"]);
  });

  it("carries the mode and dry run flag of the grant", async () => {
    const { verifier } = build(() => json(200, liveBody(Date.now(), {}, { mode: "autonomous", dryRunOnly: true })));
    const outcome = active(await verifier.introspect(P.accessToken));
    expect(outcome.grant.mode).toBe("autonomous");
    expect(outcome.grant.dryRunOnly).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// The cache
// ---------------------------------------------------------------------------------------------

describe("the cache", () => {
  it("reuses an answer for 60 seconds under the SHA-256 of the token", async () => {
    const { verifier, backend, time } = build(() => json(200, liveBody(Date.now())));
    active(await verifier.introspect(P.accessToken));
    expect(verifier.cachedTokenHashes()).toEqual([sha(P.accessToken)]);
    expect(JSON.stringify(verifier.cachedTokenHashes())).not.toContain(P.accessToken);
    time.advance(INTROSPECTION_CACHE_TTL_MS - 1);
    expect(verifier.lookup(P.accessToken)?.kind).toBe("active");
    active(await verifier.introspect(P.accessToken));
    expect(backend.calls).toHaveLength(1);
    time.advance(1);
    expect(verifier.lookup(P.accessToken)).toBeUndefined();
    active(await verifier.introspect(P.accessToken));
    expect(backend.calls).toHaveLength(2);
  });

  it("never keeps an answer beyond the internal token's expiry, less the margin", async () => {
    const at = Date.now();
    // 40 seconds of internal token life leave 10 seconds of cache with the 30 second margin.
    const short = build(() => json(200, liveBody(at, { expiresAt: iso(at + 40_000), expiresIn: 40 })), {}, at);
    await short.verifier.introspect(P.accessToken);
    short.time.advance(40_000 - INTERNAL_TOKEN_MARGIN_MS - 1);
    await short.verifier.introspect(P.accessToken);
    expect(short.backend.calls).toHaveLength(1);
    short.time.advance(1);
    await short.verifier.introspect(P.accessToken);
    expect(short.backend.calls).toHaveLength(2);

    // Under the margin nothing is kept: the next request asks again.
    const dying = build(() => json(200, liveBody(at, { expiresAt: iso(at + 20_000), expiresIn: 20 })), {}, at);
    active(await dying.verifier.introspect(P.accessToken));
    expect(dying.verifier.cachedTokenHashes()).toEqual([]);
    active(await dying.verifier.introspect(P.accessToken));
    expect(dying.backend.calls).toHaveLength(2);

    // With no margin the bound is the expiry itself.
    const exact = build(() => json(200, liveBody(at, { expiresAt: iso(at + 20_000), expiresIn: 20 })), { internalTokenMarginMs: 0 }, at);
    await exact.verifier.introspect(P.accessToken);
    exact.time.advance(19_999);
    expect(exact.verifier.lookup(P.accessToken)?.kind).toBe("active");
    exact.time.advance(1);
    expect(exact.verifier.lookup(P.accessToken)).toBeUndefined();
  });

  it("takes the earlier of expiresAt and the answer's time plus expiresIn", async () => {
    const at = Date.now();
    for (const overrides of [
      { expiresAt: iso(at + 300_000), expiresIn: 45 },
      { expiresAt: iso(at + 45_000), expiresIn: 300 },
    ]) {
      const { verifier } = build(() => json(200, liveBody(at, overrides)), {}, at);
      const outcome = active(await verifier.introspect(P.accessToken));
      expect(outcome.internalTokenExpiresAt).toBe(at + 45_000);
    }
    const { verifier } = build(() => json(200, liveBody(at, { expiresAt: "not a date", expiresIn: 45 })), {}, at);
    expect(active(await verifier.introspect(P.accessToken)).internalTokenExpiresAt).toBe(at + 45_000);
  });

  it("shares one call between concurrent requests with one token", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { verifier, backend } = build(async () => {
      await gate;
      return json(200, liveBody(Date.now()));
    });
    const all = Array.from({ length: 5 }, () => verifier.introspect(P.accessToken));
    expect(verifier.pending(P.accessToken)).toBe(true);
    release();
    for (const outcome of await Promise.all(all)) active(outcome);
    expect(backend.calls).toHaveLength(1);
    expect(verifier.pending(P.accessToken)).toBe(false);
  });

  it("asks once per token: another token is another entry", async () => {
    const { verifier, backend } = build(() => json(200, liveBody(Date.now())));
    await verifier.introspect(P.accessToken);
    await verifier.introspect(accessToken("Other"));
    await verifier.introspect(P.accessToken);
    expect(backend.calls).toHaveLength(2);
    expect(verifier.cachedTokenHashes().sort()).toEqual([sha(P.accessToken), sha(accessToken("Other"))].sort());
  });

  it("holds dead and refused tokens for 60 seconds apart, so they never push a live answer out", async () => {
    const live = P.accessToken;
    const { verifier, backend, time } = build(
      (call) => {
        const token = (JSON.parse(call.body) as { token: string }).token;
        if (token === live) return json(200, liveBody(Date.now()));
        if (token.startsWith("zc_oat_Refused")) return replay("introspect-403-agents-not-enabled");
        return replay("introspect-401-token-inactive");
      },
      { maxEntries: 1, maxInactiveEntries: 1 },
    );
    active(await verifier.introspect(live));
    for (const tag of ["DeadOne", "DeadTwo", "RefusedOne"]) await verifier.introspect(accessToken(tag));
    expect(verifier.lookup(live)?.kind).toBe("active");
    await verifier.introspect(live);
    expect(backend.calls).toHaveLength(4);

    // A dead token is not asked again within the minute.
    const dead = accessToken("DeadThree");
    expect(await verifier.introspect(dead)).toEqual({ kind: "inactive" });
    time.advance(INTROSPECTION_CACHE_TTL_MS - 1);
    expect(await verifier.introspect(dead)).toEqual({ kind: "inactive" });
    expect(backend.calls).toHaveLength(5);
    time.advance(1);
    await verifier.introspect(dead);
    expect(backend.calls).toHaveLength(6);
  });

  it("never caches an answer that is not about the token", async () => {
    const answers: Array<() => Response | Promise<Response>> = [
      () => replay("introspect-401-secret"),
      () => replay("introspect-404-disabled"),
      () => replay("introspect-429-rate-limited"),
      () => replay("introspect-400-validation"),
      () => json(503, { error: "down" }),
      () => Promise.reject(new TypeError("fetch failed")),
      () => json(200, { token: "nope" }),
    ];
    for (const answer of answers) {
      const { verifier, backend } = build(answer);
      expect((await verifier.introspect(P.accessToken)).kind).toBe("unavailable");
      expect((await verifier.introspect(P.accessToken)).kind).toBe("unavailable");
      expect(backend.calls).toHaveLength(2);
      expect(verifier.cachedTokenHashes()).toEqual([]);
    }
  });

  it("clear drops every answer", async () => {
    const { verifier, backend } = build((call) =>
      (JSON.parse(call.body) as { token: string }).token === P.accessToken
        ? json(200, liveBody(Date.now()))
        : replay("introspect-401-token-inactive"),
    );
    await verifier.introspect(P.accessToken);
    await verifier.introspect(accessToken("Dead"));
    expect(verifier.cachedTokenHashes()).toHaveLength(2);
    verifier.clear();
    expect(verifier.cachedTokenHashes()).toEqual([]);
    await verifier.introspect(P.accessToken);
    expect(backend.calls).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------------------------
// Answers that are not a live token
// ---------------------------------------------------------------------------------------------

describe("answers that are not a live token", () => {
  it("reads 401 TOKEN_INACTIVE as inactive, and verifyAccessToken throws invalid_token", async () => {
    const { verifier } = build(() => replay("introspect-401-token-inactive"));
    expect(await verifier.introspect(P.accessToken)).toEqual({ kind: "inactive" });
    const error = await verifier.verifyAccessToken(accessToken("Fresh")).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OAuthError);
    expect((error as OAuthError).code).toBe("invalid_token");
  });

  it("reads the recorded 403 as the account state, never as a dead token", async () => {
    const cases: Array<[Response | (() => Response), string]> = [
      [() => replay("introspect-403-agents-not-enabled"), "AGENTS_NOT_ENABLED"],
      [() => json(403, { error: "This client is suspended: the plan has no room for it", code: "CLIENT_SUSPENDED" }), "CLIENT_SUSPENDED"],
      [() => json(403, { error: "This client is archived" }), "CLIENT_ARCHIVED"],
      [() => json(403, { error: "Something new.", code: "SOMETHING_NEW" }), "ACCOUNT_REFUSED"],
    ];
    for (const [answer, code] of cases) {
      const { verifier } = build(answer as () => Response);
      expect(await verifier.introspect(P.accessToken)).toEqual({ kind: "refused", code });
      const error = await verifier.verifyAccessToken(accessToken("Fresh")).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(IntrospectionError);
      expect(error).not.toBeInstanceOf(OAuthError);
      expect((error as IntrospectionError).outcome).toEqual({ kind: "refused", code });
    }
  });

  it("names every answer that gives no verdict, with a bounded wait", async () => {
    const hanging = (_call: Call, init: RequestInit | undefined): Promise<Response> =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new DOMException("aborted", "AbortError")), { once: true });
      });
    const cases: Array<[(call: Call, init: RequestInit | undefined) => Response | Promise<Response>, string, number]> = [
      [() => replay("introspect-401-secret"), "secret_refused", 10],
      [() => replay("introspect-404-disabled"), "disabled", 10],
      [() => replay("introspect-400-validation"), "invalid_request", 10],
      [() => json(413, { error: "big", code: "PAYLOAD_TOO_LARGE" }), "invalid_request", 10],
      [() => replay("introspect-429-rate-limited"), "rate_limited", 60],
      [() => json(429, { error: "slow down", retryAfterSeconds: 7 }), "rate_limited", 7],
      [() => json(429, { error: "slow down" }, { "retry-after": "600" }), "rate_limited", 60],
      [() => json(500, { error: "Internal error", code: "INTERNAL_ERROR" }), "server_error", 10],
      [() => json(502, "<html>bad gateway</html>"), "server_error", 10],
      [() => json(401, { error: "Who are you" }), "unexpected", 10],
      [() => json(302, undefined, { location: "https://elsewhere.example" }), "unexpected", 10],
      [() => Promise.reject(new TypeError("fetch failed")), "offline", 10],
      [hanging, "timeout", 10],
    ];
    for (const [answer, failure, retryAfterSeconds] of cases) {
      const { verifier } = build(answer, { timeoutMs: 20 });
      const outcome = await verifier.introspect(P.accessToken);
      expect(outcome, failure).toEqual({ kind: "unavailable", failure, retryAfterSeconds });
      const error = await verifier.verifyAccessToken(P.accessToken).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(IntrospectionError);
      expect(error).not.toBeInstanceOf(OAuthError);
    }
  });

  it("refuses a 200 outside the recorded shape as invalid_response", async () => {
    const at = Date.now();
    const bodies: unknown[] = [
      "not json",
      undefined,
      [],
      { ...liveBody(at), token: P.accessToken },
      { ...liveBody(at), token: "zc_int_short" },
      { ...liveBody(at), resource: "not a url" },
      { ...liveBody(at), resource: "ftp://mcp.zapclaw.app/mcp" },
      { ...liveBody(at), expiresAt: "never", expiresIn: undefined },
      { ...liveBody(at), accessTokenExpiresAt: "never" },
      { ...liveBody(at), scopes: "account:read" },
      { ...liveBody(at), clientId: "" },
      liveBody(at, {}, { kind: "agent_key" }),
      liveBody(at, {}, { credentialId: "zc_int_not_an_id" }),
      liveBody(at, {}, { credentialId: "11111111-1111-4111-8111-11111111111X" }),
      liveBody(at, {}, { mode: "god" }),
      (() => {
        const body = liveBody(at);
        delete (body as Record<string, unknown>)["principal"];
        return body;
      })(),
    ];
    for (const body of bodies) {
      const { verifier } = build(() => json(200, body));
      expect(await verifier.introspect(P.accessToken), JSON.stringify(body ?? null).slice(0, 80)).toEqual({
        kind: "unavailable",
        failure: "invalid_response",
        retryAfterSeconds: 10,
      });
    }
    const huge = build(() => json(200, { ...liveBody(at), padding: "x".repeat(MAX_INTROSPECTION_BODY_BYTES) }));
    expect((await huge.verifier.introspect(P.accessToken)).kind).toBe("unavailable");
  });
});

// ---------------------------------------------------------------------------------------------
// Secrecy
// ---------------------------------------------------------------------------------------------

describe("secrecy", () => {
  it("never puts the secret, the access token or the internal token in an outcome, an error or a hash list", async () => {
    const answers: Array<() => Response | Promise<Response>> = [
      () => json(200, liveBody(Date.now())),
      () => replay("introspect-401-token-inactive"),
      () => replay("introspect-401-secret"),
      () => replay("introspect-403-agents-not-enabled"),
      () => replay("introspect-429-rate-limited"),
      () => Promise.reject(new TypeError(`fetch failed for ${P.accessToken}`)),
    ];
    for (const answer of answers) {
      const { verifier } = build(answer);
      const outcome = await verifier.introspect(P.accessToken);
      const error = await verifier.verifyAccessToken(P.accessToken).then(
        () => undefined,
        (e: unknown) => e,
      );
      const surfaces = [
        JSON.stringify(outcome),
        inspect(outcome, { depth: 6 }),
        String(outcome),
        error === undefined ? "" : String(error),
        error instanceof Error ? `${error.message} ${JSON.stringify(error)} ${inspect(error)}` : "",
        JSON.stringify(verifier.cachedTokenHashes()),
      ];
      for (const text of surfaces) {
        expect(text).not.toContain(P.accessToken);
        expect(text).not.toContain(P.secret);
        expect(text).not.toContain(P.internalToken);
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------
// The recorded fixtures
// ---------------------------------------------------------------------------------------------

describe("the recorded fixtures", () => {
  it("holds exactly the files index.json lists, each with its own name", () => {
    const files = readdirSync(FIXTURES).filter((name) => name !== "index.json");
    expect(files.sort()).toEqual([...INDEX.files].sort());
    for (const file of INDEX.files) expect(recording(file.replace(/\.json$/, "")).name).toBe(file.replace(/\.json$/, ""));
  });

  it.skipIf(!existsSync(BACKEND_FIXTURES))("are byte copies of the backend's recordings", () => {
    for (const file of ["index.json", ...INDEX.files]) {
      expect(readFileSync(join(FIXTURES, file)).equals(readFileSync(join(BACKEND_FIXTURES, file))), file).toBe(true);
    }
  });

  it("carry placeholders of the right shapes only", () => {
    expect(P.accessToken).toMatch(/^zc_oat_[A-Za-z0-9_-]{43}$/);
    expect(P.internalToken).toMatch(/^zc_int_[A-Za-z0-9_-]{43}$/);
    expect(P.secret).toMatch(/^[A-Za-z0-9._~-]{32,256}$/);
    for (const value of Object.values(INDEX.placeholders)) {
      if (!/^[0-9a-f-]{36}$/.test(value)) expect(value).toContain("FAKE_FIXTURE");
    }
  });
});

// ---------------------------------------------------------------------------------------------
// The REST calls of an OAuth request
// ---------------------------------------------------------------------------------------------

describe("REST calls of an OAuth request", () => {
  let listening: ListeningServeApp | undefined;
  afterEach(async () => {
    await listening?.close();
    listening = undefined;
  });

  const rest = JSON.parse(readFileSync(join(here, "..", "fixtures", "rest", "list-numbers-200.json"), "utf8")) as { body: unknown };

  it("carry Authorization: Bearer zc_int_ and never the OAuth access token", async () => {
    const config = loadServeConfig({
      NODE_ENV: "test",
      MCP_PUBLIC_URL: "http://127.0.0.1:8080",
      ZAPCLAW_API_URL: "http://127.0.0.1:9",
      ZAPCLAW_INTERNAL_API_URL: "http://127.0.0.1:7",
      MCP_INTROSPECT_SECRET: P.secret,
    });
    const calls: Call[] = [];
    const backend = fakeBackend((call) => {
      calls.push(call);
      const url = new URL(call.url);
      if (url.port === "7" && url.pathname === INTROSPECTION_PATH) {
        return json(200, liveBody(Date.now(), { resource: config.resourceUrl }));
      }
      if (url.port === "9" && url.pathname === "/api/v1/send/numbers") return json(200, rest.body);
      return json(404, { error: "Not found.", code: "NOT_FOUND" });
    });
    const app = createServeApp({
      config,
      authenticate: toHttpAuthenticator(authenticatorFromServeConfig(config, { packageVersion: "2.0.0-test", fetch: backend.fetch })),
      createFactory: (options) => createServerFactory({ ...options, tools: TOOLS }),
      version: "2.0.0-test",
      log: () => undefined,
      fetch: backend.fetch,
    });
    listening = await listenServeApp(app, 0, "127.0.0.1");
    const answer = await fetch(`http://127.0.0.1:${listening.port}${MCP_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${P.accessToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whatsapp_list_numbers", arguments: {} } }),
    });
    expect(answer.status).toBe(200);
    const text = await answer.text();
    expect(text).not.toContain('"isError":true');

    const introspections = calls.filter((call) => new URL(call.url).pathname === INTROSPECTION_PATH);
    const restCalls = calls.filter((call) => new URL(call.url).pathname !== INTROSPECTION_PATH);
    expect(introspections).toHaveLength(1);
    expect(restCalls.map((call) => new URL(call.url).pathname)).toEqual(["/api/v1/send/numbers"]);
    for (const call of restCalls) {
      expect(call.headers["authorization"]).toBe(`Bearer ${P.internalToken}`);
      expect(call.headers["x-api-key"]).toBeUndefined();
      expect(call.headers["x-zapclaw-transport"]).toBe("http");
      expect(call.url).not.toContain(P.accessToken);
      for (const value of Object.values(call.headers)) {
        expect(value).not.toContain(P.accessToken);
        expect(value).not.toContain(P.secret);
      }
      expect(call.body).not.toContain(P.accessToken);
    }
    // The access token reached only the introspection, and only in its body.
    expect(JSON.parse(introspections[0]?.body ?? "{}")).toEqual({ token: P.accessToken });
  });
});

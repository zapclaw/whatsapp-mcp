import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import express, { type Request } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadServeConfig } from "../../src/config.js";
import { createServeApp, listenServeApp, MCP_PATH, type ListeningServeApp } from "../../src/http/app.js";
import {
  AUTH_LOCALS_KEY,
  KEY_CACHE_TTL_MS,
  KEY_PROBE_TIMEOUT_MS,
  MAX_QUERY_LENGTH,
  PROBE_LIMIT_PER_CLIENT,
  PROBE_LIMIT_WINDOW_MS,
  STAGE1_CHALLENGE,
  authChallenge,
  authOf,
  authRefusal,
  authenticatorFromServeConfig,
  clientBucketOf,
  createAgentKeyAuthenticator,
  extractAgentKey,
  hasQueryCredential,
  hashKey,
  isQueryTooLong,
  probeLimitRefusal,
  requireAgentKey,
  toHttpAuthenticator,
  type AuthEvent,
  type AuthOutcome,
  type AuthRefusal,
  type AuthSuccess,
} from "../../src/http/auth.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string): { status: number; body: Record<string, unknown> } =>
  JSON.parse(readFileSync(join(here, "..", "fixtures", "rest", name), "utf8"));

const API = "https://api.example.test";
const AGENT = ["zc", "agent", ""].join("_");
const LIVE = ["zc", "live", ""].join("_");
/** A fake agent key: the prefix plus 40 base64url characters built from a tag. */
const fakeKey = (tag: string): string => `${AGENT}${(tag + "x".repeat(40)).slice(0, 40)}`;
const KEY_A = fakeKey("TenantAlphaTestOnly");
const KEY_B = fakeKey("TenantBravoTestOnly");
const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

interface Recorded {
  url: string;
  headers: Headers;
  method: string;
}

/** A fetch double that answers per key from a table, and records every call. */
const fakeApi = (answers: Record<string, () => Response | Promise<Response>>) => {
  const calls: Recorded[] = [];
  const impl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({ url: String(input), headers, method: init?.method ?? "GET" });
    const key = headers.get("x-api-key") ?? "";
    const answer = answers[key] ?? answers["*"];
    if (answer === undefined) return json(401, { error: "Invalid API key.", code: null });
    return answer();
  });
  return { fetch: impl as unknown as typeof fetch, calls };
};

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const keyInfo = (overrides: { mode?: string; scopes?: string[]; expiresAt?: string | null } = {}) => {
  const body = structuredClone(fixture("get-key-200.json").body) as {
    connection: { mode: string; scopes: string[]; expiresAt: string | null };
  };
  if (overrides.mode !== undefined) body.connection.mode = overrides.mode;
  if (overrides.scopes !== undefined) body.connection.scopes = overrides.scopes;
  if (overrides.expiresAt !== undefined) body.connection.expiresAt = overrides.expiresAt;
  return body;
};

const ok = (body: unknown = keyInfo()) => () => json(200, body);

const clock = (start = Date.parse("2026-11-03T12:00:00Z")) => {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
};

const build = (
  answers: Record<string, () => Response | Promise<Response>>,
  extra: { now?: () => number; probeLimitPerClient?: number; maxEntries?: number; maxRefusedEntries?: number } = {},
) => {
  const api = fakeApi(answers);
  const events: AuthEvent[] = [];
  const auth = createAgentKeyAuthenticator({
    apiUrl: API,
    packageVersion: "1.0.0",
    fetch: api.fetch,
    onEvent: (event) => void events.push(event),
    ...extra,
  });
  return { auth, api, events };
};

const refused = (outcome: AuthOutcome): AuthRefusal => {
  expect(outcome.ok).toBe(false);
  return outcome as AuthRefusal;
};

const accepted = (outcome: AuthOutcome): AuthSuccess => {
  expect(outcome.ok).toBe(true);
  return outcome as AuthSuccess;
};

const expectStage1Refusal = (outcome: AuthOutcome, reason: string): AuthRefusal => {
  const r = refused(outcome);
  expect(r.status).toBe(401);
  expect(r.reason).toBe(reason);
  expect(r.headers["WWW-Authenticate"]).toBe('Bearer realm="zapclaw"');
  expect(r.headers["Cache-Control"]).toBe("no-store");
  expect(r.body.error.code).toBe("CREDENTIAL_INVALID");
  expect(r.body.error.reason).toBe(reason);
  expect(r.body.error.retryable).toBe(false);
  expect(r.body.error.nextStep).toContain("https://app.zapclaw.app/api-keys");
  expect(JSON.stringify(r)).not.toContain("resource_metadata");
  return r;
};

describe("reading the credential", () => {
  it("reads the key from X-API-Key", () => {
    const r = extractAgentKey({ headers: { "x-api-key": KEY_A } });
    expect(r.ok && r.source).toBe("x-api-key");
    expect(r.ok && r.key.reveal()).toBe(KEY_A);
  });

  it("reads the key from Authorization Bearer, scheme in any case", () => {
    for (const scheme of ["Bearer", "bearer", "BEARER"]) {
      const r = extractAgentKey({ headers: { authorization: `${scheme} ${KEY_A}` } });
      expect(r.ok && r.source).toBe("authorization");
      expect(r.ok && r.key.reveal()).toBe(KEY_A);
    }
  });

  it("accepts both headers when they carry the same key", () => {
    const r = extractAgentKey({ headers: { "x-api-key": KEY_A, authorization: `Bearer ${KEY_A}` } });
    expect(r.ok && r.source).toBe("x-api-key");
  });

  it("refuses two different credentials", () => {
    expect(extractAgentKey({ headers: { "x-api-key": KEY_A, authorization: `Bearer ${KEY_B}` } })).toEqual({
      ok: false,
      reason: "conflicting",
    });
    expect(extractAgentKey({ headers: { "x-api-key": `${KEY_A}, ${KEY_B}` } })).toEqual({
      ok: false,
      reason: "conflicting",
    });
    expect(extractAgentKey({ headers: { "x-api-key": [KEY_A, KEY_B] } })).toEqual({ ok: false, reason: "conflicting" });
  });

  it("names a missing key, another scheme, a standard key and a malformed key", () => {
    expect(extractAgentKey({ headers: {} })).toEqual({ ok: false, reason: "missing" });
    expect(extractAgentKey({ headers: { "x-api-key": "   " } })).toEqual({ ok: false, reason: "missing" });
    expect(extractAgentKey({ headers: { authorization: "Basic dXNlcjpwYXNz" } })).toEqual({
      ok: false,
      reason: "unsupported_scheme",
    });
    expect(extractAgentKey({ headers: { "x-api-key": `${LIVE}${"a".repeat(40)}` } })).toEqual({
      ok: false,
      reason: "not_agent_key",
    });
    expect(extractAgentKey({ headers: { authorization: "Bearer some-oauth-token" } })).toEqual({
      ok: false,
      reason: "not_agent_key",
    });
    expect(extractAgentKey({ headers: { "x-api-key": `${AGENT}short` } })).toEqual({ ok: false, reason: "malformed" });
    expect(extractAgentKey({ headers: { "x-api-key": `${AGENT}${"a".repeat(300)}` } })).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(extractAgentKey({ headers: { authorization: "Bearer " } })).toEqual({ ok: false, reason: "malformed" });
    expect(extractAgentKey({ headers: { authorization: `Bearer ${KEY_A} extra` } })).toEqual({
      ok: false,
      reason: "malformed",
    });
  });

  it("detects a credential in the query string in every spelling", () => {
    const encodedKey = encodeURIComponent(KEY_A).replace(/_/g, "%5F");
    for (const url of [
      `/mcp?api_key=${KEY_A}`,
      `/mcp?apiKey=anything`,
      `/mcp?X-API-Key=anything`,
      `/mcp?access_token=anything`,
      `/mcp?token=anything`,
      `/mcp?key=anything`,
      `/mcp?q=${KEY_A}`,
      `/mcp?q=${encodedKey}`,
      `/mcp?q=${encodeURIComponent(encodedKey)}`,
      `/mcp?auth=Bearer%20abc`,
      `/mcp?${KEY_A}`,
      `https://mcp.zapclaw.app/mcp?x=1&Authorization=abc`,
    ]) {
      expect(hasQueryCredential(url), url).toBe(true);
    }
    for (const url of ["/mcp", "/mcp?", "/mcp?session=1&cursor=abc", undefined]) {
      expect(hasQueryCredential(url), String(url)).toBe(false);
    }
  });

  it("is not fooled by a stray malformed escape, a third encoding round or another name", () => {
    const body = KEY_A.slice(AGENT.length);
    const encodeUnderscores = (text: string, rounds: number): string => {
      let escape = "%5F";
      for (let i = 1; i < rounds; i += 1) escape = escape.replace("%", "%25");
      return text.replace(/_/g, escape);
    };
    for (const url of [
      // One bad escape used to make whole string decoding fail, so nothing was decoded.
      `/mcp?q=${encodeUnderscores(KEY_A, 1)}&x=%zz`,
      `/mcp?q=${encodeUnderscores(KEY_A, 2)}&x=%zz`,
      `/mcp?q=${encodeUnderscores(KEY_A, 3)}`,
      `/mcp?q=${encodeUnderscores(KEY_A, 5)}&x=%E0%A4%A`,
      `/mcp?q=zc%25255Fagent%25255F${body}`,
      `/mcp?api_token=abc&x=%zz`,
      `/mcp?api_token=${encodeUnderscores(KEY_A, 1)}&x=%zz`,
      `/mcp?apiToken=abc`,
      `/mcp?client_secret=abc`,
      `/mcp?agent_key=abc`,
      `/mcp?password=abc`,
      `/mcp?a=1;api_key=abc`,
      `/mcp?a=1;q=${KEY_A}`,
      `/mcp?h=Bearer%2520abc&x=%zz`,
      `/mcp?h=Bearer%252520abc`,
      `/mcp?${encodeUnderscores(KEY_A, 3)}=1`,
    ]) {
      expect(hasQueryCredential(url), url).toBe(true);
      expect(extractAgentKey({ headers: { "x-api-key": KEY_A }, url }), url).toEqual({
        ok: false,
        reason: "credential_in_query",
      });
    }
    for (const url of ["/mcp?x=%zz", "/mcp?cursor=%E0%A4%A&page=2", "/mcp?q=zczczc&r=zc_short"]) {
      expect(hasQueryCredential(url), url).toBe(false);
    }
  });

  it("refuses a query string over the cap unread, and scans one at the cap in linear time", () => {
    const over = `/mcp?q=${"zc".repeat(MAX_QUERY_LENGTH)}`;
    expect(isQueryTooLong(over)).toBe(true);
    expect(hasQueryCredential(over)).toBe(true);
    expect(extractAgentKey({ headers: { "x-api-key": KEY_A }, url: over })).toEqual({
      ok: false,
      reason: "query_too_long",
    });
    const atCap = `/mcp?q=${"zc".repeat((MAX_QUERY_LENGTH - 2) / 2)}`;
    expect(isQueryTooLong(atCap)).toBe(false);
    // The old unbounded `zc[a-z]*_` took about 5 ms per scan at this size (quadratic); 200 scans
    // of the linear pattern finish far below the bound.
    const started = performance.now();
    for (let i = 0; i < 200; i += 1) expect(hasQueryCredential(atCap)).toBe(false);
    expect(performance.now() - started).toBeLessThan(400);
    // A near miss on every position: the bounded prefix still stops quickly.
    const nearMiss = `/mcp?q=${"zcaaaaaaaaaaaaaaaaaa".repeat(100)}`;
    const nearStarted = performance.now();
    for (let i = 0; i < 200; i += 1) hasQueryCredential(nearMiss);
    expect(performance.now() - nearStarted).toBeLessThan(400);
  });
});

describe("refusals", () => {
  it("refuses a query string credential before reading headers, without calling the API", async () => {
    const { auth, api } = build({ [KEY_A]: ok() });
    const outcome = await auth.authenticate({ headers: { "x-api-key": KEY_A }, url: `/mcp?api_key=${KEY_A}` });
    const r = expectStage1Refusal(outcome, "credential_in_query");
    expect(r.body.error.nextStep).toMatch(/X-API-Key/);
    expect(r.body.error.nextStep).toMatch(/revoke/);
    expect(JSON.stringify(r)).not.toContain(KEY_A);
    expect(api.calls).toHaveLength(0);
  });

  it("answers 401 with the realm challenge and a body naming the fix for a missing key", async () => {
    const { auth, api } = build({});
    const r = expectStage1Refusal(await auth.authenticate({ headers: {}, url: "/mcp" }), "missing");
    expect(r.body.error.nextStep).toContain("X-API-Key");
    expect(r.body.error.nextStep).toContain("Authorization: Bearer");
    expect(api.calls).toHaveLength(0);
  });

  it("refuses a standard key and a malformed key without calling the API", async () => {
    const { auth, api } = build({});
    const live = `${LIVE}${"a".repeat(40)}`;
    const r = expectStage1Refusal(await auth.authenticate({ headers: { "x-api-key": live } }), "not_agent_key");
    expect(JSON.stringify(r)).not.toContain(live);
    expectStage1Refusal(await auth.authenticate({ headers: { "x-api-key": `${AGENT}abc` } }), "malformed");
    expectStage1Refusal(await auth.authenticate({ headers: { authorization: "Basic abc" } }), "unsupported_scheme");
    expect(api.calls).toHaveLength(0);
  });

  it("answers 401 when the API refuses the key, with the credential row's wording", async () => {
    const expired = fixture("error-key-expired-401.json");
    const { auth } = build({ [KEY_A]: () => json(401, expired.body) });
    const r = expectStage1Refusal(await auth.authenticate({ headers: { "x-api-key": KEY_A } }), "invalid");
    expect(r.body.error.nextStep).toMatch(/revoked or expired/);
    expect(JSON.stringify(r)).not.toContain(KEY_A);
  });

  it("treats 403 AGENT_CREDENTIAL_REQUIRED as a credential problem", async () => {
    const { auth } = build({
      [KEY_A]: () => json(403, { error: "Agent credential required.", code: "AGENT_CREDENTIAL_REQUIRED" }),
    });
    expectStage1Refusal(await auth.authenticate({ headers: { "x-api-key": KEY_A } }), "not_agent_key");
  });

  it("builds the stage 1 challenge unless stage 2 asks for more", () => {
    expect(authChallenge()).toBe(STAGE1_CHALLENGE);
    expect(STAGE1_CHALLENGE).toBe('Bearer realm="zapclaw"');
    expect(authRefusal("missing").headers["WWW-Authenticate"]).toBe(STAGE1_CHALLENGE);
  });
});

describe("validation through GET /api/v1/key", () => {
  it("probes with the caller's key over transport http and shapes access from the answer", async () => {
    const { auth, api } = build({ [KEY_A]: ok(keyInfo({ mode: "autonomous", scopes: ["account:read", "x:y"] })) });
    const s = accepted(await auth.authenticate({ headers: { authorization: `Bearer ${KEY_A}` } }));
    expect(api.calls).toHaveLength(1);
    const call = api.calls[0]!;
    expect(call.url).toBe(`${API}/api/v1/key`);
    expect(call.method).toBe("GET");
    expect(call.headers.get("x-api-key")).toBe(KEY_A);
    expect(call.headers.get("x-zapclaw-transport")).toBe("http");
    expect(call.headers.get("x-zapclaw-run")).toBeNull();
    expect(call.headers.get("x-zapclaw-tool")).toBeNull();
    expect(call.headers.get("authorization")).toBeNull();
    expect(s.access).toEqual({ mode: "autonomous", scopes: ["account:read"] });
    expect(s.verified).toBe(true);
    expect(s.keyInfo?.client.name).toBe("Acme Store");
    expect(s.keyHash).toBe(sha(KEY_A));
    expect(s.source).toBe("authorization");
    expect(KEY_PROBE_TIMEOUT_MS).toBe(5_000);
  });

  it("caches the answer for 60 seconds by key hash, then asks again", async () => {
    const c = clock();
    const { auth, api, events } = build({ [KEY_A]: ok() }, { now: c.now });
    accepted(await auth.authenticate({ headers: { "x-api-key": KEY_A } }));
    c.advance(KEY_CACHE_TTL_MS - 1);
    accepted(await auth.authenticate({ headers: { "x-api-key": KEY_A } }));
    expect(api.calls).toHaveLength(1);
    expect(events.map((e) => e.cache)).toEqual(["miss", "hit"]);
    c.advance(1);
    accepted(await auth.authenticate({ headers: { "x-api-key": KEY_A } }));
    expect(api.calls).toHaveLength(2);
    expect(KEY_CACHE_TTL_MS).toBe(60_000);
  });

  it("never caches a valid answer beyond the key's own expiry", async () => {
    const c = clock();
    const expiresAt = new Date(c.now() + 10_000).toISOString();
    const { auth, api } = build({ [KEY_A]: ok(keyInfo({ expiresAt })) }, { now: c.now });
    await auth.authenticate({ headers: { "x-api-key": KEY_A } });
    c.advance(9_999);
    await auth.authenticate({ headers: { "x-api-key": KEY_A } });
    expect(api.calls).toHaveLength(1);
    c.advance(1);
    await auth.authenticate({ headers: { "x-api-key": KEY_A } });
    expect(api.calls).toHaveLength(2);
  });

  it("caches a refusal too, so a refused key does not reach the API again within 60 seconds", async () => {
    const c = clock();
    const { auth, api } = build({ [KEY_A]: () => json(401, { error: "Invalid API key." }) }, { now: c.now });
    refused(await auth.authenticate({ headers: { "x-api-key": KEY_A } }));
    refused(await auth.authenticate({ headers: { "x-api-key": KEY_A } }));
    expect(api.calls).toHaveLength(1);
    c.advance(KEY_CACHE_TTL_MS);
    refused(await auth.authenticate({ headers: { "x-api-key": KEY_A } }));
    expect(api.calls).toHaveLength(2);
  });

  it("shares one probe between concurrent requests with the same key", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { auth, api, events } = build({
      [KEY_A]: async () => {
        await gate;
        return json(200, keyInfo());
      },
    });
    const all = Promise.all([1, 2, 3].map(() => auth.authenticate({ headers: { "x-api-key": KEY_A } })));
    release();
    const outcomes = await all;
    expect(outcomes.every((o) => o.ok)).toBe(true);
    expect(api.calls).toHaveLength(1);
    expect(events.map((e) => e.cache).sort()).toEqual(["miss", "shared", "shared"]);
  });

  it("goes on without access facts and without caching when the API cannot be reached", async () => {
    const { auth, api, events } = build({
      [KEY_A]: () => {
        throw new TypeError(`connect ECONNREFUSED for ${KEY_A}`);
      },
    });
    const s = accepted(await auth.authenticate({ headers: { "x-api-key": KEY_A } }));
    expect(s.access).toBeNull();
    expect(s.keyInfo).toBeNull();
    expect(s.verified).toBe(false);
    expect(auth.cachedKeyHashes()).toEqual([]);
    accepted(await auth.authenticate({ headers: { "x-api-key": KEY_A } }));
    expect(api.calls).toHaveLength(2);
    expect(events[0]?.probe).toBe("unreachable");
    expect(JSON.stringify(events)).not.toContain(KEY_A);
  });

  it("does not cache a 5xx, a 429 or an answer outside the contract", async () => {
    for (const answer of [
      () => json(500, { error: "boom" }),
      () => json(429, { error: "slow down" }),
      () => json(200, { unexpected: true }),
    ]) {
      const { auth, api } = build({ [KEY_A]: answer });
      const s = accepted(await auth.authenticate({ headers: { "x-api-key": KEY_A } }));
      expect(s.access).toBeNull();
      expect(s.verified).toBe(false);
      await auth.authenticate({ headers: { "x-api-key": KEY_A } });
      expect(api.calls).toHaveLength(2);
    }
  });

  it("accepts a key the API knows but that cannot read its facts (403), and caches that", async () => {
    const { auth, api } = build({ [KEY_A]: () => json(403, { error: "Missing scope.", code: "KEY_SCOPE" }) });
    const s = accepted(await auth.authenticate({ headers: { "x-api-key": KEY_A } }));
    expect(s.access).toBeNull();
    expect(s.verified).toBe(true);
    await auth.authenticate({ headers: { "x-api-key": KEY_A } });
    expect(api.calls).toHaveLength(1);
  });

  it("accepts and caches a 403 that carries a restriction code of the contract", async () => {
    const { auth, api } = build({ [KEY_A]: () => json(403, { error: "Restricted.", code: "ACCOUNT_RESTRICTED" }) });
    const s = accepted(await auth.authenticate({ headers: { "x-api-key": KEY_A } }));
    expect(s.verified).toBe(true);
    expect(s.access).toBeNull();
    await auth.authenticate({ headers: { "x-api-key": KEY_A } });
    expect(api.calls).toHaveLength(1);
  });

  it("never marks a 403 without a contract code as verified, and never caches it (WAF or CDN page)", async () => {
    for (const answer of [
      () => json(403, { error: "Forbidden", code: null }),
      () => json(403, { message: "Request blocked" }),
      () => json(403, { error: "Blocked", code: "WAF_BLOCK" }),
      () => new Response("<html><body>Access denied</body></html>", { status: 403, headers: { "content-type": "text/html" } }),
    ]) {
      const { auth, api, events } = build({ "*": answer });
      const made = fakeKey("MadeUpByAnAttacker");
      const s = accepted(await auth.authenticate({ headers: { "x-api-key": made } }));
      expect(s.verified).toBe(false);
      expect(s.access).toBeNull();
      expect(auth.cachedKeyHashes()).toEqual([]);
      await auth.authenticate({ headers: { "x-api-key": made } });
      expect(api.calls).toHaveLength(2);
      expect(events[0]?.verified).toBe(false);
    }
  });

  it("keeps two tenants apart: each key gets its own answer", async () => {
    const { auth } = build({
      [KEY_A]: ok(keyInfo({ mode: "assistant", scopes: ["account:read"] })),
      [KEY_B]: ok(keyInfo({ mode: "autonomous", scopes: ["account:read", "messages:send"] })),
    });
    const outcomes = await Promise.all(
      [KEY_A, KEY_B, KEY_A, KEY_B, KEY_B, KEY_A].map((key) => auth.authenticate({ headers: { "x-api-key": key } })),
    );
    for (const [i, key] of [KEY_A, KEY_B, KEY_A, KEY_B, KEY_B, KEY_A].entries()) {
      const s = accepted(outcomes[i]!);
      expect(s.key.reveal()).toBe(key);
      expect(s.keyHash).toBe(sha(key));
      expect(s.access?.mode).toBe(key === KEY_A ? "assistant" : "autonomous");
    }
  });

  it("bounds the cache", async () => {
    const keys = [fakeKey("One"), fakeKey("Two"), fakeKey("Three")];
    const api = fakeApi({ "*": ok() });
    const auth = createAgentKeyAuthenticator({ apiUrl: API, packageVersion: "1.0.0", fetch: api.fetch, maxEntries: 2 });
    for (const key of keys) await auth.authenticate({ headers: { "x-api-key": key } });
    expect(auth.cachedKeyHashes()).toEqual([sha(keys[1]!), sha(keys[2]!)]);
    auth.clear();
    expect(auth.cachedKeyHashes()).toEqual([]);
  });

  it("refuses out of range options", () => {
    expect(() => createAgentKeyAuthenticator({ apiUrl: API, packageVersion: "1", ttlMs: KEY_CACHE_TTL_MS + 1 })).toThrow(
      TypeError,
    );
    expect(() => createAgentKeyAuthenticator({ apiUrl: API, packageVersion: "1", maxEntries: 0 })).toThrow(TypeError);
  });
});

describe("the probe limit per client address", () => {
  const madeUp = (i: number): string => fakeKey(`Random${i}Attempt`);
  const from = (ip: string, key: string) => ({ headers: { "x-api-key": key }, clientIp: ip });

  it("refuses with 429 before probing once an address used up its budget, until the window moves", async () => {
    const c = clock();
    const { auth, api, events } = build({ [KEY_A]: ok() }, { now: c.now, probeLimitPerClient: 3 });
    for (let i = 0; i < 3; i += 1) {
      expectStage1Refusal(await auth.authenticate(from("203.0.113.7", madeUp(i))), "invalid");
    }
    expect(api.calls).toHaveLength(3);
    c.advance(10_000);
    const limited = refused(await auth.authenticate(from("203.0.113.7", madeUp(3))));
    expect(limited.status).toBe(429);
    expect(limited.reason).toBe("too_many_attempts");
    expect(limited.headers["Retry-After"]).toBe("50");
    expect(limited.headers["Cache-Control"]).toBe("no-store");
    expect(limited.headers["WWW-Authenticate"]).toBeUndefined();
    expect(limited.body.error).toMatchObject({ code: "RATE_LIMITED", retryable: true, retryAfter: 50 });
    expect(JSON.stringify(limited)).not.toContain(madeUp(3));
    expect(api.calls).toHaveLength(3);
    expect(events.at(-1)).toMatchObject({ outcome: "refused", reason: "too_many_attempts", cache: "none" });

    // A refused key already cached costs no probe and still answers 401, not 429.
    expectStage1Refusal(await auth.authenticate(from("203.0.113.7", madeUp(0))), "invalid");
    // Another address has its own budget.
    accepted(await auth.authenticate(from("198.51.100.4", KEY_A)));
    expect(api.calls).toHaveLength(4);

    c.advance(PROBE_LIMIT_WINDOW_MS - 10_000);
    expectStage1Refusal(await auth.authenticate(from("203.0.113.7", madeUp(4))), "invalid");
    expect(api.calls).toHaveLength(5);
  });

  it("gives the slot back when a probe ends with a recognized key, so real keys never use it up", async () => {
    const { auth, api } = build(
      { "*": ok(), [KEY_B]: () => json(403, { error: "Missing scope.", code: "KEY_SCOPE" }) },
      { probeLimitPerClient: 2 },
    );
    for (let i = 0; i < 6; i += 1) accepted(await auth.authenticate(from("203.0.113.8", fakeKey(`Real${i}Key`))));
    accepted(await auth.authenticate(from("203.0.113.8", KEY_B)));
    expect(api.calls).toHaveLength(7);
  });

  it("counts a probe that could not reach a verdict, so a degraded API cannot be flooded", async () => {
    const { auth, api } = build({ "*": () => json(502, { error: "Bad gateway" }) }, { probeLimitPerClient: 2 });
    accepted(await auth.authenticate(from("203.0.113.9", madeUp(1))));
    accepted(await auth.authenticate(from("203.0.113.9", madeUp(2))));
    expect(refused(await auth.authenticate(from("203.0.113.9", madeUp(3)))).status).toBe(429);
    expect(api.calls).toHaveLength(2);
  });

  it("counts probes in flight, so a burst of made up keys cannot overrun the budget", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { auth, api } = build(
      {
        "*": async () => {
          await gate;
          return json(401, { error: "Invalid API key." });
        },
      },
      { probeLimitPerClient: 2 },
    );
    const all = Promise.all([0, 1, 2, 3, 4].map((i) => auth.authenticate(from("203.0.113.10", madeUp(i)))));
    release();
    const statuses = (await all).map((o) => (o.ok ? 200 : o.status)).sort();
    expect(statuses).toEqual([401, 401, 429, 429, 429]);
    expect(api.calls).toHaveLength(2);
  });

  it("groups IPv6 addresses by /64 and reads IPv4 mapped addresses as IPv4", async () => {
    expect(clientBucketOf("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(clientBucketOf("2001:db8:1:2:bbbb:cccc:dddd:eeee")).toBe("2001:db8:1:2::/64");
    expect(clientBucketOf("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(clientBucketOf("[fe80::1%eth0]")).toBe("fe80:0:0:0::/64");
    expect(clientBucketOf("::ffff:203.0.113.5")).toBe("203.0.113.5");
    expect(clientBucketOf("203.0.113.5")).toBe("203.0.113.5");
    expect(clientBucketOf(undefined)).toBe("unknown");
    expect(clientBucketOf("not an address")).toBe("unknown");
    // The coarser prefixes of an OAuth token's miss (stage 2); IPv4 stays as it is.
    expect(clientBucketOf("2001:db8:1:2ab:aaaa::1", 48)).toBe("2001:db8:1::/48");
    expect(clientBucketOf("2001:db8:1:ffff::1", 48)).toBe("2001:db8:1::/48");
    expect(clientBucketOf("2001:db8:1:2ab:aaaa::1", 56)).toBe("2001:db8:1:200::/56");
    expect(clientBucketOf("2001:db8::1", 56)).toBe("2001:db8:0:0::/56");
    expect(clientBucketOf("2001:db8:1:2ab::1", 64)).toBe("2001:db8:1:2ab::/64");
    expect(clientBucketOf("203.0.113.5", 48)).toBe("203.0.113.5");
    expect(clientBucketOf("::ffff:203.0.113.5", 48)).toBe("203.0.113.5");

    const { auth, api } = build({}, { probeLimitPerClient: 1 });
    refused(await auth.authenticate(from("2001:db8:1:2::10", madeUp(1))));
    expect(refused(await auth.authenticate(from("2001:db8:1:2::99", madeUp(2)))).status).toBe(429);
    expect(refused(await auth.authenticate(from("2001:db8:1:3::10", madeUp(3)))).status).toBe(401);
    expect(api.calls).toHaveLength(2);
  });

  it("keeps refused keys apart, so made up keys never push a valid answer out", async () => {
    const { auth } = build({ [KEY_A]: ok() }, { maxEntries: 2, maxRefusedEntries: 3, probeLimitPerClient: 100 });
    accepted(await auth.authenticate(from("203.0.113.11", KEY_A)));
    for (let i = 0; i < 20; i += 1) refused(await auth.authenticate(from("203.0.113.11", madeUp(i))));
    const hashes = auth.cachedKeyHashes();
    expect(hashes).toContain(sha(KEY_A));
    expect(hashes).toHaveLength(4);
  });

  it("builds the 429 with a whole Retry-After of at least one second, and has sane defaults", () => {
    expect(probeLimitRefusal(0.2).headers["Retry-After"]).toBe("1");
    expect(probeLimitRefusal(Number.NaN).headers["Retry-After"]).toBe("1");
    expect(probeLimitRefusal(12.1).body.error.retryAfter).toBe(13);
    expect(probeLimitRefusal(5).body.error.nextStep).toContain("https://app.zapclaw.app/api-keys");
    expect(PROBE_LIMIT_PER_CLIENT).toBe(30);
    expect(() => createAgentKeyAuthenticator({ apiUrl: API, packageVersion: "1", probeLimitPerClient: 0 })).toThrow(
      TypeError,
    );
    expect(() => createAgentKeyAuthenticator({ apiUrl: API, packageVersion: "1", maxRefusedEntries: 0 })).toThrow(
      TypeError,
    );
  });
});

describe("the raw key never leaves", () => {
  it("is absent from cache keys, events, outcomes and console output", async () => {
    const consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    const stdout = vi.spyOn(process.stdout, "write");
    const stderr = vi.spyOn(process.stderr, "write");
    const { auth, events } = build({ [KEY_A]: ok(), [KEY_B]: () => json(401, { error: "Invalid API key." }) });
    const outcomes = [
      await auth.authenticate({ headers: { "x-api-key": KEY_A } }),
      await auth.authenticate({ headers: { authorization: `Bearer ${KEY_A}` } }),
      await auth.authenticate({ headers: { "x-api-key": KEY_B } }),
      await auth.authenticate({ headers: { "x-api-key": KEY_A }, url: `/mcp?k=${KEY_B}` }),
    ];
    const hashes = auth.cachedKeyHashes();
    expect(hashes.sort()).toEqual([sha(KEY_A), sha(KEY_B)].sort());
    for (const hash of hashes) expect(hash).toMatch(/^[0-9a-f]{64}$/);
    const body = (key: string) => key.slice(AGENT.length);
    const surfaces = [
      JSON.stringify(hashes),
      JSON.stringify(events),
      JSON.stringify(outcomes),
      String(outcomes.map((o) => (o.ok && o.kind === "agent_key" ? `${o.key}` : ""))),
      inspect(outcomes, { depth: 10 }),
    ];
    for (const text of surfaces) {
      for (const key of [KEY_A, KEY_B]) {
        expect(text).not.toContain(key);
        expect(text).not.toContain(body(key));
      }
    }
    for (const event of events) {
      if (event.keyId !== undefined) expect(event.keyId).toMatch(/^[0-9a-f]{12}$/);
    }
    for (const spy of [...consoleSpies, stdout, stderr]) expect(spy).not.toHaveBeenCalled();
  });

  it("hashes with SHA-256", () => {
    expect(hashKey(KEY_A)).toBe(sha(KEY_A));
  });

  it("survives a throwing event callback", async () => {
    const api = fakeApi({ [KEY_A]: ok() });
    const auth = createAgentKeyAuthenticator({
      apiUrl: API,
      packageVersion: "1.0.0",
      fetch: api.fetch,
      onEvent: () => {
        throw new Error("log sink down");
      },
    });
    accepted(await auth.authenticate({ headers: { "x-api-key": KEY_A } }));
  });
});

describe("stage 2 stays inert without its variables", () => {
  it("builds a stage 1 authenticator from a serve config without OAuth", async () => {
    const config = loadServeConfig({ NODE_ENV: "test", ZAPCLAW_API_URL: API });
    expect(config.oauth).toBeUndefined();
    const api = fakeApi({});
    const auth = authenticatorFromServeConfig(config, { packageVersion: "1.0.0", fetch: api.fetch });
    expect(auth.challenge).toBe('Bearer realm="zapclaw"');
    expect(auth.stage).toBe(1);
    const r = refused(await auth.authenticate({ headers: {} }));
    expect(r.headers["WWW-Authenticate"]).toBe('Bearer realm="zapclaw"');
    expect(JSON.stringify(r)).not.toMatch(/resource_metadata|oauth-protected-resource/);
    expect(r.body.error.nextStep).not.toContain("OAuth");
  });

  it("treats an OAuth access token as a credential that is not an agent key, and calls nothing", async () => {
    const config = loadServeConfig({ NODE_ENV: "test", ZAPCLAW_API_URL: API });
    const api = fakeApi({});
    const auth = authenticatorFromServeConfig(config, { packageVersion: "1.0.0", fetch: api.fetch });
    const token = ["zc", "oat", "A".repeat(43)].join("_");
    expectStage1Refusal(await auth.authenticate({ headers: { authorization: `Bearer ${token}` } }), "not_agent_key");
    expect(api.calls).toHaveLength(0);
  });
});

describe("Express middleware", () => {
  const servers: { close: () => void }[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
  });

  const start = async (auth: ReturnType<typeof createAgentKeyAuthenticator>) => {
    const app = express();
    const seen: unknown[] = [];
    app.post("/mcp", requireAgentKey(auth), (_req, res) => {
      const s = authOf(res);
      seen.push(res.locals[AUTH_LOCALS_KEY]);
      res.json({ keyHash: s?.keyHash, access: s?.access, serialized: JSON.stringify(s) });
    });
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    servers.push(server);
    const { port } = server.address() as AddressInfo;
    return { base: `http://127.0.0.1:${port}`, seen };
  };

  it("answers 401 with the challenge and JSON body, or passes the success on", async () => {
    const api = fakeApi({ [KEY_A]: ok() });
    const auth = createAgentKeyAuthenticator({ apiUrl: API, packageVersion: "1.0.0", fetch: api.fetch });
    const { base } = await start(auth);

    const missing = await fetch(`${base}/mcp`, { method: "POST" });
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toBe('Bearer realm="zapclaw"');
    expect(missing.headers.get("cache-control")).toBe("no-store");
    expect(missing.headers.get("content-type")).toMatch(/application\/json/);
    const missingBody = (await missing.json()) as { error: { code: string; nextStep: string } };
    expect(missingBody.error.code).toBe("CREDENTIAL_INVALID");
    expect(missingBody.error.nextStep).toContain("X-API-Key");

    const inQuery = await fetch(`${base}/mcp?api_key=${KEY_A}`, { method: "POST", headers: { "X-API-Key": KEY_A } });
    expect(inQuery.status).toBe(401);
    expect(((await inQuery.json()) as { error: { reason: string } }).error.reason).toBe("credential_in_query");

    const good = await fetch(`${base}/mcp`, { method: "POST", headers: { "X-API-Key": KEY_A } });
    expect(good.status).toBe(200);
    const goodBody = (await good.json()) as { keyHash: string; access: unknown; serialized: string };
    expect(goodBody.keyHash).toBe(sha(KEY_A));
    expect(goodBody.access).toEqual({ mode: "assistant", scopes: ["account:read", "conversations:read", "messages:send"] });
    expect(goodBody.serialized).not.toContain(KEY_A);
    expect(api.calls).toHaveLength(1);
  });
});

describe("the authenticator of createServeApp", () => {
  let listening: ListeningServeApp | undefined;
  afterEach(async () => {
    await listening?.close();
    listening = undefined;
  });

  const fakeRequest = (headers: Record<string, string>, originalUrl = MCP_PATH): Request =>
    ({ headers, originalUrl, url: originalUrl }) as unknown as Request;

  it("turns a success into the caller and passes a refusal as it is", async () => {
    const api = fakeApi({
      [KEY_A]: ok(keyInfo({ mode: "autonomous", scopes: ["account:read", "messages:send"] })),
      [KEY_B]: () => json(403, { error: "Missing scope.", code: "KEY_SCOPE" }),
    });
    const authenticate = toHttpAuthenticator(
      createAgentKeyAuthenticator({ apiUrl: API, packageVersion: "1.0.0", fetch: api.fetch }),
    );

    const a = await authenticate(fakeRequest({ authorization: `Bearer ${KEY_A}` }));
    expect(a).toEqual({
      ok: true,
      caller: {
        keyHash: sha(KEY_A),
        credential: { kind: "agentKey", key: KEY_A },
        access: { mode: "autonomous", scopes: ["account:read", "messages:send"] },
      },
    });

    const b = await authenticate(fakeRequest({ "x-api-key": KEY_B }));
    expect(b.ok && b.caller.access).toBeUndefined();
    expect(b.ok && b.caller.keyHash).toBe(sha(KEY_B));

    const inQuery = await authenticate(fakeRequest({ "x-api-key": KEY_A }, `${MCP_PATH}?token=${KEY_A}`));
    expect(inQuery.ok).toBe(false);
    if (!inQuery.ok) {
      expect(inQuery.status).toBe(401);
      expect(inQuery.headers?.["WWW-Authenticate"]).toBe(STAGE1_CHALLENGE);
      expect(JSON.stringify(inQuery)).not.toContain(KEY_A);
    }
  });

  it("answers 401 with the realm challenge through the real serve app", async () => {
    const api = fakeApi({});
    const factories: unknown[] = [];
    const app = createServeApp({
      config: loadServeConfig({ NODE_ENV: "test", MCP_PUBLIC_URL: "http://127.0.0.1:8080", ZAPCLAW_API_URL: "http://127.0.0.1:9" }),
      authenticate: toHttpAuthenticator(
        createAgentKeyAuthenticator({ apiUrl: "http://127.0.0.1:9", packageVersion: "1.0.0", fetch: api.fetch }),
      ),
      createFactory: (options) => {
        factories.push(options);
        throw new Error("a refused request never builds a server");
      },
      version: "1.0.0",
      log: () => undefined,
    });
    listening = await listenServeApp(app, 0, "127.0.0.1");
    const base = `http://127.0.0.1:${listening.port}`;
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };

    const missing = await fetch(`${base}${MCP_PATH}`, { method: "POST", headers, body });
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toBe('Bearer realm="zapclaw"');
    const missingBody = (await missing.json()) as { error: { code: string; reason: string; nextStep: string } };
    expect(missingBody.error.code).toBe("CREDENTIAL_INVALID");
    expect(missingBody.error.reason).toBe("missing");
    expect(missingBody.error.nextStep).toContain("https://app.zapclaw.app/api-keys");

    const inQuery = await fetch(`${base}${MCP_PATH}?api_key=${KEY_A}`, {
      method: "POST",
      headers: { ...headers, "x-api-key": KEY_A },
      body,
    });
    expect(inQuery.status).toBe(401);
    expect(((await inQuery.json()) as { error: { reason: string } }).error.reason).toBe("credential_in_query");

    const invalid = await fetch(`${base}${MCP_PATH}`, { method: "POST", headers: { ...headers, "x-api-key": KEY_B }, body });
    expect(invalid.status).toBe(401);
    expect(invalid.headers.get("www-authenticate")).toBe('Bearer realm="zapclaw"');
    expect(((await invalid.json()) as { error: { reason: string } }).error.reason).toBe("invalid");

    expect(factories).toHaveLength(0);
    expect(api.calls.map((c) => c.url)).toEqual(["http://127.0.0.1:9/api/v1/key"]);
  });

  it("refuses a long zczc query fast, and relays the 429 of the probe limit, through the real serve app", async () => {
    const api = fakeApi({});
    const app = createServeApp({
      config: loadServeConfig({ NODE_ENV: "test", MCP_PUBLIC_URL: "http://127.0.0.1:8080", ZAPCLAW_API_URL: "http://127.0.0.1:9" }),
      authenticate: toHttpAuthenticator(
        createAgentKeyAuthenticator({
          apiUrl: "http://127.0.0.1:9",
          packageVersion: "1.0.0",
          fetch: api.fetch,
          probeLimitPerClient: 1,
        }),
      ),
      createFactory: () => {
        throw new Error("a refused request never builds a server");
      },
      version: "1.0.0",
      log: () => undefined,
    });
    listening = await listenServeApp(app, 0, "127.0.0.1");
    const base = `http://127.0.0.1:${listening.port}`;
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };

    // About 15.6 KB, under the 16 KB header cap of Node: this used to block the event loop for
    // 300 ms or more per request.
    const long = `${base}${MCP_PATH}?q=${"zc".repeat(7_800)}`;
    const started = performance.now();
    for (let i = 0; i < 5; i += 1) {
      const answer = await fetch(long, { method: "POST", headers, body });
      expect(answer.status).toBe(401);
      expect(((await answer.json()) as { error: { reason: string } }).error.reason).toBe("query_too_long");
    }
    expect(performance.now() - started).toBeLessThan(1_000);

    const first = await fetch(`${base}${MCP_PATH}`, { method: "POST", headers: { ...headers, "x-api-key": KEY_A }, body });
    expect(first.status).toBe(401);
    const second = await fetch(`${base}${MCP_PATH}`, { method: "POST", headers: { ...headers, "x-api-key": KEY_B }, body });
    expect(second.status).toBe(429);
    expect(Number(second.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(((await second.json()) as { error: { code: string } }).error.code).toBe("RATE_LIMITED");
    expect(api.calls).toHaveLength(1);
  });

  it("keys the probe limit by req.ip", async () => {
    const api = fakeApi({});
    const authenticate = toHttpAuthenticator(
      createAgentKeyAuthenticator({ apiUrl: API, packageVersion: "1.0.0", fetch: api.fetch, probeLimitPerClient: 1 }),
    );
    const withIp = (ip: string, key: string): Request =>
      ({ headers: { "x-api-key": key }, originalUrl: MCP_PATH, url: MCP_PATH, ip }) as unknown as Request;
    expect((await authenticate(withIp("203.0.113.20", fakeKey("One")))) as { status?: number }).toMatchObject({ status: 401 });
    expect((await authenticate(withIp("203.0.113.20", fakeKey("Two")))) as { status?: number }).toMatchObject({ status: 429 });
    expect((await authenticate(withIp("203.0.113.21", fakeKey("Two")))) as { status?: number }).toMatchObject({ status: 401 });
    expect(api.calls).toHaveLength(2);
  });
});

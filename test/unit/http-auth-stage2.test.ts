/**
 * Authentication of the remote endpoint at stage 2 (plan M13.2, M9 rule 1; src/http/auth.ts with
 * src/http/introspection.ts): the 401 challenge with resource_metadata and scope, the audience
 * check, the answers that are not about the token, OAuth callers and their tool list, and agent
 * keys that keep their stage 1 behavior. The backend and the REST API are fake fetch functions
 * answering the recorded shapes of test/fixtures; every secret and token is a placeholder.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import type { Request } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Secret, loadServeConfig, type ServeConfig } from "../../src/config.js";
import { createServeApp, listenServeApp, MCP_PATH, type ListeningServeApp } from "../../src/http/app.js";
import {
  BACKEND_INTROSPECTION_LIMIT,
  OAUTH_MISS_LIMIT,
  OAUTH_RESERVE_LIMIT,
  OAUTH_RESERVE_PER_CLIENT,
  PROBE_LIMIT_PER_CLIENT,
  STAGE1_CHALLENGE,
  authenticatorFromServeConfig,
  createAgentKeyAuthenticator,
  createServeAuthenticator,
  extractStage2Credential,
  toHttpAuthenticator,
  type AuthEvent,
  type AuthOutcome,
  type AuthRefusal,
  type OAuthSuccess,
} from "../../src/http/auth.js";
import { INTROSPECTION_PATH, createIntrospectionVerifier } from "../../src/http/introspection.js";
import { createServerFactory } from "../../src/server.js";
import { TOOLS, TOOL_ORDER } from "../../src/toolOrder.js";

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

const here = dirname(fileURLToPath(import.meta.url));
const readJson = (...parts: string[]): unknown => JSON.parse(readFileSync(join(here, "..", "fixtures", ...parts), "utf8"));
const introspect = (name: string) =>
  readJson("introspect", `${name}.json`) as { response: { status: number; headers: Record<string, string>; body: unknown } };
const P = (readJson("introspect", "index.json") as { placeholders: Record<string, string> }).placeholders as Record<
  "secret" | "accessToken" | "internalToken" | "clientId" | "grantId" | "organizationId" | "tenantId",
  string
>;

const API = "https://api.zapclaw.app";
const RESOURCE = "https://mcp.zapclaw.app/mcp";
const INTERNAL = "http://zapclaw-api:3101";
/** The challenge of plan M13.2, word for word. */
const PLAN_CHALLENGE =
  'Bearer resource_metadata="https://mcp.zapclaw.app/.well-known/oauth-protected-resource/mcp", scope="account:read conversations:read messages:send"';
const ALL_SCOPES = ["account:read", "conversations:read", "messages:send"];

const AGENT = ["zc", "agent", ""].join("_");
const agentKey = (tag: string): string => `${AGENT}${(tag + "x".repeat(40)).slice(0, 40)}`;
const KEY_A = agentKey("StageTwoAlphaTestOnly");
const accessToken = (tag: string): string => `zc_oat_${(tag + "A".repeat(43)).slice(0, 43)}`;
const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const iso = (ms: number): string => new Date(ms).toISOString();

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** The recorded live answer with its times next to now and the given changes. */
const live = (overrides: Record<string, unknown> = {}, principal: Record<string, unknown> = {}): unknown => {
  const body = structuredClone(introspect("introspect-200").response.body) as Record<string, unknown> & {
    principal: Record<string, unknown>;
  };
  const at = Date.now();
  body["expiresAt"] = iso(at + 300_000);
  body["expiresIn"] = 300;
  body["accessTokenExpiresAt"] = iso(at + 3_600_000);
  Object.assign(body, overrides);
  body.principal = { ...body.principal, ...principal };
  return body;
};

const replay = (name: string): Response => {
  const rec = introspect(name);
  return json(rec.response.status, rec.response.body, rec.response.headers);
};

const keyInfo = (mode: string, scopes: string[]): unknown => {
  const body = structuredClone((readJson("rest", "get-key-200.json") as { body: unknown }).body) as {
    connection: { mode: string; scopes: string[] };
  };
  body.connection.mode = mode;
  body.connection.scopes = scopes;
  return body;
};

interface Call {
  readonly url: string;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: string;
}

type Answer = (call: Call) => Response | Promise<Response>;

/**
 * One fake for both sides: POST /internal/mcp/introspect answers through `introspection` by the
 * token in its body, and the REST API through `rest` by path.
 */
const fakeNetwork = (introspection: (token: string) => Response | Promise<Response>, rest: Answer = () => json(404, { error: "Not found.", code: "NOT_FOUND" })) => {
  const calls: Call[] = [];
  const impl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const call: Call = { url, path: new URL(url).pathname, headers, body: typeof init?.body === "string" ? init.body : "" };
    calls.push(call);
    if (call.path === INTROSPECTION_PATH) return introspection((JSON.parse(call.body) as { token: string }).token);
    return rest(call);
  });
  return {
    calls,
    fetch: impl as unknown as typeof fetch,
    introspections: () => calls.filter((call) => call.path === INTROSPECTION_PATH),
    restCalls: () => calls.filter((call) => call.path !== INTROSPECTION_PATH),
  };
};

const stage2 = (
  network: ReturnType<typeof fakeNetwork>,
  extra: {
    resourceUrl?: string;
    probeLimitPerClient?: number;
    events?: AuthEvent[];
    budget?: { missLimit?: number; reserveLimit?: number; reservePerClient?: number };
  } = {},
) =>
  createServeAuthenticator({
    apiUrl: API,
    packageVersion: "2.0.0-test",
    fetch: network.fetch,
    ...(extra.probeLimitPerClient === undefined ? {} : { probeLimitPerClient: extra.probeLimitPerClient }),
    ...(extra.events === undefined ? {} : { onEvent: (event: AuthEvent) => void extra.events?.push(event) }),
    oauth: {
      verifier: createIntrospectionVerifier({
        internalApiUrl: INTERNAL,
        secret: new Secret(P.secret),
        packageVersion: "2.0.0-test",
        fetch: network.fetch,
      }),
      resourceUrl: extra.resourceUrl ?? RESOURCE,
      ...extra.budget,
    },
  });

const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, url: MCP_PATH });

const refused = (outcome: AuthOutcome, status: number, reason: string): AuthRefusal => {
  expect(outcome.ok).toBe(false);
  const refusal = outcome as AuthRefusal;
  expect(refusal.status).toBe(status);
  expect(refusal.reason).toBe(reason);
  expect(refusal.body.error.reason).toBe(reason);
  expect(refusal.headers["Cache-Control"]).toBe("no-store");
  return refusal;
};

const challenged = (outcome: AuthOutcome, reason: string): AuthRefusal => {
  const refusal = refused(outcome, 401, reason);
  expect(refusal.headers["WWW-Authenticate"]).toBe(PLAN_CHALLENGE);
  expect(refusal.body.error.code).toBe("CREDENTIAL_INVALID");
  expect(refusal.body.error.retryable).toBe(false);
  return refusal;
};

const oauthAccepted = (outcome: AuthOutcome): OAuthSuccess => {
  expect(outcome.ok).toBe(true);
  expect((outcome as OAuthSuccess).kind).toBe("oauth");
  return outcome as OAuthSuccess;
};

// ---------------------------------------------------------------------------------------------
// The 401 challenge
// ---------------------------------------------------------------------------------------------

describe("the 401 challenge of stage 2", () => {
  it("is the challenge of plan M13.2 word for word", () => {
    const auth = stage2(fakeNetwork(() => json(200, live())));
    expect(auth.stage).toBe(2);
    expect(auth.challenge).toBe(PLAN_CHALLENGE);
  });

  it("answers a missing credential with 401, resource_metadata and scope, and names both ways in", async () => {
    const network = fakeNetwork(() => json(200, live()));
    const r = challenged(await stage2(network).authenticate({ headers: {} }), "missing");
    expect(r.headers["WWW-Authenticate"]).toContain('resource_metadata="https://mcp.zapclaw.app/.well-known/oauth-protected-resource/mcp"');
    expect(r.headers["WWW-Authenticate"]).toContain('scope="account:read conversations:read messages:send"');
    expect(r.headers["WWW-Authenticate"]).not.toContain("realm");
    expect(r.body.error.nextStep).toContain("OAuth");
    expect(r.body.error.nextStep).toContain("https://app.zapclaw.app/api-keys");
    expect(network.calls).toHaveLength(0);
  });

  it("answers an OAuth token the backend says is not active with 401 and the challenge", async () => {
    const network = fakeNetwork(() => replay("introspect-401-token-inactive"));
    const r = challenged(await stage2(network).authenticate(bearer(P.accessToken)), "token_inactive");
    expect(r.body.error.nextStep).toContain("Sign in to ZapClaw again");
    expect(network.introspections()).toHaveLength(1);
  });

  it("answers an agent key the REST API refuses with 401 and the same challenge (M9 rule 1)", async () => {
    const network = fakeNetwork(() => json(200, live()), () => json(401, { error: "Invalid API key." }));
    challenged(await stage2(network).authenticate({ headers: { "x-api-key": KEY_A } }), "invalid");
  });

  it("refuses without any call: a malformed token, a token next to a key, a token in the query, another scheme", async () => {
    const network = fakeNetwork(() => json(200, live()));
    const auth = stage2(network);
    challenged(await auth.authenticate(bearer(`${P.accessToken}A`)), "token_malformed");
    challenged(await auth.authenticate(bearer(P.accessToken.slice(0, -2))), "token_malformed");
    challenged(await auth.authenticate(bearer(`${P.accessToken.slice(0, -1)}!`)), "token_malformed");
    challenged(
      await auth.authenticate({ headers: { "x-api-key": KEY_A, authorization: `Bearer ${P.accessToken}` }, url: MCP_PATH }),
      "conflicting",
    );
    challenged(
      await auth.authenticate({ headers: { authorization: `Bearer ${P.accessToken}` }, url: `${MCP_PATH}?access_token=${P.accessToken}` }),
      "credential_in_query",
    );
    challenged(await auth.authenticate({ headers: { authorization: `Bearer ${P.accessToken}` }, url: `${MCP_PATH}?q=${"zc".repeat(2_000)}` }), "query_too_long");
    challenged(await auth.authenticate({ headers: { authorization: "Basic dXNlcjpwYXNz" } }), "unsupported_scheme");
    for (const other of [P.internalToken, P.accessToken.replace("zc_oat_", "zc_ort_"), `zc_live_${"a".repeat(40)}`, "some-other-token"]) {
      const r = challenged(await auth.authenticate(bearer(other)), "not_agent_key");
      expect(r.body.error.message).toContain("OAuth access token");
    }
    expect(network.calls).toHaveLength(0);
  });

  it("reads the OAuth token from a Bearer scheme in any case and refuses it in X-API-Key", async () => {
    const network = fakeNetwork(() => json(200, live()));
    const auth = stage2(network);
    for (const scheme of ["Bearer", "bearer", "BEARER"]) {
      oauthAccepted(await auth.authenticate({ headers: { authorization: `${scheme} ${P.accessToken}` } }));
    }
    challenged(await auth.authenticate({ headers: { "x-api-key": P.accessToken } }), "not_agent_key");
    expect(extractStage2Credential({ headers: { authorization: `Bearer ${P.accessToken}`, "x-api-key": "   " } })).toMatchObject({
      ok: true,
      kind: "oauth",
    });
  });
});

// ---------------------------------------------------------------------------------------------
// Audience and expiry
// ---------------------------------------------------------------------------------------------

describe("audience and expiry", () => {
  it("refuses a token issued for another resource", async () => {
    for (const resource of [
      "https://mcp.zapclaw.app/other",
      "https://mcp.zapclaw.app/MCP",
      "https://mcp.zapclaw.app/mcp/tools",
      "https://evil.example/mcp",
      "http://mcp.zapclaw.app/mcp",
      "https://mcp.zapclaw.app:8443/mcp",
      "https://api.zapclaw.app",
    ]) {
      const network = fakeNetwork(() => json(200, live({ resource })));
      const r = challenged(await stage2(network).authenticate(bearer(P.accessToken)), "token_audience");
      expect(r.body.error.message, resource).toContain("not issued for this MCP endpoint");
    }
  });

  it("canonicalizes a trailing slash, a fragment, host case and a default port", async () => {
    for (const resource of [
      "https://mcp.zapclaw.app/mcp/",
      "https://mcp.zapclaw.app/mcp#part",
      "https://MCP.ZapClaw.APP/mcp",
      "HTTPS://mcp.zapclaw.app:443/mcp",
    ]) {
      const network = fakeNetwork(() => json(200, live({ resource })));
      oauthAccepted(await stage2(network).authenticate(bearer(P.accessToken)));
    }
    // The endpoint's own resource URL may carry the slash too.
    const network = fakeNetwork(() => json(200, live({ resource: RESOURCE })));
    oauthAccepted(await stage2(network, { resourceUrl: `${RESOURCE}/` }).authenticate(bearer(P.accessToken)));
  });

  it("refuses a token whose own expiry has passed", async () => {
    const network = fakeNetwork(() => json(200, live({ accessTokenExpiresAt: iso(Date.now() - 1_000) })));
    const r = challenged(await stage2(network).authenticate(bearer(P.accessToken)), "token_expired");
    expect(r.body.error.nextStep).toContain("Refresh the token");
  });
});

// ---------------------------------------------------------------------------------------------
// Answers that are not about the token
// ---------------------------------------------------------------------------------------------

describe("answers that are not about the token", () => {
  it("answers an account the backend refuses with 403 and its code, without a challenge", async () => {
    const cases: Array<[() => Response, string]> = [
      [() => replay("introspect-403-agents-not-enabled"), "AGENTS_NOT_ENABLED"],
      [() => json(403, { error: "This client is suspended: the plan has no room for it", code: "CLIENT_SUSPENDED" }), "CLIENT_SUSPENDED"],
      [() => json(403, { error: "This client is archived" }), "CLIENT_ARCHIVED"],
    ];
    for (const [answer, code] of cases) {
      const r = refused(await stage2(fakeNetwork(answer)).authenticate(bearer(P.accessToken)), 403, "account_refused");
      expect(r.headers["WWW-Authenticate"]).toBeUndefined();
      expect(r.body.error.code).toBe(code);
      expect(r.body.error.retryable).toBe(false);
    }
  });

  it("answers an introspection that cannot answer with 503 and Retry-After, never a 401", async () => {
    const cases: Array<[() => Response | Promise<Response>, string]> = [
      [() => replay("introspect-401-secret"), "10"],
      [() => replay("introspect-404-disabled"), "10"],
      [() => replay("introspect-429-rate-limited"), "60"],
      [() => json(500, { error: "Internal error", code: "INTERNAL_ERROR" }), "10"],
      [() => Promise.reject(new TypeError("fetch failed")), "10"],
      [() => json(200, { token: "not the shape" }), "10"],
    ];
    for (const [answer, retryAfter] of cases) {
      const events: AuthEvent[] = [];
      const r = refused(await stage2(fakeNetwork(answer), { events }).authenticate(bearer(P.accessToken)), 503, "auth_unavailable");
      expect(r.headers["WWW-Authenticate"]).toBeUndefined();
      expect(r.headers["Retry-After"]).toBe(retryAfter);
      expect(r.body.error).toMatchObject({ code: "UNREACHABLE", retryable: true, retryAfter: Number(retryAfter) });
      expect(events.at(-1)).toMatchObject({ outcome: "refused", reason: "auth_unavailable", credential: "oauth" });
      expect(typeof events.at(-1)?.introspection).toBe("string");
    }
  });
});

// ---------------------------------------------------------------------------------------------
// A live OAuth token
// ---------------------------------------------------------------------------------------------

describe("a live OAuth token", () => {
  it("becomes an OAuth success: the internal token, the grant, its mode and granted scopes", async () => {
    const network = fakeNetwork(() => json(200, live({ scopes: ["account:read", "messages:send"] }, { mode: "autonomous", scopes: ["account:read", "messages:send"] })));
    const s = oauthAccepted(await stage2(network).authenticate(bearer(P.accessToken)));
    expect(s.source).toBe("authorization");
    expect(s.keyHash).toBe(sha(`oauth_grant:${P.grantId}`));
    expect(s.internalToken.reveal()).toBe(P.internalToken);
    expect(s.grant).toEqual({ id: P.grantId, organizationId: P.organizationId, tenantId: P.tenantId, clientId: P.clientId });
    expect(s.access).toEqual({ mode: "autonomous", scopes: ["account:read", "messages:send"] });
    expect(s.verified).toBe(true);
    expect(typeof s.expiresAt).toBe("number");
    for (const text of [JSON.stringify(s), inspect(s, { depth: 5 }), String(s.internalToken)]) {
      expect(text).not.toContain(P.internalToken);
      expect(text).not.toContain(P.accessToken);
      expect(text).not.toContain(P.secret);
    }
  });

  it("hands createServeApp a caller of the internal token, bound to the grant", async () => {
    const network = fakeNetwork(() => json(200, live()));
    const authenticate = toHttpAuthenticator(stage2(network));
    const request = { headers: { authorization: `Bearer ${P.accessToken}` }, originalUrl: MCP_PATH, url: MCP_PATH } as unknown as Request;
    expect(await authenticate(request)).toEqual({
      ok: true,
      caller: {
        keyHash: sha(`oauth_grant:${P.grantId}`),
        credential: { kind: "internalToken", token: P.internalToken },
        access: { mode: "assistant", scopes: ALL_SCOPES },
        credentialId: P.grantId,
        credentialRef: { kind: "oauth_grant", id: P.grantId },
      },
    });
  });

  it("keeps one key hash for one grant across token refreshes", async () => {
    const network = fakeNetwork(() => json(200, live()));
    const auth = stage2(network);
    const first = oauthAccepted(await auth.authenticate(bearer(accessToken("FirstToken"))));
    const second = oauthAccepted(await auth.authenticate(bearer(accessToken("RefreshedToken"))));
    expect(first.keyHash).toBe(second.keyHash);
    expect(network.introspections()).toHaveLength(2);
  });

  it("introspects once a minute per token and reports the cache in its events", async () => {
    const events: AuthEvent[] = [];
    const network = fakeNetwork(() => json(200, live()));
    const auth = stage2(network, { events });
    oauthAccepted(await auth.authenticate(bearer(P.accessToken)));
    oauthAccepted(await auth.authenticate(bearer(P.accessToken)));
    expect(network.introspections()).toHaveLength(1);
    expect(events.map((event) => [event.outcome, event.cache, event.credential])).toEqual([
      ["accepted", "miss", "oauth"],
      ["accepted", "hit", "oauth"],
    ]);
    expect(events[0]?.keyId).toBe(sha(`oauth_grant:${P.grantId}`).slice(0, 12));
    expect(auth.cachedKeyHashes()).toEqual([sha(P.accessToken)]);
    auth.clear();
    expect(auth.cachedKeyHashes()).toEqual([]);
    for (const event of events) expect(JSON.stringify(event)).not.toContain(P.accessToken);
  });

  it("takes a slot of the client address's probe budget on a miss, and a live token gives it back", async () => {
    const network = fakeNetwork((token) => (token === P.accessToken ? json(200, live()) : replay("introspect-401-token-inactive")));
    const auth = stage2(network, { probeLimitPerClient: 1 });
    const at = (ip: string, token: string) => auth.authenticate({ headers: { authorization: `Bearer ${token}` }, url: MCP_PATH, clientIp: ip });
    oauthAccepted(await at("203.0.113.30", P.accessToken));
    challenged(await at("203.0.113.30", accessToken("MadeUpOne")), "token_inactive");
    refused(await at("203.0.113.30", accessToken("MadeUpTwo")), 429, "too_many_attempts");
    // A cached token takes no slot, and another address has its own budget.
    oauthAccepted(await at("203.0.113.30", P.accessToken));
    challenged(await at("203.0.113.31", accessToken("MadeUpTwo")), "token_inactive");
    expect(network.introspections()).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------------------------
// The introspection budget of the process
// ---------------------------------------------------------------------------------------------

describe("the introspection budget of the process", () => {
  /**
   * A backend that knows only the given live tokens and, like the real one, answers 429 once this
   * caller has spent its allowance of the minute.
   */
  const limitedBackend = (liveTokens: ReadonlySet<string>) => {
    let answered = 0;
    return fakeNetwork((token) => {
      answered += 1;
      if (answered > BACKEND_INTROSPECTION_LIMIT) return replay("introspect-429-rate-limited");
      return liveTokens.has(token) ? json(200, live()) : replay("introspect-401-token-inactive");
    });
  };

  const from = (ip: string, token: string) => ({ headers: { authorization: `Bearer ${token}` }, url: MCP_PATH, clientIp: ip });
  const statusOf = (outcome: AuthOutcome): number => (outcome.ok ? 200 : outcome.status);

  it("stays at half of the backend's limit by default", () => {
    expect(OAUTH_MISS_LIMIT + OAUTH_RESERVE_LIMIT).toBeLessThanOrEqual(BACKEND_INTROSPECTION_LIMIT / 2);
    expect(OAUTH_RESERVE_PER_CLIENT).toBeLessThan(PROBE_LIMIT_PER_CLIENT);
  });

  it("stops made up tokens from many networks before the backend's limit, so other tenants' live tokens still pass", async () => {
    const victim = accessToken("VictimLiveToken");
    const refreshed = accessToken("VictimRefreshedToken");
    const network = limitedBackend(new Set([victim, refreshed]));
    const events: AuthEvent[] = [];
    const auth = stage2(network, { events });
    // 60 networks, each sending as many made up tokens as its own client budget allows: 1,800 tries.
    const networks = 60;
    const counts = new Map<number, number>();
    for (let net = 0; net < networks; net += 1) {
      for (let i = 0; i < PROBE_LIMIT_PER_CLIENT; i += 1) {
        const status = statusOf(await auth.authenticate(from(`198.51.${net}.7`, accessToken(`Flood${net}n${i}`))));
        counts.set(status, (counts.get(status) ?? 0) + 1);
      }
    }
    // The first networks fill the shared part; every network after them gets its share of the reserve.
    const filledShared = Math.floor(OAUTH_MISS_LIMIT / PROBE_LIMIT_PER_CLIENT);
    const introspected = OAUTH_MISS_LIMIT + (networks - filledShared) * OAUTH_RESERVE_PER_CLIENT;
    expect(introspected).toBeLessThanOrEqual(OAUTH_MISS_LIMIT + OAUTH_RESERVE_LIMIT);
    expect(network.introspections()).toHaveLength(introspected);
    expect(counts.get(401)).toBe(introspected);
    expect(counts.get(503)).toBe(networks * PROBE_LIMIT_PER_CLIENT - introspected);
    expect(counts.get(429)).toBeUndefined();
    const saturated = events.filter((event) => event.introspection === "saturated");
    expect(saturated).toHaveLength(counts.get(503) ?? 0);
    expect(saturated.every((event) => event.reason === "auth_unavailable" && event.cache === "none")).toBe(true);

    // The backend never reached its limit: a new live token of another tenant passes, then its refresh.
    oauthAccepted(await auth.authenticate(from("203.0.113.80", victim)));
    oauthAccepted(await auth.authenticate(from("203.0.113.80", refreshed)));
    expect(network.introspections()).toHaveLength(introspected + 2);
    expect(network.introspections().length).toBeLessThan(BACKEND_INTROSPECTION_LIMIT);
  }, 30_000);

  it("groups the IPv6 addresses of an OAuth miss by /48, so 41 /64s of one /56 share one client budget", async () => {
    const victim = accessToken("VictimSixToken");
    const network = limitedBackend(new Set([victim]));
    const auth = stage2(network);
    const statuses: number[] = [];
    for (let net = 0; net < 41; net += 1) {
      for (let i = 0; i < PROBE_LIMIT_PER_CLIENT; i += 1) {
        const ip = `2001:db8:1:${(0x100 + net).toString(16)}::${(i + 1).toString(16)}`;
        statuses.push(statusOf(await auth.authenticate(from(ip, accessToken(`Six${net}n${i}`)))));
      }
    }
    expect(network.introspections()).toHaveLength(PROBE_LIMIT_PER_CLIENT);
    expect(statuses.filter((status) => status === 401)).toHaveLength(PROBE_LIMIT_PER_CLIENT);
    expect(statuses.filter((status) => status === 429)).toHaveLength(40 * PROBE_LIMIT_PER_CLIENT);
    // Another /48 has its own budget.
    oauthAccepted(await auth.authenticate(from("2001:db8:2::1", victim)));

    // Agent keys keep the stage 1 grouping by /64.
    const keys = fakeNetwork(() => replay("introspect-401-token-inactive"), () => json(401, { error: "Invalid API key." }));
    const keyAuth = stage2(keys, { probeLimitPerClient: 1 });
    expect(statusOf(await keyAuth.authenticate({ headers: { "x-api-key": agentKey("SixKeyA") }, clientIp: "2001:db8:1:100::1" }))).toBe(401);
    expect(statusOf(await keyAuth.authenticate({ headers: { "x-api-key": agentKey("SixKeyB") }, clientIp: "2001:db8:1:101::1" }))).toBe(401);
    expect(keys.restCalls()).toHaveLength(2);
  }, 30_000);

  it("gives a live token's slot back, so live tokens never use up the shared part", async () => {
    const tokens = [accessToken("LiveOne"), accessToken("LiveTwo"), accessToken("LiveThree")] as const;
    const network = limitedBackend(new Set(tokens));
    const auth = stage2(network, { budget: { missLimit: 1, reserveLimit: 0 } });
    oauthAccepted(await auth.authenticate(from("203.0.113.50", tokens[0])));
    oauthAccepted(await auth.authenticate(from("203.0.113.51", tokens[1])));
    challenged(await auth.authenticate(from("203.0.113.52", accessToken("MadeUpShared"))), "token_inactive");
    // Now the shared part is used up and there is no reserve: a new token waits, a cached one passes.
    refused(await auth.authenticate(from("203.0.113.53", tokens[2])), 503, "auth_unavailable");
    oauthAccepted(await auth.authenticate(from("203.0.113.53", tokens[0])));
    expect(network.introspections()).toHaveLength(3);
  });

  it("lets a client take reserve slots only up to its own share once the shared part is used up", async () => {
    const liveToken = accessToken("ReserveLiveToken");
    const network = limitedBackend(new Set([liveToken]));
    const events: AuthEvent[] = [];
    const auth = stage2(network, { events, probeLimitPerClient: 4, budget: { missLimit: 2, reserveLimit: 2, reservePerClient: 1 } });
    const madeUp = (i: number): string => accessToken(`Reserve${i}`);
    challenged(await auth.authenticate(from("203.0.113.40", madeUp(1))), "token_inactive");
    challenged(await auth.authenticate(from("203.0.113.40", madeUp(2))), "token_inactive");
    // The shared part is used up: this client's one reserve slot.
    challenged(await auth.authenticate(from("203.0.113.40", madeUp(3))), "token_inactive");
    // Its share of the reserve is used up too: 503 without a call, and its own probe slot goes back
    // each time (with that slot kept, the second try would be the 429 of the client budget).
    for (const i of [4, 5, 6]) {
      const r = refused(await auth.authenticate(from("203.0.113.40", madeUp(i))), 503, "auth_unavailable");
      expect(r.headers["WWW-Authenticate"]).toBeUndefined();
      const wait = Number(r.headers["Retry-After"]);
      expect(wait).toBeGreaterThanOrEqual(1);
      expect(wait).toBeLessThanOrEqual(60);
      expect(r.body.error).toMatchObject({ code: "UNREACHABLE", retryable: true, retryAfter: wait });
    }
    expect(events.at(-1)).toMatchObject({
      outcome: "refused",
      reason: "auth_unavailable",
      credential: "oauth",
      cache: "none",
      introspection: "saturated",
    });
    expect(network.introspections()).toHaveLength(3);

    // A live token of another client takes a reserve slot and gives it back, also on its next miss.
    oauthAccepted(await auth.authenticate(from("203.0.113.41", liveToken)));
    auth.clear();
    oauthAccepted(await auth.authenticate(from("203.0.113.41", liveToken)));
    // The last reserve slot goes to a made up token of a third client; then the reserve is full for
    // every new token, while a cached one still passes.
    challenged(await auth.authenticate(from("203.0.113.42", madeUp(7))), "token_inactive");
    refused(await auth.authenticate(from("203.0.113.43", madeUp(8))), 503, "auth_unavailable");
    oauthAccepted(await auth.authenticate(from("203.0.113.43", liveToken)));
    expect(network.introspections()).toHaveLength(6);
  });

  it("refuses budget limits out of range or above half of the backend's limit", () => {
    const network = fakeNetwork(() => json(200, live()));
    expect(() => stage2(network, { budget: { missLimit: 0 } })).toThrow(TypeError);
    expect(() => stage2(network, { budget: { reservePerClient: 0 } })).toThrow(TypeError);
    expect(() => stage2(network, { budget: { reserveLimit: -1 } })).toThrow(TypeError);
    expect(() => stage2(network, { budget: { missLimit: 500, reserveLimit: 200 } })).toThrow(/half of the backend's limit/);
    expect(() => stage2(network, { budget: { missLimit: BACKEND_INTROSPECTION_LIMIT / 2, reserveLimit: 0 } })).not.toThrow();
  });
});

// ---------------------------------------------------------------------------------------------
// Agent keys keep stage 1 behavior
// ---------------------------------------------------------------------------------------------

describe("agent keys at stage 2", () => {
  it("are probed and handed over exactly as in stage 1", async () => {
    const answer = () => json(200, keyInfo("autonomous", ["account:read"]));
    const one = fakeNetwork(() => json(200, live()), answer);
    const two = fakeNetwork(() => json(200, live()), answer);
    const request = { headers: { "x-api-key": KEY_A }, originalUrl: MCP_PATH, url: MCP_PATH } as unknown as Request;
    const a = await toHttpAuthenticator(createAgentKeyAuthenticator({ apiUrl: API, packageVersion: "2.0.0-test", fetch: one.fetch }))(request);
    const b = await toHttpAuthenticator(stage2(two))(request);
    expect(b).toEqual(a);
    expect(b).toEqual({
      ok: true,
      caller: { keyHash: sha(KEY_A), credential: { kind: "agentKey", key: KEY_A }, access: { mode: "autonomous", scopes: ["account:read"] } },
    });
    expect(two.calls.map((call) => [call.path, call.headers["x-api-key"]])).toEqual([["/api/v1/key", KEY_A]]);
    expect(two.introspections()).toHaveLength(0);
  });

  it("take Authorization: Bearer zc_agent_ the agent key way", async () => {
    const network = fakeNetwork(() => json(200, live()), () => json(200, keyInfo("assistant", ALL_SCOPES)));
    const s = await stage2(network).authenticate({ headers: { authorization: `Bearer ${KEY_A}` } });
    expect(s.ok && s.kind).toBe("agent_key");
    expect(network.introspections()).toHaveLength(0);
  });

  it("get the stage 1 refusal bodies, only the challenge names the metadata", async () => {
    const answer = () => json(401, { error: "Invalid API key." });
    const requests = [
      { headers: { "x-api-key": KEY_A } },
      { headers: { "x-api-key": `${AGENT}short` } },
      { headers: { "x-api-key": KEY_A }, url: `${MCP_PATH}?api_key=${KEY_A}` },
      { headers: { "x-api-key": KEY_A, authorization: `Bearer ${agentKey("Other")}` } },
    ];
    for (const request of requests) {
      const one = await createAgentKeyAuthenticator({ apiUrl: API, packageVersion: "2.0.0-test", fetch: fakeNetwork(() => json(200, live()), answer).fetch }).authenticate(request);
      const two = await stage2(fakeNetwork(() => json(200, live()), answer)).authenticate(request);
      const r1 = one as AuthRefusal;
      const r2 = two as AuthRefusal;
      expect(r1.headers["WWW-Authenticate"]).toBe(STAGE1_CHALLENGE);
      expect(r2.headers["WWW-Authenticate"]).toBe(PLAN_CHALLENGE);
      expect(r2.status).toBe(r1.status);
      expect(r2.body).toEqual(r1.body);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Through the serve app
// ---------------------------------------------------------------------------------------------

describe("stage 2 through the serve app", () => {
  let listening: ListeningServeApp | undefined;
  afterEach(async () => {
    await listening?.close();
    listening = undefined;
  });

  const stage2Config = (): ServeConfig =>
    loadServeConfig({
      NODE_ENV: "test",
      MCP_PUBLIC_URL: "http://127.0.0.1:8080",
      ZAPCLAW_API_URL: "http://127.0.0.1:9",
      ZAPCLAW_INTERNAL_API_URL: "http://127.0.0.1:7",
      MCP_INTROSPECT_SECRET: P.secret,
    });

  const startApp = async (network: ReturnType<typeof fakeNetwork>, config: ServeConfig = stage2Config()) => {
    const app = createServeApp({
      config,
      authenticate: toHttpAuthenticator(authenticatorFromServeConfig(config, { packageVersion: "2.0.0-test", fetch: network.fetch })),
      createFactory: (options) => createServerFactory({ ...options, tools: TOOLS }),
      version: "2.0.0-test",
      log: () => undefined,
      fetch: network.fetch,
    });
    listening = await listenServeApp(app, 0, "127.0.0.1");
    return `http://127.0.0.1:${listening.port}`;
  };

  const HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };

  const rpc = async (response: Response): Promise<{ result?: Record<string, unknown> }> => {
    const text = (await response.text()).trim();
    const body = text.startsWith("{") ? text : (text.split("\n").find((line) => line.startsWith("data: ")) ?? "").slice(6);
    return JSON.parse(body) as { result?: Record<string, unknown> };
  };

  const listTools = async (base: string, headers: Record<string, string>): Promise<Array<{ name: string; _meta?: Record<string, unknown> }>> => {
    const response = await fetch(`${base}${MCP_PATH}`, {
      method: "POST",
      headers: { ...HEADERS, ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(response.status).toBe(200);
    return ((await rpc(response)).result?.["tools"] ?? []) as Array<{ name: string; _meta?: Record<string, unknown> }>;
  };

  const SCOPE_OF = new Map(TOOLS.map((tool) => [tool.name, tool.scope]));

  it("refuses POST /mcp without a credential with 401 naming the served metadata, and serves that metadata", async () => {
    const network = fakeNetwork(() => json(200, live({ resource: "http://127.0.0.1:8080/mcp" })));
    const base = await startApp(network);
    const missing = await fetch(`${base}${MCP_PATH}`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(missing.status).toBe(401);
    const challenge = missing.headers.get("www-authenticate") ?? "";
    expect(challenge).toBe(
      'Bearer resource_metadata="http://127.0.0.1:8080/.well-known/oauth-protected-resource/mcp", scope="account:read conversations:read messages:send"',
    );
    const metadataPath = new URL(/resource_metadata="([^"]+)"/.exec(challenge)?.[1] ?? "").pathname;
    const metadata = await fetch(`${base}${metadataPath}`);
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toEqual({
      resource: "http://127.0.0.1:8080/mcp",
      authorization_servers: ["http://127.0.0.1:9"],
      scopes_supported: ALL_SCOPES,
      bearer_methods_supported: ["header"],
    });
    expect(network.calls).toHaveLength(0);
  });

  it("lists only the tools of the granted scopes, with the grant's mode", async () => {
    for (const scopes of [["account:read"], ["account:read", "conversations:read"], ALL_SCOPES, ["messages:send"]]) {
      const network = fakeNetwork(() => json(200, live({ resource: "http://127.0.0.1:8080/mcp", scopes }, { scopes, mode: "autonomous" })));
      const base = await startApp(network);
      const tools = await listTools(base, { authorization: `Bearer ${P.accessToken}` });
      expect(tools.map((tool) => tool.name)).toEqual(TOOL_ORDER.filter((name) => scopes.includes(SCOPE_OF.get(name) ?? "")));
      await listening?.close();
      listening = undefined;
    }
  });

  it("keeps the agent key tool list of stage 1 next to OAuth callers", async () => {
    const network = fakeNetwork(
      () => json(200, live({ resource: "http://127.0.0.1:8080/mcp" })),
      (call) => (call.path === "/api/v1/key" ? json(200, keyInfo("assistant", ["conversations:read"])) : json(404, { error: "Not found." })),
    );
    const base = await startApp(network);
    const keyTools = await listTools(base, { "x-api-key": KEY_A });
    expect(keyTools.map((tool) => tool.name)).toEqual(TOOL_ORDER.filter((name) => SCOPE_OF.get(name) === "conversations:read"));
    const oauthTools = await listTools(base, { authorization: `Bearer ${P.accessToken}` });
    expect(oauthTools.map((tool) => tool.name)).toEqual([...TOOL_ORDER]);
  });

  it("answers a wrong audience with 401 and the challenge, and an account refusal with 403", async () => {
    const wrong = fakeNetwork(() => json(200, live({ resource: "https://mcp.zapclaw.app/mcp" })));
    let base = await startApp(wrong);
    const audience = await fetch(`${base}${MCP_PATH}`, {
      method: "POST",
      headers: { ...HEADERS, authorization: `Bearer ${P.accessToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(audience.status).toBe(401);
    expect(audience.headers.get("www-authenticate")).toContain("resource_metadata=");
    expect(((await audience.json()) as { error: { reason: string } }).error.reason).toBe("token_audience");
    await listening?.close();
    listening = undefined;

    base = await startApp(fakeNetwork(() => replay("introspect-403-agents-not-enabled")));
    const locked = await fetch(`${base}${MCP_PATH}`, {
      method: "POST",
      headers: { ...HEADERS, authorization: `Bearer ${P.accessToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(locked.status).toBe(403);
    expect(locked.headers.get("www-authenticate")).toBeNull();
    expect(((await locked.json()) as { error: { code: string } }).error.code).toBe("AGENTS_NOT_ENABLED");
  });

  it("builds a stage 2 authenticator from a serve config with the OAuth pair", () => {
    const auth = authenticatorFromServeConfig(stage2Config(), { packageVersion: "2.0.0-test", fetch: fakeNetwork(() => json(200, live())).fetch });
    expect(auth.stage).toBe(2);
    expect(auth.challenge).toContain('resource_metadata="http://127.0.0.1:8080/.well-known/oauth-protected-resource/mcp"');
  });
});

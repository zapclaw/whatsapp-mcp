import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiClient, MAX_RESPONSE_BYTES, type ApiClientOptions } from "../../src/api/client.js";
import { fetchKeyInfo } from "../../src/api/keyInfo.js";

// Fake values only: nothing here is a real key.
const KEY_A = "zc_agent_" + "a".repeat(40);
const KEY_B = "zc_agent_" + "b".repeat(40);
const INTERNAL = "zc_int_" + "c".repeat(40);
const RUN = "0123456789abcdef0123456789abcdef";
const BASE = "https://api.example.test";

interface Seen {
  url: string;
  method: string;
  headers: Headers;
  body: string | undefined;
  redirect: RequestRedirect | undefined;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

/** A fetch that records every call and answers from a queue (the last answer repeats). */
const scripted = (answers: Array<Response | (() => Response | Promise<Response>)>) => {
  const seen: Seen[] = [];
  let index = 0;
  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({
      url: String(url),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : undefined,
      redirect: init?.redirect,
    });
    const answer = answers[Math.min(index, answers.length - 1)];
    index += 1;
    const value = typeof answer === "function" ? await answer() : answer;
    // A Response body can be read once; hand out a copy for repeated answers.
    return value!.clone();
  }) as typeof fetch;
  return { fn, seen };
};

const build = (overrides: Partial<ApiClientOptions> & { fetch: typeof fetch }) =>
  createApiClient({
    baseUrl: BASE,
    credential: { kind: "agentKey", key: KEY_A },
    transport: { kind: "stdio", runId: RUN },
    packageVersion: "1.2.3",
    context: { clientName: "claude-code", clientVersion: "2.0.1", protocolVersion: "2025-11-25" },
    sleep: async () => undefined,
    ...overrides,
  });

afterEach(() => {
  vi.useRealTimers();
});

describe("headers", () => {
  it("sets the analytics headers and the key on a stdio GET", async () => {
    const { fn, seen } = scripted([json(200, { ok: true })]);
    const result = await build({ fetch: fn }).request({
      method: "GET",
      path: "/api/v1/send/numbers",
      tool: "whatsapp_list_numbers",
    });
    expect(result.ok).toBe(true);
    const call = seen[0]!;
    expect(call.url).toBe(`${BASE}/api/v1/send/numbers`);
    expect(call.headers.get("x-api-key")).toBe(KEY_A);
    expect(call.headers.get("authorization")).toBeNull();
    expect(call.headers.get("user-agent")).toBe("zapclaw-whatsapp-mcp/1.2.3");
    expect(call.headers.get("x-zapclaw-client")).toBe("claude-code/2.0.1");
    expect(call.headers.get("x-zapclaw-tool")).toBe("whatsapp_list_numbers");
    expect(call.headers.get("x-zapclaw-mcp-protocol")).toBe("2025-11-25");
    expect(call.headers.get("x-zapclaw-transport")).toBe("stdio");
    expect(call.headers.get("x-zapclaw-run")).toBe(RUN);
    expect(call.headers.get("idempotency-key")).toBeNull();
    expect(call.redirect).toBe("error");
  });

  it("reads the context on each call, so a client known after initialize is used", async () => {
    const { fn, seen } = scripted([json(200, {})]);
    let context: { clientName?: string; protocolVersion?: string } = {};
    const client = build({ fetch: fn, context: () => context });
    await client.request({ method: "GET", path: "/api/v1/key" });
    context = { clientName: "inspector", protocolVersion: "2025-06-18" };
    await client.request({ method: "GET", path: "/api/v1/key" });
    expect(seen[0]!.headers.get("x-zapclaw-client")).toBeNull();
    expect(seen[0]!.headers.get("x-zapclaw-mcp-protocol")).toBeNull();
    expect(seen[1]!.headers.get("x-zapclaw-client")).toBe("inspector");
    expect(seen[1]!.headers.get("x-zapclaw-mcp-protocol")).toBe("2025-06-18");
  });

  it("cleans and cuts what the MCP client says about itself", async () => {
    const { fn, seen } = scripted([json(200, {})]);
    await build({
      fetch: fn,
      context: { clientName: "evil\r\nX-Injected: 1é中", clientVersion: "v".repeat(500) },
    }).request({ method: "GET", path: "/api/v1/key", tool: "a\nb" });
    const call = seen[0]!;
    const value = call.headers.get("x-zapclaw-client")!;
    expect(value).not.toMatch(/[\r\n]/);
    expect(value.startsWith("evilX-Injected: 1/")).toBe(true);
    expect(value.length).toBeLessThanOrEqual(64 + 1 + 64);
    expect(call.headers.get("x-injected")).toBeNull();
    expect(call.headers.get("x-zapclaw-tool")).toBe("ab");
  });

  it("sends Idempotency-Key on a POST that has one, and only there", async () => {
    const { fn, seen } = scripted([json(201, { ok: true }), json(200, {}), json(201, {})]);
    const client = build({ fetch: fn });
    const key = "f".repeat(64);
    await client.request({ method: "POST", path: "/api/v1/send/messages", body: { to: "1" }, idempotencyKey: key });
    await client.request({ method: "GET", path: "/api/v1/send/status/abc", idempotencyKey: key });
    await client.request({ method: "POST", path: "/api/v1/send/read", body: {} });
    expect(seen[0]!.headers.get("idempotency-key")).toBe(key);
    expect(seen[0]!.headers.get("content-type")).toBe("application/json");
    expect(seen[0]!.body).toBe('{"to":"1"}');
    expect(seen[1]!.headers.get("idempotency-key")).toBeNull();
    expect(seen[2]!.headers.get("idempotency-key")).toBeNull();
  });

  it("refuses an idempotency key that is not a header token", async () => {
    const { fn, seen } = scripted([json(201, {})]);
    await expect(
      build({ fetch: fn }).request({
        method: "POST",
        path: "/api/v1/send/messages",
        body: {},
        idempotencyKey: "a b\r\nX: 1",
      }),
    ).rejects.toThrow(TypeError);
    expect(seen).toHaveLength(0);
  });

  it("sends an internal token as a Bearer header and no X-API-Key", async () => {
    const { fn, seen } = scripted([json(200, {})]);
    await build({ fetch: fn, credential: { kind: "internalToken", token: INTERNAL } }).request({
      method: "GET",
      path: "/api/v1/key",
    });
    expect(seen[0]!.headers.get("authorization")).toBe(`Bearer ${INTERNAL}`);
    expect(seen[0]!.headers.get("x-api-key")).toBeNull();
  });

  it("sends Transport http and no Run over http, so stage 2 needs no client change", async () => {
    const { fn, seen } = scripted([json(200, {})]);
    const client = build({
      fetch: fn,
      transport: { kind: "http" },
      credential: { kind: "internalToken", token: INTERNAL },
    });
    await client.request({ method: "GET", path: "/api/v1/key", tool: "zapclaw_whoami" });
    expect(seen[0]!.headers.get("x-zapclaw-transport")).toBe("http");
    expect(seen[0]!.headers.get("x-zapclaw-run")).toBeNull();
    expect(client.transport).toBe("http");
  });

  it("omits the tool header for the startup probe", async () => {
    const { fn, seen } = scripted([json(200, {})]);
    await build({ fetch: fn }).request({ method: "GET", path: "/api/v1/key" });
    expect(seen[0]!.headers.get("x-zapclaw-tool")).toBeNull();
  });
});

describe("construction and paths", () => {
  const fn = scripted([json(200, {})]).fn;

  it("refuses a plain http URL except for localhost and 127.0.0.1", () => {
    expect(() => build({ fetch: fn, baseUrl: "http://api.example.test" })).toThrow(TypeError);
    expect(() => build({ fetch: fn, baseUrl: "ftp://localhost" })).toThrow(TypeError);
    expect(() => build({ fetch: fn, baseUrl: "not a url" })).toThrow(TypeError);
    expect(() => build({ fetch: fn, baseUrl: "https://user:pw@api.example.test" })).toThrow(TypeError);
    expect(() => build({ fetch: fn, baseUrl: "http://localhost:3100" })).not.toThrow();
    expect(() => build({ fetch: fn, baseUrl: "http://127.0.0.1:3100" })).not.toThrow();
  });

  it("refuses a credential that could break the header syntax", () => {
    expect(() => build({ fetch: fn, credential: { kind: "agentKey", key: "zc_agent_x\r\nX: 1" } })).toThrow(TypeError);
    expect(() => build({ fetch: fn, credential: { kind: "agentKey", key: "" } })).toThrow(TypeError);
    expect(() => build({ fetch: fn, credential: { kind: "internalToken", token: "a b" } })).toThrow(TypeError);
  });

  it("refuses a run id that is not 32 lowercase hex characters", () => {
    expect(() => build({ fetch: fn, transport: { kind: "stdio", runId: "ABC" } })).toThrow(TypeError);
    expect(() => build({ fetch: fn, transport: { kind: "stdio", runId: RUN.toUpperCase() } })).toThrow(TypeError);
  });

  it("keeps every request on the API origin", async () => {
    const { fn: f, seen } = scripted([json(200, {})]);
    const client = build({ fetch: f });
    for (const path of ["//evil.test/x", "https://evil.test/x", "api/v1/key", "/a?b=1", "/a#b", "/a\\b", "/a b"]) {
      await expect(client.request({ method: "GET", path })).rejects.toThrow(TypeError);
    }
    expect(seen).toHaveLength(0);
  });

  it("refuses a dot segment, plain or percent encoded, so an id cannot move the call", async () => {
    const { fn: f, seen } = scripted([json(200, {})]);
    const client = build({ fetch: f });
    const paths = [
      "/a/../b",
      "/a/./b",
      "/a/%2e%2e/b",
      "/a/%2E%2E/b",
      "/a/.%2e/b",
      "/a/%2e/b",
      "/api/v1/send/conversations/../messages",
      "/api/v1/send/status/%2e%2e/%2e%2e/key",
      "/a/..",
    ];
    for (const path of paths) {
      await expect(client.request({ method: "GET", path })).rejects.toThrow(TypeError);
    }
    expect(seen).toHaveLength(0);
  });

  it("keeps an id that only contains dots or percent signs inside its segment", async () => {
    const { fn: f, seen } = scripted([json(200, {}), json(200, {})]);
    const client = build({ fetch: f });
    await client.request({ method: "GET", path: "/api/v1/send/status/" + encodeURIComponent("a..b") });
    await client.request({ method: "GET", path: "/api/v1/send/status/" + encodeURIComponent("50%") });
    expect(new URL(seen[0]!.url).pathname).toBe("/api/v1/send/status/a..b");
    expect(new URL(seen[1]!.url).pathname).toBe("/api/v1/send/status/50%25");
  });

  it("builds the query string and skips undefined values", async () => {
    const { fn: f, seen } = scripted([json(200, {})]);
    await build({ fetch: f }).request({
      method: "GET",
      path: "/api/v1/send/conversations",
      query: { limit: 20, cursor: undefined, unreadOnly: true, q: "a b&c" },
    });
    const url = new URL(seen[0]!.url);
    expect(url.pathname).toBe("/api/v1/send/conversations");
    expect(url.searchParams.get("limit")).toBe("20");
    expect(url.searchParams.has("cursor")).toBe(false);
    expect(url.searchParams.get("unreadOnly")).toBe("true");
    expect(url.searchParams.get("q")).toBe("a b&c");
  });
});

describe("timeout bounds", () => {
  const fn = scripted([json(200, {})]).fn;
  const bad = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, 3e9, "5000" as unknown as number];

  it("refuses an unusable timeout at construction", () => {
    for (const timeoutMs of bad) expect(() => build({ fetch: fn, timeoutMs })).toThrow(TypeError);
    expect(() => build({ fetch: fn, timeoutMs: 1 })).not.toThrow();
    expect(() => build({ fetch: fn, timeoutMs: 2_147_483_647 })).not.toThrow();
  });

  it("refuses an unusable timeout on a request, before anything is sent", async () => {
    const { fn: f, seen } = scripted([json(200, {})]);
    const client = build({ fetch: f });
    for (const timeoutMs of bad) {
      await expect(client.request({ method: "GET", path: "/api/v1/key", timeoutMs })).rejects.toThrow(TypeError);
    }
    expect(seen).toHaveLength(0);
  });
});

describe("timeout and retry", () => {
  it("aborts a call after 15 seconds", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | null | undefined;
    const hanging = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        signal = init?.signal;
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      })) as unknown as typeof fetch;
    const pending = build({ fetch: hanging }).request({ method: "GET", path: "/api/v1/key" });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    const result = await pending;
    expect(result).toMatchObject({ ok: false, kind: "timeout", retryAfterSeconds: null });
  });

  it("takes a per-call timeout", async () => {
    vi.useFakeTimers();
    const hanging = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      })) as unknown as typeof fetch;
    const pending = build({ fetch: hanging }).request({ method: "GET", path: "/api/v1/key", timeoutMs: 5000 });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toMatchObject({ ok: false, kind: "timeout" });
  });

  it("times the body read too", async () => {
    vi.useFakeTimers();
    const stalledBody = ((_url: string, init?: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
        },
      });
      return Promise.resolve(new Response(stream, { status: 200 }));
    }) as unknown as typeof fetch;
    const pending = build({ fetch: stalledBody }).request({ method: "GET", path: "/api/v1/key" });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await pending).toMatchObject({ ok: false, kind: "timeout" });
  });

  it("reports a caller cancellation as aborted", async () => {
    const controller = new AbortController();
    const hanging = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      })) as unknown as typeof fetch;
    const pending = build({ fetch: hanging }).request({ method: "GET", path: "/api/v1/key", signal: controller.signal });
    controller.abort();
    expect(await pending).toMatchObject({ ok: false, kind: "aborted" });
    const already = await build({ fetch: hanging }).request({ method: "GET", path: "/api/v1/key", signal: controller.signal });
    expect(already).toMatchObject({ ok: false, kind: "aborted" });
  });

  it("retries an idempotent GET once on 503", async () => {
    const { fn, seen } = scripted([json(503, { error: "busy" }), json(200, { n: 1 })]);
    const slept: number[] = [];
    const result = await build({ fetch: fn, sleep: async (ms) => void slept.push(ms) }).request({
      method: "GET",
      path: "/api/v1/key",
    });
    expect(seen).toHaveLength(2);
    expect(result).toMatchObject({ ok: true, status: 200, body: { n: 1 } });
    expect(slept).toEqual([250]);
  });

  it("gives up after the one retry and honours a short Retry-After", async () => {
    const { fn, seen } = scripted([json(503, { code: "X" }, { "retry-after": "1" })]);
    const slept: number[] = [];
    const result = await build({ fetch: fn, sleep: async (ms) => void slept.push(ms) }).request({
      method: "GET",
      path: "/api/v1/key",
    });
    expect(seen).toHaveLength(2);
    expect(result).toMatchObject({ ok: false, kind: "http", status: 503, code: "X", retryAfterSeconds: 1 });
    expect(slept).toEqual([1000]);
  });

  it("caps the pause before the retry", async () => {
    const { fn } = scripted([json(503, {}, { "retry-after": "3600" }), json(200, {})]);
    const slept: number[] = [];
    await build({ fetch: fn, sleep: async (ms) => void slept.push(ms) }).request({ method: "GET", path: "/api/v1/key" });
    expect(slept).toEqual([2000]);
  });

  it("never retries a POST", async () => {
    const { fn, seen } = scripted([json(503, { error: "busy" }), json(201, {})]);
    const result = await build({ fetch: fn }).request({
      method: "POST",
      path: "/api/v1/send/messages",
      body: {},
      idempotencyKey: "k".repeat(64),
    });
    expect(seen).toHaveLength(1);
    expect(result).toMatchObject({ ok: false, status: 503 });
  });

  it("does not retry a GET on other statuses or on a network failure", async () => {
    const a = scripted([json(500, {}), json(200, {})]);
    expect(await build({ fetch: a.fn }).request({ method: "GET", path: "/api/v1/key" })).toMatchObject({ status: 500 });
    expect(a.seen).toHaveLength(1);
    let calls = 0;
    const down = (async () => {
      calls += 1;
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    expect(await build({ fetch: down }).request({ method: "GET", path: "/api/v1/key" })).toMatchObject({
      ok: false,
      kind: "network",
    });
    expect(calls).toBe(1);
  });
});

describe("results", () => {
  it("flags a replayed answer", async () => {
    const { fn } = scripted([json(201, { id: 1 }, { "idempotency-replayed": "true" }), json(201, { id: 2 })]);
    const client = build({ fetch: fn });
    const request = { method: "POST", path: "/api/v1/send/messages", body: {} } as const;
    expect(await client.request(request)).toMatchObject({ ok: true, replayed: true });
    expect(await client.request(request)).toMatchObject({ ok: true, replayed: false });
  });

  it("returns an error body and its code", async () => {
    const { fn } = scripted([json(422, { error: "closed", code: "WINDOW_CLOSED" }, { "retry-after": "30" })]);
    const result = await build({ fetch: fn }).request({ method: "POST", path: "/api/v1/send/messages", body: {} });
    expect(result).toMatchObject({
      ok: false,
      kind: "http",
      status: 422,
      code: "WINDOW_CLOSED",
      body: { error: "closed", code: "WINDOW_CLOSED" },
      retryAfterSeconds: 30,
    });
  });

  it("copes with an error answer that is not JSON", async () => {
    const { fn } = scripted([new Response("<html>bad gateway</html>", { status: 502 })]);
    const result = await build({ fetch: fn }).request({ method: "POST", path: "/x", body: {} });
    expect(result).toMatchObject({ ok: false, kind: "http", status: 502, code: null });
    expect(result.ok === false && result.body).toBeUndefined();
  });

  it("fails a 2xx answer whose body is not JSON, and accepts an empty one", async () => {
    const bad = scripted([new Response("not json", { status: 200 })]);
    expect(await build({ fetch: bad.fn }).request({ method: "GET", path: "/api/v1/key" })).toMatchObject({
      ok: false,
      kind: "invalid_body",
      status: 200,
    });
    const empty = scripted([new Response(null, { status: 204 })]);
    expect(await build({ fetch: empty.fn }).request({ method: "GET", path: "/api/v1/key" })).toMatchObject({
      ok: true,
      status: 204,
      body: undefined,
    });
  });

  it("refuses an answer larger than the limit", async () => {
    const huge = (async () => new Response("x".repeat(MAX_RESPONSE_BYTES + 1), { status: 200 })) as unknown as typeof fetch;
    expect(await build({ fetch: huge }).request({ method: "GET", path: "/api/v1/key" })).toMatchObject({
      ok: false,
      kind: "too_large",
    });
    const declared = (async () =>
      new Response("{}", { status: 200, headers: { "content-length": String(MAX_RESPONSE_BYTES + 1) } })) as unknown as typeof fetch;
    expect(await build({ fetch: declared }).request({ method: "GET", path: "/api/v1/key" })).toMatchObject({
      ok: false,
      kind: "too_large",
    });
  });

  it("keeps the credential out of every failure", async () => {
    const leaky = (async () => {
      throw new Error(`connect failed for ${BASE} with ${KEY_A}`);
    }) as unknown as typeof fetch;
    const result = await build({ fetch: leaky }).request({ method: "GET", path: "/api/v1/key" });
    expect(JSON.stringify(result)).not.toContain(KEY_A);
    expect(JSON.stringify(result)).not.toContain(BASE);
  });

  it("gives the credential back through no field of the client", () => {
    const client = build({ fetch: scripted([json(200, {})]).fn });
    expect(Object.isFrozen(client)).toBe(true);
    expect(JSON.stringify(client)).not.toContain(KEY_A);
    expect(Object.values(client).map(String).join(" ")).not.toContain(KEY_A);
  });

  it("names the kind of credential on the client and on every failure, never the credential", async () => {
    const agent = build({ fetch: scripted([json(403, { error: "no", code: "KEY_SCOPE" })]).fn });
    expect(agent.credential).toBe("agentKey");
    const refused = await agent.request({ method: "GET", path: "/api/v1/key" });
    expect(refused).toMatchObject({ ok: false, kind: "http", credential: "agentKey" });

    const failing = (async () => {
      throw new Error(`connect failed with ${INTERNAL}`);
    }) as unknown as typeof fetch;
    const oauth = build({ fetch: failing, credential: { kind: "internalToken", token: INTERNAL } });
    expect(oauth.credential).toBe("internalToken");
    const offline = await oauth.request({ method: "GET", path: "/api/v1/key" });
    expect(offline).toMatchObject({ ok: false, kind: "network", credential: "internalToken" });
    expect(JSON.stringify(offline)).not.toContain(INTERNAL);
    expect(JSON.stringify(oauth)).not.toContain(INTERNAL);

    const ok = await build({ fetch: scripted([json(200, {})]).fn }).request({ method: "GET", path: "/api/v1/key" });
    expect(ok).not.toHaveProperty("credential");
  });
});

describe("two clients", () => {
  it("never share state across interleaved calls", async () => {
    // Each answer echoes the headers it saw, after a pause that reorders the calls.
    const echo = (async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const key = headers.get("x-api-key") ?? "";
      await new Promise((resolve) => setTimeout(resolve, key === KEY_A ? 20 : 1));
      return json(200, {
        key,
        run: headers.get("x-zapclaw-run"),
        transport: headers.get("x-zapclaw-transport"),
        client: headers.get("x-zapclaw-client"),
      });
    }) as unknown as typeof fetch;
    const a = createApiClient({
      baseUrl: BASE,
      credential: { kind: "agentKey", key: KEY_A },
      transport: { kind: "stdio", runId: RUN },
      packageVersion: "1",
      context: { clientName: "client-a", clientVersion: "1" },
      fetch: echo,
    });
    const b = createApiClient({
      baseUrl: BASE,
      credential: { kind: "agentKey", key: KEY_B },
      transport: { kind: "http" },
      packageVersion: "1",
      context: { clientName: "client-b", clientVersion: "2" },
      fetch: echo,
    });
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => (i % 2 === 0 ? a : b).request({ method: "GET", path: "/api/v1/key" })),
    );
    results.forEach((result, i) => {
      expect(result.ok).toBe(true);
      const body = (result as { body: Record<string, string | null> }).body;
      if (i % 2 === 0) {
        expect(body).toEqual({ key: KEY_A, run: RUN, transport: "stdio", client: "client-a/1" });
      } else {
        expect(body).toEqual({ key: KEY_B, run: null, transport: "http", client: "client-b/2" });
      }
    });
  });
});

describe("fetchKeyInfo", () => {
  const keyInfo = {
    client: { name: "Acme Store" },
    organization: { name: "Northwind Agency", type: "agency" },
    connection: {
      type: "api_key",
      name: "Claude Desktop",
      mode: "assistant",
      scopes: ["account:read", "conversations:read", "messages:send"],
      expiresAt: "2027-01-31T12:00:00Z",
      dryRunOnly: false,
    },
    numbers: [{ from: "15550100001", displayName: "Acme Store", label: "Support" }],
    policy: {
      coldOutreach: "approval",
      marketingOutsideWindow: "approval",
      exposureGuard: "approval",
      yieldToHumanHours: null,
      trustedRecipientCount: 1,
    },
    limits: {
      sendsPerHour: 60,
      sendsPerDay: 300,
      recipientsPerHour: 20,
      businessInitiatedPerDay: 20,
      newContactsPerDay: 10,
      sendsPerContactPerHour: 10,
      contactsReadPerHour: 30,
      contactsReadPerDay: 150,
    },
    remaining: null,
    paused: false,
    futureField: { added: "later" },
  };

  it("fetches GET /api/v1/key with the caller's timeout and returns typed info", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | null | undefined;
    const seen: Seen[] = [];
    const fn = ((url: string, init?: RequestInit) => {
      signal = init?.signal;
      seen.push({
        url: String(url),
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        body: undefined,
        redirect: init?.redirect,
      });
      return Promise.resolve(json(200, keyInfo));
    }) as unknown as typeof fetch;
    const result = await fetchKeyInfo(build({ fetch: fn }), { timeoutMs: 5000 });
    expect(seen[0]).toMatchObject({ url: `${BASE}/api/v1/key`, method: "GET" });
    expect(seen[0]!.headers.get("x-zapclaw-tool")).toBeNull();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.info.connection.mode).toBe("assistant");
      expect(result.info.numbers[0]?.from).toBe("15550100001");
      expect(result.info.remaining).toBeNull();
      expect("futureField" in result.info).toBe(false);
    }
    // The timeout was the caller's: a 5 s hang aborts, 15 s is not waited for.
    expect(signal?.aborted).toBe(false);
  });

  it("aborts at the caller's timeout, not the client's", async () => {
    vi.useFakeTimers();
    const hanging = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      })) as unknown as typeof fetch;
    const pending = fetchKeyInfo(build({ fetch: hanging }), { timeoutMs: 5000 });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toEqual({
      ok: false,
      failure: { kind: "unreachable", transient: true, code: null, retryAfterSeconds: null },
    });
  });

  const failureOf = async (response: Response | (() => never)) => {
    const fn = (typeof response === "function" ? response : async () => response.clone()) as unknown as typeof fetch;
    const result = await fetchKeyInfo(build({ fetch: fn }), { timeoutMs: 5000 });
    expect(result.ok).toBe(false);
    return result.ok ? null : result.failure;
  };

  it("types each failure", async () => {
    expect(await failureOf(json(401, { error: "expired", code: "KEY_EXPIRED" }))).toMatchObject({
      kind: "credential_invalid",
      status: 401,
      code: "KEY_EXPIRED",
      transient: false,
    });
    expect(await failureOf(json(401, { error: "bad key" }))).toMatchObject({ kind: "credential_invalid", code: null });
    expect(await failureOf(json(403, { error: "no", code: "AGENT_CREDENTIAL_REQUIRED" }))).toMatchObject({
      kind: "not_agent_key",
      transient: false,
    });
    expect(await failureOf(json(403, { error: "no", code: "KEY_SCOPE", scope: "account:read" }))).toMatchObject({
      kind: "scope_missing",
    });
    expect(await failureOf(json(403, { error: "restricted", code: "ACCOUNT_RESTRICTED" }))).toMatchObject({
      kind: "restricted",
    });
    expect(await failureOf(json(429, {}, { "retry-after": "12" }))).toMatchObject({
      kind: "rate_limited",
      transient: true,
      retryAfterSeconds: 12,
    });
    expect(await failureOf(json(500, {}))).toMatchObject({ kind: "unreachable", transient: true, status: 500 });
    expect(await failureOf(json(404, {}))).toMatchObject({ kind: "unexpected", transient: false });
    expect(
      await failureOf(() => {
        throw new TypeError("fetch failed");
      }),
    ).toMatchObject({ kind: "unreachable", transient: true });
  });

  it("rejects a body that does not match the contract", async () => {
    const wrongMode = { ...keyInfo, connection: { ...keyInfo.connection, mode: "root" } };
    expect(await failureOf(json(200, wrongMode))).toMatchObject({ kind: "invalid_response", status: 200 });
    expect(await failureOf(json(200, { hello: "world" }))).toMatchObject({ kind: "invalid_response" });
    expect(await failureOf(json(200, []))).toMatchObject({ kind: "invalid_response" });
  });

  it("refuses a timeout that is not a positive number", async () => {
    const client = build({ fetch: scripted([json(200, keyInfo)]).fn });
    await expect(fetchKeyInfo(client, { timeoutMs: 0 })).rejects.toThrow(TypeError);
    await expect(fetchKeyInfo(client, { timeoutMs: Number.NaN })).rejects.toThrow(TypeError);
    await expect(fetchKeyInfo(client, { timeoutMs: 3e9 })).rejects.toThrow(TypeError);
    await expect(fetchKeyInfo(client, { timeoutMs: 1.5 })).rejects.toThrow(TypeError);
  });
});

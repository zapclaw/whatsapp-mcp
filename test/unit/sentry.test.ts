import { describe, expect, it } from "vitest";
import type { ErrorEvent } from "@sentry/node";
import { initSentry, scrubBreadcrumb, scrubEvent, type SentryLike } from "../../src/http/sentry.js";

function recorder(): { sdk: SentryLike; calls: Record<string, unknown>[] } {
  const calls: Record<string, unknown>[] = [];
  return { calls, sdk: { init: (o) => void calls.push(o) } };
}

function sample(): ErrorEvent {
  return {
    type: undefined,
    request: {
      url: "https://mcp.zapclaw.app/mcp",
      method: "POST",
      headers: {
        Authorization: "Bearer zc_agent_secret",
        "X-API-Key": "zc_agent_secret",
        "idempotency-key": "abc",
        Cookie: "a=b",
        "Set-Cookie": "c=d",
        "Content-Type": "application/json",
      },
      cookies: { a: "b" },
      data: { text: "hello customer" },
      query_string: "key=zc_agent_secret",
    },
    user: { id: "u1", ip_address: "1.2.3.4" },
    breadcrumbs: [
      { category: "http", data: { url: "/x", headers: { authorization: "x", accept: "a" }, body: "secret" } },
    ],
  } as ErrorEvent;
}

describe("sentry scrubbing", () => {
  it("removes credentials, cookies, bodies and query strings", () => {
    const out = scrubEvent(sample());
    const text = JSON.stringify(out);
    expect(out.request?.data).toBeUndefined();
    expect(out.request?.cookies).toBeUndefined();
    expect(out.request?.query_string).toBeUndefined();
    expect(out.request?.headers).toEqual({ "Content-Type": "application/json" });
    expect(out.user?.ip_address).toBeUndefined();
    expect(text).not.toContain("zc_agent_secret");
    expect(text).not.toContain("hello customer");
    expect(out.breadcrumbs?.[0]?.data).toEqual({ url: "/x", headers: { accept: "a" } });
  });

  it("strips query and fragment from the url and drops forwarding headers", () => {
    const event = sample();
    event.request!.url = "http://h/mcp?k=zc_agent_QS&foo=QUERYSECRET#frag";
    event.request!.headers = {
      "x-forwarded-for": "203.0.113.9",
      "X-Real-IP": "198.51.100.7",
      Forwarded: "for=1.1.1.1",
      "cf-connecting-ip": "1.1.1.1",
      "true-client-ip": "1.1.1.1",
      "x-client-ip": "1.1.1.1",
      accept: "a",
    };
    const out = scrubEvent(event);
    expect(out.request?.url).toBe("http://h/mcp");
    expect(out.request?.headers).toEqual({ accept: "a" });
    expect(JSON.stringify(out)).not.toMatch(/QUERYSECRET|zc_agent_QS|203\.0\.113\.9|198\.51/);
  });

  it("drops console breadcrumbs and strips urls of the others", () => {
    expect(scrubBreadcrumb({ category: "console", message: "zc_agent_LOGGED" })).toBeNull();
    const out = scrubEvent({
      breadcrumbs: [
        { category: "console", message: "zc_agent_LOGGED", data: { arguments: ["x"] } },
        { category: "http", data: { url: "/a?k=1#f", "http.fragment": "#f", "http.query": "?k=1" } },
      ],
    } as ErrorEvent);
    expect(out.breadcrumbs).toEqual([{ category: "http", data: { url: "/a" } }]);
  });

  it("tolerates events without a request", () => {
    expect(scrubEvent({ message: "x" } as ErrorEvent)).toEqual({ message: "x" });
  });

  it("scrubs a breadcrumb with odd headers", () => {
    expect(scrubBreadcrumb({ data: { headers: "raw" } }).data).toEqual({});
  });
});

describe("real SDK", () => {
  it("sends a scrubbed event from an express style request", async () => {
    const Sentry = await import("@sentry/node");
    const ok = initSentry({ env: { SENTRY_DSN: "https://k@example.invalid/1" } });
    expect(ok).toBe(true);
    const client = Sentry.getClient()!;
    const opts = client.getOptions();
    const prepared = await new Promise<unknown>((resolve) => {
      const before = opts.beforeSend!;
      opts.beforeSend = (e, h) => {
        const r = before(e, h);
        resolve(r);
        return null;
      };
      Sentry.withIsolationScope((scope) => {
        scope.setSDKProcessingMetadata({
          normalizedRequest: {
            url: "http://h/mcp?k=zc_agent_QS#f",
            method: "POST",
            headers: { "x-forwarded-for": "203.0.113.9", authorization: "Bearer zc_agent_H" },
            query_string: "k=zc_agent_QS",
          },
        });
        console.log("log line with zc_agent_LOGGED");
        Sentry.captureException(new Error("boom"));
      });
    });
    const e = prepared as ErrorEvent;
    const text = JSON.stringify({
      request: e.request,
      user: e.user,
      breadcrumbs: e.breadcrumbs,
      meta: e.sdkProcessingMetadata,
    });
    expect(e.request?.url).toBe("http://h/mcp");
    expect(text).not.toMatch(/zc_agent_|203\.0\.113\.9/);
    await Sentry.close(0);
  });
});

describe("initSentry", () => {
  it("is a no-op without SENTRY_DSN", () => {
    const { sdk, calls } = recorder();
    expect(initSentry({ env: {}, sdk })).toBe(false);
    expect(initSentry({ env: { SENTRY_DSN: "  " }, sdk })).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("initialises with scrubbing hooks and no pii or traces when the DSN is set", () => {
    const { sdk, calls } = recorder();
    expect(initSentry({ env: { SENTRY_DSN: "https://k@example.invalid/1" }, sdk })).toBe(true);
    const opts = calls[0]!;
    expect(opts["sendDefaultPii"]).toBe(false);
    expect(opts["tracesSampleRate"]).toBe(0);
    expect(opts["traceLifecycle"]).toBe("static");
    expect(opts["integrations"]).toHaveLength(1);
    const beforeSend = opts["beforeSend"] as (e: ErrorEvent) => ErrorEvent;
    expect(JSON.stringify(beforeSend(sample()))).not.toContain("zc_agent_secret");
  });
});

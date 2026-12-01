/**
 * End to end, two tenants interleaved in one `serve` process (plan M15.4 item 3, M12.3 isolation in
 * one process, MCPP-23).
 *
 * THE CLAIM. `node dist/cli.js serve` is one process that holds no key of its own and builds a new
 * context (API client, requestState codec, server instance) for every request from that request's
 * credential. This file proves it from the outside: two tenants with different clients, numbers,
 * contacts, templates, profile names and order numbers (./fake-api.ts) call the same process at the
 * same moment, through both client eras and through raw JSON-RPC, and no answer ever carries a
 * fact of the other tenant, no hold or message lands in the other's account, and no per-client
 * state (the elicitation the client declared, the requestState) leaks from one request to the next.
 *
 * HOW IT IS INTERLEAVED. Everything in one burst goes out with `Promise.all`, tenant A and tenant B
 * alternating, so requests of both keys are in flight together:
 * - 60 raw 2025 era `tools/call` requests (whoami and read_conversation), no client SDK in between,
 *   plus three requests without a key that must each get 401 while the others are served;
 * - five rounds of the four SDK clients (a v2 and a 2025 client per tenant) calling reads at once;
 * - five rounds of held sends from all four clients at once, A and B sending the same text at the
 *   same instant, so a shared idempotency or hold map would show;
 * - tenant B asking for tenant A's hold, conversation and requestState while A uses them.
 *
 * WHAT IS CHECKED. Every answer is searched for the other tenant's identifying facts (whole words
 * only, so a UUID that happens to contain `4410` does not count) and must carry its own. At the
 * end the fake API's record is read back: every request resolved to a known tenant, every send body
 * names that tenant's own number and contact, no hold id appears in both accounts, and the only
 * requests that mention the other tenant's contact are the deliberate peeks, which got 404.
 *
 * KEYS. The edge limit is 120 tool calls per minute per key hash; this file stays under it and
 * asserts that the service never answered 429.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { Client, StreamableHTTPClientTransport, type CallToolResult } from "@modelcontextprotocol/client";
import { Client as LegacyClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport as LegacyHttpTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { APPROVAL_INPUT_KEY } from "../../src/approval.js";
import { INVALID_REQUEST_STATE_MESSAGE } from "../../src/safety/state.js";
import { TENANT_ALPHA, TENANT_BETA, startFakeApi, type FakeApi, type TenantFixture } from "./fake-api.js";
import { ensureBuilt, startServe, waitUntil, type ServeHandle } from "./harness.js";
import { heldText, type ScenarioClient, type ToolCallOutcome } from "./scenarios.js";

const A = TENANT_ALPHA;
const B = TENANT_BETA;

// ---------------------------------------------------------------------------------------------
// Clients
// ---------------------------------------------------------------------------------------------

const keyHeaders = (key: string): Record<string, string> => ({ "X-API-Key": key });

interface Connection {
  readonly adapter: ScenarioClient;
  /** URLs the client was asked to open (modern) or elicitation requests received (2025). */
  readonly elicited: unknown[];
  close(): Promise<void>;
}

const connectModern = async (url: string, tenant: TenantFixture, urlElicitation: boolean): Promise<Connection & { readonly client: Client }> => {
  const client = new Client(
    { name: "two-tenants-modern", version: "0.0.0" },
    { capabilities: urlElicitation ? { elicitation: { url: {} } } : {}, versionNegotiation: { mode: "auto" } },
  );
  const elicited: unknown[] = [];
  if (urlElicitation) {
    client.setRequestHandler("elicitation/create", async (request) => {
      const params = request.params as { mode?: string; url?: string };
      if (params.mode === "url" && typeof params.url === "string") elicited.push(params.url);
      return { action: "accept" };
    });
  }
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: keyHeaders(tenant.key) } }));
  const adapter: ScenarioClient = {
    era: "modern",
    transport: "http",
    declaresUrlElicitation: urlElicitation,
    async listTools() {
      return (await client.listTools()).tools as never;
    },
    async callTool(name, args): Promise<ToolCallOutcome> {
      const seen = elicited.length;
      const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
      const content = Array.isArray(result.content) ? result.content : [];
      return {
        isError: result.isError === true,
        structuredContent: result.structuredContent as Record<string, unknown> | undefined,
        text: content.map((block) => (block.type === "text" ? block.text : "")).join("\n"),
        elicitedUrls: elicited.slice(seen) as string[],
      };
    },
  };
  return { client, adapter, elicited, close: () => client.close() };
};

const connectLegacy = async (url: string, tenant: TenantFixture, urlElicitation: boolean): Promise<Connection> => {
  const sdk = new LegacyClient(
    { name: "two-tenants-legacy", version: "0.0.0" },
    { capabilities: urlElicitation ? { elicitation: { url: {} } } : {} },
  );
  const elicited: unknown[] = [];
  if (urlElicitation) {
    sdk.setRequestHandler(ElicitRequestSchema, async (request) => {
      elicited.push(request.params);
      return { action: "accept" };
    });
  }
  await sdk.connect(new LegacyHttpTransport(new URL(url), { requestInit: { headers: keyHeaders(tenant.key) } }));
  const adapter: ScenarioClient = {
    era: "legacy",
    transport: "http",
    declaresUrlElicitation: urlElicitation,
    async listTools() {
      return (await sdk.listTools()).tools as never;
    },
    async callTool(name, args): Promise<ToolCallOutcome> {
      const result = await sdk.callTool({ name, arguments: args });
      const content = Array.isArray(result.content) ? result.content : [];
      return {
        isError: result.isError === true,
        structuredContent: result.structuredContent as Record<string, unknown> | undefined,
        text: content.map((block) => (block.type === "text" ? String(block.text) : "")).join("\n"),
        elicitedUrls: [],
      };
    },
  };
  return { adapter, elicited, close: () => sdk.close() };
};

// ---------------------------------------------------------------------------------------------
// Raw HTTP
// ---------------------------------------------------------------------------------------------

interface RawResponse {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly text: string;
}

const rawRequest = (port: number, headers: Record<string, string>, body: string): Promise<RawResponse> =>
  new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, method: "POST", path: "/mcp", headers: { host: `localhost:${port}`, ...headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });

const JSON_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };

/** The JSON-RPC message of a JSON or SSE answer. */
const rpcOf = (response: RawResponse): { result?: Record<string, any>; error?: { code: number; message: string } } => {
  const text = response.text.trim();
  const json = text.startsWith("{") ? text : (text.split("\n").find((line) => line.startsWith("data: ")) ?? "").slice(6);
  return JSON.parse(json);
};

// ---------------------------------------------------------------------------------------------
// Who owns what
// ---------------------------------------------------------------------------------------------

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The facts that identify a tenant. Labels are left out: "Support" and "Orders" are ordinary words. */
const factsOf = (tenant: TenantFixture): string[] => [
  tenant.clientName,
  tenant.organizationName,
  tenant.from,
  tenant.phoneNumberId,
  tenant.displayPhoneNumber,
  tenant.contact,
  tenant.profileName,
  tenant.templateName,
  tenant.orderNumber,
];

/** True when `fact` appears as a whole word, so a hex id that contains it by chance does not count. */
const mentions = (text: string, fact: string): boolean => new RegExp(`(?<![\\w-])${escapeRegExp(fact)}(?![\\w-])`).test(text);

/** Fails unless `text` carries none of `other`'s facts. */
const expectNoneOf = (text: string, other: TenantFixture, label: string): void => {
  for (const fact of factsOf(other)) expect(mentions(text, fact), `${label}: carries ${other.id}'s fact "${fact}"`).toBe(false);
};

/** What a raw tool call came to. */
interface RawTool {
  readonly status: number;
  readonly isError: boolean;
  readonly body: Record<string, any> | undefined;
  readonly raw: string;
}

let rpcId = 1000;

const PEEKS = { aAskedForB: 0, bAskedForA: 0 };

// ---------------------------------------------------------------------------------------------
// The suite
// ---------------------------------------------------------------------------------------------

describe("two tenants interleaved in one serve process", () => {
  let fake: FakeApi;
  let serve: ServeHandle;
  let aModern: Connection & { readonly client: Client };
  let aLegacy: Connection;
  let bModern: Connection & { readonly client: Client };
  let bLegacy: Connection;

  const rawTool = async (tenant: TenantFixture, name: string, args: Record<string, unknown>): Promise<RawTool> => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: (rpcId += 1), method: "tools/call", params: { name, arguments: args } });
    const res = await rawRequest(serve.port, { ...JSON_HEADERS, ...keyHeaders(tenant.key) }, body);
    const message = rpcOf(res);
    const content = message.result?.["content"] as Array<{ text?: string }> | undefined;
    let structured = message.result?.["structuredContent"] as Record<string, any> | undefined;
    if (structured === undefined && typeof content?.[0]?.text === "string") {
      try {
        structured = JSON.parse(content[0].text) as Record<string, any>;
      } catch {
        // An error result carries plain text.
      }
    }
    return { status: res.status, isError: message.result?.["isError"] === true, body: structured, raw: res.text };
  };

  beforeAll(async () => {
    await ensureBuilt();
    fake = await startFakeApi();
    serve = await startServe({ apiUrl: fake.url });
    [aModern, aLegacy, bModern, bLegacy] = await Promise.all([
      connectModern(serve.url, A, true),
      connectLegacy(serve.url, A, true),
      connectModern(serve.url, B, false),
      connectLegacy(serve.url, B, false),
    ]);
  });

  afterAll(async () => {
    await Promise.allSettled([aModern?.close(), aLegacy?.close(), bModern?.close(), bLegacy?.close()]);
    await serve?.close();
    await fake?.close();
  });

  it("runs one process for both tenants, and the process holds no key of its own", async () => {
    expect((await fetch(serve.healthUrl)).status).toBe(200);
    expect(serve.output()).not.toContain(A.key);
    expect(serve.output()).not.toContain(B.key);
    expect(aModern.client.getProtocolEra()).toBe("modern");
    expect(bModern.client.getProtocolEra()).toBe("modern");
  });

  // -------------------------------------------------------------------------------------------
  // Raw requests, no SDK in between
  // -------------------------------------------------------------------------------------------

  describe("a burst of raw 2025 era requests of both keys", () => {
    it("serves each key its own data while sixty requests and three keyless ones are in flight", async () => {
      const jobs: Array<Promise<void>> = [];
      for (let round = 0; round < 15; round += 1) {
        for (const [tenant, other] of [
          [A, B],
          [B, A],
        ] as const) {
          jobs.push(
            (async () => {
              const who = await rawTool(tenant, "zapclaw_whoami", {});
              expect(who.status, who.raw).toBe(200);
              expect(who.isError, who.raw).toBe(false);
              expect(who.body?.["client"]?.name).toBe(tenant.clientName);
              expect(who.body?.["numbers"]?.[0]?.from).toBe(tenant.from);
              expectNoneOf(who.raw, other, `whoami of ${tenant.id}, round ${round}`);
            })(),
            (async () => {
              const read = await rawTool(tenant, "whatsapp_read_conversation", { contact: tenant.contact });
              expect(read.status, read.raw).toBe(200);
              expect(read.isError, read.raw).toBe(false);
              expect(read.body?.["contact"]?.id).toBe(tenant.contact);
              expectNoneOf(read.raw, other, `read_conversation of ${tenant.id}, round ${round}`);
            })(),
          );
        }
        if (round % 5 === 0) {
          jobs.push(
            (async () => {
              const body = JSON.stringify({
                jsonrpc: "2.0",
                id: (rpcId += 1),
                method: "tools/call",
                params: { name: "zapclaw_whoami", arguments: {} },
              });
              const res = await rawRequest(serve.port, JSON_HEADERS, body);
              expect(res.status, "a request without a key is refused while keyed ones are served").toBe(401);
              expectNoneOf(res.text, A, "keyless answer");
              expectNoneOf(res.text, B, "keyless answer");
            })(),
          );
        }
      }
      await Promise.all(jobs);
    });
  });

  // -------------------------------------------------------------------------------------------
  // The four SDK clients at once
  // -------------------------------------------------------------------------------------------

  describe("four SDK clients (a v2 and a 2025 client per tenant) calling at once", () => {
    const readsOf = (adapter: ScenarioClient, tenant: TenantFixture, other: TenantFixture) => [
      async () => {
        const out = await adapter.callTool("zapclaw_whoami", {});
        expect(out.isError, out.text).toBe(false);
        expect(out.structuredContent?.["client"]).toMatchObject({ name: tenant.clientName });
        expectNoneOf(out.text, other, `${adapter.era} whoami of ${tenant.id}`);
      },
      async () => {
        const out = await adapter.callTool("whatsapp_list_templates", {});
        expect(out.isError, out.text).toBe(false);
        const templates = out.structuredContent?.["templates"] as Array<{ name: string }>;
        expect(templates.map((t) => t.name)).toEqual([tenant.templateName]);
        expectNoneOf(out.text, other, `${adapter.era} templates of ${tenant.id}`);
      },
      async () => {
        const out = await adapter.callTool("whatsapp_read_conversation", { contact: tenant.contact });
        expect(out.isError, out.text).toBe(false);
        expect(out.structuredContent?.["contact"]).toMatchObject({ id: tenant.contact });
        expectNoneOf(out.text, other, `${adapter.era} read_conversation of ${tenant.id}`);
      },
    ];

    it("gives every client its own tenant's answers in five rounds", async () => {
      for (let round = 0; round < 5; round += 1) {
        const jobs = [
          ...readsOf(aModern.adapter, A, B),
          ...readsOf(bModern.adapter, B, A),
          ...readsOf(aLegacy.adapter, A, B),
          ...readsOf(bLegacy.adapter, B, A),
        ].map((job) => job());
        await Promise.all(jobs);
      }
    });
  });

  // -------------------------------------------------------------------------------------------
  // Held sends at the same instant
  // -------------------------------------------------------------------------------------------

  describe("held sends from all four clients at the same instant", () => {
    const holdIdOf = (outcome: ToolCallOutcome): string => {
      const id = String(outcome.structuredContent?.["id"]);
      expect(id, outcome.text).toMatch(/^hold_[0-9a-f-]{36}$/);
      return id.slice("hold_".length);
    };

    it("holds each send in its own account, with its own link, and elicits only the client that can", async () => {
      for (let round = 0; round < 5; round += 1) {
        // A and B send the same text at the same moment, from a v2 client and from a 2025 client.
        const shared = heldText(`Same instant modern ${round}`);
        const sharedLegacy = heldText(`Same instant legacy ${round}`);
        const holdsA = fake.holds(A.id).length;
        const holdsB = fake.holds(B.id).length;
        const sentA = fake.sent(A.id).length;
        const sentB = fake.sent(B.id).length;

        const [a1, b1, a2, b2] = await Promise.all([
          aModern.adapter.callTool("whatsapp_send_text", { contact: A.contact, text: shared }),
          bModern.adapter.callTool("whatsapp_send_text", { contact: B.contact, text: shared }),
          aLegacy.adapter.callTool("whatsapp_send_text", { contact: A.contact, text: sharedLegacy }),
          bLegacy.adapter.callTool("whatsapp_send_text", { contact: B.contact, text: sharedLegacy }),
        ]);

        expect(fake.holds(A.id).length, "A made two holds").toBe(holdsA + 2);
        expect(fake.holds(B.id).length, "B made two holds").toBe(holdsB + 2);
        expect(fake.sent(A.id).length).toBe(sentA);
        expect(fake.sent(B.id).length).toBe(sentB);

        const ownA = new Map(fake.holds(A.id).map((h) => [h.holdId, h] as const));
        const ownB = new Map(fake.holds(B.id).map((h) => [h.holdId, h] as const));
        for (const [outcome, own, foreign, tenant, other, label] of [
          [a1, ownA, ownB, A, B, "A modern"],
          [b1, ownB, ownA, B, A, "B modern"],
          [a2, ownA, ownB, A, B, "A 2025"],
          [b2, ownB, ownA, B, A, "B 2025"],
        ] as const) {
          expect(outcome.isError, `${label}: ${outcome.text}`).toBe(false);
          const holdId = holdIdOf(outcome);
          expect(own.has(holdId), `${label}: the hold is in its own account`).toBe(true);
          expect(foreign.has(holdId), `${label}: the hold is not in the other account`).toBe(false);
          expectNoneOf(outcome.text, other, label);
          expect(own.get(holdId)?.tenantId).toBe(tenant.id);
        }

        // A's v2 client declared URL elicitation: it was asked to open A's link, and only that.
        expect(a1.elicitedUrls).toEqual([ownA.get(holdIdOf(a1))?.approvalUrl]);
        // B's v2 client declared nothing: the link and code come back in the result, B's own.
        expect(b1.elicitedUrls).toEqual([]);
        expect(b1.structuredContent?.["outcome"]).toBe("held_for_approval");
        const approvalB = b1.structuredContent?.["approval"] as { url: string; code: string };
        expect(approvalB.url).toBe(ownB.get(holdIdOf(b1))?.approvalUrl);
        expect(approvalB.code).toBe(ownB.get(holdIdOf(b1))?.code);
        // The 2025 clients are served statelessly: approval in the result for both, never elicitation.
        for (const [outcome, own] of [
          [a2, ownA],
          [b2, ownB],
        ] as const) {
          expect(outcome.elicitedUrls).toEqual([]);
          expect(outcome.structuredContent?.["outcome"]).toBe("held_for_approval");
          const approval = outcome.structuredContent?.["approval"] as { url: string; code: string };
          expect(approval.url).toBe(own.get(holdIdOf(outcome))?.approvalUrl);
          expect(approval.code).toBe(own.get(holdIdOf(outcome))?.code);
        }
      }
      // The elicitation declared by A's clients never reached B's, and A's 2025 client got none.
      expect(aLegacy.elicited).toEqual([]);
      expect(bLegacy.elicited).toEqual([]);
      expect(bModern.elicited).toEqual([]);
      expect(aModern.elicited).toHaveLength(5);
      for (const url of aModern.elicited) {
        expect(fake.holds(A.id).some((h) => h.approvalUrl === url)).toBe(true);
        expect(fake.holds(B.id).some((h) => h.approvalUrl === url)).toBe(false);
      }
    });
  });

  // -------------------------------------------------------------------------------------------
  // One tenant reaching for the other's things
  // -------------------------------------------------------------------------------------------

  describe("tenant B reaching for tenant A's things while A uses them", () => {
    it("cannot read A's hold, conversation or contact through either era or raw requests", async () => {
      const holdA = fake.holds(A.id).at(-1);
      expect(holdA).toBeDefined();
      const holdId = `hold_${holdA?.holdId}`;
      const peek = async (label: string, run: () => Promise<{ failed: boolean; text: string }>): Promise<void> => {
        const out = await run();
        expect(out.failed, `${label} must fail`).toBe(true);
        expectNoneOf(out.text, A, label);
      };

      // Only the conversation reads put a contact in the REST path (the hold lookups carry a hold id).
      PEEKS.bAskedForA += 3;
      PEEKS.aAskedForB += 2;
      await Promise.all([
        // A keeps using its own hold and conversation while B peeks.
        (async () => {
          const own = await aModern.adapter.callTool("whatsapp_get_send_status", { id: holdId });
          expect(own.structuredContent?.["status"]).toBe("held");
        })(),
        (async () => {
          const own = await aLegacy.adapter.callTool("whatsapp_read_conversation", { contact: A.contact });
          expect(own.isError).toBe(false);
        })(),
        peek("B modern reads A's hold", async () => {
          const out = await bModern.adapter.callTool("whatsapp_get_send_status", { id: holdId });
          return { failed: out.isError, text: out.text };
        }),
        peek("B 2025 reads A's hold", async () => {
          const out = await bLegacy.adapter.callTool("whatsapp_get_send_status", { id: holdId });
          return { failed: out.isError, text: out.text };
        }),
        peek("B modern reads A's conversation", async () => {
          const out = await bModern.adapter.callTool("whatsapp_read_conversation", { contact: A.contact });
          return { failed: out.isError, text: out.text };
        }),
        peek("B 2025 reads A's conversation", async () => {
          const out = await bLegacy.adapter.callTool("whatsapp_read_conversation", { contact: A.contact });
          return { failed: out.isError, text: out.text };
        }),
        peek("B raw reads A's hold", async () => {
          const out = await rawTool(B, "whatsapp_get_send_status", { id: holdId });
          return { failed: out.isError, text: out.raw };
        }),
        peek("B raw reads A's conversation", async () => {
          const out = await rawTool(B, "whatsapp_read_conversation", { contact: A.contact });
          return { failed: out.isError, text: out.raw };
        }),
        // And the other way round.
        peek("A raw reads B's conversation", async () => {
          const out = await rawTool(A, "whatsapp_read_conversation", { contact: B.contact });
          return { failed: out.isError, text: out.raw };
        }),
        peek("A 2025 reads B's conversation", async () => {
          const out = await aLegacy.adapter.callTool("whatsapp_read_conversation", { contact: B.contact });
          return { failed: out.isError, text: out.text };
        }),
      ]);
    });

    it("cannot resume a hold of A with a requestState minted for A", async () => {
      // Two manual v2 clients on the one process, each with its own key. No tools/list on these
      // connections: a v2 client that cached the output schemas validates input_required results.
      const manualA = await connectManual(serve.url, A);
      const manualB = await connectManual(serve.url, B);
      try {
        const first = (await manualA.callTool(
          { name: "whatsapp_send_text", arguments: { contact: A.contact, text: heldText("State of A") } } as never,
          { allowInputRequired: true },
        )) as Record<string, any>;
        expect(first["resultType"]).toBe("input_required");
        expect(first["inputRequests"]?.[APPROVAL_INPUT_KEY]?.params?.url).toBe(fake.holds(A.id).at(-1)?.approvalUrl);

        const holdIdOfA = fake.holds(A.id).at(-1)?.holdId as string;
        expect(typeof holdIdOfA).toBe("string");
        const holdsB = fake.holds(B.id).length;
        const sentB = fake.sent(B.id).length;
        const attempt = await manualB
          .callTool(
            {
              name: "whatsapp_send_text",
              arguments: { contact: B.contact, text: heldText("Borrowed state") },
              requestState: first["requestState"],
              inputResponses: { [APPROVAL_INPUT_KEY]: { action: "accept" } },
            } as never,
            { allowInputRequired: true },
          )
          .then(
            (result) => ({ rejected: false as const, result }),
            (error: unknown) => ({ rejected: true as const, error }),
          );
        // The refusal must come from the codec's credential binding: a JSON-RPC error -32602 with the
        // fixed message. An isError result, or any other rejection (such as the REST 404 that B's key
        // gets for A's hold), would also pass a bare "failed" check with the binding removed.
        expect(attempt.rejected, "B must get a JSON-RPC error, not a result").toBe(true);
        const refusal = (attempt as { error: unknown }).error as { code?: unknown; message?: unknown };
        expect(refusal.code, "the refusal is invalid params").toBe(-32602);
        expect(String(refusal.message)).toContain(INVALID_REQUEST_STATE_MESSAGE);
        expectNoneOf(String(refusal.message), A, "the refusal");
        // The refusal came before any REST call: B's key never asked for A's hold.
        expect(
          fake.requestsOf(B.id).filter((r) => r.path.includes(holdIdOfA)),
          "B's key must not reach the REST API with A's hold id",
        ).toEqual([]);
        expect(fake.holds(B.id).length, "B's key created nothing from A's state").toBe(holdsB);
        expect(fake.sent(B.id).length).toBe(sentB);
        // And A's own state still works for A.
        const resumed = (await manualA.callTool(
          {
            name: "whatsapp_send_text",
            arguments: { contact: A.contact, text: "ignored on resume" },
            requestState: first["requestState"],
          } as never,
          { allowInputRequired: true },
        )) as Record<string, any>;
        expect(resumed["structuredContent"]?.["id"]).toBe(`hold_${fake.holds(A.id).at(-1)?.holdId}`);
      } finally {
        await Promise.allSettled([manualA.close(), manualB.close()]);
      }
    });
  });

  // -------------------------------------------------------------------------------------------
  // What the REST API saw
  // -------------------------------------------------------------------------------------------

  describe("the record of the REST API", () => {
    it("resolved every request to a known tenant, with transport http and no run id", () => {
      expect(fake.requests.length).toBeGreaterThan(150);
      expect(fake.requests.filter((r) => r.tenantId === null)).toEqual([]);
      for (const request of fake.requests) {
        expect(request.headers["x-zapclaw-transport"]).toBe("http");
        expect(request.headers["x-zapclaw-run"]).toBeUndefined();
      }
      expect(new Set(fake.requests.map((r) => r.tenantId))).toEqual(new Set([A.id, B.id]));
    });

    it("sent every body to its own tenant's number and contact, and never a body of one tenant under the other's key", () => {
      for (const tenant of [A, B]) {
        const posts = fake.requestsOf(tenant.id).filter((r) => r.method === "POST");
        expect(posts.length).toBeGreaterThanOrEqual(10);
        for (const post of posts) {
          const body = post.body as { from?: string; to?: string };
          expect(body.from, `${tenant.id}'s send names another number`).toBe(tenant.from);
          expect(body.to, `${tenant.id}'s send names another contact`).toBe(tenant.contact);
        }
      }
    });

    it("created no hold id in both accounts and no message in the wrong one", () => {
      const idsA = new Set(fake.holds(A.id).map((h) => h.holdId));
      const idsB = new Set(fake.holds(B.id).map((h) => h.holdId));
      expect(idsA.size).toBeGreaterThanOrEqual(11);
      expect(idsB.size).toBeGreaterThanOrEqual(10);
      for (const id of idsA) expect(idsB.has(id)).toBe(false);
      const urlsA = new Set(fake.holds(A.id).map((h) => h.approvalUrl));
      for (const hold of fake.holds(B.id)) expect(urlsA.has(hold.approvalUrl)).toBe(false);
      expect(fake.sent().length).toBe(0);
    });

    it("saw the other tenant's contact only in the deliberate peeks, every one of which got 404", () => {
      const peeksOf = (tenant: TenantFixture, other: TenantFixture) =>
        fake.requestsOf(tenant.id).filter((r) => r.path.includes(other.contact) || r.path.includes(other.from));
      const aPeeks = peeksOf(A, B);
      const bPeeks = peeksOf(B, A);
      expect(aPeeks.length).toBe(PEEKS.aAskedForB);
      expect(bPeeks.length).toBe(PEEKS.bAskedForA);
      for (const request of [...aPeeks, ...bPeeks]) expect(request.status).toBe(404);
    });
  });

  // -------------------------------------------------------------------------------------------
  // The service log
  // -------------------------------------------------------------------------------------------

  describe("the service log", () => {
    it("names the two keys only by their hash prefix, and never answered 429", async () => {
      await waitUntil(() => serve.output().includes('"route":"/mcp"'), { what: "the service log" });
      const log = serve.output();
      expect(log).not.toContain(A.key);
      expect(log).not.toContain(B.key);
      const prefixes = new Set<string>();
      for (const line of log.split("\n")) {
        if (!line.startsWith("{")) continue;
        try {
          const parsed = JSON.parse(line) as { key?: unknown };
          if (typeof parsed.key === "string") prefixes.add(parsed.key);
        } catch {
          // A partial line at the end of the buffer.
        }
      }
      const hashPrefix = (key: string): string => createHash("sha256").update(key).digest("hex").slice(0, 12);
      expect(prefixes).toEqual(new Set([hashPrefix(A.key), hashPrefix(B.key)]));
      expect(log).not.toContain('"status":429');
    });
  });
});

/** A v2 client that hands `inputRequired` back instead of answering it, for the requestState test. */
const connectManual = async (url: string, tenant: TenantFixture): Promise<Client> => {
  const client = new Client(
    { name: "two-tenants-manual", version: "0.0.0" },
    { capabilities: { elicitation: { url: {} } }, versionNegotiation: { mode: "auto" }, inputRequired: { autoFulfill: false } },
  );
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: keyHeaders(tenant.key) } }));
  return client;
};

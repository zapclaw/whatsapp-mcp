/**
 * A fake ZapClaw REST API for the end to end suites (plan M15.4).
 *
 * WHY IT EXISTS. The Prism mock built from openapi/openapi.yaml answers with generated values
 * ("string", one fixed key), so it cannot tell two keys apart and cannot hold a send. The package
 * validates the bodies it reads more strictly than the spec does (a `from` is 8 to 15 digits), so
 * the tools need a backend that answers real looking bodies. This server binds a free loopback
 * port and answers the routes behind the eleven tools from the REST fixtures of
 * test/fixtures/rest, with the values of the calling tenant swapped in.
 *
 * TWO TENANTS. The credential picks the tenant. Alpha and Beta have different client names,
 * numbers, contacts, templates, profile names and order numbers, so a test that interleaves two
 * keys proves that one call never sees the other's data. A key unknown to the server gets 401, an
 * expired key gets 401 KEY_EXPIRED, a tenant asking for a contact or a hold it does not own gets
 * 404 NOT_FOUND, and a route outside the scopes of the key gets 403 KEY_SCOPE.
 *
 * HOLDS. A send whose body contains {@link HOLD_MARKER} is held: 202 with a HeldForApproval body
 * (a fresh hold id, a four character code, the production approval URL) and nothing is "sent". The
 * same Idempotency-Key from the same credential replays the stored answer with
 * `Idempotency-Replayed: true`, so the same hold comes back. A hold reads as `held` on
 * GET /api/v1/send/status/hold_<id> until a test calls {@link FakeApi.resolveHold}.
 *
 * WHAT IT RECORDS. Every request, without the credential: method, path, query, parsed body, the
 * tenant it resolved to, the status it answered and the analytics headers. Tests assert on these
 * (for example that a held send reached the send route once and sent nothing).
 *
 * No test reaches the network: the server listens on 127.0.0.1 only.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

/** The text that makes a send held. It is valid inside a text, a caption and a template variable. */
export const HOLD_MARKER = "hold-for-approval";

/** The three scopes of an agent key. */
export type FakeScope = "account:read" | "conversations:read" | "messages:send";

const ALL_SCOPES: readonly FakeScope[] = ["account:read", "conversations:read", "messages:send"];

/** The facts that make one tenant different from the other. */
export interface TenantFixture {
  readonly id: string;
  /** The agent key this tenant authenticates with. Built from parts so no key literal exists. */
  readonly key: string;
  readonly clientName: string;
  readonly organizationName: string;
  /** The single number this tenant owns (digits only), the `from` of every send. */
  readonly from: string;
  readonly phoneNumberId: string;
  readonly displayPhoneNumber: string;
  readonly displayName: string;
  readonly label: string;
  /** The one contact with a conversation (digits only). */
  readonly contact: string;
  readonly profileName: string;
  readonly templateName: string;
  readonly orderNumber: string;
  readonly scopes: readonly FakeScope[];
  readonly mode: "assistant" | "autonomous";
}

/** Builds a syntactically valid agent key (zc_agent_ and 32 base64url characters) from parts. */
const agentKey = (seed: string): string => `zc_agent_${seed.padEnd(32, "x").slice(0, 32)}`;

/** The first tenant: an agency client with the fixture data unchanged except for its key. */
export const TENANT_ALPHA: TenantFixture = Object.freeze({
  id: "alpha",
  key: agentKey("AlphaTenantKeyForE2eHarness"),
  clientName: "Acme Store",
  organizationName: "Northwind Agency",
  from: "15550100001",
  phoneNumberId: "100000000000001",
  displayPhoneNumber: "+1 555-010-0001",
  displayName: "Acme Store",
  label: "Support",
  contact: "15550100042",
  profileName: "Jordan",
  templateName: "order_ready",
  orderNumber: "4410",
  scopes: ALL_SCOPES,
  mode: "assistant",
});

/** The second tenant: other client, number, contact, template and order. */
export const TENANT_BETA: TenantFixture = Object.freeze({
  id: "beta",
  key: agentKey("BetaTenantKeyForE2eHarness"),
  clientName: "Globex Parts",
  organizationName: "Initech Agency",
  from: "15550200001",
  phoneNumberId: "200000000000001",
  displayPhoneNumber: "+1 555-020-0001",
  displayName: "Globex Parts",
  label: "Orders",
  contact: "15550200042",
  profileName: "Riley",
  templateName: "parcel_update",
  orderNumber: "7782",
  scopes: ALL_SCOPES,
  mode: "assistant",
});

/** A key that passed its expiry: every route answers 401 KEY_EXPIRED. */
export const EXPIRED_KEY = agentKey("ExpiredKeyForE2eHarness");

/** What the server remembers about one request. Never holds the credential. */
export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  /** The parsed JSON body, or undefined when there was none. */
  readonly body: unknown;
  /** The tenant the credential resolved to, null for an unknown or expired key. */
  readonly tenantId: string | null;
  readonly status: number;
  readonly idempotencyKey: string | undefined;
  readonly replayed: boolean;
  /** The analytics headers the package sends, lower cased. */
  readonly headers: Readonly<Record<string, string>>;
}

/** One held send. */
export interface HoldRecord {
  readonly holdId: string;
  readonly tenantId: string;
  readonly kind: "text" | "template" | "media";
  readonly code: string;
  readonly approvalUrl: string;
  readonly request: unknown;
  status: "held" | "sent" | "rejected" | "expired";
  messageId: string | null;
}

/** One message the fake "sent". */
export interface SentRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly kind: "text" | "template" | "media";
  readonly request: unknown;
}

/** A running fake API. */
export interface FakeApi {
  /** `http://127.0.0.1:<port>`: the value of ZAPCLAW_API_URL. */
  readonly url: string;
  readonly port: number;
  readonly tenants: readonly TenantFixture[];
  /** Every request so far, oldest first. */
  readonly requests: readonly RecordedRequest[];
  /** Requests that resolved to one tenant. */
  requestsOf(tenantId: string): RecordedRequest[];
  /** The holds created so far, oldest first. */
  holds(tenantId?: string): HoldRecord[];
  /** The messages the fake sent so far, oldest first. */
  sent(tenantId?: string): SentRecord[];
  /** Moves a hold out of `held`, as a person's decision in the dashboard would. */
  resolveHold(holdId: string, status: "sent" | "rejected" | "expired"): void;
  /** Forgets requests, holds, sent messages and stored idempotency answers. */
  reset(): void;
  close(): Promise<void>;
}

/** Options of {@link startFakeApi}. */
export interface FakeApiOptions {
  /** Default: the two fixture tenants. */
  readonly tenants?: readonly TenantFixture[];
  /** Default 0: the operating system picks a free port. */
  readonly port?: number;
}

const FIXTURE_DIR = fileURLToPath(new URL("../fixtures/rest/", import.meta.url));

interface Fixture {
  readonly status: number;
  readonly body: unknown;
}

const fixtureCache = new Map<string, string>();

/** The raw JSON text of a fixture body, cached. */
const fixtureText = (name: string): string => {
  const cached = fixtureCache.get(name);
  if (cached !== undefined) return cached;
  const parsed = JSON.parse(readFileSync(`${FIXTURE_DIR}${name}.json`, "utf8")) as Fixture;
  const text = JSON.stringify(parsed.body);
  fixtureCache.set(name, text);
  return text;
};

/** Values of the fixture data that a tenant replaces, longest first so no value hides another. */
const swaps = (tenant: TenantFixture): readonly (readonly [string, string])[] => [
  ["+1 555-010-0001", tenant.displayPhoneNumber],
  ["100000000000001", tenant.phoneNumberId],
  ["15550100001", tenant.from],
  ["15550100042", tenant.contact],
  ["Northwind Agency", tenant.organizationName],
  ["Acme Store", tenant.clientName],
  ["order_ready", tenant.templateName],
  ["Jordan", tenant.profileName],
  ["4410", tenant.orderNumber],
  ["Support", tenant.label],
];

/** A fixture body with one tenant's data in it. */
const fixtureFor = (name: string, tenant: TenantFixture): Record<string, unknown> => {
  let text = fixtureText(name);
  for (const [from, to] of swaps(tenant)) text = text.split(from).join(to);
  return JSON.parse(text) as Record<string, unknown>;
};

const isoNoMs = (date: Date): string => date.toISOString().replace(/\.\d{3}Z$/, "Z");

/** Four characters from the hold code alphabet (no 0, 1, I or O). */
const holdCode = (): string => {
  const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  let out = "";
  for (let i = 0; i < 4; i += 1) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return out;
};

const MAX_BODY_BYTES = 1_000_000;

const readBody = (req: IncomingMessage): Promise<string | null> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });

const credentialOf = (req: IncomingMessage): string | undefined => {
  const header = req.headers["x-api-key"];
  if (typeof header === "string" && header !== "") return header;
  const auth = req.headers["authorization"];
  if (typeof auth === "string" && auth.startsWith("Bearer ")) return auth.slice("Bearer ".length);
  return undefined;
};

interface Answer {
  readonly status: number;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

const json = (status: number, body: unknown, headers?: Record<string, string>): Answer => ({
  status,
  body,
  ...(headers !== undefined ? { headers } : {}),
});

const notFound = (): Answer => json(404, JSON.parse(fixtureText("error-not-found-404")));

const scopeError = (scope: FakeScope): Answer => {
  const body = JSON.parse(fixtureText("error-key-scope-403")) as Record<string, unknown>;
  return json(403, {
    ...body,
    error: `This credential lacks the scope ${scope}; the account owner can add it to the key.`,
    scope,
  });
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The scope a route needs, or null for a route any valid key may call. */
const scopeOf = (method: string, path: string): FakeScope | null => {
  if (path === "/api/v1/key") return null;
  if (path.startsWith("/api/v1/send/conversations")) return "conversations:read";
  if (method === "POST" && path.startsWith("/api/v1/send/")) return "messages:send";
  if (method === "GET" && path.startsWith("/api/v1/send/")) return "account:read";
  return null;
};

/**
 * Starts the fake API on a free loopback port.
 *
 * @param options Tenants and port.
 * @returns The running server. Call `close()` when done.
 */
export const startFakeApi = async (options: FakeApiOptions = {}): Promise<FakeApi> => {
  const tenants = options.tenants ?? [TENANT_ALPHA, TENANT_BETA];
  const byKey = new Map(tenants.map((tenant) => [tenant.key, tenant] as const));
  const requests: RecordedRequest[] = [];
  const holds: HoldRecord[] = [];
  const sent: SentRecord[] = [];
  const stored = new Map<string, Answer>();

  const handleSend = (
    tenant: TenantFixture,
    kind: "text" | "template" | "media",
    body: unknown,
    idempotencyKey: string | undefined,
    path: string,
  ): { answer: Answer; replayed: boolean } => {
    const storeKey = idempotencyKey === undefined ? undefined : `${tenant.id}|${path}|${idempotencyKey}`;
    const previous = storeKey === undefined ? undefined : stored.get(storeKey);
    if (previous !== undefined) {
      return { answer: { ...previous, headers: { ...previous.headers, "Idempotency-Replayed": "true" } }, replayed: true };
    }
    if (!isRecord(body) || typeof body["from"] !== "string" || typeof body["to"] !== "string") {
      return { answer: json(400, { error: "from and to are required.", code: "VALIDATION_ERROR" }), replayed: false };
    }
    if (body["from"].replace(/\D/g, "") !== tenant.from) {
      return {
        answer: json(403, { error: "This number is not available to this key.", code: "NUMBER_NOT_ALLOWED" }),
        replayed: false,
      };
    }
    let answer: Answer;
    if (JSON.stringify(body).includes(HOLD_MARKER)) {
      const holdId = randomUUID();
      const record: HoldRecord = {
        holdId,
        tenantId: tenant.id,
        kind,
        code: holdCode(),
        approvalUrl: `https://app.zapclaw.app/approvals/${holdId}`,
        request: body,
        status: "held",
        messageId: null,
      };
      holds.push(record);
      answer = json(202, {
        outcome: "held",
        holdId,
        code: record.code,
        approvalUrl: record.approvalUrl,
        expiresAt: isoNoMs(new Date(Date.now() + 60 * 60 * 1000)),
        reasons: ["NEW_CONTACT"],
      });
    } else {
      const id = randomUUID();
      sent.push({ id, tenantId: tenant.id, kind, request: body });
      const base = fixtureFor("send-text-201", tenant) as { message: Record<string, unknown>; agent: Record<string, unknown> };
      const preview =
        kind === "text" && typeof body["text"] === "string"
          ? body["text"].slice(0, 200)
          : kind === "template"
            ? `Template ${String(body["templateName"] ?? "")} (${String(body["language"] ?? "")})`
            : String(body["caption"] ?? body["filename"] ?? "A file");
      answer = json(201, {
        message: {
          ...base.message,
          id,
          to: body["to"],
          type: kind === "template" ? "template" : kind === "media" ? String(body["type"] ?? "image") : "text",
          templateName: kind === "template" ? String(body["templateName"] ?? "") : null,
          content: preview,
          wamid: `wamid.${id.replace(/-/g, "").toUpperCase()}`,
        },
        agent: { ...base.agent, kind, from: tenant.from, contact: String(body["to"]), preview },
      });
    }
    if (storeKey !== undefined) stored.set(storeKey, answer);
    return { answer, replayed: false };
  };

  const route = (
    tenant: TenantFixture,
    method: string,
    path: string,
    query: URLSearchParams,
    body: unknown,
    idempotencyKey: string | undefined,
  ): { answer: Answer; replayed: boolean } => {
    const plain = (answer: Answer) => ({ answer, replayed: false });
    const needed = scopeOf(method, path);
    if (needed !== null && !tenant.scopes.includes(needed)) return plain(scopeError(needed));

    if (method === "GET" && path === "/api/v1/key") {
      const key = fixtureFor("get-key-200", tenant) as { connection: Record<string, unknown> };
      return plain(json(200, { ...key, connection: { ...key.connection, mode: tenant.mode, scopes: [...tenant.scopes] } }));
    }
    if (method === "GET" && path === "/api/v1/send/numbers") {
      const list = fixtureFor("list-numbers-200", tenant) as { numbers: unknown[] };
      return plain(json(200, { numbers: list.numbers.slice(0, 1) }));
    }
    if (method === "GET" && path === "/api/v1/send/templates") {
      return plain(json(200, fixtureFor("list-templates-200", tenant)));
    }
    const contactMatch = /^\/api\/v1\/send\/contacts\/([^/]+)$/.exec(path);
    if (method === "GET" && contactMatch !== null) {
      const contact = decodeURIComponent(contactMatch[1] ?? "");
      const known = contact.replace(/\D/g, "") === tenant.contact;
      const fixture = fixtureFor(known ? "check-contact-200" : "check-contact-new-200", tenant) as {
        contact: Record<string, unknown>;
      };
      return plain(json(200, { ...fixture, contact: { ...fixture.contact, id: contact } }));
    }
    if (method === "GET" && path === "/api/v1/send/conversations") {
      return plain(json(200, fixtureFor("list-conversations-200", tenant)));
    }
    const readMatch = /^\/api\/v1\/send\/conversations\/([^/]+)\/messages$/.exec(path);
    if (method === "GET" && readMatch !== null) {
      const contact = decodeURIComponent(readMatch[1] ?? "");
      if (contact.replace(/\D/g, "") !== tenant.contact) return plain(notFound());
      return plain(json(200, fixtureFor("read-conversation-200", tenant)));
    }
    const statusMatch = /^\/api\/v1\/send\/status\/((?:msg|hold)_[0-9a-f-]{36})$/.exec(path);
    if (method === "GET" && statusMatch !== null) {
      const id = statusMatch[1] ?? "";
      const now = isoNoMs(new Date());
      if (id.startsWith("hold_")) {
        const hold = holds.find((h) => h.holdId === id.slice("hold_".length) && h.tenantId === tenant.id);
        if (hold === undefined) return plain(notFound());
        return plain(
          json(200, {
            id,
            kind: "held_send",
            status: hold.status,
            messageId: hold.messageId,
            error: null,
            updatedAt: now,
          }),
        );
      }
      const message = sent.find((m) => `msg_${m.id}` === id && m.tenantId === tenant.id);
      if (message === undefined) return plain(notFound());
      return plain(json(200, { id, kind: "message", status: "delivered", messageId: id, error: null, updatedAt: now }));
    }
    if (method === "POST" && path === "/api/v1/send/text") return handleSend(tenant, "text", body, idempotencyKey, path);
    if (method === "POST" && path === "/api/v1/send/template") return handleSend(tenant, "template", body, idempotencyKey, path);
    if (method === "POST" && path === "/api/v1/send/media") return handleSend(tenant, "media", body, idempotencyKey, path);
    if (method === "POST" && (path === "/api/v1/send/read" || path === "/api/v1/send/typing")) {
      return plain(json(200, { success: true }));
    }
    if (method === "POST" && path === "/api/v1/send/preflight") {
      const marked = JSON.stringify(body ?? null).includes(HOLD_MARKER);
      const fixture = fixtureFor("preflight-would-send-200", tenant) as { agent: Record<string, unknown> };
      const kind = isRecord(body) && typeof body["kind"] === "string" ? body["kind"] : "text";
      const agent = { ...fixture.agent, kind, contact: isRecord(body) && typeof body["to"] === "string" ? body["to"] : tenant.contact };
      return plain(
        json(200, marked ? { outcome: "would_hold", reasons: ["NEW_CONTACT"], refusal: null, agent } : { outcome: "would_send", reasons: [], refusal: null, agent }),
      );
    }
    return plain(notFound());
  };

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const method = (req.method ?? "GET").toUpperCase();
      const raw = method === "GET" || method === "HEAD" ? "" : await readBody(req);
      let parsed: unknown;
      let badBody = raw === null;
      if (raw !== null && raw !== "") {
        try {
          parsed = JSON.parse(raw);
        } catch {
          badBody = true;
        }
      }
      const credential = credentialOf(req);
      const tenant = credential === undefined ? undefined : byKey.get(credential);
      const idempotencyKey = typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"] : undefined;

      let answer: Answer;
      let replayed = false;
      if (badBody) {
        answer = json(400, { error: "The request body is not valid JSON.", code: "VALIDATION_ERROR" });
      } else if (credential === EXPIRED_KEY) {
        answer = json(401, JSON.parse(fixtureText("error-key-expired-401")));
      } else if (tenant === undefined) {
        answer = json(401, { error: "Invalid or missing API key." });
      } else {
        const out = route(tenant, method, url.pathname, url.searchParams, parsed, idempotencyKey);
        answer = out.answer;
        replayed = out.replayed;
      }

      const headers: Record<string, string> = {};
      for (const name of ["x-zapclaw-client", "x-zapclaw-tool", "x-zapclaw-run", "x-zapclaw-transport", "x-zapclaw-mcp-protocol", "user-agent"]) {
        const value = req.headers[name];
        if (typeof value === "string") headers[name] = value;
      }
      requests.push({
        method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        body: parsed,
        tenantId: tenant?.id ?? null,
        status: answer.status,
        idempotencyKey,
        replayed,
        headers,
      });

      const payload = JSON.stringify(answer.body);
      res.writeHead(answer.status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
        ...answer.headers,
      });
      res.end(payload);
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Fake API fault." }));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    tenants,
    requests,
    requestsOf: (tenantId) => requests.filter((r) => r.tenantId === tenantId),
    holds: (tenantId) => (tenantId === undefined ? [...holds] : holds.filter((h) => h.tenantId === tenantId)),
    sent: (tenantId) => (tenantId === undefined ? [...sent] : sent.filter((m) => m.tenantId === tenantId)),
    resolveHold: (holdId, status) => {
      const hold = holds.find((h) => h.holdId === holdId);
      if (hold === undefined) throw new Error(`Unknown hold ${holdId}`);
      hold.status = status;
      if (status === "sent") {
        hold.messageId = `msg_${randomUUID()}`;
      }
    },
    reset: () => {
      requests.length = 0;
      holds.length = 0;
      sent.length = 0;
      stored.clear();
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
};

import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { McpServer, ProtocolError, createMcpHandler, type ServerContext } from "@modelcontextprotocol/server";
import {
  INVALID_REQUEST_STATE_MESSAGE,
  MAX_REQUEST_STATE_LENGTH,
  REQUEST_STATE_TTL_SECONDS,
  createHoldStateCodec,
  hashCredential,
  type CredentialRef,
} from "../../src/safety/state.js";

// Placeholder material only: no real key, token or secret.
const SECRET = new Uint8Array(32).fill(7);
const OTHER_SECRET = new Uint8Array(32).fill(9);
const CRED_A: CredentialRef = { kind: "agent_key", id: "0b6f3c2a-1d4e-4f8a-9c7b-2e5d8a1f3b6c" };
const CRED_B: CredentialRef = { kind: "agent_key", id: "7c9e1a3b-5d2f-4b6e-8a0c-4f7b9d2e1a5c" };
const GRANT: CredentialRef = { kind: "oauth_grant", id: "3f8a2c1e-6b4d-4e9a-8f2c-7d1b5e9a3c4f" };

const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** The same MAC with its last character's unused low bit flipped: decodes to the same bytes. */
const siblingOfLast = (state: string): string => {
  const last = state[state.length - 1] as string;
  return state.slice(0, -1) + (BASE64URL[BASE64URL.indexOf(last) ^ 1] as string);
};
const HOLD_ID = "5e3a1c9b-7d2f-4a6e-8b0c-1d3e5f7a9b2c";

/** Decodes the signed (not encrypted) wire body the way any client could. */
const decodeWire = (state: string): { p: Record<string, unknown>; exp: number } => {
  const body = state.slice(3, state.lastIndexOf("."));
  return JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
};

/** Changes one character of the string at `index` to another base64url character. */
const flipAt = (state: string, index: number): string => {
  const c = state[index] === "A" ? "B" : "A";
  return state.slice(0, index) + c + state.slice(index + 1);
};

const expectRefused = async (promise: Promise<unknown>): Promise<void> => {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ProtocolError);
  expect((error as ProtocolError).code).toBe(-32602);
  expect((error as ProtocolError).message).toBe(INVALID_REQUEST_STATE_MESSAGE);
  expect(String((error as Error).message)).not.toContain(CRED_A.id);
};

const expectRefusedSync = (fn: () => unknown): void => {
  let error: unknown;
  try {
    fn();
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(ProtocolError);
  expect((error as ProtocolError).code).toBe(-32602);
};

afterEach(() => {
  vi.useRealTimers();
});

describe("mint and verify", () => {
  it("a minted state verifies and returns the hold id, this credential's hash and the expiry", async () => {
    const codec = createHoldStateCodec({ secret: SECRET, credential: CRED_A });
    const before = Math.floor(Date.now() / 1000);
    const state = await codec.mint(HOLD_ID);
    const payload = await codec.verify(state);
    expect(payload.holdId).toBe(HOLD_ID);
    expect(payload.credentialHash).toBe(codec.credentialHash);
    expect(payload.expiresAt).toBeGreaterThanOrEqual(before + REQUEST_STATE_TTL_SECONDS);
    expect(payload.expiresAt).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + REQUEST_STATE_TTL_SECONDS);
  });

  it("the payload carries only the hold id, the credential hash and a 60 minute expiry", async () => {
    const codec = createHoldStateCodec({ secret: SECRET, credential: CRED_A });
    const now = Math.floor(Date.now() / 1000);
    const state = await codec.mint(HOLD_ID);
    const wire = decodeWire(state);
    expect(Object.keys(wire.p).sort()).toEqual(["credentialHash", "expiresAt", "holdId"]);
    expect(wire.p["holdId"]).toBe(HOLD_ID);
    expect(wire.p["credentialHash"]).toBe(codec.credentialHash);
    expect((wire.p["expiresAt"] as number) - now).toBeGreaterThanOrEqual(3600);
    expect((wire.p["expiresAt"] as number) - now).toBeLessThanOrEqual(3601);
    expect(wire.exp - now).toBeGreaterThanOrEqual(3600);
    expect(wire.exp - now).toBeLessThanOrEqual(3601);
    // Signed, not encrypted: the client can read it, so the credential must not be there.
    expect(state).not.toContain(CRED_A.id);
    expect(JSON.stringify(wire)).not.toContain(CRED_A.id);
  });

  it("refuses to mint for something that is not a lowercase UUID", async () => {
    const codec = createHoldStateCodec({ secret: SECRET, credential: CRED_A });
    await expect(codec.mint(HOLD_ID.toUpperCase())).rejects.toThrow(TypeError);
    await expect(codec.mint("hold_" + HOLD_ID)).rejects.toThrow(TypeError);
  });
});

describe("refusals answer -32602", () => {
  it("a tampered body or MAC is refused", async () => {
    const codec = createHoldStateCodec({ secret: SECRET, credential: CRED_A });
    const state = await codec.mint(HOLD_ID);
    await expectRefused(codec.verify(flipAt(state, 10)));
    await expectRefused(codec.verify(flipAt(state, state.length - 3)));
    await expectRefused(codec.verify(state + "A"));
    await expectRefused(codec.verify(state.replace(/^v1\./, "v2.")));
  });

  it("a re-signed payload under another secret is refused", async () => {
    const other = createHoldStateCodec({ secret: OTHER_SECRET, credential: CRED_A });
    const codec = createHoldStateCodec({ secret: SECRET, credential: CRED_A });
    await expectRefused(codec.verify(await other.mint(HOLD_ID)));
  });

  it("a payload swapped into a valid envelope without its MAC is refused", async () => {
    const codec = createHoldStateCodec({ secret: SECRET, credential: CRED_A });
    const state = await codec.mint(HOLD_ID);
    const wire = decodeWire(state);
    wire.p["holdId"] = "00000000-0000-4000-8000-000000000000";
    const body = Buffer.from(JSON.stringify(wire), "utf8").toString("base64url");
    await expectRefused(codec.verify(`v1.${body}${state.slice(state.lastIndexOf("."))}`));
  });

  it("malformed, empty and oversized states are refused", async () => {
    const codec = createHoldStateCodec({ secret: SECRET, credential: CRED_A });
    await expectRefused(codec.verify(""));
    await expectRefused(codec.verify("not a state"));
    await expectRefused(codec.verify("v1..."));
    await expectRefused(codec.verify("v1." + "A".repeat(MAX_REQUEST_STATE_LENGTH)));
    await expectRefused(codec.verify(42 as unknown as string));
  });

  it("an expired state is refused", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = new Date("2026-11-02T14:00:00Z");
    vi.setSystemTime(start);
    const codec = createHoldStateCodec({ secret: SECRET, credential: CRED_A });
    const state = await codec.mint(HOLD_ID);
    vi.setSystemTime(new Date(start.getTime() + 59 * 60_000));
    await expect(codec.verify(state)).resolves.toMatchObject({ holdId: HOLD_ID });
    vi.setSystemTime(new Date(start.getTime() + 61 * 60_000));
    await expectRefused(codec.verify(state));
  });

  it("a sibling, padded or whitespace variant of the MAC is refused (one string per mint)", async () => {
    const codec = createHoldStateCodec({ secret: SECRET, credential: CRED_A });
    const state = await codec.mint(HOLD_ID);
    await expect(codec.verify(state)).resolves.toMatchObject({ holdId: HOLD_ID });
    const sibling = siblingOfLast(state);
    expect(sibling).not.toBe(state);
    // The sibling decodes to the same 32 MAC bytes, so only the canonical check refuses it.
    const mac = (s: string) => Buffer.from(s.slice(s.lastIndexOf(".") + 1), "base64url");
    expect(mac(sibling).equals(mac(state))).toBe(true);
    await expectRefused(codec.verify(sibling));
    await expectRefused(codec.verify(state + "="));
    await expectRefused(codec.verify(state + "=="));
    const dot = state.lastIndexOf(".");
    await expectRefused(codec.verify(`${state.slice(0, dot + 10)} ${state.slice(dot + 10)}`));
    await expectRefused(codec.verify(`${state.slice(0, dot + 10)}
${state.slice(dot + 10)}`));
    await expectRefused(codec.verify(` ${state}`));
    await expectRefused(codec.verify(`${state} `));
    await expectRefused(codec.verify(state.slice(0, -1)));
    await expectRefused(codec.verify(state.replace(/^v1\./, "V1.")));
  });

  it("two bearers of one grant both verify; another grant is refused", async () => {
    // The HTTP factory builds one server per request with the grant id its auth resolved, so a
    // token refreshed while the hold is open still opens the state (bearers are placeholders).
    const grantOf = new Map<string, CredentialRef>([
      ["placeholder-bearer-before-refresh", GRANT],
      ["placeholder-bearer-after-refresh", GRANT],
      ["placeholder-bearer-other-grant", { kind: "oauth_grant", id: CRED_B.id }],
    ]);
    const codecFor = (bearer: string) =>
      createHoldStateCodec({ secret: SECRET, credential: grantOf.get(bearer) as CredentialRef });
    const state = await codecFor("placeholder-bearer-before-refresh").mint(HOLD_ID);
    await expect(codecFor("placeholder-bearer-before-refresh").verify(state)).resolves.toMatchObject({ holdId: HOLD_ID });
    await expect(codecFor("placeholder-bearer-after-refresh").verify(state)).resolves.toMatchObject({ holdId: HOLD_ID });
    await expectRefused(codecFor("placeholder-bearer-other-grant").verify(state));
    // The same id under the other kind is another credential.
    await expectRefused(createHoldStateCodec({ secret: SECRET, credential: { kind: "agent_key", id: GRANT.id } }).verify(state));
  });

  it("another credential's state is refused, even under the same secret", async () => {
    const codecA = createHoldStateCodec({ secret: SECRET, credential: CRED_A });
    const codecB = createHoldStateCodec({ secret: SECRET, credential: CRED_B });
    const stateA = await codecA.mint(HOLD_ID);
    await expectRefused(codecB.verify(stateA));
    await expect(codecA.verify(stateA)).resolves.toMatchObject({ holdId: HOLD_ID });
  });
});

describe("checkPayload (decoded state handed over by the SDK seam)", () => {
  it("accepts exactly the payload verify returns", async () => {
    const codec = createHoldStateCodec({ secret: SECRET, credential: CRED_A });
    const payload = await codec.verify(await codec.mint(HOLD_ID));
    expect(codec.checkPayload({ ...payload })).toEqual(payload);
  });

  it("refuses extra or missing fields, a bad hold id, another hash and an implausible expiry", async () => {
    const codec = createHoldStateCodec({ secret: SECRET, credential: CRED_A });
    const good = await codec.verify(await codec.mint(HOLD_ID));
    const other = createHoldStateCodec({ secret: SECRET, credential: CRED_B });
    const now = Math.floor(Date.now() / 1000);
    expectRefusedSync(() => codec.checkPayload({ ...good, phone: "15550100042" }));
    expectRefusedSync(() => codec.checkPayload({ holdId: good.holdId, credentialHash: good.credentialHash }));
    expectRefusedSync(() => codec.checkPayload({ ...good, holdId: HOLD_ID.toUpperCase() }));
    expectRefusedSync(() => codec.checkPayload({ ...good, credentialHash: other.credentialHash }));
    expectRefusedSync(() => codec.checkPayload({ ...good, expiresAt: now - 1 }));
    expectRefusedSync(() => codec.checkPayload({ ...good, expiresAt: now + 10 * 3600 }));
    expectRefusedSync(() => codec.checkPayload({ ...good, expiresAt: String(good.expiresAt) }));
    expectRefusedSync(() => codec.checkPayload("v1.abc.def"));
    expectRefusedSync(() => codec.checkPayload(null));
    expectRefusedSync(() => codec.checkPayload([good]));
  });
});

describe("credential hash and construction", () => {
  it("is keyed, deterministic, per credential and per secret, and never the credential", () => {
    const a1 = hashCredential(SECRET, CRED_A);
    expect(hashCredential(SECRET, CRED_A)).toBe(a1);
    expect(a1).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(hashCredential(SECRET, CRED_B)).not.toBe(a1);
    expect(hashCredential(OTHER_SECRET, CRED_A)).not.toBe(a1);
    expect(a1).not.toContain(CRED_A.id);
    expect(hashCredential(SECRET, { kind: "oauth_grant", id: CRED_A.id })).not.toBe(a1);
    expect(createHoldStateCodec({ secret: SECRET, credential: CRED_A }).credentialHash).toBe(a1);
  });

  it("refuses a short secret and an empty credential", () => {
    expect(() => createHoldStateCodec({ secret: new Uint8Array(31), credential: CRED_A })).toThrow(RangeError);
    expect(() => createHoldStateCodec({ secret: SECRET, credential: { kind: "agent_key", id: "" } })).toThrow(TypeError);
    expect(() => hashCredential(new Uint8Array(8), CRED_A)).toThrow(RangeError);
  });

  it("refuses a bearer, an unknown kind or a malformed id where the credential id belongs", () => {
    const build = (credential: unknown) =>
      () => createHoldStateCodec({ secret: SECRET, credential: credential as CredentialRef });
    // Placeholder shapes only, no real secret: a bearer passed by mistake must fail loudly.
    expect(build({ kind: "agent_key", id: "zc_agent_" + "x".repeat(32) })).toThrow(TypeError);
    expect(build({ kind: "oauth_grant", id: "zc_int_placeholder" })).toThrow(TypeError);
    expect(build({ kind: "agent_key", id: "ZC_LIVE_placeholder" })).toThrow(TypeError);
    expect(build({ kind: "oauth_grant", id: "header.payload.signature" })).toThrow(TypeError);
    expect(build({ kind: "oauth_grant", id: "has space" })).toThrow(TypeError);
    expect(build({ kind: "oauth_grant", id: "a".repeat(129) })).toThrow(TypeError);
    expect(build({ kind: "bearer", id: CRED_A.id })).toThrow(TypeError);
    expect(build("test-credential-a")).toThrow(TypeError);
    expect(build(null)).toThrow(TypeError);
  });
});

describe("through the SDK seam (ServerOptions.requestState.verify)", () => {
  const ENVELOPE = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": {},
  };
  const HEADERS = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": "tools/call",
    "mcp-name": "probe",
  };

  /** One server per request, built for the credential the request carries (here fixed to A). */
  const buildHandler = (credential: CredentialRef, seen: unknown[]) =>
    createMcpHandler(
      () => {
        const codec = createHoldStateCodec({ secret: SECRET, credential });
        const server = new McpServer(
          { name: "state-test", version: "0.0.0" },
          { capabilities: { tools: {} }, requestState: { verify: (state: string, ctx: ServerContext) => codec.verify(state, ctx) } },
        );
        server.registerTool("probe", { description: "probe", inputSchema: z.object({}) }, async (_args, ctx) => {
          seen.push(ctx.mcpReq.requestState());
          return { content: [{ type: "text", text: "handler ran" }] };
        });
        return server;
      },
      { legacy: "stateless" },
    );

  const call = async (handler: ReturnType<typeof createMcpHandler>, requestState: string) => {
    const res = await handler.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "probe", arguments: {}, requestState, _meta: ENVELOPE },
        }),
      }),
    );
    return JSON.parse(await res.text()) as { result?: unknown; error?: { code: number; message: string } };
  };

  it("a valid state reaches the handler decoded; tampered, expired or foreign state answers -32602 first", async () => {
    const seen: unknown[] = [];
    const handler = buildHandler(CRED_A, seen);
    const codecA = createHoldStateCodec({ secret: SECRET, credential: CRED_A });
    const codecB = createHoldStateCodec({ secret: SECRET, credential: CRED_B });

    const ok = await call(handler, await codecA.mint(HOLD_ID));
    expect(ok.error).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ holdId: HOLD_ID, credentialHash: codecA.credentialHash });

    const stateA = await codecA.mint(HOLD_ID);
    for (const bad of [flipAt(stateA, 12), await codecB.mint(HOLD_ID), "v1.junk.junk"]) {
      const answer = await call(handler, bad);
      expect(answer.error?.code).toBe(-32602);
      expect(answer.error?.message).toBe(INVALID_REQUEST_STATE_MESSAGE);
    }

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() + 61 * 60_000));
    const expired = await call(handler, stateA);
    expect(expired.error?.code).toBe(-32602);
    expect(seen).toHaveLength(1);
  });
});

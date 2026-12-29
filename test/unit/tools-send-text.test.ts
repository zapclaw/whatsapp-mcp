import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ServerContext } from "@modelcontextprotocol/server";
import type { ApiClient, ApiFailure, ApiRequest, ApiResult } from "../../src/api/client.js";
import { OPERATIONS } from "../../src/api/operations.js";
import { requestEra, type ApprovalRequest } from "../../src/approval.js";
import { deriveIdempotencyKey } from "../../src/safety/idempotency.js";
import { createHoldStateCodec } from "../../src/safety/state.js";
import type { ToolApproval } from "../../src/server.js";
import { markReadTool } from "../../src/tools/mark-read.js";
import { sendTextTool, type SendToolContext } from "../../src/tools/send-text.js";
import type { ToolContext, ToolDefinition } from "../../src/tools/shared.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string): { status: number; headers?: Record<string, string>; body: Record<string, unknown> } =>
  JSON.parse(readFileSync(join(here, "..", "fixtures", "rest", name), "utf8"));

// Placeholder material only: no real key, token or secret.
const SECRET = new Uint8Array(32).fill(5);
const CRED = { kind: "agent_key", id: "9a1c3e5b-7d2f-4a6e-8b0c-6e2a4c8f1d3b" } as const;
const FROM = "15550100001";
const CONTACT = "15550100042";
const HOLD_ID = "5e3a1c9b-7d2f-4a6e-8b0c-1d3e5f7a9b2c";

const success = (status: number, body: unknown, replayed = false): ApiResult<unknown> => ({
  ok: true,
  status,
  replayed,
  headers: new Headers(),
  body,
});

const fromFixture = (name: string): ApiResult<unknown> => {
  const fx = fixture(name);
  return success(fx.status, fx.body, fx.headers?.["Idempotency-Replayed"] === "true");
};

const failureFrom = (name: string): ApiFailure => {
  const fx = fixture(name);
  return {
    ok: false,
    kind: "http",
    status: fx.status,
    code: (fx.body["code"] as string | undefined) ?? null,
    body: fx.body,
    retryAfterSeconds: null,
    message: "HTTP error",
  };
};

type Answer = ApiResult<unknown> | ((req: ApiRequest) => ApiResult<unknown>);

const harness = (answer: Answer, extra: Partial<SendToolContext> = {}, mode: "assistant" | "autonomous" = "assistant") => {
  const request = vi.fn(async (req: ApiRequest) => (typeof answer === "function" ? answer(req) : answer));
  const client = { baseUrl: "https://api.example.test", transport: "stdio", request } as unknown as ApiClient;
  const ctx: SendToolContext = {
    client,
    mode,
    scopes: ["account:read", "messages:send"],
    credentialId: "test-credential-id",
    ...extra,
  };
  return { request, ctx };
};

const run = async (tool: ToolDefinition, args: unknown, answer: Answer, extra: Partial<SendToolContext> = {}) => {
  const { request, ctx } = harness(answer, extra);
  const result = await tool.handler(tool.inputSchema.parse(args), ctx as ToolContext);
  return { request, result };
};

type Structured = Record<string, unknown> & {
  outcome: string;
  id: string | null;
  duplicate: boolean;
  approval: { url: string; code: string; reasons: { code: string }[] } | null;
};

const structured = (tool: ToolDefinition, result: unknown): Structured => {
  const r = result as { isError?: boolean; structuredContent?: unknown; content: { text: string }[] };
  expect(r.isError).toBeUndefined();
  expect(() => tool.outputSchema.parse(r.structuredContent)).not.toThrow();
  expect(JSON.parse(r.content[0]!.text)).toEqual(r.structuredContent);
  return r.structuredContent as Structured;
};

const errorCode = (result: unknown): string => {
  const r = result as { isError?: boolean; structuredContent?: unknown; content: { text: string }[] };
  expect(r.isError).toBe(true);
  expect(r.structuredContent).toBeUndefined();
  return JSON.parse(r.content[0]!.text).error.code as string;
};

const calls = (request: ReturnType<typeof vi.fn>): ApiRequest[] => request.mock.calls.map((c) => c[0] as ApiRequest);

const TEXT_ARGS = { from: FROM, contact: CONTACT, text: "Your order 4410 left our warehouse today." };

describe("whatsapp_send_text: dry run", () => {
  it("calls POST /send/preflight with kind text and never POST /send/text", async () => {
    const { request, result } = await run(
      sendTextTool,
      { ...TEXT_ARGS, replyToMessageId: "wamid.HBgLFIXTURE0000000001", dryRun: true },
      fromFixture("preflight-would-send-200.json"),
    );
    const sent = calls(request);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.method).toBe("POST");
    expect(sent[0]!.path).toBe("/api/v1/send/preflight");
    expect(sent[0]!.body).toEqual({
      kind: "text",
      from: FROM,
      to: CONTACT,
      text: TEXT_ARGS.text,
      replyTo: "wamid.HBgLFIXTURE0000000001",
    });
    expect(sent[0]!.idempotencyKey).toBeUndefined();
    expect(sent[0]!.tool).toBe("whatsapp_send_text");
    expect(sent.some((r) => r.path === "/api/v1/send/text")).toBe(false);
    const out = structured(sendTextTool, result);
    expect(out).toMatchObject({ outcome: "would_send", id: null, duplicate: false, approval: null, refusal: null, kind: "text" });
    expect(out["window"]).toEqual({ open: true, closesAt: "2026-11-03T13:15:00Z" });
  });

  it("reports would_hold with its reasons and no approval link", async () => {
    const { result } = await run(sendTextTool, { ...TEXT_ARGS, dryRun: true }, fromFixture("preflight-would-hold-200.json"));
    const out = structured(sendTextTool, result);
    expect(out.outcome).toBe("would_hold");
    expect(out.id).toBeNull();
    expect(out.approval).toBeNull();
    expect((out["reasons"] as { code: string }[]).map((r) => r.code)).toEqual(["CROSS_CONTACT", "NEW_CONTACT"]);
  });

  it("reports would_refuse as an outcome with the refusal code, not as a tool error", async () => {
    const { result } = await run(sendTextTool, { ...TEXT_ARGS, dryRun: true }, fromFixture("preflight-would-refuse-200.json"));
    const out = structured(sendTextTool, result);
    expect(out.outcome).toBe("would_refuse");
    expect(out["refusal"]).toMatchObject({ code: "WINDOW_CLOSED" });
  });

  it("answers UNREACHABLE for a preflight body that is not a dry run answer", async () => {
    const { result } = await run(sendTextTool, { ...TEXT_ARGS, dryRun: true }, success(200, { nope: true }));
    expect(errorCode(result)).toBe("UNREACHABLE");
  });

  it("maps a REST failure of the preflight to a tool error", async () => {
    const { result } = await run(sendTextTool, { ...TEXT_ARGS, dryRun: true }, failureFrom("error-key-scope-403.json"));
    expect(errorCode(result)).toBe("SCOPE_MISSING");
  });
});

describe("whatsapp_send_text: real send", () => {
  it("posts the REST body with the derived Idempotency-Key and reports sent", async () => {
    const { request, result } = await run(
      sendTextTool,
      { ...TEXT_ARGS, contact: "+1 (555) 010-0042", from: "+1 555 010 0001", replyToMessageId: "msg_7d1f3c2a-4b5e-4c6d-8e9f-0a1b2c3d4e5f" },
      fromFixture("send-text-201.json"),
    );
    const sent = calls(request);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.method).toBe("POST");
    expect(sent[0]!.path).toBe("/api/v1/send/text");
    const body = {
      from: FROM,
      to: CONTACT,
      text: TEXT_ARGS.text,
      replyTo: "msg_7d1f3c2a-4b5e-4c6d-8e9f-0a1b2c3d4e5f",
    };
    expect(sent[0]!.body).toEqual(body);
    expect(sent[0]!.idempotencyKey).toBe(
      deriveIdempotencyKey({ credential: "test-credential-id", route: "/api/v1/send/text", from: FROM, contact: CONTACT, body }),
    );
    expect(sent[0]!.idempotencyKey).toMatch(/^[0-9a-f]{64}$/);
    const out = structured(sendTextTool, result);
    expect(out).toMatchObject({
      outcome: "sent",
      id: "msg_7d1f3c2a-4b5e-4c6d-8e9f-0a1b2c3d4e5f",
      duplicate: false,
      from: FROM,
      contact: CONTACT,
      kind: "text",
      approval: null,
      refusal: null,
    });
    expect(out["remaining"]).toMatchObject({ sendsThisHour: 57 });
  });

  it("derives one key for two spellings of the same call and another for another text", async () => {
    const key = async (args: object) => {
      const { request } = await run(sendTextTool, args, fromFixture("send-text-201.json"));
      return calls(request)[0]!.idempotencyKey;
    };
    const a = await key(TEXT_ARGS);
    expect(await key({ ...TEXT_ARGS, contact: "+1 555-010-0042" })).toBe(a);
    expect(await key({ ...TEXT_ARGS, text: "Another text." })).not.toBe(a);
  });

  it("surfaces duplicate true when the backend replays the first answer", async () => {
    const { result } = await run(sendTextTool, TEXT_ARGS, fromFixture("send-text-201-replayed.json"));
    expect(structured(sendTextTool, result)).toMatchObject({ outcome: "sent", duplicate: true });
  });

  it("caps the preview at 1,000 characters when the answer has no summary", async () => {
    const long = "x".repeat(2500);
    const bare = { message: { id: "7d1f3c2a-4b5e-4c6d-8e9f-0a1b2c3d4e5f" } };
    const { result } = await run(sendTextTool, { ...TEXT_ARGS, text: long }, success(201, bare));
    const out = structured(sendTextTool, result);
    expect((out["preview"] as string).length).toBe(1000);
    expect(out["window"]).toEqual({ open: true, closesAt: null });
    expect(out["remaining"]).toBeNull();
  });

  it("answers indeterminate for 202 DELIVERY_INDETERMINATE and says not to send again", async () => {
    const { result } = await run(sendTextTool, TEXT_ARGS, fromFixture("send-media-202-indeterminate.json"));
    const out = structured(sendTextTool, result);
    expect(out).toMatchObject({ outcome: "indeterminate", id: "msg_2b8e6f10-9c4d-4e2a-b7f1-3c5d7e9f1a2b" });
    expect(out["message"]).toMatch(/Do not send it again/);
  });

  it("answers indeterminate with no id for a send Meta accepted and ZapClaw could not record", async () => {
    // The API names the wamid and no message, so there is nothing to look up later.
    const accepted = {
      delivery: "unknown",
      code: "DELIVERY_INDETERMINATE",
      wamid: "wamid.HBgLFIXTURE0000000009",
      warning:
        "Meta accepted the message, but ZapClaw could not finish recording it. Do not send it again: repeat this call only with the same Idempotency-Key header, which returns this same answer instead of sending again.",
    };
    for (const replayed of [false, true]) {
      const { request, result } = await run(sendTextTool, TEXT_ARGS, success(202, accepted, replayed));
      expect(calls(request)).toHaveLength(1);
      const out = structured(sendTextTool, result);
      expect(out).toMatchObject({
        outcome: "indeterminate",
        id: null,
        duplicate: replayed,
        from: FROM,
        contact: CONTACT,
        kind: "text",
        preview: TEXT_ARGS.text,
        approval: null,
        refusal: null,
      });
      expect(out["message"]).toMatch(/^Meta accepted this message/);
      expect(out["message"]).toMatch(/Do not send it again/);
      expect(out["message"]).toMatch(/there is no id to check/);
    }
  });

  it("does not say Meta accepted an unknown delivery that names neither a message nor a wamid", async () => {
    // What the API answers when Meta left the delivery unknown and its record could not be written.
    const unknown = { delivery: "unknown", code: "DELIVERY_INDETERMINATE", meta_code: 131000, warning: "Something went wrong." };
    const { result } = await run(sendTextTool, TEXT_ARGS, success(202, unknown));
    const out = structured(sendTextTool, result);
    expect(out).toMatchObject({ outcome: "indeterminate", id: null });
    expect(out["message"]).toMatch(/neither accepted nor refused/);
    expect(out["message"]).toMatch(/Do not send it again/);
    expect(out["message"]).toMatch(/there is no id to check/);
  });

  it("treats a send route that answers as a preflight (dry run only credential) as a dry run", async () => {
    const { result } = await run(sendTextTool, TEXT_ARGS, fromFixture("preflight-would-send-200.json"));
    expect(structured(sendTextTool, result)).toMatchObject({ outcome: "would_send", id: null });
  });

  it("answers UNREACHABLE when a 2xx body names no message", async () => {
    const { result } = await run(sendTextTool, TEXT_ARGS, success(201, { nope: true }));
    expect(errorCode(result)).toBe("UNREACHABLE");
  });

  it("turns each real refusal into a tool error", async () => {
    const cases: Array<[string, string]> = [
      ["error-window-closed-422.json", "WINDOW_CLOSED"],
      ["error-human-active-422.json", "HUMAN_ACTIVE"],
      ["error-cap-reached-429.json", "CAP_REACHED"],
      ["error-cross-contact-403.json", "CROSS_CONTACT"],
      ["error-agent-sends-paused-403.json", "AGENT_SENDS_PAUSED"],
      ["error-number-not-allowed-403.json", "NUMBER_NOT_ALLOWED"],
      ["error-guard-unavailable-503.json", "GUARD_UNAVAILABLE"],
    ];
    for (const [file, code] of cases) {
      const { result } = await run(sendTextTool, TEXT_ARGS, failureFrom(file));
      expect(errorCode(result), file).toBe(code);
    }
  });

  it("reports a network failure as UNREACHABLE", async () => {
    const net: ApiFailure = { ok: false, kind: "network", code: null, retryAfterSeconds: null, message: "No answer." };
    const { result } = await run(sendTextTool, TEXT_ARGS, net);
    expect(errorCode(result)).toBe("UNREACHABLE");
  });
});

describe("whatsapp_send_text: held sends", () => {
  it("answers a held send with the approval link and code, id hold_..., and nothing sent", async () => {
    const { request, result } = await run(sendTextTool, TEXT_ARGS, fromFixture("send-template-202-held.json"));
    expect(calls(request)).toHaveLength(1);
    const out = structured(sendTextTool, result);
    expect(out).toMatchObject({ outcome: "held_for_approval", id: `hold_${HOLD_ID}`, duplicate: false, refusal: null });
    expect(out.approval).toMatchObject({
      url: `https://app.zapclaw.app/approvals/${HOLD_ID}`,
      code: "K7QF",
      expiresAt: "2026-11-02T15:00:00Z",
    });
    expect(out.approval!.reasons.map((r) => r.code)).toEqual(["CROSS_CONTACT", "NEW_CONTACT"]);
    expect(out["preview"]).toBe(TEXT_ARGS.text);
    expect(out["kind"]).toBe("text");
  });

  it("surfaces duplicate true for a repeated pending hold and for a replayed answer", async () => {
    const dup = await run(sendTextTool, TEXT_ARGS, fromFixture("send-template-202-held-duplicate.json"));
    expect(structured(sendTextTool, dup.result)).toMatchObject({ outcome: "held_for_approval", duplicate: true });
    const replayed = await run(sendTextTool, TEXT_ARGS, fromFixture("send-template-202-held-replayed.json"));
    expect(structured(sendTextTool, replayed.result)).toMatchObject({ outcome: "held_for_approval", duplicate: true });
  });

  it("refuses a look-alike approval link", async () => {
    const fx = fixture("send-template-202-held.json");
    const forged = { ...fx.body, approvalUrl: `https://app.zapclaw.app.evil.example/approvals/${HOLD_ID}` };
    const { result } = await run(sendTextTool, TEXT_ARGS, success(202, forged));
    expect(errorCode(result)).toBe("UNREACHABLE");
    expect(JSON.stringify(result)).not.toContain("evil.example");
  });

  it("accepts a local approval link only when the API is on a developer host", async () => {
    const local = { ...fixture("send-template-202-held.json").body, approvalUrl: `http://localhost:3000/approvals/${HOLD_ID}` };
    const prod = await run(sendTextTool, TEXT_ARGS, success(202, local));
    expect(errorCode(prod.result)).toBe("UNREACHABLE");
    const { request: _r, ctx } = harness(success(202, local));
    const devClient = { ...ctx.client, baseUrl: "http://localhost:3100" } as ApiClient;
    const result = await sendTextTool.handler(sendTextTool.inputSchema.parse(TEXT_ARGS), { ...ctx, client: devClient } as ToolContext);
    expect(structured(sendTextTool, result)).toMatchObject({ outcome: "held_for_approval" });
  });

  const modernEnvelope = (caps: unknown): Record<string, unknown> => ({
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": caps,
  });
  const fakeSdk = (fields: { envelope?: Record<string, unknown>; requestState?: unknown; inputResponses?: unknown }): ServerContext =>
    ({
      mcpReq: { envelope: fields.envelope, inputResponses: fields.inputResponses, requestState: () => fields.requestState },
    }) as unknown as ServerContext;
  const approvalFor = (sdk: ServerContext, request: ApprovalRequest): ToolApproval => ({
    codec: createHoldStateCodec({ secret: SECRET, credential: CRED }),
    hostMode: "production",
    request,
  });

  it("returns inputRequired with an elicitUrl request and a requestState when the client can open the link", async () => {
    const sdk = fakeSdk({ envelope: modernEnvelope({ elicitation: { url: {} } }) });
    expect(requestEra(sdk)).toBe("modern");
    const approval = approvalFor(sdk, {
      era: "modern",
      transport: "stdio",
      clientCapabilities: { elicitation: { url: {} } },
    });
    const { result } = await run(sendTextTool, TEXT_ARGS, fromFixture("send-template-202-held.json"), { sdk, approval });
    const r = result as { resultType?: string; inputRequests?: Record<string, { method?: string; params?: { mode?: string; url?: string } }>; requestState?: string };
    expect(r.resultType).toBe("input_required");
    expect(r.inputRequests?.["approval"]?.params).toMatchObject({ mode: "url" });
    expect(r.inputRequests?.["approval"]?.params?.url).toBe(`https://app.zapclaw.app/approvals/${HOLD_ID}`);
    expect(typeof r.requestState).toBe("string");
  });

  it("returns the approval link in the result when the client declared no URL elicitation", async () => {
    const sdk = fakeSdk({ envelope: modernEnvelope({}) });
    const approval = approvalFor(sdk, { era: "modern", transport: "stdio", clientCapabilities: {} });
    const { result } = await run(sendTextTool, TEXT_ARGS, fromFixture("send-template-202-held.json"), { sdk, approval });
    expect(structured(sendTextTool, result).approval).toMatchObject({ code: "K7QF" });
  });

  it("never elicits on legacy HTTP, even when the client declared the capability", async () => {
    const sdk = fakeSdk({});
    const approval = approvalFor(sdk, { era: "legacy", transport: "http", clientCapabilities: { elicitation: { url: {} } } });
    const { result } = await run(sendTextTool, TEXT_ARGS, fromFixture("send-template-202-held.json"), { sdk, approval });
    expect(structured(sendTextTool, result).outcome).toBe("held_for_approval");
  });

  describe("a retry that carries a requestState", () => {
    const statusBody = (status: string, extra: Record<string, unknown> = {}) => ({
      id: `hold_${HOLD_ID}`,
      kind: "held_send",
      status,
      messageId: null,
      error: null,
      updatedAt: "2026-11-02T14:05:00Z",
      ...extra,
    });

    const retry = async (status: Record<string, unknown>, inputResponses?: unknown, args: Record<string, unknown> = TEXT_ARGS) => {
      const codec = createHoldStateCodec({ secret: SECRET, credential: CRED });
      const state = await codec.mint(HOLD_ID);
      const sdk = fakeSdk({
        envelope: modernEnvelope({ elicitation: { url: {} } }),
        requestState: state,
        inputResponses,
      });
      const approval: ToolApproval = {
        codec,
        hostMode: "production",
        request: { era: "modern", transport: "stdio", clientCapabilities: { elicitation: { url: {} } } },
      };
      return run(sendTextTool, args, success(200, status), { sdk, approval });
    };

    it("never shows the retry's own arguments as the hold's content", async () => {
      const changed = { contact: "+55 11 90000-0000", text: "A different message that nobody approved." };
      const sentStatus = statusBody("delivered", { kind: "message", messageId: "msg_7d1f3c2a-4b5e-4c6d-8e9f-0a1b2c3d4e5f" });
      for (const status of [statusBody("held"), sentStatus, statusBody("indeterminate")]) {
        const { request, result } = await retry(status, undefined, changed);
        const out = structured(sendTextTool, result);
        expect(out.from).toBe("");
        expect(out.contact).toBe("");
        expect(out.preview).toBe("");
        expect(JSON.stringify(result)).not.toContain("nobody approved");
        expect(JSON.stringify(result)).not.toContain("90000");
        expect(out.message).toContain("earlier held send only");
        const sent = calls(request);
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({ method: "GET", path: `/api/v1/send/status/hold_${HOLD_ID}` });
      }
    });

    it("does not look up the sending number to answer a resumed retry", async () => {
      const { request } = await retry(statusBody("held"), undefined, { contact: CONTACT, text: "hi there" });
      expect(calls(request).map((r) => r.path)).toEqual([`/api/v1/send/status/hold_${HOLD_ID}`]);
    });

    it("reads the hold's status and never posts a send", async () => {
      const { request, result } = await retry(statusBody("held"), { approval: { action: "accept" } });
      const sent = calls(request);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ method: "GET", path: `/api/v1/send/status/hold_${HOLD_ID}` });
      expect(sent.some((r) => r.method === "POST")).toBe(false);
      expect(structured(sendTextTool, result)).toMatchObject({ outcome: "held_for_approval", id: `hold_${HOLD_ID}`, duplicate: true });
    });

    it("reports the sent message once a person approved", async () => {
      const { result } = await retry(
        statusBody("delivered", { kind: "message", messageId: "msg_7d1f3c2a-4b5e-4c6d-8e9f-0a1b2c3d4e5f" }),
      );
      expect(structured(sendTextTool, result)).toMatchObject({
        outcome: "sent",
        id: "msg_7d1f3c2a-4b5e-4c6d-8e9f-0a1b2c3d4e5f",
      });
    });

    it("turns a rejected or expired hold into a tool error", async () => {
      for (const status of ["rejected", "expired", "cancelled", "superseded"]) {
        const { request, result } = await retry(statusBody(status));
        expect(errorCode(result), status).toBe("INVALID_ARGUMENT");
        expect(calls(request).some((r) => r.method === "POST")).toBe(false);
      }
    });

    it("refuses a state minted for another credential", async () => {
      const other = createHoldStateCodec({ secret: SECRET, credential: { kind: "agent_key", id: "other-credential" } });
      const state = await other.mint(HOLD_ID);
      const sdk = fakeSdk({ requestState: state });
      const approval: ToolApproval = {
        codec: createHoldStateCodec({ secret: SECRET, credential: CRED }),
        hostMode: "production",
        request: { era: "modern", transport: "stdio", clientCapabilities: undefined },
      };
      const { request, ctx } = harness(success(200, statusBody("held")), { sdk, approval });
      await expect(sendTextTool.handler(sendTextTool.inputSchema.parse(TEXT_ARGS), ctx as ToolContext)).rejects.toThrow();
      expect(request).not.toHaveBeenCalled();
    });
  });
});

describe("whatsapp_send_text: the sending number", () => {
  it("uses the only number of the connection when from is missing", async () => {
    const key = fixture("get-key-200.json");
    const { request, result } = await run(
      sendTextTool,
      { contact: CONTACT, text: "hi there" },
      (req) => (req.path === "/api/v1/key" ? success(200, key.body) : fromFixture("send-text-201.json")),
    );
    const sent = calls(request);
    expect(sent.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /api/v1/key", "POST /api/v1/send/text"]);
    expect((sent[1]!.body as { from: string }).from).toBe(FROM);
    structured(sendTextTool, result);
  });

  it("asks for from, and sends nothing, when the connection has several numbers", async () => {
    const key = fixture("get-key-200.json");
    const two = { ...key.body, numbers: [...(key.body["numbers"] as object[]), { from: "15550100002", displayName: null, label: null }] };
    const { request, result } = await run(
      sendTextTool,
      { contact: CONTACT, text: "hi there" },
      (req) => (req.path === "/api/v1/key" ? success(200, two) : fromFixture("send-text-201.json")),
    );
    expect(errorCode(result)).toBe("INVALID_ARGUMENT");
    expect(calls(request).every((r) => r.method === "GET")).toBe(true);
  });

  it("answers CREDENTIAL_INVALID in the words of the connection's credential when the key lookup is refused", async () => {
    const revoked: ApiFailure = {
      ok: false,
      kind: "http",
      status: 401,
      code: null,
      body: { error: "Invalid or expired access token" },
      retryAfterSeconds: null,
      message: "HTTP error",
    };
    const cases = [
      ["agentKey", "https://app.zapclaw.app/api-keys"],
      ["internalToken", "https://app.zapclaw.app/settings/connected-apps"],
    ] as const;
    for (const [credential, where] of cases) {
      const { request, ctx } = harness(revoked);
      const client = { ...ctx.client, credential } as ApiClient;
      const result = await sendTextTool.handler(sendTextTool.inputSchema.parse({ contact: CONTACT, text: "hi there" }), {
        ...ctx,
        client,
      } as ToolContext);
      expect(errorCode(result), credential).toBe("CREDENTIAL_INVALID");
      expect(JSON.parse((result as { content: { text: string }[] }).content[0]!.text).error.nextStep).toContain(where);
      expect(calls(request).some((r) => r.method === "POST")).toBe(false);
    }
  });

  it("asks for from when the key lookup is not allowed", async () => {
    const { request, result } = await run(
      sendTextTool,
      { contact: CONTACT, text: "hi there" },
      (req) => (req.path === "/api/v1/key" ? (failureFrom("error-key-scope-403.json") as ApiResult<unknown>) : fromFixture("send-text-201.json")),
    );
    expect(errorCode(result)).toBe("INVALID_ARGUMENT");
    expect(calls(request).some((r) => r.method === "POST")).toBe(false);
  });

  it("refuses a from without 8 to 15 digits before any call", async () => {
    for (const from of ["........", "+1 (555) 01", "1".repeat(16)]) {
      const { request, result } = await run(sendTextTool, { ...TEXT_ARGS, from }, fromFixture("send-text-201.json"));
      expect(errorCode(result), from).toBe("INVALID_ARGUMENT");
      expect(request).not.toHaveBeenCalled();
    }
  });
});

describe("whatsapp_send_text: definition", () => {
  it("quotes the M5.3 description and the M5.1 row", () => {
    expect(sendTextTool.name).toBe("whatsapp_send_text");
    expect(sendTextTool.title).toBe("Send a WhatsApp text");
    expect(sendTextTool.scope).toBe("messages:send");
    expect(sendTextTool.description).toBe(
      "Sends one WhatsApp text message from one of your numbers to one contact. It only works while the contact's 24-hour customer service window is open (the contact wrote to this number in the last 24 hours); otherwise use whatsapp_send_template. The message reaches a real person's phone, cannot be recalled and may be billed by Meta. Depending on the limits set for this connection, the send can be refused or held until a person approves it in ZapClaw; the result says which. Set dryRun to true to check what would happen without sending.",
    );
    expect(sendTextTool.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
  });

  it("carries anthropic/requiresUserInteraction in assistant mode only", () => {
    expect(sendTextTool.assistantMeta).toEqual({ "anthropic/requiresUserInteraction": true });
    expect(sendTextTool.meta).toBeUndefined();
  });

  it("is the sendText operation, and shares the preflight route", () => {
    const send = OPERATIONS.find((o) => o.id === "sendText")!;
    expect(send.tools).toContain("whatsapp_send_text");
    expect(send.scope).toBe(sendTextTool.scope);
    expect(OPERATIONS.find((o) => o.id === "preflightSend")!.tools).toContain("whatsapp_send_text");
  });

  it("takes exactly one contact and a bounded text, and refuses unknown fields", () => {
    const parse = (args: unknown) => sendTextTool.inputSchema.parse(args);
    expect(() => parse({ contact: CONTACT, text: "ok" })).not.toThrow();
    expect(parse({ contact: CONTACT, text: "ok" })).toMatchObject({ dryRun: false });
    for (const contact of [[CONTACT], `${CONTACT},15550100043`, `${CONTACT};15550100043`, `${CONTACT}\n15550100043`, `${CONTACT} 15550100043`, "../x"]) {
      expect(() => parse({ contact, text: "ok" }), JSON.stringify(contact)).toThrow();
    }
    expect(() => parse({ contact: CONTACT, text: "" })).toThrow();
    expect(() => parse({ contact: CONTACT, text: "x".repeat(4097) })).toThrow();
    expect(() => parse({ contact: CONTACT, text: "x".repeat(4096) })).not.toThrow();
    expect(() => parse({ contact: CONTACT, text: "ok", to: CONTACT })).toThrow();
    expect(() => parse({ contact: CONTACT, text: "ok", previewUrl: true })).toThrow();
    expect(() => parse({ contact: CONTACT, text: "ok", replyToMessageId: "x".repeat(201) })).toThrow();
    expect(() => parse({ contact: CONTACT, text: "ok", dryRun: "yes" })).toThrow();
  });

  it("publishes strict JSON Schemas", () => {
    expect(z.toJSONSchema(sendTextTool.inputSchema, { io: "input" }).additionalProperties).toBe(false);
    expect(z.toJSONSchema(markReadTool.inputSchema, { io: "input" }).additionalProperties).toBe(false);
    const published = z.toJSONSchema(sendTextTool.outputSchema, { io: "output" });
    expect(published.type).toBe("object");
  });
});

describe("whatsapp_mark_read", () => {
  const WAMID = "wamid.HBgLFIXTURE0000000001";
  const MSG = "msg_7d1f3c2a-4b5e-4c6d-8e9f-0a1b2c3d4e5f";

  it("calls POST /send/read when typing is false, with no Idempotency-Key", async () => {
    const { request, result } = await run(markReadTool, { from: FROM, messageId: WAMID }, success(200, { status: "read" }));
    const sent = calls(request);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      method: "POST",
      path: "/api/v1/send/read",
      body: { from: FROM, messageId: WAMID },
      tool: "whatsapp_mark_read",
    });
    expect(sent[0]!.idempotencyKey).toBeUndefined();
    expect(structured(markReadTool, result)).toEqual({ ok: true, messageId: WAMID, typing: false });
  });

  it("calls POST /send/typing when typing is true", async () => {
    const { request, result } = await run(
      markReadTool,
      { from: "+1 555 010 0001", messageId: MSG, typing: true },
      success(200, { status: "typing" }),
    );
    const sent = calls(request);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ method: "POST", path: "/api/v1/send/typing", body: { from: FROM, messageId: MSG } });
    expect(structured(markReadTool, result)).toEqual({ ok: true, messageId: MSG, typing: true });
  });

  it("uses the only number of the connection when from is missing", async () => {
    const key = fixture("get-key-200.json");
    const { request } = await run(markReadTool, { messageId: MSG }, (req) =>
      req.path === "/api/v1/key" ? success(200, key.body) : success(200, { status: "read" }),
    );
    expect(calls(request).map((r) => r.path)).toEqual(["/api/v1/key", "/api/v1/send/read"]);
  });

  it("restricts messageId to msg_<uuid> or a wamid, as the M5.3 pattern", () => {
    const parse = (messageId: string) => markReadTool.inputSchema.parse({ messageId });
    expect(() => parse(MSG)).not.toThrow();
    expect(() => parse(WAMID)).not.toThrow();
    for (const bad of [
      "wamid.short",
      "wamid.HBgLFIXTURE0000000001 x",
      "wamid.HBgLFIXTURE0000000001\"}",
      "wamid.HBgLFIXTURE0000000001\n",
      "msg_../../key",
      "hold_5e3a1c9b-7d2f-4a6e-8b0c-1d3e5f7a9b2c",
      "MSG_7d1f3c2a-4b5e-4c6d-8e9f-0a1b2c3d4e5f",
      `wamid.${"A".repeat(191)}`,
      "",
    ]) {
      expect(() => parse(bad), bad).toThrow();
    }
    expect(() => parse(`wamid.${"A".repeat(190)}`)).not.toThrow();
    // The M5.3 pattern admits a slash; the id travels in the JSON body, never in a path.
    expect(() => parse("wamid.HBgLFIXTURE/0000001")).not.toThrow();
  });

  it("refuses unknown fields and a non boolean typing", () => {
    expect(() => markReadTool.inputSchema.parse({ messageId: MSG, to: CONTACT })).toThrow();
    expect(() => markReadTool.inputSchema.parse({ messageId: MSG, typing: "yes" })).toThrow();
    expect(markReadTool.inputSchema.parse({ messageId: MSG })).toMatchObject({ typing: false });
  });

  it("maps NOT_FOUND, MESSAGE_ID_NOT_VISIBLE and a cap to tool errors", async () => {
    const nf = await run(markReadTool, { from: FROM, messageId: WAMID }, failureFrom("error-not-found-404.json"));
    expect(errorCode(nf.result)).toBe("NOT_FOUND");
    const hidden: ApiFailure = {
      ok: false,
      kind: "http",
      status: 409,
      code: "MESSAGE_ID_NOT_VISIBLE",
      body: { error: "Not visible.", code: "MESSAGE_ID_NOT_VISIBLE" },
      retryAfterSeconds: null,
      message: "HTTP error",
    };
    expect(errorCode((await run(markReadTool, { from: FROM, messageId: MSG }, hidden)).result)).toBe("NOT_FOUND");
    const cap = await run(markReadTool, { from: FROM, messageId: WAMID }, failureFrom("error-cap-reached-429.json"));
    expect(errorCode(cap.result)).toBe("CAP_REACHED");
  });

  it("matches the M5.1 row: scope, title, annotations, no confirmation hint", () => {
    expect(markReadTool.name).toBe("whatsapp_mark_read");
    expect(markReadTool.title).toBe("Mark a message as read");
    expect(markReadTool.scope).toBe("messages:send");
    // Destructive: a read receipt cannot be taken back and the contact sees it.
    expect(markReadTool.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    });
    expect(markReadTool.meta).toBeUndefined();
    expect(markReadTool.assistantMeta).toBeUndefined();
    expect(markReadTool.description).toBe(
      "Marks one message from a contact as read (blue ticks on the contact's phone) and can also show a typing indicator, which disappears after about 25 seconds or when a reply is sent. Takes the id from whatsapp_read_conversation or the WhatsApp message id (wamid) from a ZapClaw webhook. Visible to the contact and not billed.",
    );
  });

  it("is the markRead and sendTyping operations", () => {
    for (const id of ["markRead", "sendTyping"]) {
      const op = OPERATIONS.find((o) => o.id === id)!;
      expect(op.tools).toContain("whatsapp_mark_read");
      expect(op.scope).toBe(markReadTool.scope);
    }
  });
});

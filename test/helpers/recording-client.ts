/**
 * Test helper: an `ApiClient` that records every request a tool makes and answers from the REST
 * fixtures of `test/fixtures/rest` (plan M15.2, MCP-080).
 *
 * The contract tests call each tool with this client in place of the real one, then check what was
 * recorded against `openapi/openapi.yaml` (test/helpers/openapi.ts). The client never opens a socket.
 *
 * ANSWERS. By default a request is answered with the first success fixture of the operation it
 * reaches (found by method and path against the spec). The operations that have no success fixture
 * (mark read, typing) and the sends that share the text fixture get the small bodies built here, and
 * the contract tests validate those too, so a default can never be the thing that hides a drift.
 * A test that needs another answer passes `respond`: it sees the request and the operation id, and
 * returns an `ApiResult`, or undefined to fall back to the default.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { ApiClient, ApiFailure, ApiRequest, ApiResult } from "../../src/api/client.js";
import { PACKAGE_ROOT, findRoute } from "./openapi.js";

export const FIXTURE_DIR = join(PACKAGE_ROOT, "test", "fixtures", "rest");

/** One file of test/fixtures/rest. */
export interface RestFixture {
  readonly file: string;
  readonly operationId: string;
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly description: string;
  readonly body: unknown;
}

/** Reads every fixture of test/fixtures/rest, sorted by file name. */
export const loadFixtures = (): RestFixture[] =>
  readdirSync(FIXTURE_DIR)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((file) => ({ file, ...(JSON.parse(readFileSync(join(FIXTURE_DIR, file), "utf8")) as Omit<RestFixture, "file">) }));

/** One fixture by file name; throws when it does not exist. */
export const fixtureNamed = (file: string): RestFixture => {
  const found = loadFixtures().find((f) => f.file === file);
  if (found === undefined) throw new Error(`No fixture ${file}`);
  return found;
};

/** A deep copy, so a test can change a body without touching the shared fixture. */
export const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** A success answer the way the real client returns it. */
export const successResult = (status: number, body: unknown, headers: Record<string, string> = {}): ApiResult<unknown> => ({
  ok: true,
  status,
  replayed: headers["Idempotency-Replayed"] === "true",
  headers: new Headers(headers),
  body,
});

/** A non-2xx answer the way the real client reports it. */
export const failureResult = (status: number, body: unknown, headers: Record<string, string> = {}): ApiFailure => {
  const code = typeof body === "object" && body !== null && typeof (body as { code?: unknown }).code === "string" ? (body as { code: string }).code : null;
  const retryAfter = /^\d{1,5}$/.test(headers["Retry-After"] ?? "") ? Number.parseInt(headers["Retry-After"] as string, 10) : null;
  return {
    ok: false,
    kind: "http",
    status,
    code,
    body,
    headers: new Headers(headers),
    retryAfterSeconds: retryAfter,
    message: `The server answered ${status}.`,
  };
};

/** The result a fixture stands for: a success below 400, an http failure from 400. */
export const resultOf = (fixture: RestFixture): ApiResult<unknown> =>
  fixture.status < 400
    ? successResult(fixture.status, clone(fixture.body), fixture.headers ?? {})
    : failureResult(fixture.status, clone(fixture.body), fixture.headers ?? {});

/**
 * The success bodies of operations with no success fixture. The send routes reuse the text 201
 * fixture with the kind of the request, the read and typing routes answer the status words of the
 * spec's own examples.
 */
export const syntheticSuccess = (operationId: string, request: ApiRequest): { status: number; body: unknown } | null => {
  switch (operationId) {
    case "markRead":
      return { status: 200, body: { status: "read" } };
    case "sendTyping":
      return { status: 200, body: { status: "typing" } };
    case "sendTemplate":
    case "sendMedia": {
      const base = clone(fixtureNamed("send-text-201.json").body) as {
        message: Record<string, unknown>;
        agent: Record<string, unknown>;
      };
      const sent = (request.body ?? {}) as Record<string, unknown>;
      base.agent["kind"] = operationId === "sendTemplate" ? "template" : "media";
      base.message["type"] = operationId === "sendTemplate" ? "template" : String(sent["type"] ?? "image");
      base.message["templateName"] = operationId === "sendTemplate" ? (sent["templateName"] ?? null) : null;
      base.message["content"] = null;
      base.message["contentStored"] = false;
      base.message["to"] = sent["to"] ?? base.message["to"];
      base.agent["from"] = sent["from"] ?? base.agent["from"];
      base.agent["contact"] = sent["to"] ?? base.agent["contact"];
      base.agent["preview"] = operationId === "sendTemplate" ? `Template ${String(sent["templateName"])}` : "A media file";
      return { status: 201, body: base };
    }
    default:
      return null;
  }
};

/** Operations with several success fixtures: the one the default answer uses. */
const PREFERRED_FIXTURE: Readonly<Record<string, string>> = {
  preflightSend: "preflight-would-send-200.json",
  getSendStatus: "get-send-status-message-200.json",
  checkContact: "check-contact-200.json",
};

/** What the default answerer returns for an operation id, or undefined when nothing fits. */
export const defaultAnswer = (operationId: string, request: ApiRequest): ApiResult<unknown> | undefined => {
  const preferred = PREFERRED_FIXTURE[operationId];
  const success = loadFixtures().find((f) =>
    preferred !== undefined
      ? f.file === preferred
      : f.operationId === operationId && f.status >= 200 && f.status < 300 && f.status !== 202,
  );
  if (success !== undefined && operationId !== "sendTemplate" && operationId !== "sendMedia") return resultOf(success);
  const made = syntheticSuccess(operationId, request);
  return made === null ? undefined : successResult(made.status, made.body);
};

export interface RecordedCall {
  readonly request: ApiRequest;
  /** The operationId the request reaches in the spec, or null when no route matches. */
  readonly operationId: string | null;
}

export type Responder = (request: ApiRequest, operationId: string | null) => ApiResult<unknown> | undefined;

export interface RecordingClient extends ApiClient {
  /** Every request, in call order. */
  readonly calls: RecordedCall[];
}

/** A client that records calls and answers with `respond`, then with the fixture defaults. */
export const createRecordingClient = (respond?: Responder): RecordingClient => {
  const calls: RecordedCall[] = [];
  const request = async <T = unknown>(req: ApiRequest): Promise<ApiResult<T>> => {
    const route = findRoute(req.method, req.path);
    const operationId = route === null ? null : route.operation.id;
    calls.push({ request: req, operationId });
    const answer = respond?.(req, operationId) ?? (operationId === null ? undefined : defaultAnswer(operationId, req));
    if (answer === undefined) {
      return {
        ok: false,
        kind: "network",
        code: null,
        retryAfterSeconds: null,
        message: "The recording client has no answer for this request.",
      };
    }
    return answer as ApiResult<T>;
  };
  return { baseUrl: "https://api.example.test", transport: "stdio", request, calls };
};

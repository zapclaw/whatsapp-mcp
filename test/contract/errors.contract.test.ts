/**
 * Contract test 4 (plan M9 and M15.2 item 3, MCP-080): every 4xx and 5xx that `openapi/openapi.yaml`
 * declares for an operation the package uses has a mapping in `src/errors.ts`.
 *
 * Three levels, each stricter than the one before:
 * 1. every declared error status of a used operation has at least one row in the table;
 * 2. every error code the spec names in the text of such a response (or in the operation text, next
 *    to its status) has its own (status, code) row, so it never drops to the status class fallback;
 * 3. every error fixture of test/fixtures/rest maps to the tool error code it should, and the result
 *    is the shape of plan M9: `isError`, the error JSON as text, no structured content.
 * The Meta codes of the table are checked against the spec text, and an unknown code always lands on
 * a row, never on an exception.
 */
import { describe, expect, it } from "vitest";
import { OPERATIONS } from "../../src/api/operations.js";
import {
  FALLBACK_CODES,
  MAPPED_ERROR_CODES,
  MAPPED_META_CODES,
  MAPPED_REST_PAIRS,
  isMappedPair,
  mapApiFailure,
} from "../../src/errors.js";
import { OPENAPI_PATH, specOperation, type SpecOperation } from "../helpers/openapi.js";
import { failureResult, loadFixtures, resultOf } from "../helpers/recording-client.js";
import { readFileSync } from "node:fs";

/** Codes the table maps that the pinned openapi.yaml does not name anywhere. */
const NAMED_BY_THE_BACKEND_ONLY: readonly string[] = [
  "TEMPLATE_SYNCING",
  "MARKETING_MESSAGES_UNAVAILABLE",
  "MARKETING_FILTERED_BY_META",
];

const CODE_WORD = /\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b|\b(message_quota_exceeded|credit_balance_depleted)\b/g;

/** Words that look like codes but are outcomes or enum values, never error codes of a response. */
const NOT_AN_ERROR_CODE: ReadonlySet<string> = new Set(["DELIVERY_INDETERMINATE"]);

const codesIn = (text: string): string[] =>
  [...text.matchAll(CODE_WORD)].map((m) => (m[1] ?? m[2]) as string).filter((code) => !NOT_AN_ERROR_CODE.has(code));

const used: SpecOperation[] = OPERATIONS.map((op) => specOperation(op.id));
const errorResponses = used.flatMap((op) => op.responses.filter((r) => r.status >= 400).map((r) => ({ op, response: r })));

describe("declared error statuses have a mapping", () => {
  it("finds error responses to check", () => {
    expect(errorResponses.length).toBeGreaterThan(40);
    const statuses = new Set(errorResponses.map(({ response }) => response.status));
    for (const status of [400, 401, 402, 403, 404, 409, 422, 429, 502, 503]) expect(statuses.has(status), `a ${status}`).toBe(true);
  });

  for (const { op, response } of errorResponses) {
    it(`${op.id} ${response.status}: the status has a row`, () => {
      expect(MAPPED_REST_PAIRS.some((pair) => pair.status === response.status)).toBe(true);
    });
  }

  it("answers every declared status, with or without a code, with a row of the table", () => {
    for (const { op, response } of errorResponses) {
      for (const code of [undefined, "SOME_NEW_CODE_OF_THE_BACKEND"]) {
        const body = code === undefined ? { error: "x" } : { error: "x", code };
        const mapped = mapApiFailure(failureResult(response.status, body));
        expect(MAPPED_ERROR_CODES, `${op.id} ${response.status} ${code ?? "no code"}`).toContain(mapped.code);
        expect(mapped.result.isError).toBe(true);
      }
    }
  });

  it("falls back by status class: 4xx to INVALID_ARGUMENT, 5xx to UNREACHABLE", () => {
    expect(FALLBACK_CODES).toEqual({ "4xx": "INVALID_ARGUMENT", "5xx": "UNREACHABLE" });
    expect(mapApiFailure(failureResult(418, { error: "x", code: "UNHEARD_OF" })).code).toBe("INVALID_ARGUMENT");
    expect(mapApiFailure(failureResult(504, { error: "x", code: "UNHEARD_OF" })).code).toBe("UNREACHABLE");
  });
});

describe("every error code the spec names has its own row", () => {
  const named = new Map<string, { status: number; code: string; where: string }>();
  for (const { op, response } of errorResponses) {
    for (const code of codesIn(response.description)) {
      named.set(`${response.status} ${code}`, { status: response.status, code, where: `${op.id} response` });
    }
  }
  for (const op of used) {
    for (const match of op.description.matchAll(/\b([45]\d\d)\s+(?:code\s+)?([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/g)) {
      const status = Number.parseInt(match[1] as string, 10);
      const code = match[2] as string;
      if (!NOT_AN_ERROR_CODE.has(code)) named.set(`${status} ${code}`, { status, code, where: `${op.id} description` });
    }
  }

  it("finds the codes of the plan M9 table among them", () => {
    const codes = new Set([...named.values()].map((n) => n.code));
    for (const code of [
      "KEY_SCOPE",
      "WINDOW_CLOSED",
      "TEMPLATE_NOT_APPROVED",
      "TEMPLATE_VARIABLES_INVALID",
      "CONTACT_OPTED_OUT",
      "MARKETING_HELD_BY_META",
      "HUMAN_ACTIVE",
      "CROSS_CONTACT",
      "NEW_CONTACT",
      "MARKETING_OUTSIDE_WINDOW",
      "TEMPLATE_MOSTLY_VARIABLES",
      "CAP_REACHED",
      "AGENT_SENDS_PAUSED",
      "NUMBER_NOT_ALLOWED",
      "NUMBER_RESTRICTED",
      "NUMBER_QUALITY_LOW",
      "NUMBER_NOT_REGISTERED",
      "ACCESS_TOKEN_INVALID",
      "message_quota_exceeded",
      "IDEMPOTENCY_IN_PROGRESS",
      "GUARD_UNAVAILABLE",
      "INVALID_ARGUMENT",
      "NOT_FOUND",
    ]) {
      expect(codes.has(code), `${code} is named in the spec`).toBe(true);
    }
  });

  for (const [key, { status, code, where }] of named) {
    it(`${key} (${where}) is mapped`, () => {
      expect(isMappedPair(status, code), `${status} ${code} has a row`).toBe(true);
    });
  }
});

describe("the error table", () => {
  it("covers the codes of plan M9", () => {
    for (const code of [
      "KEY_SETUP",
      "SCOPE_MISSING",
      "WINDOW_CLOSED",
      "TEMPLATE_NOT_APPROVED",
      "TEMPLATE_NOT_FOUND",
      "TEMPLATE_VARIABLES_INVALID",
      "CONTACT_OPTED_OUT",
      "MARKETING_HELD_BY_META",
      "HUMAN_ACTIVE",
      "CROSS_CONTACT",
      "NEW_CONTACT",
      "MARKETING_OUTSIDE_WINDOW",
      "TEMPLATE_MOSTLY_VARIABLES",
      "CAP_REACHED",
      "AGENT_SENDS_PAUSED",
      "NUMBER_NOT_ALLOWED",
      "NUMBER_RESTRICTED",
      "NUMBER_QUALITY_LOW",
      "NUMBER_NOT_REGISTERED",
      "ACCESS_TOKEN_INVALID",
      "QUOTA_EXCEEDED",
      "CREDIT_DEPLETED",
      "RATE_LIMITED",
      "IDEMPOTENCY_IN_PROGRESS",
      "GUARD_UNAVAILABLE",
      "UNREACHABLE",
      "INVALID_ARGUMENT",
      "NOT_FOUND",
    ]) {
      expect(MAPPED_ERROR_CODES, code).toContain(code);
    }
    expect(new Set(MAPPED_ERROR_CODES).size).toBe(MAPPED_ERROR_CODES.length);
  });

  it("lists no (status, code) pair twice", () => {
    const seen = new Set<string>();
    for (const pair of MAPPED_REST_PAIRS) {
      const key = `${pair.status} ${pair.code ?? "(none)"}`;
      expect(seen.has(key), `${key} listed twice`).toBe(false);
      seen.add(key);
    }
  });

  it("maps each Meta code to one tool code, and names only codes the spec text knows", () => {
    const text = readFileSync(OPENAPI_PATH, "utf8");
    // Meta codes that the spec spells next to the REST code (CODE (131049)) must agree with the table.
    for (const [metaCode, toolCode] of Object.entries(MAPPED_META_CODES)) {
      expect(MAPPED_ERROR_CODES, `${metaCode} becomes a known tool code`).toContain(toolCode);
      for (const match of text.matchAll(new RegExp(`([A-Z][A-Z_]+) \(${metaCode}\)`, "g"))) {
        const pairs = MAPPED_REST_PAIRS.filter((pair) => pair.code === match[1]);
        expect(pairs.length, `${match[1]} (${metaCode}) has a row`).toBeGreaterThan(0);
      }
    }
    const missing = [
      ...new Set(MAPPED_REST_PAIRS.flatMap((pair) => (pair.code !== null && !text.includes(pair.code) ? [pair.code] : []))),
    ];
    // The backend answers these (backend/src/services/metaService.js) and the table maps them, but the
    // pinned spec does not name them yet. Pinned both ways: when the spec gains the code, remove it here.
    expect(missing).toEqual(NAMED_BY_THE_BACKEND_ONLY);
  });
});

describe("error fixtures map to the tool error code of plan M9", () => {
  const EXPECTED: Readonly<Record<string, string>> = {
    "error-agent-credential-required-403.json": "KEY_SETUP",
    "error-agent-sends-paused-403.json": "AGENT_SENDS_PAUSED",
    "error-cap-reached-429.json": "CAP_REACHED",
    "error-cross-contact-403.json": "CROSS_CONTACT",
    "error-guard-unavailable-503.json": "GUARD_UNAVAILABLE",
    "error-human-active-422.json": "HUMAN_ACTIVE",
    "error-key-expired-401.json": "CREDENTIAL_INVALID",
    "error-key-scope-403.json": "SCOPE_MISSING",
    "error-marketing-held-by-meta-400.json": "MARKETING_HELD_BY_META",
    "error-not-found-404.json": "NOT_FOUND",
    "error-number-not-allowed-403.json": "NUMBER_NOT_ALLOWED",
    "error-template-variables-invalid-400.json": "TEMPLATE_VARIABLES_INVALID",
    "error-window-closed-422.json": "WINDOW_CLOSED",
  };
  const fixtures = loadFixtures().filter((f) => f.status >= 400);

  it("has an expectation for every error fixture and no other", () => {
    expect(fixtures.map((f) => f.file).sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  for (const fixture of fixtures) {
    it(`${fixture.file}`, () => {
      const result = resultOf(fixture);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      const code = (fixture.body as { code?: string }).code ?? null;
      expect(isMappedPair(fixture.status, code), `${fixture.status} ${code} has its own row`).toBe(true);
      const mapped = mapApiFailure(result);
      expect(mapped.code).toBe(EXPECTED[fixture.file]);
      // The shape of plan M9: a tool result with isError and the error as text, never structured content.
      expect(mapped.result.isError).toBe(true);
      expect(mapped.result).not.toHaveProperty("structuredContent");
      const text = JSON.parse(mapped.result.content[0].text) as { error: Record<string, unknown> };
      expect(Object.keys(text)).toEqual(["error"]);
      expect(text.error["code"]).toBe(mapped.code);
      expect(typeof text.error["message"]).toBe("string");
      expect(typeof text.error["retryable"]).toBe("boolean");
      expect(typeof text.error["nextStep"]).toBe("string");
    });
  }

  it("reads the retry time of a cap from the body", () => {
    const fixture = fixtures.find((f) => f.file === "error-cap-reached-429.json");
    const result = resultOf(fixture as NonNullable<typeof fixture>);
    if (result.ok) throw new Error("expected a failure");
    const mapped = mapApiFailure(result);
    expect(mapped.body.error.retryable).toBe(true);
    expect(mapped.body.error.retryAfter).toBeDefined();
  });
});

import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ApiFailure } from "../../src/api/client.js";
import {
  FALLBACK_CODES,
  MAPPED_ERROR_CODES,
  MAPPED_META_CODES,
  MAPPED_REST_PAIRS,
  isMappedPair,
  keySetupError,
  mapApiFailure,
  toolError,
} from "../../src/errors.js";

const NOW = new Date("2026-11-02T12:00:00.000Z");
const now = () => NOW;

const failure = (
  status: number,
  code: string | null,
  body: Record<string, unknown> = {},
  retryAfterSeconds: number | null = null,
): ApiFailure => ({
  ok: false,
  kind: "http",
  status,
  code,
  body: code === null ? body : { code, ...body },
  retryAfterSeconds,
  message: "HTTP error",
});

const parse = (text: string) => JSON.parse(text) as { error: Record<string, unknown> };

describe("tool error shape", () => {
  it("is an isError result with the error JSON as text and no structuredContent", () => {
    const mapped = mapApiFailure(failure(403, "KEY_SCOPE", { scope: "messages:send" }), { now });
    expect(mapped.result.isError).toBe(true);
    expect("structuredContent" in mapped.result).toBe(false);
    expect(mapped.result.content).toHaveLength(1);
    const body = parse(mapped.result.content[0].text);
    expect(Object.keys(body)).toEqual(["error"]);
    expect(body.error).toMatchObject({ code: "SCOPE_MISSING", retryable: false });
    expect(typeof body.error.message).toBe("string");
    expect(String(body.error.nextStep)).toContain("messages:send");
    expect("retryAfter" in body.error).toBe(false);
  });

  it("never carries a dash character", () => {
    for (const code of MAPPED_ERROR_CODES) {
      for (const credential of ["agentKey", "internalToken"] as const) {
        const text = toolError(code, { credential }).result.content[0].text;
        expect(text).not.toMatch(new RegExp(String.fromCharCode(91, 0x2013, 0x2014, 93)));
      }
    }
  });
});

describe("every code of the M9 table", () => {
  const cases: ReadonlyArray<[string, ApiFailure, string, boolean]> = [
    ["KEY_SETUP", failure(403, "AGENT_CREDENTIAL_REQUIRED"), "KEY_SETUP", false],
    ["SCOPE_MISSING", failure(403, "KEY_SCOPE"), "SCOPE_MISSING", false],
    ["CLIENT_ARCHIVED", failure(403, "CLIENT_ARCHIVED"), "CLIENT_ARCHIVED", false],
    ["CLIENT_SUSPENDED", failure(403, "CLIENT_SUSPENDED"), "CLIENT_SUSPENDED", false],
    ["WINDOW_CLOSED", failure(422, "WINDOW_CLOSED"), "WINDOW_CLOSED", false],
    ["TEMPLATE_NOT_APPROVED", failure(400, "TEMPLATE_NOT_APPROVED"), "TEMPLATE_NOT_APPROVED", false],
    ["TEMPLATE_NOT_FOUND", failure(400, "TEMPLATE_NOT_FOUND"), "TEMPLATE_NOT_FOUND", false],
    ["TEMPLATE_VARIABLES_INVALID", failure(400, "TEMPLATE_VARIABLES_INVALID"), "TEMPLATE_VARIABLES_INVALID", false],
    ["CONTACT_OPTED_OUT", failure(400, "CONTACT_OPTED_OUT"), "CONTACT_OPTED_OUT", false],
    ["TEMPLATE_SYNCING", failure(503, "TEMPLATE_SYNCING"), "TEMPLATE_SYNCING", true],
    ["MARKETING_HELD_BY_META", failure(400, "MARKETING_HELD_BY_META"), "MARKETING_HELD_BY_META", true],
    ["MARKETING_MESSAGES_UNAVAILABLE", failure(400, "MARKETING_MESSAGES_UNAVAILABLE"), "MARKETING_MESSAGES_UNAVAILABLE", false],
    ["MARKETING_FILTERED_BY_META", failure(400, "MARKETING_FILTERED_BY_META"), "MARKETING_FILTERED_BY_META", false],
    ["HUMAN_ACTIVE", failure(422, "HUMAN_ACTIVE"), "HUMAN_ACTIVE", true],
    ["CROSS_CONTACT", failure(403, "CROSS_CONTACT"), "CROSS_CONTACT", true],
    ["NEW_CONTACT", failure(403, "NEW_CONTACT"), "NEW_CONTACT", false],
    ["MARKETING_OUTSIDE_WINDOW", failure(403, "MARKETING_OUTSIDE_WINDOW"), "MARKETING_OUTSIDE_WINDOW", false],
    ["TEMPLATE_MOSTLY_VARIABLES", failure(403, "TEMPLATE_MOSTLY_VARIABLES"), "TEMPLATE_MOSTLY_VARIABLES", false],
    ["CAP_REACHED", failure(429, "CAP_REACHED"), "CAP_REACHED", true],
    ["AGENT_SENDS_PAUSED client", failure(403, "AGENT_SENDS_PAUSED"), "AGENT_SENDS_PAUSED", false],
    ["AGENT_SENDS_PAUSED platform", failure(503, "AGENT_SENDS_PAUSED"), "AGENT_SENDS_PAUSED", false],
    ["NUMBER_NOT_ALLOWED", failure(403, "NUMBER_NOT_ALLOWED"), "NUMBER_NOT_ALLOWED", false],
    ["NUMBER_RESTRICTED dated", failure(403, "NUMBER_RESTRICTED", { restrictedUntil: "2026-11-05T00:00:00Z" }), "NUMBER_RESTRICTED", true],
    ["NUMBER_QUALITY_LOW", failure(403, "NUMBER_QUALITY_LOW", { rating: "RED" }), "NUMBER_QUALITY_LOW", false],
    ["NUMBER_NOT_REGISTERED", failure(400, "NUMBER_NOT_REGISTERED"), "NUMBER_NOT_REGISTERED", false],
    ["ACCESS_TOKEN_INVALID (Meta 190)", failure(401, "ACCESS_TOKEN_INVALID"), "ACCESS_TOKEN_INVALID", false],
    ["QUOTA_EXCEEDED", failure(402, "message_quota_exceeded"), "QUOTA_EXCEEDED", false],
    ["CREDIT_DEPLETED", failure(402, "credit_balance_depleted"), "CREDIT_DEPLETED", false],
    ["RATE_LIMITED", failure(429, null, {}, 7), "RATE_LIMITED", true],
    ["IDEMPOTENCY_IN_PROGRESS", failure(409, "IDEMPOTENCY_IN_PROGRESS"), "IDEMPOTENCY_IN_PROGRESS", true],
    ["GUARD_UNAVAILABLE", failure(503, "GUARD_UNAVAILABLE"), "GUARD_UNAVAILABLE", true],
    ["UNREACHABLE", failure(503, null), "UNREACHABLE", true],
    ["INVALID_ARGUMENT", failure(400, "INVALID_ARGUMENT", { error: "contact is required" }), "INVALID_ARGUMENT", false],
    ["NOT_FOUND", failure(404, "NOT_FOUND"), "NOT_FOUND", false],
  ];

  it.each(cases)("%s", (_name, input, code, retryable) => {
    const mapped = mapApiFailure(input, { now });
    expect(mapped.code).toBe(code);
    expect(mapped.result.isError).toBe(true);
    expect("structuredContent" in mapped.result).toBe(false);
    const body = parse(mapped.result.content[0].text);
    expect(body.error.code).toBe(code);
    expect(body.error.retryable).toBe(retryable);
    expect(String(body.error.message).length).toBeGreaterThan(0);
    expect(String(body.error.nextStep).length).toBeGreaterThan(0);
    expect(String(body.error.nextStep)).not.toMatch(/[{}]/);
  });

  it("covers every code of the table with at least one case", () => {
    const covered = new Set(cases.map((c) => c[2]));
    for (const code of MAPPED_ERROR_CODES) {
      if (code === "CREDENTIAL_INVALID") continue;
      expect(covered.has(code), code).toBe(true);
    }
  });
});

describe("Meta codes", () => {
  it("190 becomes ACCESS_TOKEN_INVALID as a tool error, never an HTTP status", () => {
    const mapped = mapApiFailure(failure(401, "ACCESS_TOKEN_INVALID", { metaCode: 190 }), { now });
    expect(mapped.code).toBe("ACCESS_TOKEN_INVALID");
    expect(mapped.surface).toBe("tool_error");
    expect(mapped.result.isError).toBe(true);
    expect(String(parse(mapped.result.content[0].text).error.nextStep)).toContain("reconnect");
  });

  it("131049 becomes MARKETING_HELD_BY_META retryable after 24 hours", () => {
    const mapped = mapApiFailure(failure(400, "MARKETING_HELD_BY_META", { metaCode: 131049 }), { now });
    const error = parse(mapped.result.content[0].text).error;
    expect(error.code).toBe("MARKETING_HELD_BY_META");
    expect(error.retryable).toBe(true);
    expect(error.retryAfter).toBe("2026-11-03T12:00:00.000Z");
    expect(String(error.nextStep)).toContain("2026-11-03T12:00:00.000Z");
  });

  it("131050 becomes CONTACT_OPTED_OUT", () => {
    expect(mapApiFailure(failure(400, "CONTACT_OPTED_OUT", { metaCode: 131050 })).code).toBe("CONTACT_OPTED_OUT");
  });

  it("131063 says who accepts Meta's terms and where, whole, although the REST text is cut", () => {
    const action =
      "Meta takes the marketing templates of this account only through its Marketing Messages API, which needs the business to accept its terms. If that is not done, someone with full control of the business portfolio accepts them in WhatsApp Manager, in Overview, under Alerts. Then send again.";
    const { error } = mapApiFailure(
      failure(400, "MARKETING_MESSAGES_UNAVAILABLE", { error: `Marketing templates are off for this account. ${action}`, meta_code: 131063 }),
    ).body;
    expect(error.nextStep).toBe(action);
    expect(error.message).toMatch(/^Marketing templates are off for this account\./);
    expect(error.message).not.toContain("Then send again.");
    expect(error.retryable).toBe(false);
  });

  it("131066 is about one template: no retry time, unlike 131049", () => {
    const { error } = mapApiFailure(failure(400, "MARKETING_FILTERED_BY_META", { meta_code: 131066 }), { now }).body;
    expect(error.nextStep).toContain("Do not repeat the same template to this person right away.");
    expect(error.retryable).toBe(false);
    expect("retryAfter" in error).toBe(false);
  });

  it("134101 is a template still in preparation, not an API out of reach: nothing was sent, wait a few minutes", () => {
    const mapped = mapApiFailure(failure(503, "TEMPLATE_SYNCING", { meta_code: 134101 }));
    expect(mapped.code).toBe("TEMPLATE_SYNCING");
    expect(mapped.body.error.nextStep).toContain("Nothing was sent. Send it again in a few minutes.");
    expect(mapped.body.error.retryable).toBe(true);
  });

  it("a Meta code under an unknown REST code maps by the Meta code", () => {
    expect(mapApiFailure(failure(400, "SOMETHING_NEW", { metaCode: 131050 })).code).toBe("CONTACT_OPTED_OUT");
    expect(mapApiFailure(failure(400, "SOMETHING_NEW", { meta: { code: 131049 } })).code).toBe("MARKETING_HELD_BY_META");
  });

  it("exports the Meta code table", () => {
    expect(MAPPED_META_CODES[190]).toBe("ACCESS_TOKEN_INVALID");
    expect(MAPPED_META_CODES[131049]).toBe("MARKETING_HELD_BY_META");
    expect(MAPPED_META_CODES[131050]).toBe("CONTACT_OPTED_OUT");
  });
});

describe("ACCOUNT_RESTRICTED and the credential", () => {
  it("403 ACCOUNT_RESTRICTED without a date is NUMBER_RESTRICTED and not retryable", () => {
    const mapped = mapApiFailure(failure(403, "ACCOUNT_RESTRICTED"), { now });
    const error = parse(mapped.result.content[0].text).error;
    expect(error.code).toBe("NUMBER_RESTRICTED");
    expect(error.retryable).toBe(false);
    expect("retryAfter" in error).toBe(false);
  });

  it("403 ACCOUNT_RESTRICTED with an end date is retryable at that time", () => {
    const mapped = mapApiFailure(failure(403, "ACCOUNT_RESTRICTED", { restrictedUntil: "2026-11-09T08:00:00Z" }), { now });
    const error = parse(mapped.result.content[0].text).error;
    expect(error.retryable).toBe(true);
    expect(error.retryAfter).toBe("2026-11-09T08:00:00.000Z");
    expect(String(error.nextStep)).toContain("2026-11-09T08:00:00.000Z");
  });

  it("403 KEY_SCOPE is a tool error, never a 403", () => {
    const mapped = mapApiFailure(failure(403, "KEY_SCOPE", { scope: "contacts:read" }));
    expect(mapped.code).toBe("SCOPE_MISSING");
    expect(mapped.surface).toBe("tool_error");
    expect(mapped.result.isError).toBe(true);
    expect(JSON.stringify(mapped.body)).not.toMatch(/"status"/);
  });

  it("401 ACCESS_TOKEN_INVALID is a tool error while a plain 401 is the credential surface", () => {
    expect(mapApiFailure(failure(401, "ACCESS_TOKEN_INVALID")).surface).toBe("tool_error");
    for (const code of [null, "KEY_EXPIRED", "KEY_IN_URL"]) {
      const mapped = mapApiFailure(failure(401, code));
      expect(mapped.code).toBe("CREDENTIAL_INVALID");
      expect(mapped.surface).toBe("credential");
      expect(mapped.result.isError).toBe(true);
    }
  });

  it("KEY_SETUP is the package surface", () => {
    const mapped = keySetupError();
    expect(mapped.code).toBe("KEY_SETUP");
    expect(mapped.surface).toBe("package");
    expect(String(mapped.body.error.nextStep)).toContain("ZAPCLAW_API_KEY_FILE");
  });
});

describe("retry time", () => {
  it("RATE_LIMITED reads Retry-After seconds", () => {
    const error = mapApiFailure(failure(429, null, {}, 12), { now }).body.error;
    expect(error.retryAfter).toBe(12);
    expect(error.nextStep).toBe("Wait 12 seconds.");
  });

  it("RATE_LIMITED without a time still maps and says to wait", () => {
    const error = mapApiFailure(failure(429, null), { now }).body.error;
    expect(error.code).toBe("RATE_LIMITED");
    expect("retryAfter" in error).toBe(false);
    expect(error.nextStep).not.toMatch(/[{}]/);
  });

  it("CAP_REACHED reads retryAfter from the body and fills the placeholders", () => {
    const error = mapApiFailure(
      failure(429, "CAP_REACHED", { scope: "connection", cap: "sendsPerDay", limit: 50, retryAfter: "2026-11-03T00:00:00Z" }),
      { now },
    ).body.error;
    expect(error.retryAfter).toBe("2026-11-03T00:00:00.000Z");
    expect(error.nextStep).toBe("The connection cap sendsPerDay of 50 is reached; it resets at 2026-11-03T00:00:00.000Z.");
  });

  it("CAP_REACHED falls back to the Retry-After header as a time", () => {
    const error = mapApiFailure(failure(429, "CAP_REACHED", {}, 3600), { now }).body.error;
    expect(error.retryAfter).toBe("2026-11-02T13:00:00.000Z");
  });

  it("HUMAN_ACTIVE reads until", () => {
    const error = mapApiFailure(failure(422, "HUMAN_ACTIVE", { until: "2026-11-02T15:30:00Z" }), { now }).body.error;
    expect(error.retryAfter).toBe("2026-11-02T15:30:00.000Z");
    expect(error.retryable).toBe(true);
  });
});

describe("placeholders and message text", () => {
  it("takes placeholders from the tool arguments when the body lacks them", () => {
    const error = mapApiFailure(failure(403, "KEY_SCOPE"), { args: { scope: "templates:read" } }).body.error;
    expect(error.nextStep).toContain("templates:read");
  });

  it("uses the REST error text as the message, cleaned and cut", () => {
    const long = `bad\u0000 ${"x".repeat(1000)}`;
    const error = mapApiFailure(failure(400, "INVALID_ARGUMENT", { error: long }), { now }).body.error;
    expect(String(error.message).length).toBeLessThanOrEqual(300);
    expect(String(error.message)).not.toMatch(/[\u0000-\u001f]/);
  });

  it("INVALID_ARGUMENT shows the field level text as the next step", () => {
    const error = mapApiFailure(failure(400, "INVALID_ARGUMENT", { error: "contact must be digits" })).body.error;
    expect(error.nextStep).toBe("contact must be digits");
  });

  it("fills the template variable details from a details object", () => {
    const error = mapApiFailure(
      failure(400, "TEMPLATE_VARIABLES_INVALID", { details: { variable: "2", problem: "too long", maxLength: 60 } }),
    ).body.error;
    expect(error.nextStep).toContain("variable 2 is invalid (too long)");
    expect(error.nextStep).toContain("60 characters");
  });

  it("toolError builds a package side error and refuses unknown codes", () => {
    const mapped = toolError("INVALID_ARGUMENT", { message: "contact is not a phone number" });
    expect(mapped.body.error.message).toBe("contact is not a phone number");
    expect(() => toolError("NOPE")).toThrow(TypeError);
  });
});

describe("fallbacks by status class", () => {
  it("5xx with an unknown code is UNREACHABLE and retryable", () => {
    const error = mapApiFailure(failure(500, "BOOM")).body.error;
    expect(error.code).toBe(FALLBACK_CODES["5xx"]);
    expect(error.retryable).toBe(true);
  });

  it("4xx with an unknown code is INVALID_ARGUMENT and not retryable", () => {
    for (const status of [400, 404, 409, 418, 422]) {
      const error = mapApiFailure(failure(status, "WHO_KNOWS")).body.error;
      expect(error.code, String(status)).toBe(FALLBACK_CODES["4xx"]);
      expect(error.retryable).toBe(false);
    }
  });

  it("network, timeout and unreadable answers are UNREACHABLE", () => {
    for (const kind of ["timeout", "network", "invalid_body", "too_large", "aborted"] as const) {
      const input: ApiFailure = { ok: false, kind, code: null, retryAfterSeconds: null, message: "x" };
      const mapped = mapApiFailure(input);
      expect(mapped.code, kind).toBe("UNREACHABLE");
      expect(mapped.body.error.retryable).toBe(true);
    }
  });

  it("an unexpected body shape does not throw", () => {
    for (const body of [null, "text", 42, [1, 2], { details: "x" }]) {
      const input: ApiFailure = { ok: false, kind: "http", status: 400, code: null, body, retryAfterSeconds: null, message: "x" };
      expect(mapApiFailure(input).code).toBe("INVALID_ARGUMENT");
    }
  });
});

describe("billing and client limit texts", () => {
  /** Every text of every row, for both kinds of credential. */
  const allTexts = (): string[] =>
    MAPPED_ERROR_CODES.flatMap((code) =>
      (["agentKey", "internalToken"] as const).flatMap((credential) => {
        const { message, nextStep } = toolError(code, { credential }).body.error;
        return [message, nextStep];
      }),
    );

  it("no text of the table offers an upgrade", () => {
    for (const text of allTexts()) expect(text).not.toMatch(/upgrade/i);
  });

  it("QUOTA_EXCEEDED points to the dashboard and keeps its own message over the REST text", () => {
    const error = mapApiFailure(
      failure(402, "message_quota_exceeded", {
        error: "You have used all the messages included in your plan. Upgrade to keep sending.",
        used: 1000,
        included: 1000,
      }),
    ).body.error;
    expect(error.code).toBe("QUOTA_EXCEEDED");
    expect(error.message).toBe("The plan's allowance is used up.");
    expect(error.nextStep).toBe(
      "The plan's message allowance for this period is used up. The account owner can see the options in the ZapClaw dashboard.",
    );
  });

  it("CREDIT_DEPLETED has its own next step and keeps its own message over the REST text", () => {
    const error = mapApiFailure(
      failure(402, "credit_balance_depleted", { error: "Your prepaid balance is used up. Add credit to keep sending." }),
    ).body.error;
    expect(error.code).toBe("CREDIT_DEPLETED");
    expect(error.message).toBe("The credit balance is used up.");
    expect(error.nextStep).toBe("The prepaid credit is used up. The account owner can see the balance in the ZapClaw dashboard.");
    expect(error.nextStep).not.toBe(toolError("QUOTA_EXCEEDED").body.error.nextStep);
  });

  it("403 CLIENT_SUSPENDED, a client over the plan's client limit, is its own code and not QUOTA_EXCEEDED", () => {
    expect(isMappedPair(403, "CLIENT_SUSPENDED")).toBe(true);
    const mapped = mapApiFailure(failure(403, "CLIENT_SUSPENDED", { error: "This client is suspended: the plan has no room for it" }));
    expect(mapped.code).toBe("CLIENT_SUSPENDED");
    expect(mapped.surface).toBe("tool_error");
    expect(mapped.body.error).toEqual({
      code: "CLIENT_SUSPENDED",
      message: "This client is suspended: the plan has no room for it",
      retryable: false,
      nextStep:
        "This client is suspended because the organization is over its plan's client limit; the account owner can see why in the ZapClaw dashboard.",
    });
    expect(toolError("CLIENT_SUSPENDED").body.error.message).toBe("This client is suspended: the plan has no room for it.");
  });
});

describe("texts of an OAuth connection", () => {
  const CONNECTED_APPS = "https://app.zapclaw.app/settings/connected-apps";
  const viaOAuth = (input: ApiFailure): ApiFailure => ({ ...input, credential: "internalToken" });

  it("SCOPE_MISSING tells an OAuth connection to sign in again and points to Connected apps", () => {
    const error = mapApiFailure(viaOAuth(failure(403, "KEY_SCOPE", { scope: "conversations:read" }))).body.error;
    expect(error.code).toBe("SCOPE_MISSING");
    expect(error.nextStep).toBe(
      `This connection lacks the scope conversations:read; sign in to ZapClaw again from the MCP client and allow that permission. Connected apps at ${CONNECTED_APPS} shows what each connection may do.`,
    );
    expect(error.nextStep).not.toMatch(/\bkey\b/);
  });

  it("SCOPE_MISSING without a scope falls back to the OAuth text, never the key's", () => {
    const error = mapApiFailure(viaOAuth(failure(403, "KEY_SCOPE"))).body.error;
    expect(error.nextStep).toBe(
      `This connection lacks a scope this tool needs; sign in to ZapClaw again from the MCP client and allow that permission. Connected apps at ${CONNECTED_APPS} shows what each connection may do.`,
    );
  });

  it("SCOPE_MISSING keeps the key's text for an agent key and for a failure that names no credential", () => {
    const agentKey = { ...failure(403, "KEY_SCOPE", { scope: "messages:send" }), credential: "agentKey" as const };
    for (const input of [agentKey, failure(403, "KEY_SCOPE", { scope: "messages:send" })]) {
      expect(mapApiFailure(input).body.error.nextStep).toBe(
        "This connection lacks the scope messages:send; the account owner can add it to the key.",
      );
    }
  });

  it("toolError takes the kind of credential of the connection", () => {
    expect(toolError("SCOPE_MISSING", { values: { scope: "account:read" }, credential: "internalToken" }).body.error.nextStep).toContain(
      CONNECTED_APPS,
    );
    expect(toolError("SCOPE_MISSING", { values: { scope: "account:read" } }).body.error.nextStep).toBe(
      "This connection lacks the scope account:read; the account owner can add it to the key.",
    );
  });

  it("CREDENTIAL_INVALID tells an OAuth connection to sign in again, not to make a key", () => {
    const mapped = mapApiFailure(viaOAuth(failure(401, null, { error: "Invalid or expired access token" })));
    expect(mapped.code).toBe("CREDENTIAL_INVALID");
    expect(mapped.body.error.message).toBe("Invalid or expired access token");
    expect(mapped.body.error.nextStep).toBe(
      `Sign in to ZapClaw again from the MCP client. Connected apps are managed at ${CONNECTED_APPS}.`,
    );
    const built = toolError("CREDENTIAL_INVALID", { credential: "internalToken" }).body.error;
    expect(built.message).toBe("This OAuth connection was revoked or has expired.");
    expect(built.nextStep).not.toMatch(/api-keys/);
    expect(toolError("CREDENTIAL_INVALID").body.error.nextStep).toContain("https://app.zapclaw.app/api-keys");
  });

  it("a row without OAuth texts reads the same for both kinds of credential", () => {
    const key = mapApiFailure(failure(422, "WINDOW_CLOSED")).body;
    const oauth = mapApiFailure(viaOAuth(failure(422, "WINDOW_CLOSED"))).body;
    expect(oauth).toEqual(key);
  });
});

describe("exported mapping", () => {
  it("lists the codes and pairs for the contract test", () => {
    expect(MAPPED_ERROR_CODES).toContain("UNREACHABLE");
    expect(new Set(MAPPED_ERROR_CODES).size).toBe(MAPPED_ERROR_CODES.length);
    expect(isMappedPair(403, "KEY_SCOPE")).toBe(true);
    expect(isMappedPair(401, null)).toBe(true);
    expect(isMappedPair(404, "SOMETHING")).toBe(false);
    const keys = MAPPED_REST_PAIRS.map((p) => `${p.status}:${p.code}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

// The package keeps its own copy of the table. When the monorepo is next to it, the copy must
// match contracts/mcp-rest/errors.json; elsewhere (CI of the package repository) it is skipped.
const CONTRACT = new URL("../../../../zapclaw/contracts/mcp-rest/errors.json", import.meta.url);
describe.skipIf(!existsSync(CONTRACT))("agreement with contracts/mcp-rest/errors.json", () => {
  const contract = (): {
    fallbacks: Record<string, string>;
    codes: Array<{ code: string; surface: string; retryable: boolean; nextStep: string; rest: Array<{ status: number; code: string | null; metaCode?: number }> }>;
  } => JSON.parse(readFileSync(CONTRACT, "utf8"));

  it("has the same codes, pairs, retryable flags, surfaces and next steps", () => {
    const table = contract();
    expect([...MAPPED_ERROR_CODES].sort()).toEqual(table.codes.map((c) => c.code).sort());
    expect({ ...FALLBACK_CODES }).toEqual(table.fallbacks);
    for (const row of table.codes) {
      const sample = toolError(row.code);
      expect(sample.surface, row.code).toBe(row.surface);
      expect(row.rest.length).toBeGreaterThan(0);
      for (const pair of row.rest) {
        const mapped = mapApiFailure(failure(pair.status, pair.code), { now });
        expect(mapped.code, `${pair.status} ${pair.code}`).toBe(row.code);
        if (pair.metaCode !== undefined) expect(MAPPED_META_CODES[pair.metaCode]).toBe(row.code);
      }
    }
    const pairs = table.codes.flatMap((c) => c.rest.map((p) => `${p.status}:${p.code}`)).sort();
    expect(MAPPED_REST_PAIRS.map((p) => `${p.status}:${p.code}`).sort()).toEqual(pairs);
  });

  it("keeps the retryable flag of a row without a retry time", () => {
    for (const row of contract().codes) {
      if (row.code === "NUMBER_RESTRICTED") continue;
      const error = toolError(row.code).body.error;
      expect(error.retryable, row.code).toBe(row.retryable);
    }
  });
});

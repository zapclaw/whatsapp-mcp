import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { OPERATIONS } from "../../src/api/operations.js";
import { TOOL_ORDER } from "../../src/toolOrder.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const spec = parse(readFileSync(join(root, "openapi", "openapi.yaml"), "utf8")) as {
  paths: Record<string, Record<string, { operationId?: string }>>;
};

/** Plan M4.2: scope to the routes an agent key may call. */
const M42_ROUTES: Record<string, readonly string[]> = {
  "account:read": [
    "GET /api/v1/key",
    "GET /api/v1/send/numbers",
    "GET /api/v1/send/templates",
    "GET /api/v1/send/contacts/{contact}",
    "GET /api/v1/send/status/{id}",
  ],
  "conversations:read": [
    "GET /api/v1/send/conversations",
    "GET /api/v1/send/conversations/{contact}/messages",
  ],
  "messages:send": [
    "POST /api/v1/send/text",
    "POST /api/v1/send/template",
    "POST /api/v1/send/media",
    "POST /api/v1/send/read",
    "POST /api/v1/send/typing",
    "POST /api/v1/send/preflight",
  ],
};

const key = (op: { method: string; path: string }) => `${op.method.toUpperCase()} ${op.path}`;

describe("operations", () => {
  it("lists every route of plan M4.2 exactly once, with its scope", () => {
    const seen = new Map<string, string>();
    for (const op of OPERATIONS) {
      expect(seen.has(key(op)), `${key(op)} listed twice`).toBe(false);
      seen.set(key(op), op.scope);
    }
    const expected = new Map<string, string>();
    for (const [scope, routes] of Object.entries(M42_ROUTES)) routes.forEach((r) => expected.set(r, scope));
    expect(Object.fromEntries(seen)).toEqual(Object.fromEntries(expected));
  });

  it("uses unique operation ids", () => {
    const ids = OPERATIONS.map((op) => op.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("matches the pinned openapi copy by method, path and operationId", () => {
    for (const op of OPERATIONS) {
      const item = spec.paths[op.path];
      expect(item, `${op.path} is in openapi.yaml`).toBeDefined();
      expect(item?.[op.method]?.operationId, `${key(op)} operationId`).toBe(op.id);
    }
  });

  it("gives every tool at least one operation and names only real tools", () => {
    const tools = new Set<string>(TOOL_ORDER);
    const used = new Set<string>();
    for (const op of OPERATIONS) {
      expect(op.tools.length).toBeGreaterThan(0);
      op.tools.forEach((t) => {
        expect(tools.has(t), `${t} is a tool`).toBe(true);
        used.add(t);
      });
    }
    expect([...used].sort()).toEqual([...tools].sort());
  });

  it("holds the 31 CT-16 response fixtures, each naming a known operation", () => {
    const fixtures = join(root, "test", "fixtures", "rest");
    const names = readdirSync(fixtures).filter((n) => n.endsWith(".json"));
    expect(names.length).toBe(31);
    for (const name of names) {
      const body = JSON.parse(readFileSync(join(fixtures, name), "utf8")) as { operationId: string };
      const known = new Set(OPERATIONS.map((op) => op.id));
      expect(known.has(body.operationId), `${name} names operation ${body.operationId}`).toBe(true);
    }
  });
});

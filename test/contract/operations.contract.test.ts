/**
 * Contract test 1 (plan M15.2 item 1, MCP-080): every operation of `src/api/operations.ts` exists
 * in the pinned `openapi/openapi.yaml` with its method, path, parameters and body.
 *
 * The EXPECTED table below is what the package relies on for each route: the path parameters it
 * fills, the query parameters it may send, the body fields it may send and the body fields it always
 * sends. The spec must declare every one of the first three, and must not require anything beyond
 * the last one (a field the spec starts to require that the package never sends would turn every
 * call into a 400). When the backend changes a route, this test names what moved.
 */
import { describe, expect, it } from "vitest";
import { OPERATIONS, type OperationId } from "../../src/api/operations.js";
import { TOOL_ORDER } from "../../src/toolOrder.js";
import { declaredProperties, spec, specOperation, specOperations } from "../helpers/openapi.js";

interface Expected {
  readonly pathParams: readonly string[];
  readonly queryParams: readonly string[];
  /** Fields the package may put in the JSON body. */
  readonly bodyFields: readonly string[];
  /** Fields it always puts there. */
  readonly bodyAlways: readonly string[];
  /** The Idempotency-Key header is sent on this route. */
  readonly idempotencyKey: boolean;
}

const none: Expected = { pathParams: [], queryParams: [], bodyFields: [], bodyAlways: [], idempotencyKey: false };

const EXPECTED: Readonly<Record<OperationId, Expected>> = {
  getAgentKey: none,
  listNumbers: none,
  listTemplates: { ...none, queryParams: ["from", "name", "language", "category"] },
  checkContact: { ...none, pathParams: ["contact"], queryParams: ["from"] },
  getSendStatus: { ...none, pathParams: ["id"] },
  listConversations: { ...none, queryParams: ["from", "limit", "waitingReplyOnly", "cursor"] },
  readConversation: { ...none, pathParams: ["contact"], queryParams: ["from", "limit", "cursor"] },
  sendText: {
    ...none,
    bodyFields: ["from", "to", "text", "replyTo"],
    bodyAlways: ["from", "to", "text"],
    idempotencyKey: true,
  },
  sendTemplate: {
    ...none,
    bodyFields: ["from", "to", "templateName", "language", "variables", "headerMediaUrl"],
    bodyAlways: ["from", "to", "templateName", "language"],
    idempotencyKey: true,
  },
  sendMedia: {
    ...none,
    bodyFields: ["from", "to", "type", "link", "caption", "filename", "replyTo"],
    bodyAlways: ["from", "to", "type", "link"],
    idempotencyKey: true,
  },
  markRead: { ...none, bodyFields: ["from", "messageId"], bodyAlways: ["from", "messageId"] },
  sendTyping: { ...none, bodyFields: ["from", "messageId"], bodyAlways: ["from", "messageId"] },
  preflightSend: {
    ...none,
    bodyFields: [
      "kind",
      "from",
      "to",
      "text",
      "replyTo",
      "templateName",
      "language",
      "variables",
      "headerMediaUrl",
      "type",
      "link",
      "caption",
      "filename",
    ],
    bodyAlways: ["kind", "from", "to"],
  },
};

/** Operations of the older public API whose spec entry does not declare X-ZapClaw-Run. */
const RUN_HEADER_UNDECLARED: readonly string[] = ["listNumbers", "listTemplates"];

const specComponent = (name: string): unknown => {
  const found = spec.components.schemas[name];
  if (found === undefined) throw new Error(`No schema ${name}`);
  return found;
};

const pathParamsOf = (path: string): string[] => [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1] as string);

describe("operations.ts against openapi.yaml", () => {
  it("lists thirteen operations and an expectation for each", () => {
    expect(OPERATIONS).toHaveLength(13);
    expect(Object.keys(EXPECTED).sort()).toEqual(OPERATIONS.map((op) => op.id).sort());
  });

  for (const op of OPERATIONS) {
    describe(`${op.id} (${op.method.toUpperCase()} ${op.path})`, () => {
      const expected = EXPECTED[op.id];

      it("exists in the spec with the same method, path and operationId", () => {
        const found = specOperation(op.id);
        expect(found.method).toBe(op.method);
        expect(found.path).toBe(op.path);
        // The route is also reachable the other way round: no second operation shares the pair.
        const same = specOperations.filter((o) => o.method === op.method && o.path === op.path);
        expect(same.map((o) => o.id)).toEqual([op.id]);
      });

      it("declares its path parameters, required and string typed", () => {
        const found = specOperation(op.id);
        const inTemplate = pathParamsOf(op.path);
        expect(inTemplate.sort()).toEqual([...expected.pathParams].sort());
        const declared = found.parameters.filter((p) => p.in === "path");
        expect(declared.map((p) => p.name).sort()).toEqual([...expected.pathParams].sort());
        for (const parameter of declared) {
          expect(parameter.required, `${parameter.name} is required`).toBe(true);
          expect(parameter.schema["type"], `${parameter.name} type`).toBe("string");
        }
      });

      it("declares every query parameter the package may send, and requires none of them", () => {
        const found = specOperation(op.id);
        const declared = found.parameters.filter((p) => p.in === "query");
        const names = declared.map((p) => p.name);
        for (const name of expected.queryParams) expect(names, `query ${name}`).toContain(name);
        for (const parameter of declared) {
          expect(parameter.required, `query ${parameter.name} must stay optional`).toBe(false);
        }
      });

      it("declares the headers the client sets on every call", () => {
        const found = specOperation(op.id);
        const headers = found.parameters.filter((p) => p.in === "header").map((p) => p.name.toLowerCase());
        // The stdio transport sends X-ZapClaw-Run on every call (client.ts). The two routes of
        // the older public API do not name it in the spec; the backend ignores a header it does
        // not read, so it is an undeclared extra there, not a break. The exception list is pinned
        // both ways: when the spec starts declaring the header, the entry has to go.
        if (RUN_HEADER_UNDECLARED.includes(op.id)) expect(headers).not.toContain("x-zapclaw-run");
        else expect(headers).toContain("x-zapclaw-run");
        if (expected.idempotencyKey) expect(headers).toContain("idempotency-key");
      });

      it("takes a JSON body exactly when the package sends one", () => {
        const found = specOperation(op.id);
        if (op.method === "get") {
          expect(found.requestBody, "a GET takes no body").toBeNull();
          return;
        }
        expect(found.requestBody, "a POST takes a JSON body").not.toBeNull();
        const body = found.requestBody;
        if (body === null) return;
        expect(body.required).toBe(true);
        const names = declaredProperties(body.schema);
        for (const field of expected.bodyFields) expect(names.has(field), `body field ${field}`).toBe(true);
        // Anything the spec requires, the package always sends.
        const required = new Set<string>();
        const collect = (schema: unknown): void => {
          const node = schema as { $ref?: string; required?: string[]; allOf?: unknown[] };
          if (typeof node.$ref === "string") {
            const name = node.$ref.split("/").pop() as string;
            collect(specComponent(name));
            return;
          }
          for (const field of node.required ?? []) required.add(field);
          for (const part of node.allOf ?? []) collect(part);
        };
        collect(body.schema);
        for (const field of required) {
          expect(expected.bodyAlways, `the package always sends required field ${field}`).toContain(field);
        }
      });

      it("accepts the credential the package sends (X-API-Key)", () => {
        expect(specOperation(op.id).security).toContain("ApiKeyAuth");
      });

      it("agrees with the scope the spec text states, when it states one", () => {
        const found = specOperation(op.id);
        const stated = [...found.description.matchAll(/\bNeeds (?:the scope )?(account:read|conversations:read|messages:send)\b/g)].map(
          (m) => m[1],
        );
        if (stated.length > 0) expect(new Set(stated)).toEqual(new Set([op.scope]));
      });
    });
  }

  it("covers every operation the spec tags for AI agent keys", () => {
    const listed = new Set<string>(OPERATIONS.map((op) => op.id));
    const tagged = specOperations.filter((o) => o.tags.includes("AI agent keys")).map((o) => o.id);
    expect(tagged.length).toBeGreaterThan(0);
    for (const id of tagged) expect(listed.has(id), `${id} is tagged AI agent keys in the spec`).toBe(true);
  });

  it("reaches every tool of the server through at least one operation", () => {
    const reached = new Set<string>(OPERATIONS.flatMap((op) => [...op.tools]));
    expect([...reached].sort()).toEqual([...TOOL_ORDER].sort());
  });

  it("uses the scopes of plan M4.2 only", () => {
    const allowed = new Set(["account:read", "conversations:read", "messages:send"]);
    for (const op of OPERATIONS) expect(allowed.has(op.scope), `${op.id} scope`).toBe(true);
  });
});


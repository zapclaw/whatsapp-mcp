/**
 * Contract test 3 (plan M15.2 item 2, MCP-080): every response fixture of `test/fixtures/rest`
 * validates against the response schema `openapi/openapi.yaml` declares for its operation and status.
 *
 * Besides ajv, each fixture body is walked for fields its schema does not declare: most response
 * schemas of the spec leave `properties` open, so a field added to a fixture (or dropped from the
 * spec) would pass ajv and still mean the example and the contract had drifted. The success bodies
 * the recording client invents for the operations with no success fixture are checked the same way,
 * and the last block shows that a broken body is caught.
 */
import { describe, expect, it } from "vitest";
import { OPERATIONS } from "../../src/api/operations.js";
import {
  compile,
  documentsResponseHeader,
  findRoute,
  specOperation,
  specResponse,
  undeclaredFields,
  type SpecOperation,
  type SpecResponse,
} from "../helpers/openapi.js";
import { clone, defaultAnswer, fixtureNamed, loadFixtures, syntheticSuccess } from "../helpers/recording-client.js";

const fixtures = loadFixtures();

const declared = (operation: SpecOperation, status: number): SpecResponse => {
  const response = specResponse(operation, status);
  if (response === undefined) throw new Error(`${operation.id} declares no ${status} response`);
  return response;
};

describe("response fixtures against openapi.yaml", () => {
  it("holds the 31 CT-16 fixtures", () => {
    expect(fixtures).toHaveLength(31);
  });

  for (const fixture of fixtures) {
    describe(fixture.file, () => {
      it("names a used operation, and its method and path reach that operation", () => {
        expect(OPERATIONS.map((op) => op.id as string)).toContain(fixture.operationId);
        const route = findRoute(fixture.method, fixture.path);
        expect(route, `${fixture.method} ${fixture.path} is a route`).not.toBeNull();
        expect(route?.operation.id).toBe(fixture.operationId);
        expect(route?.operation.method).toBe(fixture.method.toLowerCase());
      });

      it("uses a status the operation declares, with a JSON body schema", () => {
        const operation = specOperation(fixture.operationId);
        const response = specResponse(operation, fixture.status);
        expect(response, `${fixture.operationId} declares ${fixture.status}`).toBeDefined();
        expect(response?.schema, "the response has a JSON schema").not.toBeNull();
      });

      it("validates against that schema", () => {
        const response = declared(specOperation(fixture.operationId), fixture.status);
        expect(compile(response.schema)(fixture.body)).toEqual([]);
      });

      it("carries no field the schema does not declare", () => {
        const response = declared(specOperation(fixture.operationId), fixture.status);
        expect(undeclaredFields(response.schema, fixture.body)).toEqual([]);
      });

      it("sends only response headers the spec documents for it", () => {
        const operation = specOperation(fixture.operationId);
        const response = declared(operation, fixture.status);
        for (const name of Object.keys(fixture.headers ?? {})) {
          expect(
            documentsResponseHeader(operation, response, name),
            `${name} is documented for ${fixture.operationId} ${fixture.status}`,
          ).toBe(true);
        }
      });
    });
  }

  it("has a success fixture, or a recording client body, for every operation", () => {
    for (const op of OPERATIONS) {
      const request = { method: "POST" as const, path: op.path, body: { type: "image", to: "15550100042", from: "15550100001" } };
      const answer = defaultAnswer(op.id, request);
      expect(answer, `${op.id} has a default success answer`).toBeDefined();
      expect(answer?.ok).toBe(true);
    }
  });

  it("covers the 4xx and 5xx statuses the guard answers with a fixture each", () => {
    const statuses = new Set(fixtures.filter((f) => f.status >= 400).map((f) => f.status));
    for (const status of [400, 401, 403, 404, 422, 429, 503]) expect(statuses.has(status), `a ${status} fixture`).toBe(true);
  });
});

describe("success bodies the recording client invents validate too", () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["markRead", { from: "15550100001", messageId: "wamid.HBgLFIXTURE0000000001" }],
    ["sendTyping", { from: "15550100001", messageId: "wamid.HBgLFIXTURE0000000001" }],
    ["sendTemplate", { from: "15550100001", to: "15550100042", templateName: "order_update", language: "en_US" }],
    ["sendMedia", { from: "15550100001", to: "15550100042", type: "document", link: "https://files.example.test/a.pdf" }],
  ];
  for (const [operationId, body] of cases) {
    it(operationId, () => {
      const operation = specOperation(operationId);
      const made = syntheticSuccess(operationId, { method: "POST", path: operation.path, body });
      expect(made).not.toBeNull();
      const response = declared(operation, made?.status ?? 0);
      expect(compile(response.schema)(made?.body)).toEqual([]);
      expect(undeclaredFields(response.schema, made?.body)).toEqual([]);
    });
  }
});

describe("the harness catches a broken body", () => {
  const response = declared(specOperation("sendText"), 201);
  const body = (): { message: Record<string, unknown>; agent: Record<string, unknown> } =>
    clone(fixtureNamed("send-text-201.json").body) as never;

  it("passes the untouched fixture", () => {
    expect(compile(response.schema)(body())).toEqual([]);
    expect(undeclaredFields(response.schema, body())).toEqual([]);
  });

  it("refuses a value of the wrong type", () => {
    const broken = body();
    broken.message["createdAt"] = 5;
    expect(compile(response.schema)(broken).join("\n")).toMatch(/createdAt/);
  });

  it("refuses a date that is not a date-time", () => {
    const broken = body();
    broken.message["createdAt"] = "yesterday";
    expect(compile(response.schema)(broken).join("\n")).toMatch(/format/);
  });

  it("flags a field the schema does not name, at any depth", () => {
    const broken = body();
    broken.message["surprise"] = true;
    broken.agent["window"] = { open: true, closesAt: null, extra: 1 };
    const found = undeclaredFields(response.schema, broken);
    expect(found).toContain(".message.surprise");
  });

  it("refuses an error body whose retryable flag is not a boolean", () => {
    const error = declared(specOperation("sendText"), 422);
    const broken = clone(fixtureNamed("error-window-closed-422.json").body) as Record<string, unknown>;
    broken["retryable"] = "no";
    expect(compile(error.schema)(broken).join("\n")).toMatch(/retryable/);
  });
});

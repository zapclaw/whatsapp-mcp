/**
 * Test helper: the pinned `openapi/openapi.yaml` as data, and ajv validators built from it
 * (plan M15.2, MCP-080).
 *
 * WHAT IT GIVES THE CONTRACT TESTS.
 * - `spec`: the parsed document, and `specOperation` / `findRoute`: an operation looked up by its
 *   operationId or by a concrete method and path, with its parameters, request body and responses
 *   already resolved (every `$ref` followed).
 * - `compile`: an ajv validator for any schema of the document. The document is OpenAPI 3.0.3, so
 *   `nullable`, `example` and the other 3.0 words are understood or ignored, `#/components/...`
 *   references resolve against one shared document, and the few string formats the spec uses
 *   (date-time, uuid, uri, double, binary) are checked with small local rules instead of a package.
 * - `validateRequest`: the whole request a tool made (route, path parameters, query, headers, body)
 *   against what the spec declares for it. It also refuses a query parameter or a body field the spec
 *   does not name, because most request schemas of the spec do not close their `properties`, so ajv
 *   alone would let a misspelled field through.
 *
 * Nothing here touches the network or the package source.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv, type ErrorObject, type ValidateFunction } from "ajv";
import { parse } from "yaml";

const here = dirname(fileURLToPath(import.meta.url));

/** The package root (the folder that holds `openapi/`, `src/` and `test/`). */
export const PACKAGE_ROOT = join(here, "..", "..");

/** Path of the pinned OpenAPI copy. */
export const OPENAPI_PATH = join(PACKAGE_ROOT, "openapi", "openapi.yaml");

type Json = Record<string, unknown>;

export interface OpenApiDocument {
  readonly openapi: string;
  readonly paths: Record<string, Record<string, unknown>>;
  readonly components: {
    readonly schemas: Record<string, unknown>;
    readonly responses: Record<string, unknown>;
    readonly parameters: Record<string, unknown>;
    readonly headers?: Record<string, unknown>;
  };
}

/** The parsed document. */
export const spec = parse(readFileSync(OPENAPI_PATH, "utf8")) as OpenApiDocument;

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Follows a local JSON pointer such as `#/components/schemas/Error`. */
export const resolvePointer = (ref: string): unknown => {
  if (!ref.startsWith("#/")) throw new Error(`Only local references are supported: ${ref}`);
  let node: unknown = spec;
  for (const part of ref.slice(2).split("/")) {
    const key = part.replace(/~1/g, "/").replace(/~0/g, "~");
    if (!isRecord(node) || !(key in node)) throw new Error(`Dangling reference ${ref}`);
    node = node[key];
  }
  return node;
};

/** Returns the node a `$ref` chain ends at; any other node comes back unchanged. */
export const deref = <T = Json>(node: unknown): T => {
  let current = node;
  for (let hops = 0; isRecord(current) && typeof current["$ref"] === "string"; hops += 1) {
    if (hops > 20) throw new Error("Reference chain too long");
    current = resolvePointer(current["$ref"] as string);
  }
  return current as T;
};

export type HttpMethod = "get" | "post";

export interface SpecParameter {
  readonly name: string;
  readonly in: "query" | "path" | "header";
  readonly required: boolean;
  readonly schema: Json;
  readonly description: string;
}

export interface SpecResponse {
  readonly status: number;
  readonly description: string;
  /** The JSON schema of `application/json`, or null when the response has no JSON body. */
  readonly schema: Json | null;
  /** Names of the response headers the spec declares, lower case. */
  readonly headers: readonly string[];
}

export interface SpecOperation {
  readonly id: string;
  readonly method: HttpMethod;
  /** The path as written in the document, for example `/api/v1/send/contacts/{contact}`. */
  readonly path: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly parameters: readonly SpecParameter[];
  readonly requestBody: { readonly required: boolean; readonly schema: Json } | null;
  readonly responses: readonly SpecResponse[];
  readonly security: readonly string[];
}

const METHODS: readonly HttpMethod[] = ["get", "post"];

const buildOperation = (path: string, method: HttpMethod, raw: Json, pathItem: Json): SpecOperation => {
  const listed = [
    ...(Array.isArray(pathItem["parameters"]) ? (pathItem["parameters"] as unknown[]) : []),
    ...(Array.isArray(raw["parameters"]) ? (raw["parameters"] as unknown[]) : []),
  ];
  const parameters = listed.map((entry) => {
    const p = deref<Json>(entry);
    return {
      name: p["name"] as string,
      in: p["in"] as SpecParameter["in"],
      required: p["required"] === true,
      schema: (isRecord(p["schema"]) ? p["schema"] : {}) as Json,
      description: typeof p["description"] === "string" ? p["description"] : "",
    } satisfies SpecParameter;
  });
  let requestBody: SpecOperation["requestBody"] = null;
  if (isRecord(raw["requestBody"])) {
    const body = deref<Json>(raw["requestBody"]);
    const content = isRecord(body["content"]) ? (body["content"] as Json) : {};
    const json = isRecord(content["application/json"]) ? (content["application/json"] as Json) : null;
    if (json !== null && isRecord(json["schema"])) {
      requestBody = { required: body["required"] === true, schema: json["schema"] as Json };
    }
  }
  const responses: SpecResponse[] = [];
  for (const [status, entry] of Object.entries(isRecord(raw["responses"]) ? (raw["responses"] as Json) : {})) {
    const response = deref<Json>(entry);
    const content = isRecord(response["content"]) ? (response["content"] as Json) : {};
    const json = isRecord(content["application/json"]) ? (content["application/json"] as Json) : null;
    responses.push({
      status: Number.parseInt(status, 10),
      description: typeof response["description"] === "string" ? response["description"] : "",
      schema: json !== null && isRecord(json["schema"]) ? (json["schema"] as Json) : null,
      headers: isRecord(response["headers"]) ? Object.keys(response["headers"]).map((h) => h.toLowerCase()) : [],
    });
  }
  // An operation without its own `security` inherits the document level one.
  const documentSecurity = (spec as unknown as Json)["security"];
  const ownSecurity = Array.isArray(raw["security"])
    ? (raw["security"] as unknown[])
    : Array.isArray(documentSecurity)
      ? (documentSecurity as unknown[])
      : [];
  const security = ownSecurity.flatMap((entry) =>
    isRecord(entry) ? Object.keys(entry) : [],
  );
  return {
    id: raw["operationId"] as string,
    method,
    path,
    description: typeof raw["description"] === "string" ? raw["description"] : "",
    tags: Array.isArray(raw["tags"]) ? (raw["tags"] as string[]) : [],
    parameters,
    requestBody,
    responses,
    security,
  };
};

/** Every GET and POST operation of the document. */
export const specOperations: readonly SpecOperation[] = Object.entries(spec.paths).flatMap(([path, item]) =>
  METHODS.flatMap((method) => {
    const raw = item[method];
    return isRecord(raw) && typeof raw["operationId"] === "string" ? [buildOperation(path, method, raw, item)] : [];
  }),
);

/** The operation with this operationId; throws when the document has none. */
export const specOperation = (id: string): SpecOperation => {
  const found = specOperations.find((op) => op.id === id);
  if (found === undefined) throw new Error(`operationId ${id} is not in openapi.yaml`);
  return found;
};

/**
 * True when the spec documents a response header for this operation and status: declared under the
 * response's `headers`, or named in the text of the response, the operation or one of its
 * parameters (the spec describes Retry-After and Idempotency-Replayed in prose on several routes).
 */
export const documentsResponseHeader = (op: SpecOperation, response: SpecResponse, name: string): boolean => {
  const wanted = name.toLowerCase();
  if (response.headers.includes(wanted)) return true;
  const texts = [response.description, op.description, ...op.parameters.map((p) => p.description)];
  return texts.some((text) => text.toLowerCase().includes(wanted));
};

/** The response of an operation for a status; undefined when the operation does not declare it. */
export const specResponse = (op: SpecOperation, status: number): SpecResponse | undefined =>
  op.responses.find((r) => r.status === status);

const templateSegments = (path: string): string[] => path.split("/");

/**
 * Finds the operation a concrete request reaches. A literal segment beats a `{parameter}` one, so
 * `/send/messages/export` never lands on `/send/messages/{id}`. Path parameter values come back
 * percent decoded, the way a server sees them.
 */
export const findRoute = (
  method: string,
  concretePath: string,
): { readonly operation: SpecOperation; readonly pathParams: Record<string, string> } | null => {
  const wanted = method.toLowerCase();
  const actual = concretePath.split("/");
  let best: { operation: SpecOperation; pathParams: Record<string, string>; literals: number } | null = null;
  for (const operation of specOperations) {
    if (operation.method !== wanted) continue;
    const template = templateSegments(operation.path);
    if (template.length !== actual.length) continue;
    const pathParams: Record<string, string> = {};
    let literals = 0;
    let matches = true;
    for (let i = 0; i < template.length; i += 1) {
      const segment = template[i] as string;
      const value = actual[i] as string;
      const param = /^\{([^}]+)\}$/.exec(segment);
      if (param !== null) {
        if (value === "") {
          matches = false;
          break;
        }
        try {
          pathParams[param[1] as string] = decodeURIComponent(value);
        } catch {
          matches = false;
          break;
        }
      } else if (segment === value) {
        literals += 1;
      } else {
        matches = false;
        break;
      }
    }
    if (matches && (best === null || literals > best.literals)) best = { operation, pathParams, literals };
  }
  return best === null ? null : { operation: best.operation, pathParams: best.pathParams };
};

// ---------------------------------------------------------------------------------------------
// ajv

const SHARED_ID = "urn:zapclaw:openapi";

/** The string formats the spec uses, checked with plain rules (no format package is a dependency). */
const FORMATS = {
  "date-time": /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/,
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  uri: (value: string): boolean => {
    try {
      return new URL(value).protocol !== "";
    } catch {
      return false;
    }
  },
  double: { type: "number", validate: (): boolean => true },
  binary: (): boolean => true,
} as const;

/**
 * Copies a schema and points its local references at the shared document. One OpenAPI 3.0 idiom is
 * rewritten for ajv: `nullable: true` on a node with no `type` (the spec writes it next to an
 * `allOf` that holds one `$ref`) means "that schema or null", which ajv refuses to read on its own.
 * The same reading gives `| null` in the generated types.
 */
const rewriteRefs = (node: unknown): unknown => {
  if (Array.isArray(node)) return node.map(rewriteRefs);
  if (!isRecord(node)) return node;
  const out: Json = {};
  for (const [key, value] of Object.entries(node)) {
    out[key] =
      key === "$ref" && typeof value === "string" && value.startsWith("#/") ? `${SHARED_ID}${value}` : rewriteRefs(value);
  }
  if (out["nullable"] === true && out["type"] === undefined) {
    const { nullable: _nullable, ...rest } = out;
    return { anyOf: [{ type: "null" }, rest] };
  }
  return out;
};

const makeAjv = (): Ajv => {
  const ajv = new Ajv({
    // The spec is OpenAPI 3.0.3: keywords such as `example`, `discriminator` and `x-...` are
    // documentation, not constraints. `nullable` is understood by ajv itself.
    strict: false,
    allErrors: true,
    validateFormats: true,
    formats: FORMATS as never,
  });
  ajv.addSchema({ $id: SHARED_ID, components: { schemas: rewriteRefs(spec.components.schemas) } });
  return ajv;
};

const ajv = makeAjv();

export type Validator = (value: unknown) => string[];

const describeError = (error: ErrorObject): string => {
  const where = error.instancePath === "" ? "(root)" : error.instancePath;
  const extra = error.params && "additionalProperty" in error.params ? ` ${String(error.params["additionalProperty"])}` : "";
  return `${where} ${error.message ?? "is invalid"}${extra}`;
};

const asValidator = (validate: ValidateFunction): Validator => (value) => {
  if (validate(value)) return [];
  return (validate.errors ?? []).map(describeError);
};

/** A validator for a schema node of the document (inline, or a `$ref` into components). */
export const compile = (schema: unknown): Validator => asValidator(ajv.compile(rewriteRefs(schema) as Json));

/** A validator for `#/components/schemas/<name>`. */
export const compileComponent = (name: string): Validator => compile({ $ref: `#/components/schemas/${name}` });

/** The top level property names a schema declares, through `$ref`, `allOf`, `oneOf` and `anyOf`. */
export const declaredProperties = (schema: unknown, seen: Set<unknown> = new Set()): Set<string> => {
  const names = new Set<string>();
  const node = deref<Json>(schema);
  if (seen.has(node)) return names;
  seen.add(node);
  if (isRecord(node["properties"])) for (const name of Object.keys(node["properties"])) names.add(name);
  for (const key of ["allOf", "oneOf", "anyOf"]) {
    const parts = node[key];
    if (Array.isArray(parts)) for (const part of parts) declaredProperties(part, seen).forEach((n) => names.add(n));
  }
  return names;
};

/** The schema nodes that apply to a value: the node, its `allOf` parts and the `oneOf`/`anyOf` variants it satisfies. */
const applicableBranches = (schema: unknown, value: unknown, seen: Set<unknown> = new Set()): Json[] => {
  const node = deref<Json>(schema);
  if (seen.has(node)) return [];
  seen.add(node);
  const branches: Json[] = [node];
  if (Array.isArray(node["allOf"])) for (const part of node["allOf"]) branches.push(...applicableBranches(part, value, seen));
  for (const key of ["oneOf", "anyOf"]) {
    const variants = node[key];
    if (!Array.isArray(variants)) continue;
    for (const variant of variants) {
      if (compile(variant)(value).length === 0) branches.push(...applicableBranches(variant, value, seen));
    }
  }
  return branches;
};

/**
 * The places where a JSON value carries an object field its schema does not declare. Most schemas
 * of the spec do not close their `properties`, so ajv accepts such a field; for a fixture or a
 * request it means the example and the contract have drifted apart. A schema with
 * `additionalProperties` (a map) allows any key.
 */
export const undeclaredFields = (schema: unknown, value: unknown, path = ""): string[] => {
  if (Array.isArray(value)) {
    const node = deref<Json>(schema);
    return node["items"] === undefined ? [] : value.flatMap((item, i) => undeclaredFields(node["items"], item, `${path}[${i}]`));
  }
  if (!isRecord(value)) return [];
  const branches = applicableBranches(schema, value);
  const open = branches.some((b) => b["additionalProperties"] !== undefined && b["additionalProperties"] !== false);
  const problems: string[] = [];
  for (const [key, child] of Object.entries(value)) {
    const owners = branches.filter((b) => isRecord(b["properties"]) && key in (b["properties"] as Json));
    if (owners.length === 0) {
      if (!open) problems.push(`${path}.${key}`);
      continue;
    }
    for (const owner of owners) {
      problems.push(...undeclaredFields((owner["properties"] as Json)[key], child, `${path}.${key}`));
    }
  }
  return problems;
};

// ---------------------------------------------------------------------------------------------
// request validation

/** What a tool asked the REST client to send (the fields of `ApiRequest` the contract cares about). */
export interface RequestShape {
  readonly method: string;
  readonly path: string;
  readonly query?: Readonly<Record<string, string | number | boolean | undefined>> | undefined;
  readonly body?: unknown;
  readonly idempotencyKey?: string | undefined;
}

export interface RequestVerdict {
  readonly operation: SpecOperation | null;
  /** Empty when the request matches the spec. */
  readonly problems: string[];
}

const validatorCache = new Map<unknown, Validator>();
const cachedCompile = (schema: unknown): Validator => {
  let validator = validatorCache.get(schema);
  if (validator === undefined) {
    validator = compile(schema);
    validatorCache.set(schema, validator);
  }
  return validator;
};

/**
 * Checks one request against the spec: the route exists, every path parameter is present and fits
 * its schema, every query parameter is declared and fits, the idempotency key header is declared
 * for the route and fits, a required parameter is not missing, and the body is present exactly
 * when the route takes one, names only declared fields and validates against its schema.
 */
export const validateRequest = (request: RequestShape): RequestVerdict => {
  const route = findRoute(request.method, request.path);
  if (route === null) {
    return { operation: null, problems: [`${request.method} ${request.path} is not a route of openapi.yaml`] };
  }
  const { operation, pathParams } = route;
  const problems: string[] = [];
  const declared = (kind: SpecParameter["in"], name: string): SpecParameter | undefined =>
    operation.parameters.find((p) => p.in === kind && p.name.toLowerCase() === name.toLowerCase());

  for (const parameter of operation.parameters.filter((p) => p.in === "path")) {
    const value = pathParams[parameter.name];
    if (value === undefined) problems.push(`path parameter ${parameter.name} is missing`);
    else for (const e of cachedCompile(parameter.schema)(value)) problems.push(`path ${parameter.name}: ${e}`);
  }

  const query = request.query ?? {};
  for (const [name, value] of Object.entries(query)) {
    if (value === undefined) continue;
    const parameter = declared("query", name);
    if (parameter === undefined) {
      problems.push(`query parameter ${name} is not declared for ${operation.id}`);
      continue;
    }
    for (const e of cachedCompile(parameter.schema)(value)) problems.push(`query ${name}: ${e}`);
  }
  for (const parameter of operation.parameters.filter((p) => p.in === "query" && p.required)) {
    if (query[parameter.name] === undefined) problems.push(`required query parameter ${parameter.name} is missing`);
  }

  if (request.idempotencyKey !== undefined) {
    const header = declared("header", "Idempotency-Key");
    if (header === undefined) problems.push(`Idempotency-Key is sent but not declared for ${operation.id}`);
    else for (const e of cachedCompile(header.schema)(request.idempotencyKey)) problems.push(`Idempotency-Key: ${e}`);
  }

  if (operation.requestBody === null) {
    if (request.body !== undefined) problems.push(`${operation.id} takes no body but one was sent`);
  } else if (request.body === undefined) {
    if (operation.requestBody.required) problems.push(`${operation.id} needs a body and none was sent`);
  } else {
    const body = request.body;
    if (!isRecord(body)) {
      problems.push("the body is not a JSON object");
    } else {
      const names = declaredProperties(operation.requestBody.schema);
      for (const field of Object.keys(body)) {
        if (!names.has(field)) problems.push(`body field ${field} is not declared for ${operation.id}`);
      }
      for (const e of cachedCompile(operation.requestBody.schema)(body)) problems.push(`body ${e}`);
    }
  }
  return { operation, problems };
};

import { describe, expect, it } from "vitest";
import { canonicalJson, deriveIdempotencyKey, normalizeContact, type IdempotencyInput } from "../../src/safety/idempotency.js";

// Fake values only: nothing here is a real key.
const KEY_A = "zc_agent_" + "a".repeat(40);
const KEY_B = "zc_agent_" + "b".repeat(40);

const base: IdempotencyInput = {
  credential: KEY_A,
  route: "/api/v1/send/messages",
  from: "15550100001",
  contact: "15550100042",
  body: { from: "15550100001", to: "15550100042", type: "text", text: "Hello" },
};

const derive = (overrides: Partial<IdempotencyInput> = {}): string => {
  const key = deriveIdempotencyKey({ ...base, ...overrides });
  if (key === null) throw new Error("no key");
  return key;
};

describe("deriveIdempotencyKey", () => {
  it("is 64 lowercase hex characters and deterministic", () => {
    const first = derive();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(derive()).toBe(first);
    expect(derive({ body: JSON.parse(JSON.stringify(base.body)) })).toBe(first);
  });

  it("changes with the credential", () => {
    expect(derive({ credential: KEY_B })).not.toBe(derive());
  });

  it("changes with the route", () => {
    expect(derive({ route: "/api/v1/send/template" })).not.toBe(derive());
  });

  it("changes with the sending number", () => {
    expect(derive({ from: "15550100002" })).not.toBe(derive());
  });

  it("changes with the recipient", () => {
    expect(derive({ contact: "15550100043" })).not.toBe(derive());
    expect(derive({ contact: "US.13491208655302741918" })).not.toBe(derive());
  });

  it("changes with any field of the body, however small", () => {
    const seen = new Set<string>([derive()]);
    const variants: unknown[] = [
      { ...(base.body as object), text: "Hello!" },
      { ...(base.body as object), text: "hello" },
      { ...(base.body as object), text: "Hello " },
      { ...(base.body as object), type: "template" },
      { ...(base.body as object), extra: 1 },
      { ...(base.body as object), extra: null },
      { from: "15550100001", to: "15550100042", type: "text" },
      { ...(base.body as object), replyTo: "msg_1" },
      [],
      null,
    ];
    for (const body of variants) seen.add(derive({ body }));
    expect(seen.size).toBe(variants.length + 1);
  });

  it("does not depend on the order of the body fields, at any depth", () => {
    const a = { to: "1", template: { name: "n", components: [{ b: 1, a: 2 }], language: "en" } };
    const b = { template: { language: "en", components: [{ a: 2, b: 1 }], name: "n" }, to: "1" };
    expect(derive({ body: a })).toBe(derive({ body: b }));
  });

  it("keeps the order of array items", () => {
    expect(derive({ body: { v: [1, 2] } })).not.toBe(derive({ body: { v: [2, 1] } }));
  });

  it("ignores a query string on the route, and surrounding spaces of the sender", () => {
    expect(derive({ route: `${base.route}?x=1` })).toBe(derive());
    expect(derive({ from: ` ${base.from} ` })).toBe(derive());
  });

  it("gives one key to one recipient written two ways", () => {
    expect(derive({ contact: "+1 (555) 010-0042" })).toBe(derive());
    expect(derive({ contact: " 15550100042 " })).toBe(derive());
    // The Brazilian ninth digit: Meta and the backend treat both as one contact.
    expect(derive({ contact: "5511987654321" })).toBe(derive({ contact: "551187654321" }));
    expect(derive({ contact: "5511987654321" })).not.toBe(derive({ contact: "5511987654322" }));
  });

  it("cannot be made to collide by moving a separator between parts", () => {
    const a = derive({ route: "/r", from: "a|b", body: { x: 1 } });
    const b = derive({ route: "/r|a", from: "b", body: { x: 1 } });
    expect(a).not.toBe(b);
    const c = derive({ from: "5%7C" });
    const d = derive({ from: "5|" });
    expect(c).not.toBe(d);
  });

  it("reveals nothing of the credential and is not a plain hash of it", () => {
    const key = derive();
    expect(key).not.toContain(KEY_A);
    expect(key).not.toContain("a".repeat(8));
  });

  it("returns null for a recipient that names nobody, and throws without a credential", () => {
    expect(deriveIdempotencyKey({ ...base, contact: "" })).toBeNull();
    expect(deriveIdempotencyKey({ ...base, contact: "   " })).toBeNull();
    expect(deriveIdempotencyKey({ ...base, contact: "not a number" })).toBeNull();
    expect(() => deriveIdempotencyKey({ ...base, credential: "" })).toThrow(TypeError);
  });

  it("matches the known value for a fixed input (guards an accidental change of the recipe)", () => {
    const key = deriveIdempotencyKey({
      credential: "zc_agent_test",
      route: "/api/v1/send/messages",
      from: "15550100001",
      contact: "15550100042",
      body: { to: "15550100042", text: "Hi" },
    });
    expect(key).toBe("2e26ea1ebc39322a57d6401a41196fdce12f5176d266a8e6861b155c7667213d");
  });
});

describe("normalizeContact", () => {
  it("keeps a BSUID as it is and reduces a phone to digits", () => {
    expect(normalizeContact("US.13491208655302741918")).toBe("US.13491208655302741918");
    expect(normalizeContact("+44 20 7946 0958")).toBe("442079460958");
    expect(normalizeContact("us.123")).toBe("123");
    expect(normalizeContact("abc")).toBeNull();
  });
});

describe("canonicalJson", () => {
  it("sorts keys and writes the value as it goes on the wire", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 1, c: undefined }, undefined] })).toBe('{"a":[{"d":1},null],"b":1}');
    expect(canonicalJson(undefined)).toBe("null");
    expect(canonicalJson("a\"b")).toBe('"a\\"b"');
  });

  it("tells undefined from null, and one Date from another", () => {
    expect(canonicalJson({ replyTo: undefined })).toBe("{}");
    expect(canonicalJson({ replyTo: null })).toBe('{"replyTo":null}');
    expect(canonicalJson({ at: new Date(0) })).toBe('{"at":"1970-01-01T00:00:00.000Z"}');
    expect(canonicalJson({ at: new Date(0) })).not.toBe(canonicalJson({ at: new Date(86_400_000) }));
    expect(canonicalJson({ v: { toJSON: () => "x" } })).toBe('{"v":"x"}');
  });

  it("derives different keys for bodies that differ on the wire", () => {
    const withBody = (body: unknown): string => derive({ body });
    expect(withBody({ to: "1", replyTo: undefined })).not.toBe(withBody({ to: "1", replyTo: null }));
    expect(withBody({ to: "1", replyTo: undefined })).toBe(withBody({ to: "1" }));
    expect(withBody({ at: new Date(0) })).not.toBe(withBody({ at: new Date(86_400_000) }));
  });
});

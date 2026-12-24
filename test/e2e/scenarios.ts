/**
 * The shared scenarios of the end to end suites (plan M15.4 items 1 to 3).
 *
 * The era suites (a v2 client, the 2025 SDK) and the transport suites (stdio, HTTP) ask the same
 * questions of the same server: does it discover itself, list the eleven tools in the fixed
 * order, answer every tool with a body that matches its outputSchema, and hold a send for a person
 * instead of sending it. Only the way a client talks to the server differs, so the scenarios talk
 * to a small {@link ScenarioClient} that each suite adapts from its SDK, and to the
 * {@link FakeApi} the server was started against (./fake-api.ts).
 *
 * HOW A SUITE USES THIS FILE.
 * ```ts
 * for (const scenario of scenariosFor(client, { secondClient: Boolean(second) })) {
 *   it(scenario.title, () => scenario.run({ client, second, fake, tenant: TENANT_ALPHA, other: TENANT_BETA }));
 * }
 * ```
 * Scenarios share one fake API and run in any order, so each one measures what it changed (a count
 * before and after) and gives every send a text of its own, so no Idempotency-Key repeats.
 *
 * ELICITATION. A held send reaches the client in one of two ways (src/approval.ts): as a tool
 * result with the approval link and code, or as an input request that the client answers by
 * opening the link. The adapter records every URL elicitation it handled in
 * {@link ToolCallOutcome.elicitedUrls}, and {@link expectsElicitation} says which way a client
 * must get, so one scenario covers a held send with and without URL elicitation declared.
 */
import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { Ajv2020 } from "ajv/dist/2020.js";
import { HOLD_MARKER, type FakeApi, type TenantFixture } from "./fake-api.js";

/** The protocol era of a client: 2026-07-28 and later, or the 2025 family. */
export type Era = "modern" | "legacy";

/** How the client reaches the server. */
export type Transport = "stdio" | "http";

/** The eleven tool names in the fixed registration order of plan M5.1. */
export const EXPECTED_TOOL_ORDER = [
  "zapclaw_whoami",
  "whatsapp_list_numbers",
  "whatsapp_list_templates",
  "whatsapp_check_contact",
  "whatsapp_list_conversations",
  "whatsapp_read_conversation",
  "whatsapp_send_text",
  "whatsapp_send_template",
  "whatsapp_send_media",
  "whatsapp_mark_read",
  "whatsapp_get_send_status",
] as const;

/** The server name every client must discover. */
export const EXPECTED_SERVER_NAME = "zapclaw-whatsapp-mcp";

/** One entry of tools/list, as far as the scenarios read it. */
export interface ListedTool {
  readonly name: string;
  readonly title?: string | undefined;
  readonly description?: string | undefined;
  readonly inputSchema?: unknown;
  readonly outputSchema?: unknown;
  readonly annotations?: Readonly<Record<string, unknown>> | undefined;
  readonly _meta?: Readonly<Record<string, unknown>> | undefined;
}

/** What a tools/call came to, after the adapter handled any elicitation. */
export interface ToolCallOutcome {
  readonly isError: boolean;
  readonly structuredContent: Record<string, unknown> | undefined;
  /** The text content blocks joined. */
  readonly text: string;
  /** Every URL the adapter was asked to open (URL mode elicitation) during this call. */
  readonly elicitedUrls: readonly string[];
}

/** What server/discover returned, as far as the scenarios read it. */
export interface DiscoverFacts {
  readonly serverName: string | undefined;
  readonly supportedVersions: readonly string[];
  readonly hasTools: boolean;
}

/** The part of an MCP client the scenarios need. Each suite adapts its SDK to this. */
export interface ScenarioClient {
  readonly era: Era;
  readonly transport: Transport;
  /** True when the client declared URL mode elicitation and answers it. */
  readonly declaresUrlElicitation: boolean;
  /** Present on a modern era client only. */
  discover?(): Promise<DiscoverFacts>;
  listTools(): Promise<readonly ListedTool[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<ToolCallOutcome>;
}

/** Everything a scenario runs against. */
export interface ScenarioContext {
  /** A client authenticated as `tenant`. */
  readonly client: ScenarioClient;
  /** A client authenticated as `other`, for the scenarios that interleave two tenants. */
  readonly second?: ScenarioClient | undefined;
  /** The fake API both clients' server talks to. */
  readonly fake: FakeApi;
  readonly tenant: TenantFixture;
  readonly other: TenantFixture;
}

/** One reusable end to end case. */
export interface Scenario {
  /** Stable, unique, kebab case with colons: used in test names and reports. */
  readonly id: string;
  readonly title: string;
  /** True when the scenario needs a second client authenticated as the other tenant. */
  readonly needsSecondClient?: boolean;
  /** True when the scenario applies to this client at all (default: always). */
  readonly applies?: (client: ScenarioClient) => boolean;
  run(context: ScenarioContext): Promise<void>;
}

/**
 * Whether a held send must reach this client as an elicitation (true) or as a tool result with the
 * approval link (false), following the table of src/approval.ts: a client that declared URL
 * elicitation gets it everywhere except over the stateless HTTP leg of the 2025 era.
 */
export const expectsElicitation = (client: Pick<ScenarioClient, "era" | "transport" | "declaresUrlElicitation">): boolean =>
  client.declaresUrlElicitation && !(client.era === "legacy" && client.transport === "http");

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

const ajv = new Ajv2020({ strict: false, allErrors: true });

/** Fails the test unless `value` matches the JSON Schema `schema` (an outputSchema of tools/list). */
export const expectMatchesSchema = (schema: unknown, value: unknown, label: string): void => {
  const validate = ajv.compile(schema as object);
  const ok = validate(value);
  expect(ok, `${label} does not match its outputSchema: ${JSON.stringify(validate.errors)}`).toBe(true);
};

/** A text that is unique per call, so the derived Idempotency-Key never repeats across scenarios. */
const nonce = (): string => randomUUID().slice(0, 8);

/** The text of a send that the fake API holds. */
export const heldText = (label: string): string => `${label} ${HOLD_MARKER} ${nonce()}`;

const structured = (outcome: ToolCallOutcome, label: string): Record<string, unknown> => {
  expect(outcome.isError, `${label} returned an error: ${outcome.text}`).toBe(false);
  expect(outcome.structuredContent, `${label} has no structuredContent`).toBeDefined();
  return outcome.structuredContent as Record<string, unknown>;
};

const toolByName = async (client: ScenarioClient, name: string): Promise<ListedTool> => {
  const tools = await client.listTools();
  const found = tools.find((tool) => tool.name === name);
  expect(found, `tools/list has no ${name}`).toBeDefined();
  return found as ListedTool;
};

const record = (value: unknown): Record<string, unknown> => {
  expect(typeof value === "object" && value !== null && !Array.isArray(value)).toBe(true);
  return value as Record<string, unknown>;
};

/** Calls a tool, checks the answer against the outputSchema of tools/list, and returns the body. */
export const callChecked = async (
  client: ScenarioClient,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> => {
  const tool = await toolByName(client, name);
  const outcome = await client.callTool(name, args);
  const body = structured(outcome, name);
  expect(tool.outputSchema, `${name} publishes no outputSchema`).toBeDefined();
  expectMatchesSchema(tool.outputSchema, body, name);
  return body;
};

// ---------------------------------------------------------------------------------------------
// The arguments of every tool for a tenant
// ---------------------------------------------------------------------------------------------

/** A valid call of each tool for `tenant`. Sends are unmarked: they are sent, not held. */
export const toolArguments = (tenant: TenantFixture): Record<(typeof EXPECTED_TOOL_ORDER)[number], Record<string, unknown>> => ({
  zapclaw_whoami: {},
  whatsapp_list_numbers: {},
  whatsapp_list_templates: {},
  whatsapp_check_contact: { contact: tenant.contact },
  whatsapp_list_conversations: {},
  whatsapp_read_conversation: { contact: tenant.contact },
  whatsapp_send_text: { contact: tenant.contact, text: `Hello from the end to end suite ${nonce()}` },
  whatsapp_send_template: {
    contact: tenant.contact,
    templateName: tenant.templateName,
    language: "en_US",
    variables: { header: [tenant.orderNumber], body: ["Sam", tenant.orderNumber, "Store 2"], buttons: [{ index: 0, value: tenant.orderNumber }] },
  },
  whatsapp_send_media: {
    contact: tenant.contact,
    mediaType: "image",
    url: "https://example.com/parcel.png",
    caption: `Your parcel ${nonce()}`,
  },
  whatsapp_mark_read: { messageId: "msg_2b8e6f10-9c4d-4e2a-b7f1-3c5d7e9f1a2b" },
  whatsapp_get_send_status: { id: `msg_${randomUUID()}` },
});

// ---------------------------------------------------------------------------------------------
// Held sends
// ---------------------------------------------------------------------------------------------

/** The three send tools and a marked call of each; the fake API holds a send that carries the marker. */
export const HELD_SEND_CASES = [
  {
    tool: "whatsapp_send_text",
    kind: "text",
    args: (tenant: TenantFixture): Record<string, unknown> => ({ contact: tenant.contact, text: heldText("Order update") }),
  },
  {
    tool: "whatsapp_send_template",
    kind: "template",
    args: (tenant: TenantFixture): Record<string, unknown> => ({
      contact: tenant.contact,
      templateName: tenant.templateName,
      language: "en_US",
      variables: { header: [tenant.orderNumber], body: [heldText("Sam"), tenant.orderNumber, "Store 2"] },
    }),
  },
  {
    tool: "whatsapp_send_media",
    kind: "media",
    args: (tenant: TenantFixture): Record<string, unknown> => ({
      contact: tenant.contact,
      mediaType: "image",
      url: "https://example.com/parcel.png",
      caption: heldText("Parcel photo"),
    }),
  },
] as const;

/**
 * Sends a marked call and checks the whole hold path for the client's elicitation setting: the
 * fake API recorded one hold for the tenant and sent nothing, and the client learned of the hold by
 * the right route.
 */
export const runHeldSend = async (
  context: ScenarioContext,
  heldCase: (typeof HELD_SEND_CASES)[number],
): Promise<void> => {
  const { client, fake, tenant } = context;
  const holdsBefore = fake.holds(tenant.id).length;
  const sentBefore = fake.sent(tenant.id).length;
  const tool = await toolByName(client, heldCase.tool);
  const outcome = await client.callTool(heldCase.tool, { ...heldCase.args(tenant) });

  const holds = fake.holds(tenant.id);
  expect(holds.length, "exactly one hold was created").toBe(holdsBefore + 1);
  expect(fake.sent(tenant.id).length, "a held send sends nothing").toBe(sentBefore);
  const hold = holds[holds.length - 1];
  expect(hold?.kind).toBe(heldCase.kind);
  expect(hold?.status).toBe("held");

  expect(outcome.isError, `held send returned an error: ${outcome.text}`).toBe(false);
  if (expectsElicitation(client)) {
    expect(outcome.elicitedUrls, "the client was asked to open the approval link once").toEqual([hold?.approvalUrl]);
    // After the person's (unanswered) approval the answer must still not claim a send.
    if (outcome.structuredContent !== undefined) {
      expect(outcome.structuredContent["outcome"]).not.toBe("sent");
    }
    return;
  }
  expect(outcome.elicitedUrls, "no elicitation without the capability").toEqual([]);
  const body = structured(outcome, heldCase.tool);
  expectMatchesSchema(tool.outputSchema, body, heldCase.tool);
  expect(body["outcome"]).toBe("held_for_approval");
  expect(body["id"]).toBe(`hold_${hold?.holdId}`);
  const approval = record(body["approval"]);
  expect(approval["url"]).toBe(hold?.approvalUrl);
  expect(approval["code"]).toBe(hold?.code);
};

// ---------------------------------------------------------------------------------------------
// The scenarios
// ---------------------------------------------------------------------------------------------

/** What each tool's answer must say about the tenant that called it. */
const TENANT_CHECKS: Readonly<Record<string, (body: Record<string, unknown>, tenant: TenantFixture, other: TenantFixture) => void>> = {
  zapclaw_whoami: (body, tenant, other) => {
    expect(record(body["client"])["name"]).toBe(tenant.clientName);
    expect(JSON.stringify(body)).not.toContain(other.clientName);
    expect((body["numbers"] as { from: string }[])[0]?.from).toBe(tenant.from);
  },
  whatsapp_list_numbers: (body, tenant, other) => {
    const numbers = body["numbers"] as { from: string }[];
    expect(numbers.map((n) => n.from)).toEqual([tenant.from]);
    expect(JSON.stringify(body)).not.toContain(other.from);
  },
  whatsapp_list_templates: (body, tenant, other) => {
    const templates = body["templates"] as { name: string }[];
    expect(templates.map((t) => t.name)).toEqual([tenant.templateName]);
    expect(JSON.stringify(body)).not.toContain(other.templateName);
  },
  whatsapp_check_contact: (body, tenant) => {
    expect(record(body["contact"])["id"]).toBe(tenant.contact);
  },
  whatsapp_list_conversations: (body, tenant, other) => {
    const conversations = body["conversations"] as { contact: string }[];
    expect(conversations[0]?.contact).toBe(tenant.contact);
    expect(JSON.stringify(body)).not.toContain(other.contact);
  },
  whatsapp_read_conversation: (body, tenant, other) => {
    expect(record(body["contact"])["id"]).toBe(tenant.contact);
    const messages = body["messages"] as {
      text: { untrusted: boolean; value: string | null };
      direction: string;
      contentStored?: boolean;
    }[];
    const inbound = messages.find((m) => m.direction === "inbound");
    // Text written by the contact is marked untrusted.
    expect(inbound?.text.untrusted).toBe(true);
    // The message whose content was not kept is marked, and the result says why its text is missing.
    expect(messages.map((m) => m.contentStored)).toEqual([false, undefined, undefined, undefined]);
    expect(body["contentNotice"]).toContain("Message retention");
    expect(JSON.stringify(body)).not.toContain(other.orderNumber);
  },
};

const toolScenario = (name: (typeof EXPECTED_TOOL_ORDER)[number]): Scenario => ({
  id: `tool:${name}`,
  title: `${name} answers a valid call with a body that matches its outputSchema`,
  async run({ client, fake, tenant, other }) {
    const args = toolArguments(tenant);
    const before = fake.requestsOf(tenant.id).length;
    let call = args[name];
    if (name === "whatsapp_get_send_status") {
      // Status of a message this very test sent.
      const sentBody = await callChecked(client, "whatsapp_send_text", args["whatsapp_send_text"]);
      expect(sentBody["outcome"]).toBe("sent");
      call = { id: sentBody["id"] };
    }
    const body = await callChecked(client, name, call);
    TENANT_CHECKS[name]?.(body, tenant, other);
    if (name === "whatsapp_send_text" || name === "whatsapp_send_template" || name === "whatsapp_send_media") {
      expect(body["outcome"]).toBe("sent");
      expect(String(body["id"])).toMatch(/^msg_[0-9a-f-]{36}$/);
    }
    if (name === "whatsapp_get_send_status") {
      expect(body["kind"]).toBe("message");
      expect(body["status"]).toBe("delivered");
    }
    if (name === "whatsapp_mark_read") {
      expect(body["ok"]).toBe(true);
    }
    // Every call used this tenant's credential and nobody else's.
    const mine = fake.requestsOf(tenant.id).slice(before);
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((r) => r.status < 500)).toBe(true);
  },
});

/** The scenarios, in the order a suite should run them. */
export const SCENARIOS: readonly Scenario[] = [
  {
    id: "discover",
    title: "server/discover names the server and offers tools",
    applies: (client) => typeof client.discover === "function",
    async run({ client }) {
      const facts = await (client.discover as () => Promise<DiscoverFacts>)();
      expect(facts.serverName).toBe(EXPECTED_SERVER_NAME);
      expect(facts.supportedVersions.length).toBeGreaterThan(0);
      expect(facts.hasTools).toBe(true);
    },
  },
  {
    id: "list-tools",
    title: "tools/list returns the eleven tools in the fixed order with strict schemas",
    async run({ client }) {
      const tools = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual([...EXPECTED_TOOL_ORDER]);
      for (const tool of tools) {
        const input = record(tool.inputSchema);
        expect(input["type"], `${tool.name} inputSchema`).toBe("object");
        expect(input["additionalProperties"], `${tool.name} accepts unknown fields`).toBe(false);
        expect(tool.outputSchema, `${tool.name} outputSchema`).toBeDefined();
        const annotations = record(tool.annotations);
        // OpenAI's plugin directory wants all three on every tool, read only ones included.
        for (const hint of ["readOnlyHint", "destructiveHint", "openWorldHint"]) {
          expect(typeof annotations[hint], `${tool.name} ${hint}`).toBe("boolean");
        }
        expect(tool.description?.length ?? 0, `${tool.name} description`).toBeGreaterThan(40);
      }
      const byName = new Map(tools.map((tool) => [tool.name, tool] as const));
      for (const name of ["whatsapp_send_text", "whatsapp_send_template", "whatsapp_send_media"]) {
        expect(record(byName.get(name)?.annotations)["readOnlyHint"], `${name} is a send`).toBe(false);
      }
      for (const name of ["zapclaw_whoami", "whatsapp_list_numbers", "whatsapp_check_contact", "whatsapp_get_send_status"]) {
        expect(record(byName.get(name)?.annotations)["readOnlyHint"], `${name} only reads`).toBe(true);
      }
    },
  },
  ...EXPECTED_TOOL_ORDER.map(toolScenario),
  ...HELD_SEND_CASES.map(
    (heldCase): Scenario => ({
      id: `held-send:${heldCase.kind}`,
      title: `a ${heldCase.kind} send that the guard holds reaches the person for approval, nothing is sent`,
      run: (context) => runHeldSend(context, heldCase),
    }),
  ),
  {
    id: "held-send:status",
    title: "a held send reads as held through whatsapp_get_send_status",
    async run(context) {
      const { client, fake, tenant } = context;
      await runHeldSend(context, HELD_SEND_CASES[0]);
      const hold = fake.holds(tenant.id).at(-1);
      const body = await callChecked(client, "whatsapp_get_send_status", { id: `hold_${hold?.holdId}` });
      expect(body["kind"]).toBe("held_send");
      expect(body["status"]).toBe("held");
    },
  },
  {
    id: "dry-run",
    title: "a dry run reports what would happen and creates nothing",
    async run({ client, fake, tenant }) {
      const holds = fake.holds(tenant.id).length;
      const sent = fake.sent(tenant.id).length;
      const body = await callChecked(client, "whatsapp_send_text", {
        contact: tenant.contact,
        text: heldText("Dry run"),
        dryRun: true,
      });
      expect(body["outcome"]).toBe("would_hold");
      expect(fake.holds(tenant.id).length).toBe(holds);
      expect(fake.sent(tenant.id).length).toBe(sent);
      const clean = await callChecked(client, "whatsapp_send_text", {
        contact: tenant.contact,
        text: `Dry run ${nonce()}`,
        dryRun: true,
      });
      expect(clean["outcome"]).toBe("would_send");
    },
  },
  {
    id: "two-tenants",
    title: "two keys interleaved never see each other's data, holds or messages",
    needsSecondClient: true,
    async run({ client, second, fake, tenant, other }) {
      expect(second, "this scenario needs a second client").toBeDefined();
      const b = second as ScenarioClient;
      const whoA1 = await callChecked(client, "zapclaw_whoami", {});
      const whoB = await callChecked(b, "zapclaw_whoami", {});
      const whoA2 = await callChecked(client, "zapclaw_whoami", {});
      expect(record(whoA1["client"])["name"]).toBe(tenant.clientName);
      expect(record(whoB["client"])["name"]).toBe(other.clientName);
      expect(record(whoA2["client"])["name"]).toBe(tenant.clientName);

      // A hold of A is invisible to B, and B's own hold is invisible to A.
      const holdsA = fake.holds(tenant.id).length;
      await runHeldSend({ client, fake, tenant, other }, HELD_SEND_CASES[0]);
      await runHeldSend({ client: b, fake, tenant: other, other: tenant }, HELD_SEND_CASES[0]);
      const holdA = fake.holds(tenant.id)[holdsA];
      const holdB = fake.holds(other.id).at(-1);
      expect(holdA?.tenantId).toBe(tenant.id);
      expect(holdB?.tenantId).toBe(other.id);

      const own = await callChecked(client, "whatsapp_get_send_status", { id: `hold_${holdA?.holdId}` });
      expect(own["status"]).toBe("held");
      const foreign = await b.callTool("whatsapp_get_send_status", { id: `hold_${holdA?.holdId}` });
      expect(foreign.isError, "tenant B must not read tenant A's hold").toBe(true);

      // B cannot read A's conversation either.
      const peek = await b.callTool("whatsapp_read_conversation", { contact: tenant.contact });
      expect(peek.isError).toBe(true);
      expect(JSON.stringify(peek)).not.toContain(tenant.profileName);

      // Every request carried a known credential: the fake API never saw an unknown key.
      expect(fake.requests.filter((r) => r.tenantId === null).length).toBe(0);
    },
  },
];

/**
 * The scenarios that apply to a client.
 *
 * @param client The adapted client.
 * @param options `secondClient: true` when the suite also has a client for the other tenant.
 */
export const scenariosFor = (
  client: ScenarioClient,
  options: { readonly secondClient?: boolean } = {},
): Scenario[] =>
  SCENARIOS.filter(
    (scenario) =>
      (scenario.applies === undefined || scenario.applies(client)) &&
      (scenario.needsSecondClient !== true || options.secondClient === true),
  );

/**
 * End to end, Inspector CLI check of the tool names and annotations (plan M15.4 item 4, MCPP-24).
 *
 * The MCP Inspector CLI (`@modelcontextprotocol/inspector` 2.11.0, the pinned dev dependency) starts
 * the built CLI (`dist/cli.js`) over stdio and asks it for `tools/list`, the way a registry or an
 * operator would. Two kinds of run are checked against the table of plan M5.1:
 * - keyless: no key in the environment. The server lists all eleven tools with the assistant
 *   `_meta`, which is the probe every catalog runs.
 * - keyed: a fixture key file (ZAPCLAW_API_KEY_FILE, so the key never reaches a command line) against
 *   the fake API through Prism in proxy mode, which also checks the key probe against the pinned
 *   OpenAPI file. The list holds the tools of the key's scopes with the `_meta` of its mode: assistant
 *   mode carries the confirmation hint of the send tools, autonomous mode does not.
 *
 * The expected table is plan M5.1 written out here, not read from src/, so a drift of the server
 * from the plan fails in this file.
 */
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TENANT_ALPHA, TENANT_BETA, startFakeApi, type FakeApi, type FakeScope, type TenantFixture } from "./fake-api.js";
import { DIST_CLI, PACKAGE_ROOT, e2eEnv, ensureBuilt, startPrism, type PrismHandle } from "./harness.js";

/** The Inspector launcher of the pinned package; running it with node avoids a PATH lookup. */
const INSPECTOR_CLI = join(
  PACKAGE_ROOT,
  "node_modules",
  "@modelcontextprotocol",
  "inspector",
  "clients",
  "launcher",
  "build",
  "index.js",
);

/** A whole Inspector run: the launcher, the stdio server and the request. */
const RUN_TIMEOUT_MS = 90_000;

/** The `_meta` the M5.1 table gives a tool, per mode. */
type Meta = Readonly<Record<string, unknown>>;

interface ToolRow {
  readonly name: string;
  readonly scope: FakeScope;
  readonly annotations: Readonly<Record<string, boolean>>;
  /** `_meta` in every mode. */
  readonly meta?: Meta;
  /** `_meta` in assistant mode only. */
  readonly assistantMeta?: Meta;
}

const readOnly = (openWorldHint: boolean): Readonly<Record<string, boolean>> => ({
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint,
});

const SEND: Readonly<Record<string, boolean>> = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

const MARK_READ: Readonly<Record<string, boolean>> = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true,
};

const CONFIRMATION_META: Meta = { "anthropic/requiresUserInteraction": true };
const READ_CONVERSATION_META: Meta = { "anthropic/maxResultSizeChars": 20_000 };

/** Plan M5.1, in the order of the fixed registration (the eleven names). */
const M51_TABLE: readonly ToolRow[] = [
  { name: "zapclaw_whoami", scope: "account:read", annotations: readOnly(false) },
  { name: "whatsapp_list_numbers", scope: "account:read", annotations: readOnly(false) },
  { name: "whatsapp_list_templates", scope: "account:read", annotations: readOnly(false) },
  { name: "whatsapp_check_contact", scope: "account:read", annotations: readOnly(false) },
  { name: "whatsapp_list_conversations", scope: "conversations:read", annotations: readOnly(true) },
  {
    name: "whatsapp_read_conversation",
    scope: "conversations:read",
    annotations: readOnly(true),
    meta: READ_CONVERSATION_META,
  },
  {
    name: "whatsapp_send_text",
    scope: "messages:send",
    annotations: SEND,
    assistantMeta: CONFIRMATION_META,
  },
  {
    name: "whatsapp_send_template",
    scope: "messages:send",
    annotations: SEND,
    assistantMeta: CONFIRMATION_META,
  },
  {
    name: "whatsapp_send_media",
    scope: "messages:send",
    annotations: SEND,
    assistantMeta: CONFIRMATION_META,
  },
  { name: "whatsapp_mark_read", scope: "messages:send", annotations: MARK_READ },
  { name: "whatsapp_get_send_status", scope: "account:read", annotations: readOnly(false) },
];

interface ExpectedTool {
  readonly name: string;
  readonly annotations: Readonly<Record<string, boolean>>;
  /** Undefined when the tool carries no `_meta` in this mode. */
  readonly meta: Meta | undefined;
}

/** The tools a key with these scopes lists, in order, with the `_meta` of its mode. */
const expectedFor = (scopes: readonly FakeScope[], mode: "assistant" | "autonomous"): ExpectedTool[] =>
  M51_TABLE.filter((row) => scopes.includes(row.scope)).map((row) => {
    const meta: Meta = { ...row.meta, ...(mode === "assistant" ? row.assistantMeta : undefined) };
    return {
      name: row.name,
      annotations: row.annotations,
      meta: Object.keys(meta).length === 0 ? undefined : meta,
    };
  });

const ALL_SCOPES: readonly FakeScope[] = ["account:read", "conversations:read", "messages:send"];

/** A syntactically valid agent key (zc_agent_ and 32 characters) built from a seed, as the fake API expects. */
const keyOf = (seed: string): string => `zc_agent_${seed.padEnd(32, "x").slice(0, 32)}`;

/** A key that reads the account and nothing else, in autonomous mode. */
const AUTONOMOUS_READER: TenantFixture = {
  ...TENANT_BETA,
  id: "inspector-reader",
  key: keyOf("InspectorReaderKeyE2e"),
  scopes: ["account:read"],
  mode: "autonomous",
};

/** A key with every scope, in autonomous mode. */
const AUTONOMOUS_FULL: TenantFixture = {
  ...TENANT_BETA,
  id: "inspector-autonomous",
  key: keyOf("InspectorAutonomousKeyE2e"),
  scopes: ALL_SCOPES,
  mode: "autonomous",
};

/** What one Inspector run printed and how it ended. */
interface InspectorRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Runs `inspector --cli node dist/cli.js --method tools/list` with the given environment options
 * placed before the target. The Inspector runs under the given environment, so the parent's
 * ZAPCLAW_ variables are scrubbed by the caller (e2eEnv).
 */
const runInspector = (envOptions: readonly string[], env: Record<string, string>): Promise<InspectorRun> =>
  new Promise((resolve) => {
    const args = [
      INSPECTOR_CLI,
      "--cli",
      ...envOptions,
      process.execPath,
      DIST_CLI,
      "--method",
      "tools/list",
    ];
    execFile(
      process.execPath,
      args,
      { env, timeout: RUN_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });

/** The tools of one printed listing, as the Inspector wrote them. */
interface PrintedTool {
  readonly name: string;
  readonly title?: string;
  readonly annotations?: Readonly<Record<string, unknown>>;
  readonly _meta?: Readonly<Record<string, unknown>>;
}

const printedTools = (stdout: string): PrintedTool[] => {
  const parsed = JSON.parse(stdout) as { tools?: unknown };
  if (!Array.isArray(parsed.tools)) throw new TypeError("The Inspector printed no tools array.");
  return parsed.tools as PrintedTool[];
};

/** Checks one printed listing against the expected tools: names in order, annotations, and `_meta`. */
const expectListing = (run: InspectorRun, expected: readonly ExpectedTool[]): void => {
  expect(run.code, run.stderr).toBe(0);
  const tools = printedTools(run.stdout);
  expect(tools.map((tool) => tool.name)).toEqual(expected.map((tool) => tool.name));
  tools.forEach((tool, index) => {
    const want = expected[index];
    if (want === undefined) throw new Error(`No expected tool at ${index}.`);
    expect(tool.title, `${tool.name} title`).toEqual(expect.any(String));
    // annotations.title repeats the title: Anthropic's directory reads the listing name there.
    expect(tool.annotations, `${tool.name} annotations`).toEqual({ ...want.annotations, title: tool.title });
    if (want.meta === undefined) expect(tool._meta, `${tool.name} _meta`).toBeUndefined();
    else expect(tool._meta, `${tool.name} _meta`).toEqual(want.meta);
  });
};

describe("Inspector CLI: tool names and annotations (plan M15.4 item 4)", () => {
  let api: FakeApi | undefined;
  let prism: PrismHandle | undefined;
  let keyDir: string | undefined;
  const keyFiles = new Map<string, string>();

  beforeAll(async () => {
    await ensureBuilt();
    api = await startFakeApi({ tenants: [TENANT_ALPHA, AUTONOMOUS_READER, AUTONOMOUS_FULL] });
    prism = await startPrism({ mode: "proxy", upstream: api.url });
    keyDir = mkdtempSync(join(tmpdir(), "mcpp24-inspector-"));
    for (const tenant of [TENANT_ALPHA, AUTONOMOUS_READER, AUTONOMOUS_FULL]) {
      const file = join(keyDir, `${tenant.id}.key`);
      writeFileSync(file, tenant.key, { mode: 0o600 });
      keyFiles.set(tenant.id, file);
    }
  }, 240_000);

  afterAll(async () => {
    await prism?.close();
    await api?.close();
    if (keyDir !== undefined) rmSync(keyDir, { recursive: true, force: true });
  });

  it(
    "keyless: lists the eleven tools with the M5.1 annotations and the assistant _meta",
    async () => {
      const run = await runInspector([], e2eEnv());
      expectListing(run, expectedFor(ALL_SCOPES, "assistant"));
      expect(printedTools(run.stdout)).toHaveLength(11);
    },
    RUN_TIMEOUT_MS,
  );

  it(
    "keyed, assistant mode, every scope: the same eleven tools with the assistant _meta",
    async () => {
      const run = await runInspector(
        ["-e", `ZAPCLAW_API_KEY_FILE=${keyFiles.get(TENANT_ALPHA.id) ?? ""}`, "-e", `ZAPCLAW_API_URL=${prism?.url ?? ""}`],
        e2eEnv(),
      );
      expectListing(run, expectedFor(TENANT_ALPHA.scopes, "assistant"));
      expect(run.stdout + run.stderr).not.toContain(TENANT_ALPHA.key);
    },
    RUN_TIMEOUT_MS,
  );

  it(
    "keyed, autonomous mode, account:read only: five tools and no _meta",
    async () => {
      const run = await runInspector(
        [
          "-e",
          `ZAPCLAW_API_KEY_FILE=${keyFiles.get(AUTONOMOUS_READER.id) ?? ""}`,
          "-e",
          `ZAPCLAW_API_URL=${prism?.url ?? ""}`,
        ],
        e2eEnv(),
      );
      expectListing(run, expectedFor(AUTONOMOUS_READER.scopes, "autonomous"));
      expect(printedTools(run.stdout).map((tool) => tool.name)).toEqual([
        "zapclaw_whoami",
        "whatsapp_list_numbers",
        "whatsapp_list_templates",
        "whatsapp_check_contact",
        "whatsapp_get_send_status",
      ]);
      expect(run.stdout + run.stderr).not.toContain(AUTONOMOUS_READER.key);
    },
    RUN_TIMEOUT_MS,
  );

  it(
    "keyed, autonomous mode, every scope: eleven tools, no confirmation hint on the sends",
    async () => {
      const run = await runInspector(
        ["-e", `ZAPCLAW_API_KEY_FILE=${keyFiles.get(AUTONOMOUS_FULL.id) ?? ""}`, "-e", `ZAPCLAW_API_URL=${prism?.url ?? ""}`],
        e2eEnv(),
      );
      expectListing(run, expectedFor(AUTONOMOUS_FULL.scopes, "autonomous"));
      const sends = printedTools(run.stdout).filter((tool) => tool.name.startsWith("whatsapp_send_"));
      expect(sends).toHaveLength(3);
      for (const send of sends) expect(send._meta, `${send.name} _meta`).toBeUndefined();
      expect(run.stdout + run.stderr).not.toContain(AUTONOMOUS_FULL.key);
    },
    RUN_TIMEOUT_MS,
  );
});

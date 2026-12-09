/**
 * The server factory of the ZapClaw WhatsApp MCP server (plan M3 server conventions, M5.1,
 * M12.2 startup steps 2 and 3, M12.3, M13.2 tool list).
 *
 * One factory serves both protocol eras and both transports. `serveStdio(factory)` pins one
 * instance per stdio connection; `createMcpHandler(factory, { legacy: 'stateless' })` builds one
 * instance per HTTP request. Either way the instance is built from a {@link ServerAuth} that the
 * caller resolved for one credential, so nothing here is module state and two credentials never
 * share an instance, a client or a codec (plan M12.3, isolation in one process).
 *
 * WHAT THE FACTORY DECIDES.
 * - Order. Tools register in TOOL_ORDER order, whatever order the definitions arrive in. A
 *   definition whose name is not in TOOL_ORDER, a name given twice, or a definition without an
 *   object outputSchema fails fast when the factory is created, never in a model session.
 * - Which tools. A credential whose key probe succeeded lists only the tools of its scopes, with
 *   the `_meta` of its mode (M13.2: not every client handles a per-tool step-up). A context with
 *   no usable key, and a context whose probe failed, list all eleven with assistant `_meta`, the
 *   stricter of the two, so registries and the Inspector can probe the server (M12.2 step 2).
 * - What a call does before the handler runs.
 *   `keyless`: every call answers KEY_SETUP, with the reason when the caller knows it (for
 *   example an expired or revoked key found at startup).
 *   `key`: the handler runs with the mode and scopes of the probe.
 *   `deferred` (the startup probe failed, for example offline): every call validates the key
 *   first (GET /api/v1/key, M12.2 step 3). An expired or revoked key answers KEY_SETUP with the
 *   reason, a tool outside the key's scopes answers SCOPE_MISSING, and a probe that cannot
 *   finish answers its own tool error; the handler never runs on an unknown mode. A successful
 *   probe is reused for KEY_INFO_TTL_MS; it shapes only scope and mode, because every tool call
 *   still reaches the REST API with the caller's key, where revocation is immediate.
 * - Caching. List results carry `ttlMs` of five minutes. `cacheScope` follows the authorization:
 *   `private` whenever the list depends on a credential, `public` only for a keyless context,
 *   whose lists are the same for everyone. Only the 2026-07-28 codec writes these fields; 2025 era
 *   answers are unchanged.
 * - requestState. `ServerOptions.requestState.verify` is the hold codec of this credential, so
 *   a tampered, expired or foreign state answers -32602 before any handler runs. A keyless
 *   context has no codec and refuses every state.
 * - Surface. The instructions of M6.1, the messaging rules resource and both prompts of M6.3.
 *
 * WHAT A HANDLER RECEIVES. A {@link ServerToolContext}: the ToolContext of tools/shared.ts plus
 * `approval`, the codec, host mode and approval facts (era, transport, declared client
 * capabilities) that approval.ts needs for `respondToHold` and `resumeHold`. The API client is
 * built per call through the caller's `createClient`, with the MCP client's identity and
 * protocol version of that request for the analytics headers; the credential stays in the
 * caller's closure and never passes through this module.
 */
import { z } from "zod";
import {
  CLIENT_INFO_META_KEY,
  McpServer,
  PROTOCOL_VERSION_META_KEY,
  type CacheHint,
  type CacheScope,
  type CallToolResult,
  type ClientCapabilities,
  type McpServerFactory,
  type ServerContext,
} from "@modelcontextprotocol/server";
import type { ApiClient, ApiFailure, Credential, RequestContext } from "./api/client.js";
import { fetchKeyInfo, type KeyInfo, type KeyInfoFailure, type KeyInfoResult } from "./api/keyInfo.js";
import type { Scope } from "./api/operations.js";
import {
  approvalRequestFor,
  requestEra,
  type ApprovalHostMode,
  type ApprovalRequest,
  type ApprovalTransport,
  type ProtocolEra,
} from "./approval.js";
import { keySetupError, mapApiFailure, toolError, type MappedError } from "./errors.js";
import { SERVER_INSTRUCTIONS } from "./instructions.js";
import { registerFollowUpWithTemplatePrompt } from "./prompts/follow-up-with-template.js";
import { registerReplyToContactPrompt } from "./prompts/reply-to-contact.js";
import { registerMessagingRulesResource } from "./resources/messaging-rules.js";
import { invalidRequestStateError, type HoldStateCodec } from "./safety/state.js";
import { TOOLS, TOOL_ORDER } from "./toolOrder.js";
import {
  isToolAllowed,
  toolMeta,
  type AgentMode,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from "./tools/shared.js";

/** `serverInfo.name`: the name of the binary and of the User-Agent. */
export const SERVER_NAME = "zapclaw-whatsapp-mcp";

/**
 * `serverInfo.title`, the name clients and directories show. The company's name alone: WhatsApp's
 * brand rules keep WhatsApp out of another company's product name, so it appears only where the
 * server is described. The technical names (SERVER_NAME, the package, the registry name) keep it.
 */
export const SERVER_TITLE = "ZapClaw";

/**
 * `serverInfo.icons`: ZapClaw's icon as the remote endpoint serves it (http/app.ts ICON_PATH), the
 * mark on a white square that stays legible on light and dark themes.
 */
export const SERVER_ICONS = [{ src: "https://mcp.zapclaw.app/icon.png", mimeType: "image/png", sizes: ["256x256"] }];

/** `serverInfo.websiteUrl`. */
export const SERVER_WEBSITE_URL = "https://zapclaw.app/whatsapp-mcp-server.html";

/** `ttlMs` of every list result: five minutes (plan M3 server conventions). */
export const LIST_TTL_MS = 5 * 60 * 1000;

/** How long a deferred context reuses a successful key probe, in milliseconds. */
export const KEY_INFO_TTL_MS = 60_000;

/** The limit of the per-call key probe of a deferred context: the 5 seconds of startup (M12.2). */
export const CALL_PROBE_TIMEOUT_MS = 5_000;

/**
 * Largest number of array elements and object members one tools/call may carry. The biggest real
 * call (a template with every component filled) stays far below it.
 */
export const MAX_TOOL_INPUT_ELEMENTS = 1_000;

/** The list results that carry the cache hint. */
const LIST_METHODS = ["tools/list", "prompts/list", "resources/list", "resources/templates/list"] as const;

/** The three scopes of an agent key, in the order of plan M4.2. */
const KNOWN_SCOPES: readonly Scope[] = ["account:read", "conversations:read", "messages:send"];

/** KEY_SETUP reasons the factory knows. Fixed text: never a key, a URL with a key, or a body. */
export const KEY_SETUP_REASONS = Object.freeze({
  expired: "This AI agent key expired; extend it or create a new one at https://app.zapclaw.app/api-keys.",
  revoked: "This AI agent key is revoked or invalid; create a new one at https://app.zapclaw.app/api-keys.",
  notAgentKey: "This key is not an AI agent key; create one at https://app.zapclaw.app/api-keys.",
});

/** What a key may do: the mode and scopes from GET /api/v1/key. */
export interface KeyAccess {
  readonly mode: AgentMode;
  readonly scopes: readonly Scope[];
}

/**
 * Everything a credential brings to the factory. The caller owns the credential: `createClient`
 * closes over it, and this module never sees it.
 */
export interface CredentialBinding {
  /**
   * Builds an API client bound to this credential for one call. `context` carries the MCP
   * client's name, version and negotiated protocol of that request.
   */
  readonly createClient: (context: RequestContext) => ApiClient;
  /**
   * Stable for one credential, different for another: the `credential` input of the derived
   * Idempotency-Key (safety/idempotency.ts). Never logged and never put in a result.
   */
  readonly credentialId: string;
  /** The requestState codec bound to this credential (safety/state.ts). */
  readonly holdState: HoldStateCodec;
}

/** The credential state the factory serves. */
export type ServerAuth =
  /** No usable key: all eleven tools with assistant `_meta`, and every call answers KEY_SETUP. */
  | { readonly kind: "keyless"; readonly reason?: string | undefined }
  /** The key probe succeeded: the tools of its scopes, with the `_meta` of its mode. */
  | { readonly kind: "key"; readonly credential: CredentialBinding; readonly access: KeyAccess }
  /** The key probe failed or could not run: all eleven, and every call validates the key. */
  | { readonly kind: "deferred"; readonly credential: CredentialBinding };

/** Options of {@link createZapclawServer} and {@link createServerFactory}. */
export interface ZapclawServerOptions {
  /** The package version, for `serverInfo.version`. */
  readonly version: string;
  readonly auth: ServerAuth;
  /** How the client reaches this server; decides the approval path with the era. */
  readonly transport: ApprovalTransport;
  /** Which approval URLs a held send may carry (approval.ts `approvalHostModeFor`). */
  readonly approvalHostMode: ApprovalHostMode;
  /** The tool definitions; TOOLS of toolOrder.ts by default. */
  readonly tools?: readonly ToolDefinition[] | undefined;
  /** Test seam for the clock of the deferred probe cache, in milliseconds. */
  readonly now?: (() => number) | undefined;
}

/** What send tools need from the factory to answer a held send (approval.ts). */
export interface ToolApproval {
  /** The codec of this credential: mints the state of `inputRequired` and verifies a retry. */
  readonly codec: HoldStateCodec;
  readonly hostMode: ApprovalHostMode;
  /** Era, transport and declared client capabilities of this request. */
  readonly request: ApprovalRequest;
}

/** The context every handler receives: ToolContext plus the approval wiring. */
export interface ServerToolContext extends ToolContext {
  readonly sdk: ServerContext;
  readonly approval: ToolApproval;
}

/**
 * Checks tool definitions and returns them in TOOL_ORDER order. Throws a TypeError for a name
 * outside TOOL_ORDER, a name given twice, an unknown scope, or a missing or non object
 * outputSchema.
 */
export const orderTools = (tools: readonly ToolDefinition[]): ToolDefinition[] => {
  const order: readonly string[] = TOOL_ORDER;
  const seen = new Set<string>();
  for (const tool of tools) {
    const name: unknown = tool?.name;
    if (typeof name !== "string" || !order.includes(name)) {
      throw new TypeError(`Tool ${String(name)} is not in TOOL_ORDER.`);
    }
    if (seen.has(name)) throw new TypeError(`Tool ${name} is defined twice.`);
    seen.add(name);
    if (!KNOWN_SCOPES.includes(tool.scope)) throw new TypeError(`Tool ${name} names an unknown scope.`);
    let published: { type?: unknown } | undefined;
    try {
      published = tool.outputSchema === undefined ? undefined : z.toJSONSchema(tool.outputSchema, { io: "output" });
    } catch {
      published = undefined;
    }
    if (published?.type !== "object") throw new TypeError(`Tool ${name} must declare an object outputSchema.`);
  }
  return [...tools].sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));
};

/** The mode and known scopes of a key probe; a scope this package does not know is dropped. */
export const accessFromKeyInfo = (info: KeyInfo): KeyAccess => ({
  mode: info.connection.mode,
  scopes: KNOWN_SCOPES.filter((scope) => info.connection.scopes.includes(scope)),
});

/** The KEY_SETUP reason of a 401 from GET /api/v1/key. */
const credentialInvalidReason = (failure: KeyInfoFailure): string =>
  failure.code === "KEY_EXPIRED" ? KEY_SETUP_REASONS.expired : KEY_SETUP_REASONS.revoked;

/**
 * Maps the startup probe to the auth the factory serves (plan M12.2 step 3): success is `key`;
 * a rejected key (401, or a standard key) is `keyless` with the reason; anything else, offline,
 * a timeout, a 5xx, a 429, a key without account:read or an unreadable answer, is `deferred`.
 */
export const serverAuthFromProbe = (result: KeyInfoResult, credential: CredentialBinding): ServerAuth => {
  if (result.ok) return { kind: "key", credential, access: accessFromKeyInfo(result.info) };
  if (result.failure.kind === "credential_invalid") {
    return { kind: "keyless", reason: credentialInvalidReason(result.failure) };
  }
  if (result.failure.kind === "not_agent_key") return { kind: "keyless", reason: KEY_SETUP_REASONS.notAgentKey };
  return { kind: "deferred", credential };
};

/** A mapped error as the SDK's mutable CallToolResult. */
const asResult = (error: MappedError): CallToolResult => ({
  isError: true,
  content: error.result.content.map((block) => ({ type: block.type, text: block.text })),
});

const keySetup = (reason: string | undefined): CallToolResult =>
  asResult(reason === undefined ? keySetupError() : toolError("KEY_SETUP", { message: reason }));

/** SCOPE_MISSING for a scope, in the words of the connection's kind of credential (errors.ts). */
const scopeMissing = (scope: Scope, credential: Credential["kind"] | undefined): CallToolResult =>
  asResult(toolError("SCOPE_MISSING", { values: { scope }, credential }));

/** A probe failure as the ApiFailure errors.ts maps: by status and code, or UNREACHABLE. */
const probeFailureAsApiFailure = (failure: KeyInfoFailure): ApiFailure =>
  failure.status === undefined || failure.kind === "invalid_response"
    ? { ok: false, kind: "network", code: null, retryAfterSeconds: null, message: "The key check did not finish." }
    : {
        ok: false,
        kind: "http",
        status: failure.status,
        code: failure.code,
        retryAfterSeconds: failure.retryAfterSeconds,
        message: "The key check was refused.",
      };

/**
 * What a deferred context answers when the per-call probe fails. A key without account:read
 * cannot tell its mode, so every tool answers SCOPE_MISSING for account:read instead of running
 * on a guessed mode.
 */
const probeFailureResult = (failure: KeyInfoFailure, credential: Credential["kind"] | undefined): CallToolResult => {
  if (failure.kind === "credential_invalid") return keySetup(credentialInvalidReason(failure));
  if (failure.kind === "not_agent_key") return keySetup(KEY_SETUP_REASONS.notAgentKey);
  if (failure.kind === "scope_missing") return scopeMissing("account:read", credential);
  return asResult(mapApiFailure(probeFailureAsApiFailure(failure)));
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const stringOrUndefined = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/**
 * The MCP client's identity and protocol for the analytics headers of one call. Modern: the
 * request's own envelope. Legacy: what the client said at `initialize`. The API client cleans
 * and cuts these values before they reach a header.
 */
const requestContextOf = (server: McpServer, ctx: ServerContext, era: ProtocolEra): RequestContext => {
  if (era === "modern") {
    const envelope: unknown = ctx.mcpReq.envelope;
    const fields = isPlainObject(envelope) ? envelope : {};
    const info = isPlainObject(fields[CLIENT_INFO_META_KEY]) ? (fields[CLIENT_INFO_META_KEY] as Record<string, unknown>) : {};
    return {
      clientName: stringOrUndefined(info["name"]),
      clientVersion: stringOrUndefined(info["version"]),
      protocolVersion: stringOrUndefined(fields[PROTOCOL_VERSION_META_KEY]),
    };
  }
  const info = server.server.getClientVersion();
  return {
    clientName: info?.name,
    clientVersion: info?.version,
    protocolVersion: server.server.getNegotiatedProtocolVersion(),
  };
};

/** One cached successful probe of a deferred context. */
interface CachedAccess {
  readonly access: KeyAccess;
  readonly expiresAt: number;
}

/**
 * The per-call key check of a deferred context. A successful probe is shared for
 * KEY_INFO_TTL_MS, concurrent calls share one probe in flight, and a failure is never cached.
 */
const createDeferredCheck = (now: () => number) => {
  let cached: CachedAccess | undefined;
  let inFlight: Promise<KeyInfoResult> | undefined;
  return async (client: ApiClient): Promise<KeyInfoResult | KeyAccess> => {
    if (cached !== undefined && cached.expiresAt > now()) return cached.access;
    if (inFlight === undefined) {
      // No caller signal: the probe is shared, so one cancelled call must not fail the others.
      // CALL_PROBE_TIMEOUT_MS bounds it.
      const probe = fetchKeyInfo(client, { timeoutMs: CALL_PROBE_TIMEOUT_MS });
      inFlight = probe;
      void probe.then(
        (result) => {
          if (result.ok) cached = { access: accessFromKeyInfo(result.info), expiresAt: now() + KEY_INFO_TTL_MS };
        },
        () => undefined,
      ).finally(() => {
        if (inFlight === probe) inFlight = undefined;
      });
    }
    return inFlight;
  };
};

/** The cache hint of every list result for this authorization. */
const listCacheHints = (auth: ServerAuth): Partial<Record<(typeof LIST_METHODS)[number], CacheHint>> => {
  const cacheScope: CacheScope = auth.kind === "keyless" ? "public" : "private";
  return Object.fromEntries(LIST_METHODS.map((method) => [method, { ttlMs: LIST_TTL_MS, cacheScope }]));
};

/** The tools a context lists, and the mode whose `_meta` they carry. */
const listedTools = (auth: ServerAuth, tools: readonly ToolDefinition[]): { tools: ToolDefinition[]; mode: AgentMode } => {
  if (auth.kind === "key") {
    return { tools: tools.filter((tool) => isToolAllowed(tool, auth.access.scopes)), mode: auth.access.mode };
  }
  return { tools: [...tools], mode: "assistant" };
};

/** The checked inputs of one server instance. */
interface PreparedOptions extends ZapclawServerOptions {
  readonly ordered: readonly ToolDefinition[];
  readonly clock: () => number;
}

const prepare = (options: ZapclawServerOptions): PreparedOptions => {
  const { auth } = options;
  if (auth === null || typeof auth !== "object" || !["keyless", "key", "deferred"].includes(auth.kind)) {
    throw new TypeError("The server needs an auth of kind keyless, key or deferred.");
  }
  if (auth.kind !== "keyless") {
    const { credential } = auth;
    if (typeof credential?.createClient !== "function" || typeof credential.holdState?.verify !== "function") {
      throw new TypeError("A credential needs createClient and its holdState codec.");
    }
    if (typeof credential.credentialId !== "string" || credential.credentialId === "") {
      throw new TypeError("A credential needs a non empty credentialId.");
    }
  }
  if (options.transport !== "stdio" && options.transport !== "http") {
    throw new TypeError("The transport is stdio or http.");
  }
  return { ...options, ordered: orderTools(options.tools ?? TOOLS), clock: options.now ?? Date.now };
};

const buildServer = (options: PreparedOptions, era: ProtocolEra | undefined): McpServer => {
  const { auth } = options;
  const holdState = auth.kind === "keyless" ? undefined : auth.credential.holdState;
  const server = new McpServer(
    { name: SERVER_NAME, title: SERVER_TITLE, version: options.version, icons: SERVER_ICONS, websiteUrl: SERVER_WEBSITE_URL },
    {
      capabilities: { tools: { listChanged: false }, resources: { listChanged: false }, prompts: { listChanged: false } },
      instructions: SERVER_INSTRUCTIONS,
      cacheHints: listCacheHints(auth),
      maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS,
      requestState: {
        verify:
          holdState === undefined
            ? () => {
                throw invalidRequestStateError();
              }
            : (state: string, ctx: ServerContext) => holdState.verify(state, ctx),
      },
    },
  );

  const deferredCheck = auth.kind === "deferred" ? createDeferredCheck(options.clock) : undefined;
  const { tools, mode: listMode } = listedTools(auth, options.ordered);

  for (const tool of tools) {
    const meta = toolMeta(tool, listMode);
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        outputSchema: tool.outputSchema,
        // The same title again inside the annotations: Anthropic's directory reads the listing
        // name from annotations.title, while other clients read the tool's own title.
        annotations: { ...tool.annotations, title: tool.title },
        ...(meta === undefined ? {} : { _meta: meta }),
      },
      async (args: unknown, sdk: ServerContext): Promise<ToolResult> => {
        if (auth.kind === "keyless") return keySetup(auth.reason);
        const { credential } = auth;
        const callEra = era ?? requestEra(sdk);
        const client = credential.createClient(requestContextOf(server, sdk, callEra));
        let access: KeyAccess;
        if (auth.kind === "key") {
          access = auth.access;
        } else {
          const checked = await (deferredCheck as NonNullable<typeof deferredCheck>)(client);
          if ("ok" in checked) {
            if (!checked.ok) return probeFailureResult(checked.failure, client.credential);
            access = accessFromKeyInfo(checked.info);
          } else {
            access = checked;
          }
        }
        if (!isToolAllowed(tool, access.scopes)) return scopeMissing(tool.scope, client.credential);
        const legacyCapabilities: ClientCapabilities | undefined =
          callEra === "legacy" ? server.server.getClientCapabilities() : undefined;
        const ctx: ServerToolContext = {
          client,
          mode: access.mode,
          scopes: access.scopes,
          credentialId: credential.credentialId,
          signal: sdk.mcpReq.signal,
          sdk,
          approval: {
            codec: credential.holdState,
            hostMode: options.approvalHostMode,
            request: approvalRequestFor(sdk, {
              transport: options.transport,
              era: callEra,
              ...(legacyCapabilities === undefined ? {} : { legacyCapabilities }),
            }),
          },
        };
        return tool.handler(args as never, ctx);
      },
    );
  }

  registerMessagingRulesResource(server);
  registerReplyToContactPrompt(server);
  registerFollowUpWithTemplatePrompt(server);
  return server;
};

/**
 * Builds one server instance for one credential state. `era` is the era the serving entry
 * reported; when it is absent each call reads it from its own envelope.
 */
export const createZapclawServer = (options: ZapclawServerOptions, era?: ProtocolEra): McpServer =>
  buildServer(prepare(options), era);

/**
 * The factory for `serveStdio` and `createMcpHandler`. The options are checked once, here, so a
 * bad tool definition fails at startup; each call builds a fresh instance for the era the entry
 * reports.
 */
export const createServerFactory = (options: ZapclawServerOptions): McpServerFactory => {
  const prepared = prepare(options);
  return ({ era }) => buildServer(prepared, era);
};

/**
 * The shape every tool plugs into (plan M5.1, M5.2, M3 server conventions).
 *
 * One file holds four things, so each of the eleven tool modules stays small:
 *
 * 1. `ToolDefinition`: name, title, description, scope, annotations, `_meta`
 *    flags, the zod input and output schemas, and a handler that receives the
 *    arguments and a per-request `ToolContext`. The server factory (MCPP-10)
 *    registers the definitions in TOOL_ORDER order, filters them by the key's
 *    scopes and sets `_meta` by mode; the definitions only declare.
 * 2. The shared argument schemas of M5.2 (`from`, `contact`) and the few
 *    fields that several tools repeat (`limit`, `cursor`, `dryRun`,
 *    `replyToMessageId`). Their descriptions are the exact text the model sees.
 * 3. The annotation sets of M5.1, so a tool cannot drift from the table.
 * 4. `ok(result)`: the success result, `structuredContent` plus the same JSON
 *    as one text block for clients that predate structured output.
 *
 * WHY `contact` IS STRICT. A contact is exactly one recipient. The pattern
 * admits only the characters of a phone number or a BSUID (so no separator or
 * line break of any kind gets through), and no tool takes an
 * array, so a model cannot turn one send into a broadcast by packing numbers
 * into a field. The backend refuses it again (`INVALID_ARGUMENT`); this is the
 * first of the two walls.
 *
 * WHY NO RUNTIME IMPORT OF toolOrder.ts. toolOrder.ts will import the tool
 * modules, and each tool module imports this file. A value import back into
 * toolOrder.ts would be a cycle that reads TOOL_ORDER before it exists. Only
 * types cross that edge; the factory checks the names against TOOL_ORDER.
 *
 * Errors are not built here: refusals and REST failures become `isError`
 * results in errors.ts, and approvals in approval.ts.
 */
import { z } from "zod";
import type {
  CallToolResult,
  InputRequiredResult,
  ServerContext,
  ToolAnnotations,
} from "@modelcontextprotocol/server";
import type { ApiClient } from "../api/client.js";
import type { Scope } from "../api/operations.js";
import type { ToolName } from "../toolOrder.js";

/** The two modes of an AI agent key (plan M4.1). */
export type AgentMode = "assistant" | "autonomous";

/** `_meta` key that makes Claude Code ask the person on every call, even in auto mode. */
export const META_REQUIRES_USER_INTERACTION = "anthropic/requiresUserInteraction";

/** `_meta` key that raises the result size Claude Code accepts for one tool. */
export const META_MAX_RESULT_SIZE_CHARS = "anthropic/maxResultSizeChars";

/** What a handler may return: a result, or a request for the client to ask the person first. */
export type ToolResult = CallToolResult | InputRequiredResult;

/**
 * What the server factory hands a handler for one call. Built per request, never
 * module state: the remote endpoint serves many credentials in one process, so
 * a handler that reached for anything outside this object could run with
 * another caller's credential (plan M12.3).
 */
export interface ToolContext {
  /** A client already bound to this call's credential. The handler never sees the credential. */
  readonly client: ApiClient;
  /** The mode of the credential; send tools and approval behave differently by mode. */
  readonly mode: AgentMode;
  /** The scopes of the credential. */
  readonly scopes: readonly Scope[];
  /**
   * A string that is stable for one credential and different for another, the
   * `credential` input of the derived Idempotency-Key (safety/idempotency.ts).
   * Never logged and never put in a result.
   */
  readonly credentialId: string;
  /** Cancelled when the MCP request is cancelled or times out. */
  readonly signal?: AbortSignal | undefined;
  /**
   * The SDK context of the request: negotiated protocol era, declared client
   * capabilities and `requestState`, which approval.ts needs to choose between
   * `inputRequired` and the plain approval link. Absent in unit tests of tools
   * that never reach for it.
   */
  readonly sdk?: ServerContext | undefined;
}

/** A zod object schema: every tool takes an object and returns an object. */
export type ToolObjectSchema = z.ZodObject;

/**
 * One tool, as the server factory registers it. `meta` applies in every mode;
 * `assistantMeta` only in assistant mode (the client confirmation hint of the
 * send tools, M5.1). The handler is declared with method syntax on purpose:
 * its parameter is then compared bivariantly, so `ToolDefinition<A, B>` for any
 * schemas stays assignable to the plain `ToolDefinition` that TOOLS holds.
 */
export interface ToolDefinition<
  I extends ToolObjectSchema = ToolObjectSchema,
  O extends ToolObjectSchema = ToolObjectSchema,
> {
  /** One of the eleven names of TOOL_ORDER, 64 characters or fewer. */
  readonly name: ToolName;
  readonly title: string;
  /** The exact text the model sees (plan M5.3). */
  readonly description: string;
  /** The scope an agent key needs for this tool. */
  readonly scope: Scope;
  readonly annotations: ToolAnnotations;
  readonly meta?: Readonly<Record<string, unknown>> | undefined;
  readonly assistantMeta?: Readonly<Record<string, unknown>> | undefined;
  /** Strict: an unknown field is refused. */
  readonly inputSchema: I;
  readonly outputSchema: O;
  handler(args: z.output<I>, ctx: ToolContext): Promise<ToolResult>;
}

/**
 * Declares a tool. It returns the plain `ToolDefinition`, so tool modules keep
 * full type checking of their handler against their own schemas while TOOLS
 * stays one array type. Refuses at definition time what would otherwise
 * surface in a model session: an input schema that accepts unknown fields.
 */
export const defineTool = <I extends ToolObjectSchema, O extends ToolObjectSchema>(
  definition: ToolDefinition<I, O>,
): ToolDefinition => {
  const published = z.toJSONSchema(definition.inputSchema, { io: "input" });
  if (published.type !== "object" || published.additionalProperties !== false) {
    throw new TypeError(`The input schema of ${definition.name} must be a strict object.`);
  }
  return definition as unknown as ToolDefinition;
};

/** The tool's `_meta` for a credential mode; undefined when it has none. */
export const toolMeta = (
  tool: Pick<ToolDefinition, "meta" | "assistantMeta">,
  mode: AgentMode,
): Record<string, unknown> | undefined => {
  const merged: Record<string, unknown> = {
    ...tool.meta,
    ...(mode === "assistant" ? tool.assistantMeta : undefined),
  };
  return Object.keys(merged).length === 0 ? undefined : merged;
};

/** True when the credential's scopes include the one the tool needs. */
export const isToolAllowed = (tool: Pick<ToolDefinition, "scope">, scopes: readonly Scope[]): boolean =>
  scopes.includes(tool.scope);

/** `_meta` of the send tools in assistant mode (plan M5.1). */
export const ASSISTANT_CONFIRMATION_META: Readonly<Record<string, unknown>> = Object.freeze({
  [META_REQUIRES_USER_INTERACTION]: true,
});

/** `_meta` of whatsapp_read_conversation: 20,000 characters (plan M5.1). */
export const READ_CONVERSATION_META: Readonly<Record<string, unknown>> = Object.freeze({
  [META_MAX_RESULT_SIZE_CHARS]: 20_000,
});

/**
 * Annotations of plan M5.1. Annotations are hints that clients may ignore; the
 * control is the server. `openWorldHint` is true where the output carries text
 * from arbitrary outsiders or the call reaches a real person. Every set states
 * `readOnlyHint`, `destructiveHint` and `openWorldHint` explicitly: OpenAI's
 * plugin directory refuses a tool that leaves one of the three to its default.
 */

/** Tools 1 to 6 and 11. Read only, so never destructive; idempotent is not meaningful. */
export const readOnlyAnnotations = (openWorld: boolean): ToolAnnotations =>
  Object.freeze({ readOnlyHint: true, destructiveHint: false, openWorldHint: openWorld });

/** Tools 7 to 9. A send cannot be recalled and is billed; the server deduplicates for 10 minutes only. */
export const sendAnnotations = (): ToolAnnotations =>
  Object.freeze({
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  });

/**
 * Tool 10. A write that is safe to repeat, and destructive all the same: a read
 * receipt or a typing indicator cannot be taken back, and the contact sees it.
 */
export const markReadAnnotations = (): ToolAnnotations =>
  Object.freeze({
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  });

/** Plan M5.2: `from`, the sending number. Optional when the connection can use only one number. */
export const fromSchema = z
  .string()
  .min(8)
  .max(24)
  .regex(/^\+?[0-9 ().-]+$/)
  .describe(
    "Your connected WhatsApp number that sends or owns the conversation, in international format with the country code first (for example 14155550123), as returned by whatsapp_list_numbers. Spaces, dots, hyphens and parentheses are ignored. Optional when this connection can use only one number.",
  );

/**
 * A phone written the way people write it: one optional leading plus, then
 * digits with spaces, dots, hyphens and parentheses between them.
 */
const PHONE_SHAPE = /^\+?[0-9 ().-]+$/;

/** A BSUID such as US.13491208655302741918: letters, digits and dots only. */
const BSUID_SHAPE = /^[A-Za-z0-9.]+$/;

/** True when the value is one phone of 8 to 15 digits or one BSUID-like id. */
const isOneContact = (value: string): boolean => {
  if (/[A-Za-z]/.test(value)) return BSUID_SHAPE.test(value);
  if (!PHONE_SHAPE.test(value)) return false;
  const digits = value.replace(/[^0-9]/g, "").length;
  return digits >= 8 && digits <= 15;
};

/**
 * Plan M5.2: `contact`, exactly one recipient. Never an array, never a list in
 * a string.
 *
 * The published pattern is an allowlist, not a list of banned separators: it
 * admits only letters, digits, plus, space, dot, hyphen and parentheses, and
 * the first character cannot be a space, dot or hyphen. That keeps out every
 * ASCII and Unicode separator or line break (U+2028, U+0085, VT, FF, NUL,
 * fullwidth comma and semicolon, and so on), `%` (so an encoded dot segment
 * such as %2e%2e never reaches a URL path) and a bare "." or "..". A refinement
 * then requires either one phone of 8 to 15 digits or a BSUID-like id, so two
 * numbers joined by a plain space are refused too.
 */
export const contactSchema = z
  .string()
  .min(3)
  .max(160)
  .regex(/^[A-Za-z0-9+(][A-Za-z0-9+ .()-]*$/)
  .refine(isOneContact, { message: "Expected exactly one phone number (8 to 15 digits) or one contactUserId." })
  .describe(
    "Exactly one contact: a phone number in international format with the country code first (spaces, dots, hyphens and parentheses are ignored), or a contactUserId returned by another ZapClaw tool.",
  );

/** `limit` of the list and read tools (plan M5.3 tools 5 and 6): 1 to 50, default 20. */
export const limitSchema = z.number().int().min(1).max(50).default(20);

/** `cursor` of the list and read tools: the `nextCursor` of a previous call. */
export const cursorSchema = z.string().max(200).describe("nextCursor from a previous call.");

/** `dryRun` of the send tools (plan M5.3 tools 7 to 9 and M7.11): preflight, never a send. */
export const dryRunSchema = z.boolean().default(false);

/** `replyToMessageId` of the text and media tools (plan M5.3 tools 7 and 9). */
export const replyToMessageIdSchema = z
  .string()
  .max(200)
  .describe(
    "Optional id of a message in this conversation (msg_... from whatsapp_read_conversation, or a wamid) to quote.",
  );

/**
 * True when the text holds a control character (C0 or C1), a Unicode format character (zero width
 * space, the bidi marks, embeddings, overrides and isolates such as U+202E, the byte order mark) or
 * a line or paragraph separator: characters a person does not see, or that change how the text
 * around them reads. Checked in a refinement, never in a published pattern: \p{...} is JavaScript
 * syntax that other clients' regex engines refuse (see httpsLinkSchema).
 */
export const hasControlCharacters = (text: string): boolean => /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(text);

/**
 * The success result of a tool (plan M3 server conventions): `structuredContent`
 * plus the same JSON as one text block, for clients that predate structured
 * output. Both are built from one serialization, so they cannot disagree, and a
 * value JSON cannot hold (an undefined field) is dropped from both alike.
 */
export const ok = (result: Record<string, unknown>): CallToolResult => {
  if (result === null || typeof result !== "object" || Array.isArray(result)) {
    throw new TypeError("A tool result must be a plain object.");
  }
  const text = JSON.stringify(result);
  return {
    content: [{ type: "text", text }],
    structuredContent: JSON.parse(text) as Record<string, unknown>,
  };
};

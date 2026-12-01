import type { paths } from "./types.gen.js";
import type { ToolName } from "../toolOrder.js";

/** The three scopes of an AI agent key (plan M4.2). */
export type Scope = "account:read" | "conversations:read" | "messages:send";

/** Every path of the generated OpenAPI types. */
export type ApiPath = keyof paths;

/** One REST operation the package calls, with the scope an agent key needs for it. */
export interface Operation {
  /** operationId in openapi/openapi.yaml. */
  readonly id: string;
  readonly method: "get" | "post";
  /** Path as written in openapi/openapi.yaml, including the /api/v1 prefix. */
  readonly path: ApiPath;
  readonly scope: Scope;
  /** The tools that reach this route; a tool may use several (dry run, typing). */
  readonly tools: readonly ToolName[];
}

/**
 * The REST routes an agent key may call (plan M4.2), each once.
 * Contract tests and the client read this list; any other route answers 403 KEY_SCOPE.
 */
export const OPERATIONS = [
  { id: "getAgentKey", method: "get", path: "/api/v1/key", scope: "account:read", tools: ["zapclaw_whoami"] },
  { id: "listNumbers", method: "get", path: "/api/v1/send/numbers", scope: "account:read", tools: ["whatsapp_list_numbers"] },
  { id: "listTemplates", method: "get", path: "/api/v1/send/templates", scope: "account:read", tools: ["whatsapp_list_templates"] },
  { id: "checkContact", method: "get", path: "/api/v1/send/contacts/{contact}", scope: "account:read", tools: ["whatsapp_check_contact"] },
  { id: "getSendStatus", method: "get", path: "/api/v1/send/status/{id}", scope: "account:read", tools: ["whatsapp_get_send_status"] },
  { id: "listConversations", method: "get", path: "/api/v1/send/conversations", scope: "conversations:read", tools: ["whatsapp_list_conversations"] },
  { id: "readConversation", method: "get", path: "/api/v1/send/conversations/{contact}/messages", scope: "conversations:read", tools: ["whatsapp_read_conversation"] },
  { id: "sendText", method: "post", path: "/api/v1/send/text", scope: "messages:send", tools: ["whatsapp_send_text"] },
  { id: "sendTemplate", method: "post", path: "/api/v1/send/template", scope: "messages:send", tools: ["whatsapp_send_template"] },
  { id: "sendMedia", method: "post", path: "/api/v1/send/media", scope: "messages:send", tools: ["whatsapp_send_media"] },
  { id: "markRead", method: "post", path: "/api/v1/send/read", scope: "messages:send", tools: ["whatsapp_mark_read"] },
  { id: "sendTyping", method: "post", path: "/api/v1/send/typing", scope: "messages:send", tools: ["whatsapp_mark_read"] },
  {
    id: "preflightSend",
    method: "post",
    path: "/api/v1/send/preflight",
    scope: "messages:send",
    tools: ["whatsapp_send_text", "whatsapp_send_template", "whatsapp_send_media"],
  },
] as const satisfies readonly Operation[];

export type OperationId = (typeof OPERATIONS)[number]["id"];

/** Looks an operation up by its operationId; throws on an unknown id (a programming error). */
export const operation = (id: OperationId): Operation => {
  const found = OPERATIONS.find((op) => op.id === id);
  if (!found) throw new Error(`Unknown operation ${id}`);
  return found;
};

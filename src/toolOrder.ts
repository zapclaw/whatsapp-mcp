import { checkContactTool } from "./tools/check-contact.js";
import { getSendStatusTool } from "./tools/get-send-status.js";
import { listConversationsTool } from "./tools/list-conversations.js";
import { listNumbersTool } from "./tools/list-numbers.js";
import { listTemplatesTool } from "./tools/list-templates.js";
import { markReadTool } from "./tools/mark-read.js";
import { readConversationTool } from "./tools/read-conversation.js";
import { sendMediaTool } from "./tools/send-media.js";
import { sendTemplateTool } from "./tools/send-template.js";
import { sendTextTool } from "./tools/send-text.js";
import type { ToolDefinition } from "./tools/shared.js";
import { whoamiTool } from "./tools/whoami.js";

/** The eleven tool names of the ZapClaw WhatsApp MCP server, in the fixed registration order (plan M5.1). */
export const TOOL_ORDER = [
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

export type ToolName = (typeof TOOL_ORDER)[number];

/**
 * The registered tools, in TOOL_ORDER. Each tool module exports a value built
 * with defineTool() from ./tools/shared.js and is listed here. shared.ts imports
 * only types from this file, so there is no import cycle.
 */
export const TOOLS: ToolDefinition[] = [
  whoamiTool,
  listNumbersTool,
  listTemplatesTool,
  checkContactTool,
  listConversationsTool,
  readConversationTool,
  sendTextTool,
  sendTemplateTool,
  sendMediaTool,
  markReadTool,
  getSendStatusTool,
];

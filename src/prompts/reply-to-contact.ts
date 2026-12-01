import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export const REPLY_TO_CONTACT_NAME = "reply_to_contact";

/** Renders the reply_to_contact prompt text (plan M6.3). `from` adds one sentence when given. */
export function renderReplyToContact(args: { contact: string; from?: string | undefined }): string {
  const base =
    `Help me reply on WhatsApp to ${args.contact}. ` +
    "Check the contact with whatsapp_check_contact and read the conversation with whatsapp_read_conversation. " +
    "Draft a reply and show it to me before sending. " +
    "If the 24-hour window is closed, suggest an approved template from whatsapp_list_templates instead.";
  return args.from ? `${base} Use the number ${args.from} as the sender.` : base;
}

/** Registers the reply_to_contact prompt on a server. */
export function registerReplyToContactPrompt(server: McpServer): void {
  server.registerPrompt(
    REPLY_TO_CONTACT_NAME,
    {
      title: "Reply to a contact",
      description: "Draft a reply to a WhatsApp contact and show it before sending.",
      argsSchema: z.object({
        contact: z.string().describe("The contact's phone number, digits in international format"),
        from: z.string().optional().describe("The business number to send from, when the account has several"),
      }),
    },
    (args) => ({
      messages: [{ role: "user" as const, content: { type: "text" as const, text: renderReplyToContact(args) } }],
    }),
  );
}

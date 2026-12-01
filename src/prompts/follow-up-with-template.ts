import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export const FOLLOW_UP_WITH_TEMPLATE_NAME = "follow_up_with_template";

/** Renders the follow_up_with_template prompt text (plan M6.3). `from` adds one sentence when given. */
export function renderFollowUpWithTemplate(args: {
  contact: string;
  goal: string;
  from?: string | undefined;
}): string {
  const base =
    `Find an approved template that fits this goal: ${args.goal}. ` +
    `Show me the rendered message with a dry run, then send it to ${args.contact} only after I confirm.`;
  return args.from ? `${base} Use the number ${args.from} as the sender.` : base;
}

/** Registers the follow_up_with_template prompt on a server. */
export function registerFollowUpWithTemplatePrompt(server: McpServer): void {
  server.registerPrompt(
    FOLLOW_UP_WITH_TEMPLATE_NAME,
    {
      title: "Follow up with a template",
      description: "Pick an approved template for a goal, preview it with a dry run and send it after confirmation.",
      argsSchema: z.object({
        contact: z.string().describe("The contact's phone number, digits in international format"),
        goal: z.string().describe("What the follow up should achieve"),
        from: z.string().optional().describe("The business number to send from, when the account has several"),
      }),
    },
    (args) => ({
      messages: [
        { role: "user" as const, content: { type: "text" as const, text: renderFollowUpWithTemplate(args) } },
      ],
    }),
  );
}

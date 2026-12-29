# Changelog

All notable changes to this package are listed here. The format follows Keep a Changelog and the project follows semantic versioning.

## 2.1.1

Keeps an assistant from sending a message twice when Meta accepted it and ZapClaw could not record it. What the tools accept does not change.

- `whatsapp_send_text`, `whatsapp_send_template` and `whatsapp_send_media` answer `outcome: "indeterminate"` with `id: null` when the API reports an unknown delivery (202 `DELIVERY_INDETERMINATE`) and names no message. The result says whether Meta accepted the message, that there is no id to check and that it must not be sent again. Until now it was an `UNREACHABLE` error, which asks for a retry.
- Three refusals of a template send have their own error code and next step. `MARKETING_MESSAGES_UNAVAILABLE`: Meta takes the account's marketing templates only through its Marketing Messages API, and the business has to accept the terms. `MARKETING_FILTERED_BY_META`: Meta did not deliver the message to this person because of the quality of the template. `TEMPLATE_SYNCING`: Meta is still preparing the template, nothing was sent and the same call works in a few minutes. Until now they were `INVALID_ARGUMENT`, with the next step cut short, or `UNREACHABLE`.

## 2.1.0

Says why a message comes without its text when the organization keeps no message content in ZapClaw. A conversation whose content is kept answers as before.

- `whatsapp_read_conversation` marks a message with `contentStored: false` when its text and caption were not kept, or are no longer kept, under the message retention the organization chose. The result then opens with `contentNotice`, right after `notice`: the reason, and where an owner or admin changes it. Until now such a message looked like one that never had text.
- Both fields are sent only when they apply. A client that checks results against a tool list it read before this version can refuse such a result until it lists the tools again.
- `whatsapp_list_conversations` says in its description that `whatsapp_read_conversation` returns the messages, because the list carries no message text.

## 2.0.5

Says how an agent finds who is waiting for a reply. What the tools accept and do does not change; a client reads the new texts when it lists the tools again.

- `whatsapp_list_conversations` states in its description what `waitingReplyOnly` lists and how the listing limit counts: a call that lists at least one contact counts toward 20 listings per hour for the connection, and one that lists nobody is not counted.
- The server instructions say that ZapClaw does not push new messages to the server and name the tool that shows who is waiting for a reply.

## 2.0.4

Gives the connector an icon that reads well on light and dark themes. What the tools accept and do does not change.

- The remote endpoint serves ZapClaw's icon, the mark on a white square, at `https://mcp.zapclaw.app/icon.png` (256 by 256) and at `/favicon.ico`. Claude and its connector directory show a connector's favicon, and the site's favicon showed only its red claw on dark themes.
- `serverInfo` names that icon (`icons`) and the server's page (`websiteUrl`), for clients that show them.
- The registry entry (`server.json`) points its icon to the same file.

## 2.0.3

Makes the published tool schemas readable by clients whose regex engine is not JavaScript's. What the tools accept and do does not change.

- The `url` of `whatsapp_send_media` and the `headerMediaUrl` of `whatsapp_send_template` publish the pattern `^https:\/\/\S+$`. The previous pattern used Unicode property escapes (`\p{Cc}`, `\p{Cf}`), which Python's `re` and other regex engines refuse, so a client that compiles the patterns of a tool list could fail to read it. The server still refuses a link with a control character, a zero width or direction override character, or a line or paragraph separator.
- README: the exact version form of the setup pin names this version; it still named 2.0.1.

## 2.0.2

Answers the checks of the Claude Connectors Directory. Which tools a connection lists and what they do do not change.

- Every tool repeats its title in `annotations.title`, where Anthropic's directory reads the name it shows for the tool. The tool's own `title` stays as it was.
- `whatsapp_send_media` states Meta's size caps (image 5 MB, video and audio 16 MB, document 100 MB) and links the API reference of the send, `https://zapclaw.app/docs.html#send-media`.
- README: the consent screen leaves Read your conversations unchecked for every app, not only for an app that declared its own name.

## 2.0.1

Gets the server ready for the Claude Connectors Directory and OpenAI's plugin directory. How a connection signs in and which tools it lists do not change.

- The display name is now ZapClaw: `serverInfo.title`, the `title` of the registry entry, the Claude Desktop bundle and the Cursor plugin. WhatsApp's brand rules keep WhatsApp out of another company's product name, so it stays in the descriptions only. The technical names do not change: `@zapclaw/whatsapp-mcp`, `app.zapclaw/whatsapp`, `zapclaw-whatsapp-mcp` and `zapclaw-whatsapp.mcpb`.
- Every tool states `readOnlyHint`, `destructiveHint` and `openWorldHint`. The seven read tools now say `destructiveHint: false`, and `whatsapp_mark_read` says `destructiveHint: true`, because a read receipt cannot be taken back and the contact sees it. Some clients ask for a confirmation before a destructive tool runs.
- A client suspended because its organization is over the plan's client limit gets its own tool error, `CLIENT_SUSPENDED`, instead of `QUOTA_EXCEEDED`.
- `QUOTA_EXCEEDED`, `CREDIT_DEPLETED` and the `CLIENT_SUSPENDED` answer of the remote endpoint point to the ZapClaw dashboard and no longer mention an upgrade. `CREDIT_DEPLETED` no longer repeats the text of the plan's allowance.
- On an OAuth connection, `SCOPE_MISSING` says to sign in to ZapClaw again from the MCP client and allow the permission, and points to Connected apps; `CREDENTIAL_INVALID` says to sign in again instead of naming an AI agent key.
- The messaging rules resource states what ZapClaw's terms allow: AI agents that serve a business's own customers, never an AI technology offered as the main service of a WhatsApp number, with the notice that people are talking to an AI, a way to reach a person and no training of AI models on the data.
- The remote endpoint answers OpenAI's domain check at `/.well-known/openai-apps-challenge` with the token set in `OPENAI_APPS_CHALLENGE`. Without the variable the path answers 404.

## 2.0.0

Adds sign in with OAuth to the remote endpoint. The local stdio package and AI agent keys work as they did in version 1.

- OAuth sign in at `https://mcp.zapclaw.app/mcp` for claude.ai and Claude Desktop custom connectors, ChatGPT, Cursor and Claude Code (`/mcp`). The person signs in to ZapClaw, picks the client the connection is for and approves the scopes.
- A missing or invalid credential on the remote endpoint is answered with a `WWW-Authenticate` challenge that points to the protected resource metadata at `/.well-known/oauth-protected-resource/mcp`. Without the stage 2 settings the endpoint keeps the stage 1 challenge.
- An OAuth connection lists only the tools of the scopes it was granted.
- The registry entry marks the `X-API-Key` header as optional.
- The package pin in the setup snippets moves from `@1` to `@2`.
- The internal API address of the remote endpoint (`ZAPCLAW_INTERNAL_API_URL`) accepts a container host name with underscores, such as `zapclaw_backend`, the name Docker Swarm and Easypanel give a service.

## 1.0.2

- The registry entry (`server.json`) carries the ZapClaw icon, in 96 by 96 and 1000 by 1000 PNG, for clients and directories that show one.
- Five tool arguments gain a description the model reads: `category` of `whatsapp_list_templates`, `limit` and `waitingReplyOnly` of `whatsapp_list_conversations`, `limit` of `whatsapp_read_conversation` and `dryRun` of `whatsapp_send_text`.

## 1.0.1

- A key whose client was archived in an agency account now gets its own tool error, `CLIENT_ARCHIVED`, with the step that brings it back (restore the client in the dashboard), instead of the generic `INVALID_ARGUMENT`.
- The pinned copy of the ZapClaw OpenAPI document moves to 1.12.0, and the request and response types are generated from it.
- The container image of the remote endpoint runs on Node.js 26, the active LTS line, instead of 22.
- `@sentry/node` 11.20.0.

## 1.0.0

First release.

- Local stdio server and a remote endpoint at `https://mcp.zapclaw.app/mcp`, both on ZapClaw AI agent keys (`zc_agent_`).
- Eleven tools: `zapclaw_whoami`, `whatsapp_list_numbers`, `whatsapp_list_templates`, `whatsapp_check_contact`, `whatsapp_list_conversations`, `whatsapp_read_conversation`, `whatsapp_send_text`, `whatsapp_send_template`, `whatsapp_send_media`, `whatsapp_mark_read` and `whatsapp_get_send_status`.
- One resource with the messaging rules and two prompts.
- Sends can be held for a person's approval in ZapClaw, with an approval link and code.
- Text written by contacts is returned in fields marked untrusted.
- Key from `ZAPCLAW_API_KEY` or `ZAPCLAW_API_KEY_FILE`; a standard `zc_live_` key is refused.
- Claude Desktop bundle `zapclaw-whatsapp.mcpb`.
- No telemetry.
- Not in this version: template management, media download, profile and block list, interactive messages and reactions, agency tools, bulk sending, OAuth connectors.

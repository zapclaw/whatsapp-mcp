# Changelog

All notable changes to this package are listed here. The format follows Keep a Changelog and the project follows semantic versioning.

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

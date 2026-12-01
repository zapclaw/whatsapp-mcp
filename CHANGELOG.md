# Changelog

All notable changes to this package are listed here. The format follows Keep a Changelog and the project follows semantic versioning.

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

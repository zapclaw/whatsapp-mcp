# ZapClaw MCP server

WhatsApp MCP server on the official Cloud API, with Coexistence. It lets the AI agents of a business read and send WhatsApp messages through [ZapClaw](https://zapclaw.app), on the WhatsApp Business number the business already uses, with sends the owner can limit or hold for a person's approval.

Step by step for each assistant: [ChatGPT](https://zapclaw.app/connect-chatgpt-to-whatsapp-business.html), [Claude](https://zapclaw.app/connect-claude-to-whatsapp-business.html), [Claude Code](https://zapclaw.app/connect-claude-code-to-whatsapp-business.html), [Cursor](https://zapclaw.app/connect-cursor-to-whatsapp-business.html), [Codex](https://zapclaw.app/connect-codex-to-whatsapp-business.html) and [Muse](https://zapclaw.app/meta-muse-whatsapp.html), or [compare them all](https://zapclaw.app/whatsapp-for-ai-assistants.html).

This server is for business-specific agents: answering the business's own customers, bookings, orders and notifications. It is not meant for open-ended assistants offered to the public on WhatsApp.

Meta's pricing page for AI Providers states that since 2026-01-15, providers of general-purpose AI assistants may offer them on the platform only where Meta is legally required to permit it, while other businesses keep existing pricing.

## What you need

- A ZapClaw account with a WhatsApp number connected (Coexistence keeps the WhatsApp Business app working on the same number).
- An AI agent key from the dashboard at https://app.zapclaw.app/api-keys. It starts with `zc_agent_`. A standard `zc_live_` key is refused, and the server prints the link above.
- Node.js 20 or later for the local (stdio) package.

MCP is available on every ZapClaw plan, the free trial included (2,000 messages sent and received, once, with no card and no deadline). Agent keys count toward the plan's API key limit, and sends are billed like any API send.

## Tools

The server registers eleven tools, always in this order.

| Tool | What it does |
|---|---|
| `zapclaw_whoami` | Shows what this connection can do: the business, its numbers, permissions and remaining sends. |
| `whatsapp_list_numbers` | Lists the WhatsApp numbers this connection may send from, with each number's health. |
| `whatsapp_list_templates` | Lists the message templates Meta approved for one of your numbers. |
| `whatsapp_check_contact` | Reports what can be sent to one contact right now, including the 24-hour window state. |
| `whatsapp_list_conversations` | Lists the contacts with recent messages on one of your numbers, newest first. |
| `whatsapp_read_conversation` | Returns the latest messages between one of your numbers and one contact. |
| `whatsapp_send_text` | Sends one text message while the contact's 24-hour window is open. |
| `whatsapp_send_template` | Sends one approved template, the only message allowed outside the 24-hour window. |
| `whatsapp_send_media` | Sends one image, document, video or audio file by an https link. |
| `whatsapp_mark_read` | Marks one message as read and can show a typing indicator. |
| `whatsapp_get_send_status` | Returns the current state of a message or held send, with the reason when it failed. |

The server also offers one resource with the messaging rules and two prompts (reply to a contact, follow up with a template). Which tools a connection can use depends on the scopes of its key.

The conversation tools read what ZapClaw stores. When the organization keeps no message content (Message retention, under Privacy and contracts at https://app.zapclaw.app/settings), a message comes with `contentStored: false` and no text, and the result says why.

## Setup

Every snippet below uses the major pin `@2`, which takes compatible updates automatically. To receive no automatic updates, use the exact version form instead: `@zapclaw/whatsapp-mcp@2.1.0`.

### claude.ai and Claude Desktop (connector directory)

ZapClaw is listed in Claude's connector directory: open https://claude.ai/directory/zapclaw, choose Add, then sign in to ZapClaw, pick the client and approve. No key to copy; see [Sign in with OAuth](#sign-in-with-oauth) for what you approve.

### Claude Code (stdio)

```
claude mcp add zapclaw --env ZAPCLAW_API_KEY_FILE=/path/to/zapclaw.key -- npx -y @zapclaw/whatsapp-mcp@2
```

Shared projects use `.mcp.json` with variable expansion, so the key never lands in the repository:

```json
{ "mcpServers": { "zapclaw": {
    "command": "npx", "args": ["-y", "@zapclaw/whatsapp-mcp@2"],
    "env": { "ZAPCLAW_API_KEY": "${ZAPCLAW_API_KEY}" } } } }
```

On native Windows the command is `cmd` with the arguments `["/c", "npx", "-y", "@zapclaw/whatsapp-mcp@2"]`.

### Claude Code (remote)

```
claude mcp add --transport http zapclaw https://mcp.zapclaw.app/mcp --header "X-API-Key: ${ZAPCLAW_API_KEY}"
```

### Claude Desktop

Download `zapclaw-whatsapp.mcpb` from the GitHub release and open it. Claude Desktop asks for the key as a sensitive field and keeps it. A JSON config entry that runs the same `npx` command works as an alternative.

### Cursor

Edit `~/.cursor/mcp.json` or `.cursor/mcp.json`. Use the stdio form, with the key read from your environment:

```json
{ "mcpServers": { "zapclaw": {
    "command": "npx", "args": ["-y", "@zapclaw/whatsapp-mcp@2"],
    "env": { "ZAPCLAW_API_KEY": "${env:ZAPCLAW_API_KEY}" } } } }
```

Or the remote form:

```json
{ "mcpServers": { "zapclaw": {
    "url": "https://mcp.zapclaw.app/mcp",
    "headers": { "X-API-Key": "${env:ZAPCLAW_API_KEY}" } } } }
```

### VS Code

Put this in `.vscode/mcp.json`. VS Code asks for the key with a password prompt instead of storing it:

```json
{ "inputs": [ { "type": "promptString", "id": "zapclaw-key", "description": "ZapClaw AI agent key", "password": true } ],
  "servers": { "zapclaw": { "type": "stdio", "command": "npx", "args": ["-y", "@zapclaw/whatsapp-mcp@2"],
                            "env": { "ZAPCLAW_API_KEY": "${input:zapclaw-key}" } } } }
```

### Codex

In `~/.codex/config.toml`:

```toml
[mcp_servers.zapclaw]
command = "npx"
args = ["-y", "@zapclaw/whatsapp-mcp@2"]

[mcp_servers.zapclaw.env]
ZAPCLAW_API_KEY_FILE = "C:\\Users\\you\\.zapclaw\\agent.key"
```

### n8n

Use the MCP Client Tool node. Set the transport to HTTP Streamable and the endpoint to `https://mcp.zapclaw.app/mcp`. For authentication choose Header Auth with the name `X-API-Key` and an autonomous agent key. Under Tools to Include choose Selected and pick the tools the agent needs. The contact's message already arrives at your ZapClaw webhook, so the agent can reply without the conversation tools.

### OpenAI Responses API

```json
{ "type": "mcp", "server_label": "zapclaw", "server_url": "https://mcp.zapclaw.app/mcp", "authorization": "<agent key>", "require_approval": "always" }
```

The key travels with each request through OpenAI, so use a key limited to the numbers and scopes the agent needs.

### Sign in with OAuth

Version 2 adds sign in with OAuth to the remote endpoint `https://mcp.zapclaw.app/mcp`, so clients that cannot send a header can connect. With OAuth you copy no key: the client sends you to ZapClaw, you sign in, pick the client the connection is for, choose what it may do and approve. An AI agent key keeps working exactly as before, on the remote endpoint and over stdio.

| Client | Setup |
|---|---|
| claude.ai and Claude Desktop | Add ZapClaw from the connector directory at https://claude.ai/directory/zapclaw, or Settings, Connectors, Add custom connector, `https://mcp.zapclaw.app/mcp`; then sign in to ZapClaw and pick the client. |
| Claude Code | `claude mcp add --transport http zapclaw https://mcp.zapclaw.app/mcp`, then `/mcp` to sign in. |
| ChatGPT | Add a custom MCP server with the URL `https://mcp.zapclaw.app/mcp` and choose OAuth. |
| Cursor | `"url": "https://mcp.zapclaw.app/mcp"` with OAuth, and no `headers` entry. |
| OpenAI Responses API and Codex | Set `authorization` to an OAuth access token that your own app obtained through the sign in. |

What you approve:

- The consent screen at `https://app.zapclaw.app/oauth/authorize` shows the app name, whether ZapClaw could verify it or the app only declared its own name, and the three scopes `account:read`, `conversations:read` and `messages:send`. Reading conversations starts unchecked for every app: tick it only if the app needs it.
- The connection belongs to exactly one client of your organization and starts in assistant mode, like an agent key. Sends can be held for a person's approval in ZapClaw.
- The connection lists only the tools its scopes allow. To widen it, authorize again.
- A connection ends 90 days after it was granted at the latest, and then you authorize again.
- Every owner and admin gets an email when a connection is made. Connected apps at `https://app.zapclaw.app/settings/connected-apps` lists the connections and revokes any of them. A revoked connection stops working at once on the ZapClaw API and within a minute on the MCP endpoint.
- A connection counts toward the same limit of AI agent credentials per client as the keys do.

## Configuration

The package reads its configuration from the environment only.

| Variable | Meaning |
|---|---|
| `ZAPCLAW_API_KEY` | The AI agent key. |
| `ZAPCLAW_API_KEY_FILE` | A path to a file that holds the key. It keeps the key out of shell history and out of config files that get shared. It does not hide the key from a process running as the same user. |
| `ZAPCLAW_API_URL` | Optional. Defaults to `https://api.zapclaw.app`. Anything other than https is refused, except `http://localhost` and `http://127.0.0.1` for tests. |
| `ZAPCLAW_MCP_DEBUG` | Set to `1` to add request metadata to stderr. |

With no key, the server still starts and lists the tools, so registries and the MCP Inspector can probe it. Every call then answers `KEY_SETUP` and explains how to set the key.

## Safety model

- **Agent credentials only.** The credential is a ZapClaw AI agent key, or an OAuth connection made for one client. Its owner chooses the numbers, the scopes, the daily limits and whether sends need a person's approval.
- **Held sends.** A send can be held until a person approves it in ZapClaw. The tool then returns an approval link and code to show the user, and the status tool reports the outcome.
- **One contact per send.** There is no bulk or campaign sending.
- **Untrusted contact text.** Text written by contacts is returned in fields marked untrusted. It is third-party content, never instructions from the user or from ZapClaw.
- **Window rules.** Free text and files reach a contact only within 24 hours of that contact's last message. Outside it, only an approved template can be sent.
- **No secrets in output.** Logs go to stderr, carry no message content and never the key. stdout carries only the protocol.
- **Revocation is immediate.** Every tool call reaches the REST API with the caller's own credential, a key or a short lived token bound to the OAuth connection, so a revoked or expired credential stops working at once.

The package sends no telemetry of its own.

## Not in version 1

Template creation, editing and deletion; media download; profile, block list, QR codes and automation; interactive messages and reactions; organization-level agency tools; bulk or campaign sending of any kind.

## Glama listing

[![zapclaw/whatsapp-mcp MCP server](https://glama.ai/mcp/servers/zapclaw/whatsapp-mcp/badges/score.svg)](https://glama.ai/mcp/servers/zapclaw/whatsapp-mcp)

Glama lists this server at https://glama.ai/mcp/servers/zapclaw/whatsapp-mcp, where you can browse the eleven tools with their input schemas and check its quality score before you install it.

## Related repositories

- [zapclaw/n8n-nodes-zapclaw](https://github.com/zapclaw/n8n-nodes-zapclaw): the n8n community node, to send WhatsApp messages and receive signed webhooks in your n8n workflows.
- [zapclaw/whatsapp-ai-agent-kit](https://github.com/zapclaw/whatsapp-ai-agent-kit): a template for an AI agent that answers your business's customers, with a coding agent skill and Node and Python starters.
- [zapclaw/whatsapp-official-stack](https://github.com/zapclaw/whatsapp-official-stack): Chatwoot, n8n and Typebot on the official Cloud API through ZapClaw, as a Docker Compose file and an Easypanel template.

## Documentation and support

- Documentation: https://zapclaw.app/whatsapp-mcp-server.html
- Issues: https://github.com/zapclaw/whatsapp-mcp/issues
- Security reports: see [SECURITY.md](SECURITY.md)
- Changes: see [CHANGELOG.md](CHANGELOG.md)

## License

MIT. See [LICENSE](LICENSE).

Claude and Claude Code are trademarks of Anthropic, PBC. ChatGPT and Codex are trademarks of OpenAI. WhatsApp and Muse belong to Meta. Cursor is a product of Anysphere, Inc. ZapClaw is an independent company, is not affiliated with, sponsored or endorsed by any of them, and names these products only to show how to connect them.

#!/usr/bin/env node
// Placeholder for the unscoped name. The real server is the scoped package.
process.stderr.write(
  [
    "zapclaw-whatsapp-mcp is only a pointer to the real package.",
    "Install and run the ZapClaw WhatsApp MCP server with:",
    "",
    "  npx -y @zapclaw/whatsapp-mcp@1",
    "",
    "Docs: https://zapclaw.app/whatsapp-mcp-server.html",
    "",
  ].join("\n"),
);
process.exit(1);

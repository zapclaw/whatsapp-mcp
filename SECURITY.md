# Security policy

## Reporting a vulnerability

If you find a security issue, write to [contato@zapclaw.app](mailto:contato@zapclaw.app) with what you found and how to reproduce it. The same instructions are on https://zapclaw.app/security.html#report.

Please do not access, change or delete data that is not yours, and give us time to fix the issue before you make it public. Do not open a public GitHub issue for a vulnerability.

We look into every report.

## Scope

In scope:

- The npm package `@zapclaw/whatsapp-mcp` and its unscoped stub package.
- The container image built from this repository.
- The remote endpoint at `mcp.zapclaw.app`.

The ZapClaw REST API, dashboard and website are covered by the same address and the policy on https://zapclaw.app/security.html.

## Keys

Never include a real AI agent key in a report, an issue or a log you share. If you think a key was exposed, revoke it in the dashboard at https://app.zapclaw.app/api-keys and create a new one.

`ZAPCLAW_API_KEY_FILE` keeps the key out of shell history and shared config files. It does not hide the key from a process running as the same user.

The package sends no telemetry.

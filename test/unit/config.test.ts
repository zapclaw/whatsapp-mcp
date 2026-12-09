import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AGENT_KEY_PREFIX,
  ConfigError,
  DEFAULT_API_URL,
  DEFAULT_PORT,
  MAX_KEY_FILE_BYTES,
  NOT_AGENT_KEY_MESSAGE,
  MIN_KEY_BODY,
  Secret,
  SecretBytes,
  loadServeConfig,
  loadStdioConfig,
  parseBaseUrl,
  resolveKeyState,
} from "../../src/config.js";

// Placeholder keys: the right shape, no real value.
const KEY = `${AGENT_KEY_PREFIX}${"A".repeat(32)}`;
const STATE_SECRET = Buffer.alloc(32, 7).toString("base64url");
/** A placeholder of the backend's introspection secret shape: 32 to 256 of [A-Za-z0-9._~-]. */
const INTROSPECT_SECRET = "introspect-secret-placeholder-0001";

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "zapclaw-mcp-config-"));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function keyFile(name: string, content: string | Buffer): string {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}

function thrown(fn: () => unknown): ConfigError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return error as ConfigError;
  }
  throw new Error("expected a ConfigError");
}

describe("stdio key resolution", () => {
  it("reads ZAPCLAW_API_KEY", () => {
    const state = resolveKeyState({ ZAPCLAW_API_KEY: ` ${KEY}\n` });
    expect(state.status).toBe("ready");
    if (state.status === "ready") {
      expect(state.source).toBe("env");
      expect(state.key.reveal()).toBe(KEY);
    }
  });

  it("reads ZAPCLAW_API_KEY_FILE, ignoring a BOM and the trailing newline", () => {
    const path = keyFile("ok.key", `﻿${KEY}\r\n`);
    const state = resolveKeyState({ ZAPCLAW_API_KEY_FILE: path });
    expect(state.status).toBe("ready");
    if (state.status === "ready") {
      expect(state.source).toBe("file");
      expect(state.key.reveal()).toBe(KEY);
    }
  });

  it("yields a KEY_SETUP state for a missing file", () => {
    const state = resolveKeyState({ ZAPCLAW_API_KEY_FILE: join(dir, "absent.key") });
    expect(state).toMatchObject({ status: "setup", code: "KEY_SETUP", reason: "file_missing" });
  });

  it("yields KEY_SETUP for a directory, an empty file and an oversized file", () => {
    expect(resolveKeyState({ ZAPCLAW_API_KEY_FILE: dir })).toMatchObject({
      status: "setup",
      reason: "file_unreadable",
    });
    expect(resolveKeyState({ ZAPCLAW_API_KEY_FILE: keyFile("empty.key", " \n") })).toMatchObject({
      status: "setup",
      reason: "file_empty",
    });
    const big = keyFile("big.key", `${KEY}${"A".repeat(MAX_KEY_FILE_BYTES)}`);
    expect(resolveKeyState({ ZAPCLAW_API_KEY_FILE: big })).toMatchObject({
      status: "setup",
      reason: "file_too_large",
    });
  });

  it("yields KEY_SETUP when no key is configured, blank counts as unset", () => {
    expect(resolveKeyState({})).toMatchObject({ status: "setup", code: "KEY_SETUP", reason: "no_key" });
    expect(resolveKeyState({ ZAPCLAW_API_KEY: "  ", ZAPCLAW_API_KEY_FILE: "" })).toMatchObject({
      reason: "no_key",
    });
  });

  it("yields KEY_SETUP when both the key and the file are set", () => {
    const path = keyFile("both.key", KEY);
    expect(resolveKeyState({ ZAPCLAW_API_KEY: KEY, ZAPCLAW_API_KEY_FILE: path })).toMatchObject({
      status: "setup",
      reason: "both_set",
    });
  });

  it("flags a key that is not an agent key, from the variable and from the file", () => {
    const live = "zc_live_" + "B".repeat(32);
    expect(resolveKeyState({ ZAPCLAW_API_KEY: live })).toEqual({
      status: "not_agent_key",
      code: "NOT_AGENT_KEY",
      message: "This is not an AI agent key. Create one at https://app.zapclaw.app/api-keys",
    });
    const path = keyFile("live.key", live);
    expect(resolveKeyState({ ZAPCLAW_API_KEY_FILE: path }).status).toBe("not_agent_key");
    expect(NOT_AGENT_KEY_MESSAGE).not.toContain(live);
  });

  it("refuses a key with characters that could inject a header", () => {
    for (const bad of [`${KEY}\nX-Evil: 1`, `${KEY} extra`, `${KEY}é`, `${KEY}${"A".repeat(300)}`]) {
      const path = keyFile("bad.key", bad);
      expect(resolveKeyState({ ZAPCLAW_API_KEY_FILE: path })).toMatchObject({
        status: "setup",
        reason: "key_malformed",
      });
    }
    expect(resolveKeyState({ ZAPCLAW_API_KEY: `${KEY}\tX` })).toMatchObject({ reason: "key_malformed" });
  });

  it("flags a truncated agent key: a bare prefix or a body shorter than the documented 32", () => {
    expect(MIN_KEY_BODY).toBe(32);
    for (const bad of [AGENT_KEY_PREFIX, `${AGENT_KEY_PREFIX}A`, `${AGENT_KEY_PREFIX}${"A".repeat(31)}`]) {
      expect(resolveKeyState({ ZAPCLAW_API_KEY: bad }), bad).toMatchObject({
        status: "setup",
        code: "KEY_SETUP",
        reason: "key_malformed",
      });
      const path = keyFile("short.key", `${bad}\n`);
      expect(resolveKeyState({ ZAPCLAW_API_KEY_FILE: path }), bad).toMatchObject({ reason: "key_malformed" });
    }
    // The documented length and base64url characters, longer bodies included, are ready.
    for (const good of [`${AGENT_KEY_PREFIX}${"A".repeat(32)}`, `${AGENT_KEY_PREFIX}${"aZ09_-".repeat(7)}`, KEY + "b".repeat(8)]) {
      expect(resolveKeyState({ ZAPCLAW_API_KEY: good }).status, good).toBe("ready");
    }
  });

  it("never puts the key in a detail, a message or a serialized state", () => {
    const states = [
      resolveKeyState({ ZAPCLAW_API_KEY: KEY }),
      resolveKeyState({ ZAPCLAW_API_KEY: `${KEY} x` }),
      resolveKeyState({ ZAPCLAW_API_KEY: KEY, ZAPCLAW_API_KEY_FILE: join(dir, "absent.key") }),
    ];
    for (const state of states) {
      expect(JSON.stringify(state)).not.toContain(KEY);
      expect(inspect(state, { depth: 5 })).not.toContain(KEY);
      expect(String(JSON.stringify(state))).not.toContain(dir);
    }
  });
});

describe("Secret", () => {
  it("hides its value from string, JSON and inspect", () => {
    const secret = new Secret(KEY);
    expect(`${secret}`).toBe("[redacted]");
    expect(JSON.stringify({ secret })).toBe('{"secret":"[redacted]"}');
    expect(inspect(secret)).not.toContain(KEY);
    expect(secret.reveal()).toBe(KEY);
  });
});

describe("SecretBytes", () => {
  it("hides its bytes from string, JSON and inspect, and reveals a copy", () => {
    const bytes = Buffer.alloc(32, 7);
    const secret = new SecretBytes(bytes);
    expect(`${secret}`).toBe("[redacted]");
    expect(JSON.stringify({ secret })).toBe('{"secret":"[redacted]"}');
    expect(inspect(secret, { depth: 5, showHidden: true })).toBe("SecretBytes([redacted])");
    expect(secret.length).toBe(32);
    const revealed = secret.reveal();
    expect(revealed.equals(bytes)).toBe(true);
    revealed.fill(0);
    bytes.fill(0);
    expect(secret.reveal().equals(Buffer.alloc(32, 7))).toBe(true);
    expect(secret.equals(new SecretBytes(Buffer.alloc(32, 7)))).toBe(true);
    expect(secret.equals(new SecretBytes(Buffer.alloc(32, 8)))).toBe(false);
  });
});

describe("stdio config", () => {
  it("defaults the API URL and leaves debug off", () => {
    const config = loadStdioConfig({});
    expect(config.mode).toBe("stdio");
    expect(config.apiUrl).toBe(DEFAULT_API_URL);
    expect(config.debug).toBe(false);
    expect(config.key.status).toBe("setup");
  });

  it("parses ZAPCLAW_MCP_DEBUG", () => {
    expect(loadStdioConfig({ ZAPCLAW_MCP_DEBUG: "1" }).debug).toBe(true);
    expect(loadStdioConfig({ ZAPCLAW_MCP_DEBUG: "true" }).debug).toBe(true);
    expect(loadStdioConfig({ ZAPCLAW_MCP_DEBUG: "0" }).debug).toBe(false);
    expect(loadStdioConfig({ ZAPCLAW_MCP_DEBUG: "" }).debug).toBe(false);
    expect(loadStdioConfig({ ZAPCLAW_MCP_DEBUG: "yes please" }).debug).toBe(false);
  });

  it("normalizes ZAPCLAW_API_URL and accepts the two local http hosts", () => {
    expect(loadStdioConfig({ ZAPCLAW_API_URL: "https://api.example.test/" }).apiUrl).toBe(
      "https://api.example.test",
    );
    expect(loadStdioConfig({ ZAPCLAW_API_URL: "http://localhost:3100" }).apiUrl).toBe("http://localhost:3100");
    expect(loadStdioConfig({ ZAPCLAW_API_URL: "http://127.0.0.1:3100/" }).apiUrl).toBe("http://127.0.0.1:3100");
    expect(loadStdioConfig({ ZAPCLAW_API_URL: "https://api.example.test/v1/" }).apiUrl).toBe(
      "https://api.example.test/v1",
    );
  });

  it("refuses every other ZAPCLAW_API_URL", () => {
    const refused: Array<[string, string]> = [
      ["http://api.zapclaw.app", "URL_NOT_HTTPS"],
      ["http://localhost.evil.test", "URL_NOT_HTTPS"],
      ["http://127.0.0.1.evil.test", "URL_NOT_HTTPS"],
      ["http://[::1]:3100", "URL_NOT_HTTPS"],
      ["http://0.0.0.0:3100", "URL_NOT_HTTPS"],
      ["ftp://api.zapclaw.app", "URL_NOT_HTTPS"],
      ["file:///etc/passwd", "URL_NOT_HTTPS"],
      ["javascript:alert(1)", "URL_NOT_HTTPS"],
      ["https://user:pass@api.zapclaw.app", "URL_HAS_CREDENTIALS"],
      ["http://localhost@evil.test", "URL_NOT_HTTPS"],
      ["https://api.zapclaw.app?x=1", "URL_HAS_QUERY_OR_FRAGMENT"],
      ["https://api.zapclaw.app/#frag", "URL_HAS_QUERY_OR_FRAGMENT"],
      ["not a url", "URL_INVALID"],
    ];
    for (const [value, code] of refused) {
      const error = thrown(() => loadStdioConfig({ ZAPCLAW_API_URL: value }));
      expect(error.code, value).toBe(code);
      expect(error.variable).toBe("ZAPCLAW_API_URL");
      expect(error.message).not.toContain("pass");
    }
  });

  it("carries the key state", () => {
    const config = loadStdioConfig({ ZAPCLAW_API_KEY: KEY });
    expect(config.key.status).toBe("ready");
  });
});

describe("serve config", () => {
  const prod = {
    NODE_ENV: "production",
    MCP_PUBLIC_URL: "https://mcp.zapclaw.app",
    MCP_STATE_SECRET: STATE_SECRET,
  };

  it("loads a production environment and derives the allowed hosts from MCP_PUBLIC_URL", () => {
    const config = loadServeConfig({ ...prod, SENTRY_DSN: "https://k@o0.ingest.example.test/1" });
    expect(config.production).toBe(true);
    expect(config.publicUrl).toBe("https://mcp.zapclaw.app");
    expect(config.resourceUrl).toBe("https://mcp.zapclaw.app/mcp");
    expect(config.allowedHosts).toEqual(["mcp.zapclaw.app"]);
    expect(config.apiUrl).toBe(DEFAULT_API_URL);
    expect(config.port).toBe(DEFAULT_PORT);
    expect(config.stateSecret.reveal().equals(Buffer.alloc(32, 7))).toBe(true);
    expect(config.oauth).toBeUndefined();
    expect(config.sentryDsn?.reveal()).toContain("ingest.example.test");
    expect(JSON.stringify(config)).not.toContain("ingest.example.test");
    expect(JSON.stringify(config)).not.toContain(STATE_SECRET);
  });

  it("does not leak the state secret in any serialized or printed form of the config", () => {
    const config = loadServeConfig({ ...prod, SENTRY_DSN: "https://k@o0.ingest.example.test/1" });
    const bytes = Buffer.alloc(32, 7);
    const forms = [
      JSON.stringify(config),
      JSON.stringify(config, null, 2),
      inspect(config, { depth: 10 }),
      inspect(config, { depth: null, showHidden: true }),
      String(JSON.stringify({ config })),
      `${config.stateSecret}`,
    ];
    const leaks = [
      STATE_SECRET,
      bytes.toString("hex"),
      bytes.toString("base64"),
      "<Buffer",
      '"type":"Buffer"',
      '"data":[7,7',
      "7,7,7,7",
      "07 07 07",
    ];
    for (const form of forms) {
      for (const leak of leaks) expect(form, leak).not.toContain(leak);
    }
    expect(forms[0]).toContain('"stateSecret":"[redacted]"');
    expect(forms[2]).toContain("SecretBytes([redacted])");
  });

  it("derives the host without the port and canonicalizes a trailing slash", () => {
    const config = loadServeConfig({ ...prod, MCP_PUBLIC_URL: "https://Mcp.Example.test:8443/" });
    expect(config.publicUrl).toBe("https://mcp.example.test:8443");
    expect(config.allowedHosts).toEqual(["mcp.example.test"]);
    expect(config.resourceUrl).toBe("https://mcp.example.test:8443/mcp");
  });

  it("refuses MCP_PUBLIC_URL and ZAPCLAW_API_URL that are not https, except the local hosts", () => {
    for (const variable of ["MCP_PUBLIC_URL", "ZAPCLAW_API_URL"]) {
      const error = thrown(() => loadServeConfig({ ...prod, [variable]: "http://mcp.zapclaw.app" }));
      expect(error.code).toBe("URL_NOT_HTTPS");
      expect(error.variable).toBe(variable);
    }
    expect(loadServeConfig({ ...prod, MCP_PUBLIC_URL: "http://localhost:8080" }).allowedHosts).toEqual([
      "localhost",
    ]);
    expect(loadServeConfig({ ...prod, ZAPCLAW_API_URL: "http://127.0.0.1:3100" }).apiUrl).toBe(
      "http://127.0.0.1:3100",
    );
  });

  it("requires MCP_PUBLIC_URL to be an origin", () => {
    expect(thrown(() => loadServeConfig({ ...prod, MCP_PUBLIC_URL: "https://mcp.zapclaw.app/mcp" })).code).toBe(
      "URL_NOT_ORIGIN",
    );
  });

  it("refuses to load when ZAPCLAW_API_KEY or ZAPCLAW_API_KEY_FILE is set", () => {
    const withKey = thrown(() => loadServeConfig({ ...prod, ZAPCLAW_API_KEY: KEY }));
    expect(withKey.code).toBe("SERVE_REFUSES_API_KEY");
    expect(withKey.message).not.toContain(KEY);
    const withFile = thrown(() => loadServeConfig({ ...prod, ZAPCLAW_API_KEY_FILE: "/run/secrets/key" }));
    expect(withFile.code).toBe("SERVE_REFUSES_API_KEY");
    expect(withFile.variable).toBe("ZAPCLAW_API_KEY_FILE");
    expect(() => loadServeConfig({ ...prod, ZAPCLAW_API_KEY: "  " })).not.toThrow();
  });

  it("refuses production without MCP_STATE_SECRET or MCP_PUBLIC_URL", () => {
    expect(thrown(() => loadServeConfig({ ...prod, MCP_STATE_SECRET: undefined })).code).toBe(
      "STATE_SECRET_REQUIRED",
    );
    expect(thrown(() => loadServeConfig({ ...prod, MCP_STATE_SECRET: "" })).code).toBe("STATE_SECRET_REQUIRED");
    expect(thrown(() => loadServeConfig({ ...prod, MCP_PUBLIC_URL: undefined })).code).toBe("PUBLIC_URL_REQUIRED");
  });

  it("refuses a state secret that is not exactly 32 bytes of base64url", () => {
    const short = Buffer.alloc(31, 1).toString("base64url");
    const long = Buffer.alloc(33, 1).toString("base64url");
    for (const bad of [short, long, "not base64url!", "a".repeat(44), Buffer.alloc(32, 0xfb).toString("base64")]) {
      const error = thrown(() => loadServeConfig({ ...prod, MCP_STATE_SECRET: bad }));
      expect(error.code, bad).toBe("STATE_SECRET_INVALID");
      expect(error.message).not.toContain(bad);
    }
    // Padding that some tools append is tolerated.
    expect(() => loadServeConfig({ ...prod, MCP_STATE_SECRET: `${STATE_SECRET}=` })).not.toThrow();
  });

  it("refuses an invalid secret outside production too, but generates one when absent", () => {
    expect(thrown(() => loadServeConfig({ MCP_STATE_SECRET: "short" })).code).toBe("STATE_SECRET_INVALID");
    const a = loadServeConfig({});
    const b = loadServeConfig({});
    expect(a.production).toBe(false);
    expect(a.stateSecret.length).toBe(32);
    expect(a.stateSecret.equals(b.stateSecret)).toBe(false);
    expect(a.publicUrl).toBe(`http://localhost:${DEFAULT_PORT}`);
  });

  it("gives PORT a bounded default and refuses values outside 1 to 65535", () => {
    expect(loadServeConfig({ ...prod, PORT: "3300" }).port).toBe(3300);
    expect(loadServeConfig({ ...prod, PORT: " 65535 " }).port).toBe(65535);
    expect(loadServeConfig({ ...prod, PORT: "" }).port).toBe(DEFAULT_PORT);
    for (const bad of ["0", "65536", "-1", "80.5", "abc", "8080x", "1e3", "0x50"]) {
      expect(thrown(() => loadServeConfig({ ...prod, PORT: bad })).code, bad).toBe("PORT_INVALID");
    }
  });

  it("treats development, test and unset NODE_ENV as development", () => {
    expect(loadServeConfig({ NODE_ENV: "test" }).production).toBe(false);
    expect(loadServeConfig({ NODE_ENV: "development" }).production).toBe(false);
    expect(loadServeConfig({ NODE_ENV: "  " }).production).toBe(false);
    expect(loadServeConfig({}).production).toBe(false);
  });

  it("normalizes NODE_ENV, so a casing mistake cannot switch the production guards off", () => {
    for (const value of ["Production", "PRODUCTION", " production\n"]) {
      expect(loadServeConfig({ ...prod, NODE_ENV: value }).production, value).toBe(true);
      expect(thrown(() => loadServeConfig({ NODE_ENV: value, MCP_PUBLIC_URL: prod.MCP_PUBLIC_URL })).code, value).toBe(
        "STATE_SECRET_REQUIRED",
      );
      expect(thrown(() => loadServeConfig({ NODE_ENV: value, MCP_STATE_SECRET: STATE_SECRET })).code, value).toBe(
        "PUBLIC_URL_REQUIRED",
      );
    }
  });

  it("refuses a NODE_ENV that is set but unknown", () => {
    for (const value of ["prod", "staging", "productio", "1"]) {
      // The message lists the accepted values, never the one it was given.
      const error = thrown(() => loadServeConfig({ ...prod, NODE_ENV: value }));
      expect(error.code, value).toBe("NODE_ENV_INVALID");
      expect(error.variable).toBe("NODE_ENV");
      expect(error.message).toBe("NODE_ENV must be production, development or test (or unset).");
    }
    expect(thrown(() => loadServeConfig({ NODE_ENV: "staging-secret-name" })).message).not.toContain("secret-name");
  });

  it("requires MCP_STATE_SECRET for any non local MCP_PUBLIC_URL, whatever NODE_ENV says", () => {
    for (const env of [{}, { NODE_ENV: "development" }, { NODE_ENV: "test" }]) {
      const error = thrown(() => loadServeConfig({ ...env, MCP_PUBLIC_URL: "https://mcp.zapclaw.app" }));
      expect(error.code).toBe("STATE_SECRET_REQUIRED");
      const config = loadServeConfig({ ...env, MCP_PUBLIC_URL: "https://mcp.zapclaw.app", MCP_STATE_SECRET: STATE_SECRET });
      expect(config.stateSecret.reveal().equals(Buffer.alloc(32, 7))).toBe(true);
    }
    // Local hosts keep the per process secret.
    expect(loadServeConfig({ MCP_PUBLIC_URL: "http://127.0.0.1:8080" }).stateSecret.length).toBe(32);
    expect(loadServeConfig({ MCP_PUBLIC_URL: "http://localhost:8080" }).stateSecret.length).toBe(32);
  });

  it("parses the stage 2 additions together or not at all", () => {
    const oauth = loadServeConfig({
      ...prod,
      ZAPCLAW_INTERNAL_API_URL: "http://backend.internal:3101/",
      MCP_INTROSPECT_SECRET: INTROSPECT_SECRET,
    });
    expect(oauth.oauth?.internalApiUrl).toBe("http://backend.internal:3101");
    expect(oauth.oauth?.introspectSecret.reveal()).toBe(INTROSPECT_SECRET);
    expect(JSON.stringify(oauth)).not.toContain(INTROSPECT_SECRET);
    expect(inspect(oauth, { depth: 5 })).not.toContain(INTROSPECT_SECRET);

    const urlOnly = thrown(() => loadServeConfig({ ...prod, ZAPCLAW_INTERNAL_API_URL: "http://backend.internal:3101" }));
    expect(urlOnly.code).toBe("OAUTH_HALF_CONFIGURED");
    const secretOnly = thrown(() => loadServeConfig({ ...prod, MCP_INTROSPECT_SECRET: INTROSPECT_SECRET }));
    expect(secretOnly.code).toBe("OAUTH_HALF_CONFIGURED");
    expect(secretOnly.message).not.toContain(INTROSPECT_SECRET);

    const spaced = thrown(() =>
      loadServeConfig({ ...prod, ZAPCLAW_INTERNAL_API_URL: "http://backend.internal:3101", MCP_INTROSPECT_SECRET: "a b" }),
    );
    expect(spaced.code).toBe("SECRET_INVALID");
    expect(
      thrown(() =>
        loadServeConfig({ ...prod, ZAPCLAW_INTERNAL_API_URL: "ftp://backend.internal", MCP_INTROSPECT_SECRET: "x" }),
      ).code,
    ).toBe("URL_NOT_HTTPS");
  });

  it("takes only a secret of the backend's introspection shape, never a reused one", () => {
    const withSecret = (secret: string) =>
      loadServeConfig({ ...prod, ZAPCLAW_INTERNAL_API_URL: "http://zapclaw-api:3101", MCP_INTROSPECT_SECRET: secret });
    for (const accepted of ["a".repeat(32), "A-z_0.9~".repeat(4), "x".repeat(256), ` ${INTROSPECT_SECRET} `]) {
      expect(withSecret(accepted).oauth?.introspectSecret.reveal()).toBe(accepted.trim());
    }
    // The backend keeps introspection off for any other shape, so serve refuses it at startup.
    for (const refused of ["a".repeat(31), "x".repeat(257), `${"a".repeat(32)}!`, `${"a".repeat(32)}/`, `${"a".repeat(32)}:b`, "\\u00e7".repeat(32)]) {
      const error = thrown(() => withSecret(refused));
      expect(error.code, refused).toBe("SECRET_INVALID");
      expect(error.variable).toBe("MCP_INTROSPECT_SECRET");
      expect(error.message).not.toContain(refused);
    }
    // The introspection secret is used for nothing else (plan M13.4).
    const reused = thrown(() => withSecret(STATE_SECRET));
    expect(reused.code).toBe("SECRET_REUSED");
    expect(reused.variable).toBe("MCP_INTROSPECT_SECRET");
    expect(reused.message).not.toContain(STATE_SECRET);
    // Also when the state secret carries base64 padding.
    const padded = thrown(() =>
      loadServeConfig({
        ...prod,
        MCP_STATE_SECRET: `${STATE_SECRET}=`,
        ZAPCLAW_INTERNAL_API_URL: "http://zapclaw-api:3101",
        MCP_INTROSPECT_SECRET: STATE_SECRET,
      }),
    );
    expect(padded.code).toBe("SECRET_REUSED");
  });

  it("takes ZAPCLAW_INTERNAL_API_URL as an origin only", () => {
    const error = thrown(() =>
      loadServeConfig({ ...prod, ZAPCLAW_INTERNAL_API_URL: "http://zapclaw-api:3101/internal/mcp", MCP_INTROSPECT_SECRET: INTROSPECT_SECRET }),
    );
    expect(error.code).toBe("URL_NOT_ORIGIN");
    expect(error.variable).toBe("ZAPCLAW_INTERNAL_API_URL");
  });

  it("allows plain http for ZAPCLAW_INTERNAL_API_URL only on an internal host", () => {
    const withUrl = (url: string) =>
      loadServeConfig({ ...prod, ZAPCLAW_INTERNAL_API_URL: url, MCP_INTROSPECT_SECRET: INTROSPECT_SECRET });
    const accepted: Array<[string, string]> = [
      ["http://zapclaw-api:3101", "http://zapclaw-api:3101"],
      ["http://zapclaw_backend:3101", "http://zapclaw_backend:3101"],
      ["http://my_stack_api.internal:3101", "http://my_stack_api.internal:3101"],
      ["http://localhost:3101/", "http://localhost:3101"],
      ["http://backend.internal:3101", "http://backend.internal:3101"],
      ["http://api.zapclaw.internal", "http://api.zapclaw.internal"],
      ["http://127.0.0.1:3101", "http://127.0.0.1:3101"],
      ["http://127.5.6.7:3101", "http://127.5.6.7:3101"],
      ["http://10.0.4.2:3101", "http://10.0.4.2:3101"],
      ["http://172.16.0.9:3101", "http://172.16.0.9:3101"],
      ["http://172.31.255.1:3101", "http://172.31.255.1:3101"],
      ["http://192.168.1.20:3101", "http://192.168.1.20:3101"],
      ["http://[::1]:3101", "http://[::1]:3101"],
      ["http://[fd12:3456::1]:3101", "http://[fd12:3456::1]:3101"],
      ["https://api.example.test", "https://api.example.test"],
    ];
    for (const [value, expected] of accepted) {
      expect(withUrl(value).oauth?.internalApiUrl, value).toBe(expected);
    }
    const refused = [
      "http://evil.example.com",
      "http://api.zapclaw.app:3101",
      "http://backend.internal.evil.com",
      "http://internal.evil.test",
      "http://evil.test/.internal",
      "http://8.8.8.8:3101",
      "http://172.15.0.1",
      "http://172.32.0.1",
      "http://192.169.0.1",
      "http://11.0.0.1",
      "http://0.0.0.0:3101",
      "http://169.254.169.254",
      "http://100.64.0.1",
      "http://[2001:db8::1]",
      "http://[::ffff:10.0.0.1]",
      "http://backend.",
      "http://_backend:3101",
      "http://backend_:3101",
      "http://zapclaw_backend.evil.com",
      "http://10",
    ];
    for (const value of refused) {
      const error = thrown(() => withUrl(value));
      expect(error.code, value).toBe("URL_NOT_HTTPS");
      expect(error.variable).toBe("ZAPCLAW_INTERNAL_API_URL");
      expect(error.message).not.toContain("evil");
    }
  });

  it("serves no OpenAI domain challenge without OPENAI_APPS_CHALLENGE, blank counting as unset", () => {
    expect(loadServeConfig(prod).openaiAppsChallenge).toBeUndefined();
    expect(loadServeConfig({ ...prod, OPENAI_APPS_CHALLENGE: "" }).openaiAppsChallenge).toBeUndefined();
    expect(loadServeConfig({ ...prod, OPENAI_APPS_CHALLENGE: "  \n" }).openaiAppsChallenge).toBeUndefined();
  });

  it("takes OPENAI_APPS_CHALLENGE as one token of 8 to 512 visible ASCII characters", () => {
    const withToken = (token: string) => loadServeConfig({ ...prod, OPENAI_APPS_CHALLENGE: token }).openaiAppsChallenge;
    for (const accepted of ["a1B2c3D4", "x".repeat(512), "oai_9f8e7d6c-5b4a.3210~ZZ", "AbC+dEf/GhI=jKl:mNo", "tok!*#$%&'()"]) {
      expect(withToken(accepted), accepted).toBe(accepted);
    }
    // A paste with surrounding whitespace or a line break at the end still serves the bare token.
    expect(withToken("  challenge-token-0001\r\n")).toBe("challenge-token-0001");
  });

  it("refuses an OPENAI_APPS_CHALLENGE of another shape at startup, without echoing it", () => {
    const refused = [
      "short",
      "x".repeat(513),
      "two tokens",
      "line\nbreak-token",
      "tab\ttoken-value",
      "“token-value”",
      "token-valueç",
      "token\u0000value",
    ];
    for (const value of refused) {
      const error = thrown(() => loadServeConfig({ ...prod, OPENAI_APPS_CHALLENGE: value }));
      expect(error.code, JSON.stringify(value)).toBe("CHALLENGE_INVALID");
      expect(error.variable).toBe("OPENAI_APPS_CHALLENGE");
      expect(error.message).not.toContain(value.trim());
    }
  });
});

describe("parseBaseUrl", () => {
  it("keeps a path prefix and drops trailing slashes", () => {
    expect(parseBaseUrl("X", "https://example.test/base//")).toBe("https://example.test/base");
    expect(parseBaseUrl("X", "https://example.test:443")).toBe("https://example.test");
  });

  it("refuses an empty query or fragment marker", () => {
    expect(thrown(() => parseBaseUrl("X", "https://example.test/?")).code).toBe("URL_HAS_QUERY_OR_FRAGMENT");
    expect(thrown(() => parseBaseUrl("X", "https://example.test/#")).code).toBe("URL_HAS_QUERY_OR_FRAGMENT");
  });
});

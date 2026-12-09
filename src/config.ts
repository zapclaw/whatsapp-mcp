/**
 * Environment configuration of the ZapClaw WhatsApp MCP server (plan M12.2, M12.3, M13.2).
 *
 * Two loaders, one per way of running the package:
 * - loadStdioConfig: the local package. A missing or unusable key is a state (KEY_SETUP), not a
 *   crash, so registries and the Inspector can probe the server. Only a key that is not an AI
 *   agent key is flagged for an immediate exit.
 * - loadServeConfig: the remote endpoint. It holds no key of its own, so it refuses to load when
 *   a key variable is set, and in production it refuses to load without a 32 byte state secret.
 *
 * Both read the environment they are given (default process.env) and never cache, so tests
 * call them with plain objects. No error message and no log line ever carries a variable value.
 */
import { closeSync, openSync, readSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { inspect } from "node:util";

/** Every ZapClaw AI agent key starts with this prefix. */
export const AGENT_KEY_PREFIX = "zc_agent_";

/** Where users create an agent key. */
export const API_KEYS_URL = "https://app.zapclaw.app/api-keys";

/** The stderr message for a key that is not an AI agent key (for example a zc_live_ key). */
export const NOT_AGENT_KEY_MESSAGE = `This is not an AI agent key. Create one at ${API_KEYS_URL}`;

/** Default base URL of the ZapClaw REST API. */
export const DEFAULT_API_URL = "https://api.zapclaw.app";

/** Default listening port of serve mode. */
export const DEFAULT_PORT = 8080;

/** Largest key file accepted, in bytes. A real key is about 41 characters. */
export const MAX_KEY_FILE_BYTES = 1024;

/** Longest key accepted, in characters. */
export const MAX_KEY_LENGTH = 256;

/** Fewest characters after the zc_agent_ prefix: the documented body is 32 base64url characters. */
export const MIN_KEY_BODY = 32;

/** The byte length of the requestState codec secret. */
export const STATE_SECRET_BYTES = 32;

/**
 * The shape of MCP_INTROSPECT_SECRET: 32 to 256 letters, digits, dots, underscores, tildes and
 * hyphens, exactly what the backend's introspection route accepts (backend
 * src/internal/oauth/introspect.js). A value of another shape keeps introspection off there, so
 * serve refuses it at startup instead of answering every OAuth request with 503.
 */
export const INTROSPECT_SECRET_PATTERN = /^[A-Za-z0-9._~-]{32,256}$/;

/**
 * The shape of OPENAI_APPS_CHALLENGE, the domain verification token that OpenAI's plugin portal
 * shows: one token of 8 to 512 visible ASCII characters. OpenAI publishes no format, so this
 * refuses only what a paste can add (a space or line break inside, typographic quotes, a control
 * character), and the challenge route never serves anything but a token.
 */
export const OPENAI_APPS_CHALLENGE_PATTERN = /^[\x21-\x7e]{8,512}$/;

/** The only plain http hosts allowed for the API and public URLs (tests and local runs). */
const LOCAL_HTTP_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1"]);

/** Environment shape accepted by the loaders. */
export type Env = Readonly<Record<string, string | undefined>>;

/** Machine readable cause of a refused configuration. Never carries a value. */
export type ConfigErrorCode =
  | "URL_INVALID"
  | "URL_NOT_HTTPS"
  | "URL_HAS_CREDENTIALS"
  | "URL_HAS_QUERY_OR_FRAGMENT"
  | "URL_NOT_ORIGIN"
  | "PORT_INVALID"
  | "SERVE_REFUSES_API_KEY"
  | "STATE_SECRET_REQUIRED"
  | "STATE_SECRET_INVALID"
  | "PUBLIC_URL_REQUIRED"
  | "OAUTH_HALF_CONFIGURED"
  | "SECRET_INVALID"
  | "SECRET_REUSED"
  | "CHALLENGE_INVALID"
  | "NODE_ENV_INVALID";

/** Thrown when the environment cannot be turned into a safe configuration. */
export class ConfigError extends Error {
  readonly code: ConfigErrorCode;
  readonly variable: string;

  constructor(code: ConfigErrorCode, variable: string, message: string) {
    super(message);
    this.name = "ConfigError";
    this.code = code;
    this.variable = variable;
  }
}

/**
 * A credential that does not leak through JSON.stringify, String(), template strings or
 * console.log. Only reveal() returns the text, and only the API client should call it.
 */
export class Secret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  /** Returns the secret text. */
  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return "[redacted]";
  }

  toJSON(): string {
    return "[redacted]";
  }

  [inspect.custom](): string {
    return "Secret([redacted])";
  }
}

/**
 * Secret bytes (the requestState codec key) that do not leak through JSON.stringify, String(),
 * template strings or console.log. A plain Buffer would serialize as {"type":"Buffer","data":[...]}
 * and print as <Buffer ...>. Only reveal() returns the bytes, as a copy.
 */
export class SecretBytes {
  readonly #value: Buffer;

  constructor(value: Buffer) {
    this.#value = Buffer.from(value);
  }

  /** Byte length of the secret. */
  get length(): number {
    return this.#value.length;
  }

  /** Returns a copy of the secret bytes. */
  reveal(): Buffer {
    return Buffer.from(this.#value);
  }

  /** True when both hold the same bytes. */
  equals(other: SecretBytes): boolean {
    return this.#value.equals(other.#value);
  }

  toString(): string {
    return "[redacted]";
  }

  toJSON(): string {
    return "[redacted]";
  }

  [inspect.custom](): string {
    return "SecretBytes([redacted])";
  }
}

/** Why the key is not usable. The package answers every tool call with KEY_SETUP. */
export type KeySetupReason =
  | "no_key"
  | "both_set"
  | "file_missing"
  | "file_unreadable"
  | "file_empty"
  | "file_too_large"
  | "key_malformed";

/** The state of the credential after reading the environment. */
export type KeyState =
  | { status: "ready"; source: "env" | "file"; key: Secret }
  | { status: "setup"; code: "KEY_SETUP"; reason: KeySetupReason; detail: string }
  | { status: "not_agent_key"; code: "NOT_AGENT_KEY"; message: string };

/** Configuration of the stdio package. */
export interface StdioConfig {
  mode: "stdio";
  apiUrl: string;
  debug: boolean;
  key: KeyState;
}

/**
 * Optional OAuth additions of serve mode (plan M13.2): both values or neither. Present, they are
 * the only switch of stage 2 (http/auth.ts, http/app.ts); absent, serve is exactly stage 1.
 */
export interface OAuthConfig {
  /** Origin of the backend's internal listener, without a trailing slash, for example http://zapclaw-api:3001. */
  internalApiUrl: string;
  /** Sent as `Authorization: Bearer` to POST /internal/mcp/introspect and to nothing else. */
  introspectSecret: Secret;
}

/** Configuration of the remote endpoint. It holds no API key. */
export interface ServeConfig {
  mode: "serve";
  production: boolean;
  apiUrl: string;
  /** Public origin of this service, without a trailing slash. */
  publicUrl: string;
  /** The protected resource URL: publicUrl plus /mcp. */
  resourceUrl: string;
  /** Hostnames (no port) the Host and Origin validation accepts, derived from publicUrl. */
  allowedHosts: string[];
  port: number;
  debug: boolean;
  /** The requestState codec key, shared by all instances in production. */
  stateSecret: SecretBytes;
  /** Wrapped because a DSN carries a project key. */
  sentryDsn: Secret | undefined;
  oauth: OAuthConfig | undefined;
  /**
   * OPENAI_APPS_CHALLENGE: the token GET /.well-known/openai-apps-challenge answers (http/app.ts).
   * Not a secret, but never logged. Undefined, the route is not served.
   */
  openaiAppsChallenge: string | undefined;
}

const SETUP_DETAILS: Readonly<Record<KeySetupReason, string>> = {
  no_key: "No API key is configured. Set ZAPCLAW_API_KEY or ZAPCLAW_API_KEY_FILE.",
  both_set: "Both ZAPCLAW_API_KEY and ZAPCLAW_API_KEY_FILE are set. Set only one.",
  file_missing: "ZAPCLAW_API_KEY_FILE points to a file that does not exist.",
  file_unreadable: "ZAPCLAW_API_KEY_FILE points to a file that cannot be read.",
  file_empty: "The file named by ZAPCLAW_API_KEY_FILE is empty.",
  file_too_large: "The file named by ZAPCLAW_API_KEY_FILE is too large to hold a key.",
  key_malformed: "The configured API key is truncated or has characters a key never holds.",
};

function setup(reason: KeySetupReason): KeyState {
  return { status: "setup", code: "KEY_SETUP", reason, detail: SETUP_DETAILS[reason] };
}

/** Treats unset and blank the same. */
function clean(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Reads at most MAX_KEY_FILE_BYTES + 1 bytes, so an oversized file is detected without
 * loading it. Returns a reason instead of throwing.
 */
function readKeyFile(path: string): { text: string } | { reason: KeySetupReason } {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { reason: code === "ENOENT" || code === "ENOTDIR" ? "file_missing" : "file_unreadable" };
  }
  try {
    const buffer = Buffer.alloc(MAX_KEY_FILE_BYTES + 1);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    if (read > MAX_KEY_FILE_BYTES) return { reason: "file_too_large" };
    return { text: buffer.subarray(0, read).toString("utf8") };
  } catch {
    return { reason: "file_unreadable" };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Nothing useful to do when closing a read only descriptor fails.
    }
  }
}

/**
 * A key is the agent prefix plus a body of at least MIN_KEY_BODY base64url characters. This also
 * keeps it header safe: no space, control or non ASCII character can reach a header or a line,
 * and a truncated key is caught before it goes out.
 */
const KEY_SHAPE = new RegExp(`^${AGENT_KEY_PREFIX}[A-Za-z0-9_-]{${MIN_KEY_BODY},}$`);

function isWellFormedKey(key: string): boolean {
  return key.length <= MAX_KEY_LENGTH && KEY_SHAPE.test(key);
}

/**
 * Resolves the credential of the stdio package from ZAPCLAW_API_KEY or ZAPCLAW_API_KEY_FILE.
 * A byte order mark and surrounding whitespace in a key file are ignored.
 *
 * @param env Environment to read, process.env by default.
 * @returns The key state; never throws.
 */
export function resolveKeyState(env: Env = process.env): KeyState {
  const inline = clean(env["ZAPCLAW_API_KEY"]);
  const filePath = clean(env["ZAPCLAW_API_KEY_FILE"]);
  if (inline !== undefined && filePath !== undefined) return setup("both_set");

  let text: string;
  let source: "env" | "file";
  if (inline !== undefined) {
    text = inline;
    source = "env";
  } else if (filePath !== undefined) {
    const result = readKeyFile(filePath);
    if ("reason" in result) return setup(result.reason);
    text = result.text.replace(/^﻿/, "").trim();
    source = "file";
    if (text === "") return setup("file_empty");
  } else {
    return setup("no_key");
  }

  if (!text.startsWith(AGENT_KEY_PREFIX)) {
    return { status: "not_agent_key", code: "NOT_AGENT_KEY", message: NOT_AGENT_KEY_MESSAGE };
  }
  if (!isWellFormedKey(text)) return setup("key_malformed");
  return { status: "ready", source, key: new Secret(text) };
}

/** True for a dotted IPv4 literal in 10/8, 127/8, 172.16/12 or 192.168/16. */
function isPrivateIpv4(host: string): boolean {
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return false;
  const [a, b] = parts as [number, number, number, number];
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * True for a host that is not reachable from the public internet: a single label name (a
 * container network alias, underscores allowed inside it because Docker Swarm and Easypanel name a
 * service <project>_<service>, as in zapclaw_backend), a name under .internal, a private or loopback IPv4 address, or ::1
 * and the unique local IPv6 range fc00::/7. Everything else, public names included, needs https.
 * The input is URL.hostname, which is already lower case and canonical.
 */
function isInternalHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    const v6 = host.slice(1, -1);
    return v6 === "::1" || /^f[cd][0-9a-f]{0,2}:/.test(v6);
  }
  if (/^\d+(\.\d+){3}$/.test(host)) return isPrivateIpv4(host);
  const label = /^[a-z0-9]([a-z0-9_-]*[a-z0-9])?$/;
  if (!host.includes(".")) return label.test(host);
  const labels = host.split(".");
  return labels.length >= 2 && labels[labels.length - 1] === "internal" && labels.every((l) => label.test(l));
}

interface UrlRule {
  /** The URL may not carry a path (the public origin). */
  originOnly?: boolean;
  /**
   * Plain http is allowed for a host that the public internet cannot reach (the backend internal
   * listener): a single label name, a .internal name, or a private or loopback address.
   */
  internalPlainHttp?: boolean;
}

/**
 * Parses and normalizes a base URL variable. Only https is accepted, except http://localhost
 * and http://127.0.0.1 (and, with the internalPlainHttp rule, other internal hosts). Credentials, a query string and a fragment are refused. The returned
 * text has no trailing slash.
 *
 * @param variable Name of the variable, for the error message.
 * @param raw The raw value.
 * @param rule Extra rules.
 * @returns The normalized URL.
 * @throws {ConfigError} When the value is not acceptable. The message never echoes the value.
 */
export function parseBaseUrl(variable: string, raw: string, rule: UrlRule = {}): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ConfigError("URL_INVALID", variable, `${variable} is not a valid URL.`);
  }
  if (url.protocol !== "https:") {
    const plainOk =
      url.protocol === "http:" &&
      (LOCAL_HTTP_HOSTS.has(url.hostname) || (rule.internalPlainHttp === true && isInternalHost(url.hostname)));
    if (!plainOk) {
      throw new ConfigError(
        "URL_NOT_HTTPS",
        variable,
        rule.internalPlainHttp === true
          ? `${variable} must use https (plain http is allowed only for a single label host, a .internal name, or a private or loopback address).`
          : `${variable} must use https (http is allowed only for localhost and 127.0.0.1).`,
      );
    }
  }
  if (url.username !== "" || url.password !== "") {
    throw new ConfigError("URL_HAS_CREDENTIALS", variable, `${variable} must not contain credentials.`);
  }
  if (url.search !== "" || url.hash !== "" || raw.includes("?") || raw.includes("#")) {
    throw new ConfigError(
      "URL_HAS_QUERY_OR_FRAGMENT",
      variable,
      `${variable} must not contain a query string or a fragment.`,
    );
  }
  const path = url.pathname.replace(/\/+$/, "");
  if (rule.originOnly === true && path !== "") {
    throw new ConfigError("URL_NOT_ORIGIN", variable, `${variable} must be an origin without a path.`);
  }
  return `${url.origin}${path}`;
}

/** Parses ZAPCLAW_MCP_DEBUG: "1" or "true" turn it on, anything else leaves it off. */
export function parseDebug(env: Env): boolean {
  const value = clean(env["ZAPCLAW_MCP_DEBUG"])?.toLowerCase();
  return value === "1" || value === "true";
}

/**
 * Loads the stdio configuration.
 *
 * @param env Environment to read, process.env by default.
 * @returns The configuration. The key may be in a setup state; the caller exits only on
 *   key.status === "not_agent_key".
 * @throws {ConfigError} When ZAPCLAW_API_URL is not acceptable.
 */
export function loadStdioConfig(env: Env = process.env): StdioConfig {
  const rawUrl = clean(env["ZAPCLAW_API_URL"]);
  return {
    mode: "stdio",
    apiUrl: rawUrl === undefined ? DEFAULT_API_URL : parseBaseUrl("ZAPCLAW_API_URL", rawUrl),
    debug: parseDebug(env),
    key: resolveKeyState(env),
  };
}

/** NODE_ENV values the serve loader understands, after trim and lower casing. */
const KNOWN_NODE_ENVS: ReadonlySet<string> = new Set(["production", "development", "test"]);

/**
 * Reads NODE_ENV with trim and lower casing, so "Production" cannot quietly switch the
 * production guards off. A value that is set but unknown (for example "prod") is refused.
 */
function parseProduction(env: Env): boolean {
  const value = clean(env["NODE_ENV"])?.toLowerCase();
  if (value === undefined) return false;
  if (!KNOWN_NODE_ENVS.has(value)) {
    throw new ConfigError(
      "NODE_ENV_INVALID",
      "NODE_ENV",
      "NODE_ENV must be production, development or test (or unset).",
    );
  }
  return value === "production";
}

function parsePort(env: Env): number {
  const raw = clean(env["PORT"]);
  if (raw === undefined) return DEFAULT_PORT;
  if (!/^\d{1,5}$/.test(raw)) {
    throw new ConfigError("PORT_INVALID", "PORT", "PORT must be an integer from 1 to 65535.");
  }
  const port = Number(raw);
  if (port < 1 || port > 65535) {
    throw new ConfigError("PORT_INVALID", "PORT", "PORT must be an integer from 1 to 65535.");
  }
  return port;
}

/** MCP_STATE_SECRET is 32 random bytes as unpadded base64url (43 characters). */
function parseStateSecret(raw: string): SecretBytes {
  const text = raw.replace(/=+$/, "");
  const bytes = /^[A-Za-z0-9_-]+$/.test(text) ? Buffer.from(text, "base64url") : undefined;
  if (bytes === undefined || bytes.length !== STATE_SECRET_BYTES || bytes.toString("base64url") !== text) {
    throw new ConfigError(
      "STATE_SECRET_INVALID",
      "MCP_STATE_SECRET",
      "MCP_STATE_SECRET must be 32 random bytes encoded as base64url.",
    );
  }
  return new SecretBytes(bytes);
}

/**
 * Reads the stage 2 pair. The URL is checked first (an origin; plain http only for an internal
 * host), then the secret: the backend's shape, and never the text of MCP_STATE_SECRET, because the
 * introspection secret is used for nothing else (plan M13.4).
 */
function parseOAuth(env: Env): OAuthConfig | undefined {
  const rawUrl = clean(env["ZAPCLAW_INTERNAL_API_URL"]);
  const rawSecret = clean(env["MCP_INTROSPECT_SECRET"]);
  if (rawUrl === undefined && rawSecret === undefined) return undefined;
  if (rawUrl === undefined || rawSecret === undefined) {
    throw new ConfigError(
      "OAUTH_HALF_CONFIGURED",
      rawUrl === undefined ? "ZAPCLAW_INTERNAL_API_URL" : "MCP_INTROSPECT_SECRET",
      "ZAPCLAW_INTERNAL_API_URL and MCP_INTROSPECT_SECRET must be set together or not at all.",
    );
  }
  const internalApiUrl = parseBaseUrl("ZAPCLAW_INTERNAL_API_URL", rawUrl, { internalPlainHttp: true, originOnly: true });
  if (!INTROSPECT_SECRET_PATTERN.test(rawSecret)) {
    throw new ConfigError(
      "SECRET_INVALID",
      "MCP_INTROSPECT_SECRET",
      "MCP_INTROSPECT_SECRET must be 32 to 256 letters, digits, dots, underscores, tildes or hyphens.",
    );
  }
  // MCP_STATE_SECRET may carry base64 padding, which the introspection shape never has.
  if (rawSecret === clean(env["MCP_STATE_SECRET"])?.replace(/=+$/, "")) {
    throw new ConfigError(
      "SECRET_REUSED",
      "MCP_INTROSPECT_SECRET",
      "MCP_INTROSPECT_SECRET must differ from MCP_STATE_SECRET: each secret is used for one purpose only.",
    );
  }
  return { internalApiUrl, introspectSecret: new Secret(rawSecret) };
}

/**
 * Reads OPENAI_APPS_CHALLENGE. Unset or blank serves no challenge route; surrounding whitespace is
 * dropped as for every variable, and a value of another shape stops the start, so a bad paste is
 * found at deploy time and not by OpenAI's check.
 */
function parseOpenAiAppsChallenge(env: Env): string | undefined {
  const raw = clean(env["OPENAI_APPS_CHALLENGE"]);
  if (raw === undefined) return undefined;
  if (!OPENAI_APPS_CHALLENGE_PATTERN.test(raw)) {
    throw new ConfigError(
      "CHALLENGE_INVALID",
      "OPENAI_APPS_CHALLENGE",
      "OPENAI_APPS_CHALLENGE must be one token of 8 to 512 visible ASCII characters, with no space inside.",
    );
  }
  return raw;
}

/**
 * Loads the serve (remote endpoint) configuration.
 *
 * Refuses to load when ZAPCLAW_API_KEY or ZAPCLAW_API_KEY_FILE is set, because the service must
 * act only with the credential of each request. In production (NODE_ENV=production) it also
 * refuses without MCP_PUBLIC_URL and a valid 32 byte MCP_STATE_SECRET; the secret is also required
 * whenever MCP_PUBLIC_URL is not a local host. NODE_ENV is trimmed and lower cased, and a value
 * other than production, development or test is refused. In local development a missing secret
 * becomes a random per process one, and a missing public URL becomes http://localhost on the
 * chosen port. ZAPCLAW_INTERNAL_API_URL and MCP_INTROSPECT_SECRET, both or neither, switch on
 * stage 2 (OAuth, plan M13.2) in `oauth`; neither leaves `oauth` undefined and serve at stage 1.
 * OPENAI_APPS_CHALLENGE, optional, is the token of OpenAI's domain challenge route.
 *
 * @param env Environment to read, process.env by default.
 * @returns The configuration.
 * @throws {ConfigError} On any unsafe or malformed value.
 */
export function loadServeConfig(env: Env = process.env): ServeConfig {
  for (const variable of ["ZAPCLAW_API_KEY", "ZAPCLAW_API_KEY_FILE"]) {
    if (clean(env[variable]) !== undefined) {
      throw new ConfigError(
        "SERVE_REFUSES_API_KEY",
        variable,
        `Serve mode holds no key of its own and refuses to start while ${variable} is set.`,
      );
    }
  }
  const production = parseProduction(env);
  const port = parsePort(env);

  const rawApi = clean(env["ZAPCLAW_API_URL"]);
  const apiUrl = rawApi === undefined ? DEFAULT_API_URL : parseBaseUrl("ZAPCLAW_API_URL", rawApi);

  const rawPublic = clean(env["MCP_PUBLIC_URL"]);
  if (rawPublic === undefined && production) {
    throw new ConfigError("PUBLIC_URL_REQUIRED", "MCP_PUBLIC_URL", "MCP_PUBLIC_URL is required in production.");
  }
  const publicUrl = parseBaseUrl("MCP_PUBLIC_URL", rawPublic ?? `http://localhost:${port}`, {
    originOnly: true,
  });
  const allowedHosts = [new URL(publicUrl).hostname];

  const rawSecret = clean(env["MCP_STATE_SECRET"]);
  // A public URL that is not local means a real deployment, where every instance shares the secret.
  const sharedSecretRequired = production || !LOCAL_HTTP_HOSTS.has(new URL(publicUrl).hostname);
  if (rawSecret === undefined && sharedSecretRequired) {
    throw new ConfigError(
      "STATE_SECRET_REQUIRED",
      "MCP_STATE_SECRET",
      "MCP_STATE_SECRET is required in production and for any non local MCP_PUBLIC_URL: 32 random bytes encoded as base64url.",
    );
  }
  const stateSecret =
    rawSecret === undefined ? new SecretBytes(randomBytes(STATE_SECRET_BYTES)) : parseStateSecret(rawSecret);

  const dsn = clean(env["SENTRY_DSN"]);
  return {
    mode: "serve",
    production,
    apiUrl,
    publicUrl,
    resourceUrl: `${publicUrl}/mcp`,
    allowedHosts,
    port,
    debug: parseDebug(env),
    stateSecret,
    sentryDsn: dsn === undefined ? undefined : new Secret(dsn),
    oauth: parseOAuth(env),
    openaiAppsChallenge: parseOpenAiAppsChallenge(env),
  };
}

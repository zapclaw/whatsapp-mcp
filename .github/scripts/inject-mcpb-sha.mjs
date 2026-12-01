// Writes the SHA-256 of the released MCPB bundle into a copy of server.json (plan M16).
//
// Usage (from the repository root, called by .github/workflows/registry.yml):
//   node .github/scripts/inject-mcpb-sha.mjs --in server.json --out <copy.json>
//
// server.json in the repository carries the all zero placeholder in the mcpb package's
// fileSha256. The registry checks that value against the file at the package identifier, so
// the real digest is taken from the asset that release.yml attached to the GitHub release:
//
//   1. the identifier must be the release asset URL of this version
//      (https://github.com/zapclaw/whatsapp-mcp/releases/download/v<version>/zapclaw-whatsapp.mcpb);
//   2. the asset is downloaded and hashed. Redirects are followed by hand, and every hop must be
//      https and on github.com or on one of GitHub's release asset hosts
//      (objects.githubusercontent.com, release-assets.githubusercontent.com), never on a user
//      content host such as raw.githubusercontent.com;
//   3. a missing asset (any non 2xx answer) or an empty body stops the script;
//   4. the input must still hold the placeholder, and the digest written must be 64
//      lowercase hex characters that are not all zero;
//   5. only that one field changes, in a COPY: --out may not be the input file.
//
// --origin <url> replaces the scheme and host of the identifier. It exists only for the local
// test against a stub server, so it is accepted for loopback hosts and nothing else; in that mode
// every hop must be http on that same host.
// The script reads no secret and prints only the file name, size and digest.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PLACEHOLDER = "0".repeat(64);
export const BUNDLE_NAME = "zapclaw-whatsapp.mcpb";
export const RELEASE_PATH_PREFIX = "/zapclaw/whatsapp-mcp/releases/download/";
// Far above the real bundle, far below anything that would exhaust the runner.
export const MAX_BYTES = 200 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const TIMEOUT_MS = 120_000;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** Hosts, besides github.com, that GitHub serves release assets from. */
export const RELEASE_ASSET_HOSTS = new Set(["objects.githubusercontent.com", "release-assets.githubusercontent.com"]);

export class InjectError extends Error {}

const refuse = (message) => {
  throw new InjectError(message);
};

/** True for the hosts a GitHub release download may be served from. */
export const isGithubHost = (hostname) => hostname === "github.com" || RELEASE_ASSET_HOSTS.has(hostname);

/** True for an https URL on a host a GitHub release download may be served from. */
export const isGithubUrl = (url) => url.protocol === "https:" && isGithubHost(url.hostname);

/**
 * Checks the mcpb package of a parsed server.json and returns it with the URL to download.
 * @param {object} server parsed server.json
 * @param {{origin?: string}} [options] origin replaces the identifier's scheme and host (loopback only)
 * @returns {{pkg: object, url: URL, allowedUrl: (url: URL) => boolean}}
 */
export const planDownload = (server, { origin } = {}) => {
  if (!server || typeof server !== "object" || !Array.isArray(server.packages)) {
    refuse("server.json has no packages array");
  }
  const bundles = server.packages.filter((p) => p && p.registryType === "mcpb");
  if (bundles.length !== 1) refuse(`server.json must hold exactly one mcpb package, found ${bundles.length}`);
  const pkg = bundles[0];
  if (typeof server.version !== "string" || pkg.version !== server.version) {
    refuse("the mcpb package version must equal the server.json version");
  }
  if (pkg.fileSha256 !== PLACEHOLDER) {
    refuse("the mcpb fileSha256 in server.json must be the all zero placeholder");
  }
  let url;
  try {
    url = new URL(pkg.identifier);
  } catch {
    refuse("the mcpb identifier is not a URL");
  }
  const expectedPath = `${RELEASE_PATH_PREFIX}v${server.version}/${BUNDLE_NAME}`;
  if (url.protocol !== "https:" || url.hostname !== "github.com" || url.pathname !== expectedPath) {
    refuse(`the mcpb identifier must be https://github.com${expectedPath}`);
  }
  if (url.search || url.hash || url.username || url.password || url.port) {
    refuse("the mcpb identifier must carry no query, fragment, credentials or port");
  }
  if (origin === undefined) {
    return { pkg, url, allowedUrl: isGithubUrl };
  }
  let base;
  try {
    base = new URL(origin);
  } catch {
    refuse("--origin is not a URL");
  }
  if (base.protocol !== "http:" || !LOOPBACK_HOSTS.has(base.hostname)) {
    refuse("--origin is accepted only for an http loopback address");
  }
  const redirected = new URL(url.pathname, base);
  return { pkg, url: redirected, allowedUrl: (hop) => hop.protocol === "http:" && hop.hostname === base.hostname };
};

/**
 * Downloads the asset and returns its SHA-256 and size. Streams, never buffers the bundle.
 * Redirects are followed by hand so that every hop, not only the last, is checked.
 * @param {URL} url
 * @param {(url: URL) => boolean} allowedUrl applied to every hop and to the final URL
 * @param {typeof fetch} [fetchImpl]
 */
export const hashAsset = async (url, allowedUrl, fetchImpl = fetch) => {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let current = url;
  let res;
  for (let hop = 0; ; hop += 1) {
    try {
      res = await fetchImpl(current, { redirect: "manual", signal });
    } catch (err) {
      refuse(`could not download the release asset: ${err.message}`);
    }
    if (!REDIRECT_STATUSES.has(res.status)) break;
    if (hop >= MAX_REDIRECTS) refuse("the release asset redirected too many times");
    const location = res.headers.get("location");
    if (!location) refuse("the release asset redirected without a location");
    let next;
    try {
      next = new URL(location, current);
    } catch {
      refuse("the release asset redirected to an unreadable location");
    }
    if (!allowedUrl(next)) refuse(`the release asset redirected to an unexpected address ${next.protocol}//${next.host}`);
    await res.body?.cancel().catch(() => {});
    current = next;
  }
  if (!res.ok) refuse(`the release asset answered ${res.status}; it must exist before the registry publish`);
  if (res.url) {
    const finalUrl = new URL(res.url);
    if (!allowedUrl(finalUrl)) refuse(`the release asset was served from an unexpected address ${finalUrl.protocol}//${finalUrl.host}`);
  }
  if (!res.body) refuse("the release asset has no body");
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of res.body) {
    bytes += chunk.length;
    if (bytes > MAX_BYTES) refuse("the release asset is larger than the allowed maximum");
    hash.update(chunk);
  }
  if (bytes === 0) refuse("the release asset is empty");
  return { sha256: hash.digest("hex"), bytes };
};

/** True for 64 lowercase hex characters that are not all zero. */
export const isRealDigest = (value) => /^[0-9a-f]{64}$/.test(value) && value !== PLACEHOLDER;

/**
 * Returns a copy of the server.json text with the real digest in the mcpb package.
 * @param {string} text server.json text
 * @param {{origin?: string, fetchImpl?: typeof fetch}} [options]
 * @returns {Promise<{text: string, sha256: string, bytes: number}>}
 */
export const inject = async (text, { origin, fetchImpl } = {}) => {
  let server;
  try {
    server = JSON.parse(text);
  } catch {
    refuse("server.json is not valid JSON");
  }
  const { pkg, url, allowedUrl } = planDownload(server, { origin });
  const { sha256, bytes } = await hashAsset(url, allowedUrl, fetchImpl);
  if (!isRealDigest(sha256)) refuse("the computed digest is not a usable SHA-256");
  pkg.fileSha256 = sha256;
  return { text: `${JSON.stringify(server, null, 2)}\n`, sha256, bytes };
};

const USAGE = "usage: inject-mcpb-sha.mjs --in <server.json> --out <copy.json> [--origin <loopback url>]";

const parseArgs = (argv) => {
  const options = { in: null, out: null, origin: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = argv[i + 1];
    if (arg === "--in" && value) options.in = argv[++i];
    else if (arg === "--out" && value) options.out = argv[++i];
    else if (arg === "--origin" && value) options.origin = argv[++i];
    else refuse(USAGE);
  }
  if (!options.in || !options.out) refuse(USAGE);
  if (path.resolve(options.in) === path.resolve(options.out)) {
    refuse("--out must be a different file than --in: the repository server.json keeps the placeholder");
  }
  return options;
};

const main = async () => {
  const options = parseArgs(process.argv.slice(2));
  const result = await inject(readFileSync(options.in, "utf8"), { origin: options.origin });
  mkdirSync(path.dirname(path.resolve(options.out)), { recursive: true });
  writeFileSync(options.out, result.text);
  // Read the copy back: what the publisher sees is what was checked.
  const written = JSON.parse(readFileSync(options.out, "utf8"));
  const stored = written.packages.find((p) => p.registryType === "mcpb")?.fileSha256;
  if (stored !== result.sha256 || !isRealDigest(stored)) refuse("the written copy does not hold the computed digest");
  process.stdout.write(`inject-mcpb-sha: ${BUNDLE_NAME} ${result.bytes} bytes sha256 ${result.sha256}\n`);
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    const message = err instanceof InjectError ? err.message : `unexpected failure: ${err?.message ?? err}`;
    process.stderr.write(`inject-mcpb-sha: ${message}\n`);
    process.exit(1);
  });
}

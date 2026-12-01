// Waits until the remote endpoint serves a given version (plan M16, M20 stage 1).
//
// Usage (run by release.yml after the Easypanel deploy webhook):
//   node .github/scripts/wait-healthz.mjs --url https://mcp.zapclaw.app/healthz --version 1.2.3 \
//     [--timeout <seconds, default 600>] [--interval <seconds, default 15>]
//
// It polls GET <url> until the answer is 200 with JSON {status: "ok", version: <version>}
// (the /healthz of src/http/app.ts) and exits 0. A deploy that keeps the previous container
// serving shows only as a version that never changes, so the poll is what decides whether the
// release reached production: when the time runs out it exits 1. Usage errors exit 2.
//
// The URL must be https; plain http is accepted only for a loopback host (local tests). Each
// request has its own 10 second limit and follows no redirect. Only the status code and a
// short, printable version string are ever printed, never the body.
import path from "node:path";
import { pathToFileURL } from "node:url";

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const REQUEST_LIMIT_MS = 10_000;

/** True when the URL is https, or http on a loopback host. */
export const isAllowedUrl = (text) => {
  let url;
  try {
    url = new URL(text);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && LOOPBACK.has(url.hostname);
};

const printable = (value) => (typeof value === "string" && /^[0-9A-Za-z.+-]{1,64}$/.test(value) ? value : null);

/**
 * Asks the URL once.
 * @returns {Promise<{status: number|null, version: string|null, ok: boolean}>}
 */
const probe = async (url, fetchImpl) => {
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_LIMIT_MS),
    });
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    const version = printable(body?.version);
    return { status: res.status, version, ok: res.status === 200 && body?.status === "ok" };
  } catch {
    return { status: null, version: null, ok: false };
  }
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Polls until the URL reports the version or the time runs out.
 * @param {{url: string, version: string, timeoutMs: number, intervalMs: number,
 *   fetchImpl?: typeof fetch, log?: (line: string) => void}} options
 * @returns {Promise<boolean>} true when the version was served in time
 */
export const waitForVersion = async ({ url, version, timeoutMs, intervalMs, fetchImpl = fetch, log = () => {} }) => {
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 1; ; attempt += 1) {
    const seen = await probe(url, fetchImpl);
    if (seen.ok && seen.version === version) {
      log(`attempt ${attempt}: ${url} serves version ${version}`);
      return true;
    }
    const what = seen.status === null ? "no answer" : `status ${seen.status}, version ${seen.version ?? "unreadable"}`;
    log(`attempt ${attempt}: ${what}, waiting for ${version}`);
    if (Date.now() >= deadline) return false;
    await sleep(intervalMs);
  }
};

const usage = (message) => {
  process.stderr.write(`wait-healthz: ${message}\n`);
  process.stderr.write("usage: wait-healthz.mjs --url <https url> --version <version> [--timeout <s>] [--interval <s>]\n");
  process.exit(2);
};

const seconds = (text, name) => {
  const n = Number(text);
  if (!Number.isFinite(n) || n <= 0 || n > 3600) usage(`${name} must be a number of seconds between 0 and 3600`);
  return Math.round(n * 1000);
};

const main = async () => {
  const args = process.argv.slice(2);
  const options = { url: null, version: null, timeoutMs: 600_000, intervalMs: 15_000 };
  for (let i = 0; i < args.length; i += 2) {
    const value = args[i + 1];
    if (value === undefined) usage(`${args[i]} needs a value`);
    if (args[i] === "--url") options.url = value;
    else if (args[i] === "--version") options.version = value;
    else if (args[i] === "--timeout") options.timeoutMs = seconds(value, "--timeout");
    else if (args[i] === "--interval") options.intervalMs = seconds(value, "--interval");
    else usage(`unknown option ${printable(args[i]) ?? "given"}`);
  }
  if (!options.url || !isAllowedUrl(options.url)) usage("--url must be https (http only on a loopback host)");
  if (!options.version || !SEMVER.test(options.version)) usage("--version must be a semantic version");

  const ok = await waitForVersion({ ...options, log: (line) => process.stdout.write(`${line}\n`) });
  if (ok) return;
  const prefix = process.env.GITHUB_ACTIONS === "true" ? "::error::" : "wait-healthz: ";
  process.stderr.write(`${prefix}${options.url} never reported version ${options.version}; the previous build is still serving.\n`);
  process.exit(1);
};

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();

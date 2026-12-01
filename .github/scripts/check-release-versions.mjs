// Checks that a release tag and every version field of the package agree (plan M16).
//
// Usage (from whatsapp-mcp/, run by release.yml before anything is built):
//   node .github/scripts/check-release-versions.mjs --tag v1.2.3 [--dir <package dir>] [--tags-file <file>]
//   node .github/scripts/check-release-versions.mjs --recheck 1.2.3 --tags-file <file>
//
// The tag must be v<semver>. package.json, package-lock.json (root and packages[""]),
// manifest.json, server.json, every server.json package and the MCPB download URL must carry
// that same version; the npm package of server.json must be package.json's name and the
// registry name must be package.json's mcpName. Any difference fails with one line per field.
//
// On success it prints only key=value lines, so the workflow appends them to GITHUB_OUTPUT:
//   name, version, prerelease, latest, npm_tag, tarball
// latest is true when the version is stable and no stable tag of --tags-file (one tag per
// line, `git tag --list 'v*'`) is higher: only then do npm latest, the GitHub latest release,
// the image :latest and the deploy move. npm_tag is latest, next (prerelease) or maintenance
// (a stable version below the highest one). The script reads no secret and needs no network.
//
// --recheck judges latest again from a tag list that the calling job has just read from
// GitHub, and prints only latest and npm_tag. Every job that moves npm latest, the GitHub
// latest release, the image :latest or the deploy runs it right before the move, because
// "Re-run failed jobs" reuses the build outputs: a rerun of an older tag after a newer one
// shipped must not move anything back. The list must name the version's own tag, so an empty
// or truncated read fails instead of making the version latest.
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const MCPB_ASSET = "zapclaw-whatsapp.mcpb";

// Semantic Versioning 2.0.0 without build metadata: no leading zeros, dot separated prerelease.
const NUM = "(0|[1-9]\\d*)";
const PRE_ID = "(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)";
const SEMVER = new RegExp(`^${NUM}\\.${NUM}\\.${NUM}(?:-(${PRE_ID}(?:\\.${PRE_ID})*))?$`);

/**
 * Parses a semantic version.
 * @param {string} text
 * @returns {{major: number, minor: number, patch: number, pre: string[]} | null}
 */
export const parseSemver = (text) => {
  const m = typeof text === "string" ? text.match(SEMVER) : null;
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ? m[4].split(".") : [] };
};

const comparePre = (a, b) => {
  // A version without a prerelease outranks the same version with one.
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if (a[i] === undefined) return -1;
    if (b[i] === undefined) return 1;
    const an = /^\d+$/.test(a[i]);
    const bn = /^\d+$/.test(b[i]);
    if (an && bn && Number(a[i]) !== Number(b[i])) return Number(a[i]) < Number(b[i]) ? -1 : 1;
    if (an !== bn) return an ? -1 : 1;
    if (!an && a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
};

/**
 * Orders two semantic versions: negative, zero or positive.
 * @param {string} a
 * @param {string} b
 */
export const compareSemver = (a, b) => {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (!x || !y) throw new Error(`not a semantic version: ${!x ? a : b}`);
  for (const k of ["major", "minor", "patch"]) if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
  return comparePre(x.pre, y.pre);
};

const readJsonIn = (dir, file, problems) => {
  const full = path.join(dir, file);
  if (!existsSync(full)) {
    problems.push(`${file} is missing`);
    return null;
  }
  try {
    return JSON.parse(readFileSync(full, "utf8"));
  } catch {
    problems.push(`${file} is not valid JSON`);
    return null;
  }
};

/** Shows a value from a file in a message without letting it run on: short and printable only. */
const shown = (value) => {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  return /^[\x20-\x7e]{0,120}$/.test(text) ? `'${text}'` : "an unreadable value";
};

/**
 * Judges whether a version is the one that npm latest, the GitHub latest release, the image
 * :latest and the deploy follow: it is stable and no stable tag of the list is higher.
 * @param {string} version a semantic version without the v
 * @param {string[]} tags tag names such as v1.2.3; anything else is ignored
 * @returns {{prerelease: boolean, latest: boolean, npmTag: "latest"|"next"|"maintenance"}}
 */
export const judgeLatest = (version, tags) => {
  const prerelease = parseSemver(version).pre.length > 0;
  const higherStable = tags
    .map((t) => String(t).trim())
    .filter((t) => /^v/.test(t))
    .map((t) => t.slice(1))
    .filter((v) => parseSemver(v) && parseSemver(v).pre.length === 0)
    .some((v) => compareSemver(v, version) > 0);
  const latest = !prerelease && !higherStable;
  return { prerelease, latest, npmTag: prerelease ? "next" : latest ? "latest" : "maintenance" };
};

/**
 * Judges latest again from a tag list just read from GitHub (the --recheck mode).
 * @param {{version: string, tags: string[]}} input
 * @returns {{ok: true, outputs: Record<string, string>} | {ok: false, problems: string[]}}
 */
export const recheckLatest = ({ version, tags }) => {
  if (!parseSemver(version)) return { ok: false, problems: [`the version ${shown(version)} is not a semantic version`] };
  if (!tags.map((t) => String(t).trim()).includes(`v${version}`)) {
    return { ok: false, problems: [`the tag list does not name v${version}, so it is not a complete live read`] };
  }
  const { latest, npmTag } = judgeLatest(version, tags);
  return { ok: true, outputs: { latest: String(latest), npm_tag: npmTag } };
};

/**
 * Checks the tag against the package files of dir.
 * @param {{tag: string, dir: string, tags?: string[]}} input
 * @returns {{ok: true, outputs: Record<string, string>} | {ok: false, problems: string[]}}
 */
export const checkRelease = ({ tag, dir, tags = [] }) => {
  const problems = [];
  const tagMatch = typeof tag === "string" ? tag.match(/^v(.+)$/) : null;
  const version = tagMatch && parseSemver(tagMatch[1]) ? tagMatch[1] : null;
  if (!version) {
    return { ok: false, problems: [`the tag ${shown(tag)} is not v followed by a semantic version`] };
  }
  const expect = (file, field, value) => {
    if (value !== version) problems.push(`${file} ${field} is ${shown(value)}, the tag says '${version}'`);
  };

  const pkg = readJsonIn(dir, "package.json", problems);
  const lock = readJsonIn(dir, "package-lock.json", problems);
  const manifest = readJsonIn(dir, "manifest.json", problems);
  const server = readJsonIn(dir, "server.json", problems);

  if (pkg) {
    expect("package.json", "version", pkg.version);
    if (typeof pkg.name !== "string" || !/^@[a-z0-9-]+\/[a-z0-9-]+$/.test(pkg.name)) {
      problems.push(`package.json name ${shown(pkg.name)} is not a scoped npm name`);
    }
  }
  if (lock) {
    expect("package-lock.json", "version", lock.version);
    expect("package-lock.json", 'packages[""].version', lock.packages?.[""]?.version);
  }
  if (manifest) expect("manifest.json", "version", manifest.version);
  if (server) {
    expect("server.json", "version", server.version);
    if (pkg && server.name !== pkg.mcpName) {
      problems.push(`server.json name ${shown(server.name)} differs from package.json mcpName ${shown(pkg.mcpName)}`);
    }
    const packages = Array.isArray(server.packages) ? server.packages : [];
    if (packages.length === 0) problems.push("server.json lists no packages");
    packages.forEach((p, i) => expect("server.json", `packages[${i}].version`, p?.version));
    const npm = packages.filter((p) => p?.registryType === "npm");
    if (npm.length !== 1) problems.push(`server.json lists ${npm.length} npm packages, expected 1`);
    else if (pkg && npm[0].identifier !== pkg.name) {
      problems.push(`server.json npm identifier ${shown(npm[0].identifier)} differs from package.json name ${shown(pkg.name)}`);
    }
    const mcpb = packages.filter((p) => p?.registryType === "mcpb");
    const repo = typeof server.repository?.url === "string" ? server.repository.url.replace(/\/+$/, "") : "";
    const wantUrl = `${repo}/releases/download/v${version}/${MCPB_ASSET}`;
    if (mcpb.length !== 1) problems.push(`server.json lists ${mcpb.length} mcpb packages, expected 1`);
    else if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(repo) || mcpb[0].identifier !== wantUrl) {
      problems.push(`server.json mcpb identifier ${shown(mcpb[0].identifier)} is not ${shown(wantUrl)}`);
    }
  }
  if (problems.length > 0) return { ok: false, problems };

  const { prerelease, latest, npmTag } = judgeLatest(version, tags);
  const tarball = `${pkg.name.slice(1).replace("/", "-")}-${version}.tgz`;
  return {
    ok: true,
    outputs: {
      name: pkg.name,
      version,
      prerelease: String(prerelease),
      latest: String(latest),
      npm_tag: npmTag,
      tarball,
    },
  };
};

const usage = () => {
  process.stderr.write("usage: check-release-versions.mjs --tag v<version> [--dir <package dir>] [--tags-file <file>]\n");
  process.stderr.write("       check-release-versions.mjs --recheck <version> --tags-file <file>\n");
  process.exit(2);
};

const main = () => {
  const args = process.argv.slice(2);
  const options = { tag: null, recheck: null, dir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".."), tagsFile: null };
  for (let i = 0; i < args.length; i += 1) {
    const value = args[i + 1];
    if (value === undefined) usage();
    if (args[i] === "--tag") options.tag = value;
    else if (args[i] === "--recheck") options.recheck = value;
    else if (args[i] === "--dir") options.dir = path.resolve(value);
    else if (args[i] === "--tags-file") options.tagsFile = path.resolve(value);
    else usage();
    i += 1;
  }
  // Exactly one mode, and the recheck never runs without a tag list.
  if ((options.tag === null) === (options.recheck === null)) usage();
  if (options.recheck !== null && options.tagsFile === null) usage();
  const tags = options.tagsFile ? readFileSync(options.tagsFile, "utf8").split(/\r?\n/).filter(Boolean) : [];
  const result =
    options.recheck !== null
      ? recheckLatest({ version: options.recheck, tags })
      : checkRelease({ tag: options.tag, dir: options.dir, tags });
  if (!result.ok) {
    const prefix = process.env.GITHUB_ACTIONS === "true" ? "::error::" : "check-release-versions: ";
    for (const p of result.problems) process.stderr.write(`${prefix}${p}\n`);
    process.exit(1);
  }
  for (const [k, v] of Object.entries(result.outputs)) process.stdout.write(`${k}=${v}\n`);
};

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();

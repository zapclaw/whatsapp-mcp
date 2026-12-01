// Builds the MCPB bundle for Claude Desktop (plan M14, M16): zapclaw-whatsapp.mcpb.
//
// Usage (from whatsapp-mcp/, wired as `npm run pack:mcpb`):
//   node .github/scripts/build-mcpb.mjs [--out <file>] [--stage-only <dir>]
//
// The bundle is staged in a temporary folder that holds only dist/, manifest.json,
// package.json and the production node_modules (npm ci --omit=dev --ignore-scripts).
// Nothing else is copied: no src, test, stub, .env or key file reaches the bundle,
// and the folder is removed when the script ends. Then `mcpb pack` writes the bundle.
// The script reads no key and prints no key.
//
// --stage-only <dir> stages into <dir> (which must be empty or absent), skips mcpb and
// keeps the folder; the release check uses it when the mcpb CLI is not installed.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const BUNDLE_NAME = "zapclaw-whatsapp.mcpb";
const isWindows = process.platform === "win32";
const MCPB_ENTRY = path.join(PACKAGE_DIR, "node_modules", "@anthropic-ai", "mcpb", "dist", "cli", "cli.js");

const fail = (message) => {
  process.stderr.write(`build-mcpb: ${message}\n`);
  process.exit(1);
};

const parseArgs = (argv) => {
  const options = { out: path.join(PACKAGE_DIR, BUNDLE_NAME), stageOnly: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out" && argv[i + 1]) options.out = path.resolve(argv[++i]);
    else if (arg === "--stage-only" && argv[i + 1]) options.stageOnly = path.resolve(argv[++i]);
    else fail("usage: build-mcpb.mjs [--out <file>] [--stage-only <dir>]");
  }
  return options;
};

// No command runs through a shell: a path with a space or a metacharacter reaches the
// child as one plain argument. Node scripts start as node plus the script path.
const run = (command, args, cwd) => {
  const result = spawnSync(command, args, { cwd, stdio: ["ignore", "inherit", "inherit"], shell: false });
  if (result.error) fail(`could not run ${command}: ${result.error.message}`);
  if (result.status !== 0) fail(`${command} ${args[0] ?? ""} exited with status ${result.status}`);
};

/** The JS entry of npm: npm_execpath when npm started this script, else the copy next to node. */
const npmEntry = () => {
  const fromEnv = process.env.npm_execpath;
  if (fromEnv && /npm-cli\.js$/.test(fromEnv) && existsSync(fromEnv)) return fromEnv;
  const nodeDir = path.dirname(process.execPath);
  const candidates = [
    path.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  return candidates.find((c) => existsSync(c)) ?? null;
};

const runNpm = (args, cwd) => {
  const entry = npmEntry();
  if (entry) return run(process.execPath, [entry, ...args], cwd);
  if (isWindows) fail("could not find npm-cli.js: run the script through npm run pack:mcpb");
  return run("npm", args, cwd);
};

const runMcpb = (args, cwd) => run(process.execPath, [MCPB_ENTRY, ...args], cwd);

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

/** Refuses to build when the manifest and the package disagree on the version. */
const checkVersions = () => {
  const manifest = readJson(path.join(PACKAGE_DIR, "manifest.json"));
  const pkg = readJson(path.join(PACKAGE_DIR, "package.json"));
  if (manifest.version !== pkg.version) {
    fail(`manifest.json version ${manifest.version} differs from package.json version ${pkg.version}`);
  }
};

/** Copies the allowed inputs into the stage and installs production dependencies there. */
const stage = (stageDir) => {
  if (!existsSync(path.join(PACKAGE_DIR, "dist", "cli.js"))) {
    fail("dist/cli.js is missing: run npm run build first");
  }
  mkdirSync(stageDir, { recursive: true });
  if (readdirSync(stageDir).length > 0) fail("the stage folder is not empty");
  cpSync(path.join(PACKAGE_DIR, "dist"), path.join(stageDir, "dist"), { recursive: true });
  for (const file of ["manifest.json", "package.json", "package-lock.json", "LICENSE"]) {
    if (existsSync(path.join(PACKAGE_DIR, file))) cpSync(path.join(PACKAGE_DIR, file), path.join(stageDir, file));
  }
  runNpm(["ci", "--omit=dev", "--omit=optional", "--ignore-scripts", "--no-audit", "--no-fund"], stageDir);
  // Optional dependencies are platform specific native bindings (a build time bundler
  // plugin of Sentry pulls one in); the bundle must run on every platform, so none ships.
  // The lockfile only served the install; it does not belong in the bundle.
  rmSync(path.join(stageDir, "package-lock.json"), { force: true });
};

const main = () => {
  const options = parseArgs(process.argv.slice(2));
  checkVersions();

  if (options.stageOnly) {
    stage(options.stageOnly);
    process.stdout.write(`build-mcpb: staged in ${options.stageOnly}\n`);
    return;
  }

  if (!existsSync(MCPB_ENTRY)) fail("@anthropic-ai/mcpb is not installed: run npm ci first");

  const stageDir = mkdtempSync(path.join(tmpdir(), "zapclaw-mcpb-"));
  try {
    stage(stageDir);
    runMcpb(["validate", path.join(stageDir, "manifest.json")], PACKAGE_DIR);
    rmSync(options.out, { force: true });
    runMcpb(["pack", stageDir, options.out], PACKAGE_DIR);
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
  process.stdout.write(`build-mcpb: wrote ${options.out}\n`);
};

main();

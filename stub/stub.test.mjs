import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const bin = fileURLToPath(new URL("./bin.js", import.meta.url));

test("the stub prints the install command on stderr, nothing on stdout, and exits 1", () => {
  const run = spawnSync(process.execPath, [bin], { encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /npx -y @zapclaw\/whatsapp-mcp@1\b/);
});

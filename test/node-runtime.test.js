import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("起動用スクリプトは対応Node.jsで実行し、古いNode.jsなら起動を止める", (context) => {
  assert.match(execFileSync("sh", ["scripts/node.sh", "--version"], { encoding: "utf8" }), /^v24\./);
  const root = mkdtempSync(join(tmpdir(), "kakeibo-runtime-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "bin"));
  copyFileSync("scripts/node.sh", join(root, "scripts/node.sh"));
  symlinkSync(process.execPath, join(root, "bin/node"));
  const env = { ...process.env, PATH: `${join(root, "bin")}:/usr/bin:/bin` };
  const script = join(root, "scripts/node.sh");
  assert.equal(execFileSync("/bin/sh", [script, "--version"], { env, encoding: "utf8" }).trim(), process.version);
  const preload = join(root, "unsupported.cjs");
  writeFileSync(preload, 'Object.defineProperty(process.versions, "node", { value: "18.3.0" });');
  const rejected = spawnSync("/bin/sh", [script, "--version"], {
    env: { ...env, NODE_OPTIONS: `--require=${preload}` }, encoding: "utf8"
  });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /Node.js 24.22.2/);
});

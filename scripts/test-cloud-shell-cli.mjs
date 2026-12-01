// Exercises URL reporting without Cloud credentials or starting the real app.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "ttscf-cli-"));
const repo = path.join(temporary, "test-app");
const bin = path.join(temporary, "bin");
const state = path.join(temporary, "state");
const pidPath = path.join(state, "test-app.pid");
fs.mkdirSync(repo);
fs.mkdirSync(bin);
fs.mkdirSync(state);
fs.mkdirSync(path.join(repo, "node_modules"));
fs.copyFileSync(path.join(root, "ttscf"), path.join(repo, "ttscf"));
fs.copyFileSync(path.join(root, "package.json"), path.join(repo, "package.json"));
fs.writeFileSync(path.join(bin, "make"), "#!/usr/bin/env bash\nexec sleep 60\n", { mode: 0o755 });
fs.writeFileSync(path.join(bin, "curl"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
const env = {
  ...process.env,
  PATH: `${bin}:${process.env.PATH}`,
  TTSCF_STATE_DIR: state,
  WEB_HOST: "test-session.cloudshell.dev",
  TTSCF_WEB_PORT: "9090",
};
const run = (command, overrides = {}) =>
  execFileSync("bash", [path.join(repo, "ttscf"), command], {
    env: { ...env, ...overrides }, encoding: "utf8", timeout: 15000,
  });
try {
  assert.equal(run("url").trim(), "https://9090-test-session.cloudshell.dev");
  assert.equal(run("url", { WEB_HOST: "" }).trim(), "http://localhost:9090");
  const started = run("start");
  assert.match(started, /Open: https:\/\/9090-test-session\.cloudshell\.dev/);
  assert.match(run("status"), /Web: https:\/\/9090-test-session\.cloudshell\.dev/);
  assert.match(run("start"), /already running/);
  assert.match(run("help"), /url\s+Print the web preview URL/);
  console.log("PASS: Cloud Shell URL, local fallback, custom port, start, already-running, and status reporting.");
} finally {
  if (fs.existsSync(pidPath)) {
    const pid = Number(fs.readFileSync(pidPath, "utf8").trim());
    if (Number.isSafeInteger(pid) && pid > 1) {
      try { process.kill(-pid, "SIGTERM"); } catch { /* process already exited */ }
    }
  }
  fs.rmSync(temporary, { recursive: true, force: true });
}

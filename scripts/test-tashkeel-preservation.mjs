import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ttscf-tashkeel-"));
const dataDir = path.join(temporaryRoot, "data");
const statePath = path.join(dataDir, "app-state.json");
const cleanerPath = path.join(temporaryRoot, "textCleaner.mjs");
await fs.mkdir(dataDir, { recursive: true });

try {
  execFileSync("pnpm", [
    "--filter", "@workspace/api-server", "exec", "esbuild",
    path.join(root, "artifacts/api-server/src/lib/textCleaner.ts"),
    "--bundle", "--platform=node", "--format=esm", `--outfile=${cleanerPath}`,
  ], { cwd: root, stdio: "ignore" });
  const { cleanText } = await import(pathToFileURL(cleanerPath).href);
  const markedText = "هَذَا نَصٌّ مُشَكَّلٌ، English text 123";
  const preserved = cleanText(markedText, {
    removeTashkeel: false,
    normalizeArabic: true,
    language: "ar",
  });
  assert.equal(preserved, markedText, "Arabic marks and embedded English should remain unchanged by default");
  const explicitlyRemoved = cleanText(markedText, {
    removeTashkeel: true,
    normalizeArabic: true,
    language: "ar",
  });
  assert.doesNotMatch(explicitlyRemoved, /[\u064B-\u065F\u0670]/, "marks are removed only when explicitly requested");
  assert.match(explicitlyRemoved, /English text 123/);

  const now = new Date().toISOString();
  await fs.writeFile(statePath, JSON.stringify({
    version: 1,
    jobs: [],
    audioFiles: [],
    settings: [{
      id: "default",
      conversionOptions: { language: "ar", removeTashkeel: true },
      geminiLanguage: "ar",
      archiveAccessKey: null,
      archiveSecretKey: null,
      updatedAt: now,
    }],
    activityLogs: [],
    nextActivityLogId: 1,
  }));

  const listener = net.createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  let logs = "";
  const server = spawn(process.execPath, [path.join(root, "artifacts/api-server/dist/index.mjs")], {
    cwd: temporaryRoot,
    env: { ...process.env, APP_STATE_FILE: statePath, PORT: String(port), NODE_ENV: "production" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", chunk => { logs += chunk; });
  server.stderr.on("data", chunk => { logs += chunk; });
  const base = `http://127.0.0.1:${port}/api`;

  try {
    const deadline = Date.now() + 20000;
    let ready = false;
    while (Date.now() < deadline) {
      if (await fetch(`${base}/healthz`).then(response => response.ok, () => false)) {
        ready = true;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(ready, true, `isolated API did not start:\n${logs}`);

    const migratedResponse = await fetch(`${base}/settings`);
    assert.equal(migratedResponse.status, 200);
    const migrated = await migratedResponse.json();
    assert.equal(migrated.conversionOptions.removeTashkeel, false);
    assert.equal(migrated.conversionOptions.tashkeelPreferenceVersion, 1);

    const saved = await fetch(`${base}/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        conversionOptions: {
          language: "ar",
          removeTashkeel: true,
          tashkeelPreferenceVersion: 1,
        },
      }),
    });
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).conversionOptions.removeTashkeel, true);

    const reloaded = await fetch(`${base}/settings`).then(response => response.json());
    assert.equal(reloaded.conversionOptions.removeTashkeel, true, "an explicit opt-in should persist");
    assert.equal(reloaded.conversionOptions.tashkeelPreferenceVersion, 1);
  } finally {
    server.kill("SIGTERM");
    if (server.exitCode === null) await once(server, "exit");
  }

  const form = await fs.readFile(path.join(root, "artifacts/kitabsawt/src/components/CreateJobForm.tsx"), "utf8");
  assert.match(form, /removeTashkeel:\s*false/);
  assert.doesNotMatch(form, /removeTashkeel:\s*options\.language/);
  console.log("PASS: Arabic marks and English survive cleaning, old defaults migrate to preserve marks, and explicit removal remains optional.");
} finally {
  await fs.rm(temporaryRoot, { recursive: true, force: true });
}

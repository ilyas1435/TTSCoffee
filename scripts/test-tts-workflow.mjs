// Run after: pnpm --filter @workspace/api-server run build
// Uses synthetic text and an isolated data directory; it never touches app data.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ttscf-workflow-test-"));
const statePath = path.join(temporaryRoot, "data", "app-state.json");
const jobsStatePath = path.join(temporaryRoot, "boundedWork.mjs");
const titleModulePath = path.join(temporaryRoot, "jobTitle.mjs");
await fs.mkdir(path.dirname(statePath), { recursive: true });

try {
  for (const [source, output] of [
    ["artifacts/api-server/src/lib/boundedWork.ts", jobsStatePath],
    ["artifacts/api-server/src/lib/jobTitle.ts", titleModulePath],
  ]) {
    execFileSync("pnpm", [
      "--filter", "@workspace/api-server", "exec", "esbuild",
      path.join(root, source),
      "--bundle", "--platform=node", "--format=esm", `--outfile=${output}`,
    ], { cwd: root, stdio: "ignore" });
  }

  const titles = await import(pathToFileURL(titleModulePath).href);
  assert.equal(titles.resolveUploadTitle("", "مجلد/البحث_التقني.txt"), "البحث_التقني");
  assert.equal(titles.resolveUploadTitle("", "folder\\book.part.txt"), "book.part");
  assert.equal(titles.resolveUploadTitle(" عنوان مخصص ", "original.txt"), "عنوان مخصص");
  const mojibakeName = Buffer.from("ملف عربي.txt", "utf8").toString("latin1");
  assert.equal(titles.resolveUploadTitle("", mojibakeName), "ملف عربي");
  assert.equal(titles.resolveTextTitle("", "عنوان   من النص يبدأ هنا"), "عنوان من النص يبدأ ه...");
  assert.equal(titles.resolveTextTitle(" عنوان يدوي ", "محتوى"), "عنوان يدوي");
  assert.equal(
    titles.prependTitleToSpeech("محتوى الملف", "البحث التقني", true),
    "البحث التقني. محتوى الملف",
  );
  assert.equal(
    titles.prependTitleToSpeech("البحث التقني\nباقي النص", "البحث التقني", true),
    "البحث التقني\nباقي النص",
  );
  assert.equal(
    titles.prependTitleToSpeech("محتوى الملف", "العنوان؟", true),
    "العنوان؟ محتوى الملف",
  );
  assert.equal(titles.prependTitleToSpeech("محتوى الملف", "عنوان", false), "محتوى الملف");
  assert.equal(titles.prependTitleToSpeech("محتوى الملف", "   ", true), "محتوى الملف");

  const { Semaphore, runBoundedWorkers } = await import(pathToFileURL(jobsStatePath).href);
  const semaphore = new Semaphore(4);
  let active = 0;
  let peak = 0;
  let completed = 0;
  const jobs = await Promise.all(Array.from({ length: 8 }, (_, jobIndex) =>
    runBoundedWorkers(Array.from({ length: 10 }, (_, itemIndex) => `${jobIndex}-${itemIndex}`), 4, async () => {
      assert.equal(await semaphore.acquire(), true);
      active++;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 2));
      completed++;
      active--;
      semaphore.release();
    }),
  ));
  assert.equal(jobs.flat().length, 0);
  assert.equal(completed, 80);
  assert.equal(peak, 4, "concurrent jobs must share one global four-process cap");

  const cancellable = new Semaphore(1);
  assert.equal(await cancellable.acquire(), true);
  const controller = new AbortController();
  const waitingAcquire = cancellable.acquire(controller.signal);
  controller.abort();
  assert.equal(await waitingAcquire, false, "a cancelled job must leave the wait queue immediately");
  cancellable.release();
  assert.equal(await cancellable.acquire(), true, "aborted waiters must not leak permits");
  cancellable.release();

  const state = {
    version: 1,
    jobs: [],
    audioFiles: [],
    settings: [],
    activityLogs: [],
    nextActivityLogId: 1,
  };
  await fs.writeFile(statePath, JSON.stringify(state));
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
  server.stdout.on("data", data => { logs += data; });
  server.stderr.on("data", data => { logs += data; });
  const base = `http://127.0.0.1:${port}/api`;

  try {
    const readyDeadline = Date.now() + 20000;
    let ready = false;
    while (Date.now() < readyDeadline) {
      if (await fetch(`${base}/healthz`).then(response => response.ok, () => false)) {
        ready = true;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(ready, true, `isolated API did not start:\n${logs}`);

    const upload = async (names, title = "") => {
      const form = new FormData();
      form.set("title", title);
      form.set("options", JSON.stringify({ speakTitle: true, language: "ar" }));
      for (const name of names) {
        form.append("files", new Blob(["ok"], { type: "text/plain" }), name);
      }
      const response = await fetch(`${base}/jobs/upload`, { method: "POST", body: form });
      if (response.status !== 201) {
        throw new Error(`Upload returned HTTP ${response.status}: ${await response.text()}`);
      }
      return response.json();
    };

    const unnamed = await upload(["ملف أول.txt", "second.book.txt"]);
    assert.deepEqual(unnamed.jobs.map(job => job.title), ["ملف أول", "second.book"]);
    const custom = await upload(["first.txt", "second.txt"], "عنوان المجموعة");
    assert.deepEqual(custom.jobs.map(job => job.title), ["عنوان المجموعة", "عنوان المجموعة"]);

    const expectedIds = [...unnamed.jobs, ...custom.jobs].map(job => job.id);
    const failedDeadline = Date.now() + 10000;
    while (Date.now() < failedDeadline) {
      const current = JSON.parse(await fs.readFile(statePath, "utf8"));
      if (expectedIds.every(id => current.jobs.find(job => job.id === id)?.status === "failed")) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const finalState = JSON.parse(await fs.readFile(statePath, "utf8"));
    assert.ok(expectedIds.every(id => finalState.jobs.find(job => job.id === id)?.status === "failed"),
      "short synthetic uploads should fail validation before contacting Edge TTS");
  } finally {
    server.kill("SIGTERM");
    if (server.exitCode === null) await once(server, "exit");
  }

  console.log("PASS: title fallback, title speech gating, multi-file titles, bounded global workers, and abort-safe semaphore.");
} finally {
  await fs.rm(temporaryRoot, { recursive: true, force: true });
}

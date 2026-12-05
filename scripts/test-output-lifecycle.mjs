// Run after: pnpm --filter @workspace/api-server run build
// Uses an isolated temporary working directory; never touches the app's data.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ttscf-lifecycle-"));
const uploads = path.join(temporaryRoot, "data/uploads");
const outputs = path.join(temporaryRoot, "data/output");
const statePath = path.join(temporaryRoot, "data/app-state.json");
const fakeBin = path.join(temporaryRoot, "bin");
const ttsLogPath = path.join(temporaryRoot, "tts-calls.jsonl");
await fs.mkdir(uploads, { recursive: true });
await fs.mkdir(outputs, { recursive: true });
await fs.mkdir(fakeBin, { recursive: true });
const fixture = path.join(temporaryRoot, "fixture.mp3");
execFileSync("ffmpeg", [
  "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.3",
  "-c:a", "libmp3lame", fixture,
]);
const fixtureBytes = await fs.readFile(fixture);
const fakePython = path.join(fakeBin, "python3");
const realPython3 = execFileSync("which", ["python3"], { encoding: "utf8" }).trim();
await fs.writeFile(fakePython, `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
if (args[0] !== "-m" || args[1] !== "edge_tts") {
  const result = spawnSync(process.env.TEST_REAL_PYTHON3, args, { stdio: "inherit" });
  process.exit(result.status ?? 2);
}
const text = args[args.indexOf("--text") + 1];
const outputPath = args[args.indexOf("--write-media") + 1];
const prefix = text?.match(/^([ABC]):/)?.[1];
const jobId = path.basename(outputPath).split("_s")[0];
if (!prefix || !jobId || !outputPath) {
  console.error("Missing synthetic chunk metadata");
  process.exit(2);
}
fs.appendFileSync(process.env.TEST_TTS_LOG, JSON.stringify({ jobId, prefix, pid: process.pid }) + "\\n");
fs.copyFileSync(process.env.TEST_TTS_FIXTURE, outputPath);
if (prefix !== "A") {
  const releasePath = path.join(process.env.TEST_TTS_CONTROL, jobId + "_" + prefix + ".release");
  while (!fs.existsSync(releasePath)) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}
`);
await fs.chmod(fakePython, 0o755);
const now = new Date().toISOString();
const state = { version: 1, jobs: [], audioFiles: [], settings: [], activityLogs: [], nextActivityLogId: 1 };

async function seedJob(count, pipelineStage = "cleaning", status = "packaging") {
  const jobId = randomUUID();
  const sourcePath = path.join(uploads, `${jobId}-source.txt`);
  await fs.writeFile(sourcePath, "نص عربي English text");
  await fs.writeFile(path.join(uploads, `${jobId}_chunk.mp3`), fixtureBytes);
  await fs.writeFile(path.join(uploads, `${jobId}_chunk.mp3.done`), "ok");
  await fs.writeFile(path.join(uploads, `${jobId}_list.txt`), "temporary list");
  const ids = [];
  for (let index = 0; index < count; index++) {
    const id = randomUUID();
    const filePath = path.join(outputs, `${id}.mp3`);
    await fs.writeFile(filePath, fixtureBytes);
    state.audioFiles.push({
      id, jobId, filePath, name: `part${index}.mp3`, size: fixtureBytes.length,
      type: "mp3", createdAt: now, archiveStatus: "idle",
    });
    ids.push(id);
  }
  state.jobs.push({
    id: jobId, title: `Test ${count} outputs`, options: {}, status, pipelineStage,
    outputFileIds: ids, progress: 99, createdAt: now, updatedAt: now,
    sourceType: "upload", sourceFilePath: sourcePath, sourceFileName: "input.txt",
    sourceText: "نص عربي English text", sourceUrl: null, resumeOffset: 0,
    totalPages: count, processedPages: count,
  });
  return jobId;
}

async function seedInterruptedChunkJob() {
  const jobId = randomUUID();
  const chunkPath = path.join(uploads, `${jobId}_s0_c0.mp3`);
  await fs.writeFile(chunkPath, fixtureBytes);
  await fs.writeFile(`${chunkPath}.done`, "ok");
  state.jobs.push({
    id: jobId,
    title: "Checkpoint recovery",
    options: {
      voice: "ar-SA-HamedNeural", language: "ar", speedRate: 1, pitch: "+0Hz",
      bitrate: "24k", channels: "mono", encodingMode: "abr", sampleRate: 22050,
      removeTashkeel: false, speakTitle: false,
    },
    status: "converting",
    pipelineStage: "converting",
    outputFileIds: [],
    progress: 55,
    createdAt: now,
    updatedAt: now,
    sourceType: "text",
    sourceFilePath: null,
    sourceFileName: null,
    sourceText: "اختبار استئناف English",
    sourceUrl: null,
    resumeOffset: 0,
    totalPages: 1,
    processedPages: 0,
  });
  return jobId;
}

const singleId = await seedJob(1);
const multipleId = await seedJob(2, "zipping");
const checkpointId = await seedInterruptedChunkJob();
const cancelId = await seedJob(1, "converting", "failed");
const deleteId = await seedJob(1, "converting", "failed");
await fs.writeFile(statePath, JSON.stringify(state));
const listener = net.createServer();
listener.listen(0, "127.0.0.1");
await once(listener, "listening");
const port = listener.address().port;
await new Promise(resolve => listener.close(resolve));
let logs = "";
const controlPath = path.join(temporaryRoot, "control");
await fs.mkdir(controlPath, { recursive: true });
const serverEnv = {
  ...process.env,
  APP_STATE_FILE: statePath,
  PORT: String(port),
  NODE_ENV: "production",
  PATH: `${fakeBin}:${process.env.PATH}`,
  TEST_TTS_LOG: ttsLogPath,
  TEST_TTS_FIXTURE: fixture,
  TEST_TTS_CONTROL: controlPath,
  TEST_REAL_PYTHON3: realPython3,
};
function startServer() {
  const child = spawn(process.execPath, [path.join(root, "artifacts/api-server/dist/index.mjs")], {
    cwd: temporaryRoot,
    env: serverEnv,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  child.stdout.on("data", bytes => { logs += bytes; });
  child.stderr.on("data", bytes => { logs += bytes; });
  return child;
}
async function stopServer(child, signal) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(-child.pid, signal); } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
  let timeout;
  try {
    await Promise.race([
      once(child, "exit"),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Isolated server did not stop")), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}
let server = startServer();
const base = `http://127.0.0.1:${port}/api`;
const readState = async () => JSON.parse(await fs.readFile(statePath, "utf8"));
const exists = async filePath => fs.stat(filePath).then(() => true, () => false);
const readTtsCalls = async () => {
  try {
    return (await fs.readFile(ttsLogPath, "utf8"))
      .trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
};
const countCalls = async (jobId, prefix) => (await readTtsCalls())
  .filter(call => call.jobId === jobId && call.prefix === prefix).length;
const hasAllChunkCalls = async jobId =>
  (await Promise.all(["A", "B", "C"].map(prefix => countCalls(jobId, prefix))))
    .every(count => count === 1);
const syntheticText = ["A", "B", "C"].map(prefix =>
  `${prefix}: ${"alpha ".repeat(340).trim()}.`,
).join("\n");
const syntheticOptions = {
  voice: "ar-SA-HamedNeural", language: "en", speedRate: 1, pitch: "+0Hz",
  bitrate: "24k", channels: "mono", encodingMode: "abr", sampleRate: 22050,
  removeTashkeel: false, normalizeArabic: false, speakTitle: false, chunkMaxChars: 2200,
};

async function createSyntheticJob(title) {
  const response = await fetch(`${base}/jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title, text: syntheticText, options: syntheticOptions }),
  });
  if (response.status !== 201) {
    throw new Error(`Could not create ${title}: HTTP ${response.status} ${await response.text()}`);
  }
  return (await response.json()).id;
}

async function waitFor(check) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for isolated test server.\n${logs}`);
}

async function assertClean(jobId, expectedOutputs) {
  const current = await readState();
  const job = current.jobs.find(item => item.id === jobId);
  if (job) {
    assert.equal(job.sourceText, null);
    assert.equal(job.sourceFilePath, null);
  }
  assert.equal(await exists(path.join(uploads, `${jobId}-source.txt`)), false);
  assert.deepEqual((await fs.readdir(uploads)).filter(name => name.startsWith(`${jobId}_`)), []);
  assert.equal(current.audioFiles.filter(file => file.jobId === jobId).length, expectedOutputs);
}

try {
  await waitFor(() => fetch(`${base}/healthz`).then(response => response.ok, () => false));
  await waitFor(async () => {
    const current = await readState();
    return [singleId, multipleId, checkpointId]
      .every(id => current.jobs.find(job => job.id === id)?.status === "done");
  });
  const finished = await readState();
  const single = finished.audioFiles.find(file => file.jobId === singleId);
  const multiple = finished.audioFiles.find(file => file.jobId === multipleId);
  const checkpoint = finished.audioFiles.find(file => file.jobId === checkpointId);
  assert.equal(single.type, "mp3");
  assert.equal(multiple.type, "zip");
  assert.equal(checkpoint.type, "mp3");
  execFileSync("python3", ["-c",
    "import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); assert len(z.namelist())==2 and z.testzip() is None",
    multiple.filePath,
  ]);
  await assertClean(singleId, 1);
  await assertClean(multipleId, 1);
  await assertClean(checkpointId, 1);
  assert.equal((await fetch(`${base}/files/zip`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids: [single.id], name: "unnecessary" }),
  })).status, 409);

  // Run startup recovery after killing the isolated server and active TTS
  // children. Chunk A must remain checkpointed; B and C are interrupted.
  const recoveryId = await createSyntheticJob("Crash recovery test");
  await waitFor(async () =>
    await hasAllChunkCalls(recoveryId) &&
    await exists(path.join(uploads, `${recoveryId}_s0_c0.mp3.done`)),
  );
  const recoveryCheckpoint = path.join(uploads, `${recoveryId}_s0_c0.mp3`);
  assert.equal(await exists(recoveryCheckpoint), true, "completed first chunk must be saved before shutdown");
  assert.equal(await exists(path.join(uploads, `${recoveryId}_s1_c0.mp3.partial.mp3`)), true);
  await stopServer(server, "SIGKILL");
  assert.equal(await exists(recoveryCheckpoint), true, "completed chunk must survive server shutdown");
  assert.equal(await exists(path.join(uploads, `${recoveryId}_s1_c0.mp3.partial.mp3`)), true,
    "interrupted TTS call should leave a partial file for resume cleanup");

  server = startServer();
  await waitFor(() => fetch(`${base}/healthz`).then(response => response.ok, () => false));
  await waitFor(async () => (await countCalls(recoveryId, "B")) === 2 &&
    (await countCalls(recoveryId, "C")) === 2);
  assert.equal(await countCalls(recoveryId, "A"), 1, "recovery must not convert the completed chunk again");
  await Promise.all(["B", "C"].map(prefix =>
    fs.writeFile(path.join(controlPath, `${recoveryId}_${prefix}.release`), "continue"),
  ));
  await waitFor(async () => (await readState()).jobs.find(job => job.id === recoveryId)?.status === "done");
  const recoveredState = await readState();
  const recoveredOutput = recoveredState.audioFiles.find(file => file.jobId === recoveryId);
  assert.ok(recoveredOutput, "recovery should register its final MP3");
  assert.equal(recoveredOutput.type, "mp3");
  assert.ok((await fs.stat(recoveredOutput.filePath)).size > 0);
  execFileSync("ffprobe", [
    "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", recoveredOutput.filePath,
  ]);
  await assertClean(recoveryId, 1);

  // Cancel a second active synthetic job and verify in-flight files are removed.
  const activeCancelId = await createSyntheticJob("Active cancellation test");
  await waitFor(() => hasAllChunkCalls(activeCancelId));
  const activeCancelResponse = await fetch(`${base}/jobs/${activeCancelId}/cancel`, { method: "POST" });
  assert.equal(activeCancelResponse.status, 200);
  assert.equal((await activeCancelResponse.json()).status, "cancelled");
  await assertClean(activeCancelId, 0);

  assert.equal((await fetch(`${base}/jobs/${cancelId}/cancel`, { method: "POST" })).status, 200);
  await assertClean(cancelId, 0);
  assert.equal((await fetch(`${base}/jobs/${deleteId}`, { method: "DELETE" })).status, 204);
  await assertClean(deleteId, 0);
  assert.equal((await fetch(`${base}/files/${single.id}`, { method: "DELETE" })).status, 204);
  assert.equal(await exists(single.filePath), false);
  assert.equal((await fetch(`${base}/files/${multiple.id}`, { method: "DELETE" })).status, 204);
  assert.equal((await fetch(`${base}/files/${checkpoint.id}`, { method: "DELETE" })).status, 204);
  assert.equal((await fetch(`${base}/files/${recoveredOutput.id}`, { method: "DELETE" })).status, 204);
  assert.deepEqual(await fs.readdir(outputs), []);
  assert.deepEqual(await fs.readdir(uploads), []);
  console.log("PASS: killed and restarted the isolated TTS server, reused completed chunks, validated the recovered MP3, and verified success/cancellation cleanup.");
} finally {
  await stopServer(server, "SIGTERM");
  await fs.rm(temporaryRoot, { recursive: true, force: true });
}

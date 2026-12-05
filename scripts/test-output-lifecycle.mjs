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
await fs.mkdir(uploads, { recursive: true });
await fs.mkdir(outputs, { recursive: true });
const fixture = path.join(temporaryRoot, "fixture.mp3");
execFileSync("ffmpeg", [
  "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.3",
  "-c:a", "libmp3lame", fixture,
]);
const fixtureBytes = await fs.readFile(fixture);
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
const server = spawn(process.execPath, [path.join(root, "artifacts/api-server/dist/index.mjs")], {
  cwd: temporaryRoot,
  env: { ...process.env, APP_STATE_FILE: statePath, PORT: String(port), NODE_ENV: "production" },
  stdio: ["ignore", "pipe", "pipe"],
});
server.stdout.on("data", bytes => { logs += bytes; });
server.stderr.on("data", bytes => { logs += bytes; });
const base = `http://127.0.0.1:${port}/api`;
const readState = async () => JSON.parse(await fs.readFile(statePath, "utf8"));
const exists = async filePath => fs.stat(filePath).then(() => true, () => false);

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
  assert.equal((await fetch(`${base}/jobs/${cancelId}/cancel`, { method: "POST" })).status, 200);
  await assertClean(cancelId, 0);
  assert.equal((await fetch(`${base}/jobs/${deleteId}`, { method: "DELETE" })).status, 204);
  await assertClean(deleteId, 0);
  assert.equal((await fetch(`${base}/files/${single.id}`, { method: "DELETE" })).status, 204);
  assert.equal(await exists(single.filePath), false);
  assert.equal((await fetch(`${base}/files/${multiple.id}`, { method: "DELETE" })).status, 204);
  assert.equal((await fetch(`${base}/files/${checkpoint.id}`, { method: "DELETE" })).status, 204);
  assert.deepEqual(await fs.readdir(outputs), []);
  assert.deepEqual(await fs.readdir(uploads), []);
  console.log("PASS: recovered an interrupted TTS chunk, resumed MP3 and ZIP packaging, and verified cancellation/deletion cleanup.");
} finally {
  server.kill("SIGTERM");
  if (server.exitCode === null) await once(server, "exit");
  await fs.rm(temporaryRoot, { recursive: true, force: true });
}

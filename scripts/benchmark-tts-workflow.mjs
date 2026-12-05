// Run after: pnpm --filter @workspace/api-server run build
// Sends only synthetic text to Edge TTS and deletes all temporary outputs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ttscf-tts-benchmark-"));
const statePath = path.join(temporaryRoot, "data", "app-state.json");
await fs.mkdir(path.dirname(statePath), { recursive: true });
await fs.writeFile(statePath, JSON.stringify({
  version: 1, jobs: [], audioFiles: [], settings: [], activityLogs: [], nextActivityLogId: 1,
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
server.stdout.on("data", data => { logs += data; });
server.stderr.on("data", data => { logs += data; });
const base = `http://127.0.0.1:${port}/api`;

function syntheticText(size) {
  const sample = "هذا نص اصطناعي لقياس سرعة تحويل العربية دون استخدام محتوى المستخدم. ";
  return sample.repeat(Math.ceil(size / sample.length)).slice(0, size);
}

async function readState() {
  return JSON.parse(await fs.readFile(statePath, "utf8"));
}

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

  const samples = [
    { name: "small", chars: 120 },
    { name: "medium", chars: 1500 },
    { name: "large", chars: 3500 },
  ];
  const jobs = [];
  for (const sample of samples) {
    const startedAt = Date.now();
    const response = await fetch(`${base}/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: `Synthetic benchmark ${sample.name}`,
        text: syntheticText(sample.chars),
        options: {
          voice: "ar-SA-HamedNeural",
          language: "ar",
          speedRate: 1,
          pitch: "+0Hz",
          bitrate: "24k",
          channels: "mono",
          encodingMode: "abr",
          sampleRate: 22050,
          removeTashkeel: false,
          normalizeArabic: true,
          speakTitle: false,
        },
      }),
    });
    if (response.status !== 201) {
      throw new Error(`Job creation returned HTTP ${response.status}: ${await response.text()}`);
    }
    jobs.push({ ...sample, id: (await response.json()).id, startedAt });
  }

  const deadline = Date.now() + 240000;
  let finalState;
  const completionTimes = new Map();
  while (Date.now() < deadline) {
    finalState = await readState();
    for (const sample of jobs) {
      const job = finalState.jobs.find(item => item.id === sample.id);
      if (job && ["done", "failed"].includes(job.status) && !completionTimes.has(sample.id)) {
        completionTimes.set(sample.id, Date.now());
      }
    }
    if (jobs.every(sample => ["done", "failed"].includes(finalState.jobs.find(job => job.id === sample.id)?.status))) break;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  finalState = await readState();
  const jobResults = jobs.map(sample => {
    const job = finalState.jobs.find(item => item.id === sample.id);
    return {
      size: sample.name,
      chars: sample.chars,
      status: job?.status ?? "missing",
      totalSeconds: Math.round(((completionTimes.get(sample.id) ?? Date.now()) - sample.startedAt) / 1000),
    };
  });
  const parsedLogs = logs.split(/\r?\n/).flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  const metrics = parsedLogs.filter(row =>
    row.msg === "TTS stage completed" || row.msg === "Job pipeline stage completed",
  ).map(({ jobId, stage, inputChars, totalSubChunks, attempts, retries, durationMs, concurrencyLimit }) => ({
    jobId, stage, inputChars, totalSubChunks, attempts, retries, durationMs, concurrencyLimit,
  }));
  console.log(JSON.stringify({ jobs: jobResults, metrics }, null, 2));
  assert.ok(jobResults.every(job => job.status === "done"), "all synthetic benchmark jobs should complete");
} finally {
  server.kill("SIGTERM");
  if (server.exitCode === null) await once(server, "exit");
  await fs.rm(temporaryRoot, { recursive: true, force: true });
}

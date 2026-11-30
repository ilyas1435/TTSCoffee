import { db, jobsTable, audioFilesTable } from "@workspace/db";
import { eq, inArray } from "drizzle-orm";
import { logActivity } from "./activityLog";
import { v4 as uuidv4, v5 as uuidv5 } from "uuid";
import * as fs from "fs";
import * as path from "path";
import { execFile, spawn } from "child_process";
import { promisify } from "util";
import { logger } from "./logger";
import { cleanText } from "./textCleaner";

const execFileAsync = promisify(execFile);

export const UPLOADS_DIR = path.join(process.cwd(), "data", "uploads");
export const OUTPUT_DIR = path.join(process.cwd(), "data", "output");

fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(OUTPUT_DIR, { recursive: true });

/** Maximum concurrent edge_tts processes */
const TTS_CONCURRENCY = 12;
/** Maximum chars per individual edge_tts call (internal limit) */
const TTS_MAX_CHARS = 4000;
/** Maximum audio duration per output MP3 (3 hours) */
const MAX_PART_SECONDS = 3 * 3600;

type PipelineStage =
  | "extracting"
  | "formatting"
  | "converting"
  | "merging_segments"
  | "encoding_parts"
  | "zipping"
  | "cleaning"
  | "done";

const PIPELINE_STAGE_ORDER: PipelineStage[] = [
  "extracting",
  "formatting",
  "converting",
  "merging_segments",
  "encoding_parts",
  "zipping",
  "cleaning",
  "done",
];

function normalizePipelineStage(value: string | null | undefined): PipelineStage {
  return PIPELINE_STAGE_ORDER.includes(value as PipelineStage)
    ? value as PipelineStage
    : "extracting";
}

function statusForPipelineStage(stage: PipelineStage): string {
  if (stage === "extracting" || stage === "formatting" || stage === "converting") return stage;
  return stage === "done" ? "done" : "packaging";
}

function labelForPipelineStage(stage: PipelineStage): string {
  switch (stage) {
    case "extracting": return "Reading text...";
    case "formatting": return "Cleaning text...";
    case "converting": return "Converting text to speech...";
    case "merging_segments": return "Merging completed segments...";
    case "encoding_parts": return "Encoding final audio parts...";
    case "zipping": return "Creating ZIP archive...";
    case "cleaning": return "Removing separate audio files...";
    case "done": return "Done";
  }
}

// ── Simple semaphore for bounded parallelism ─────────────────────────────────────────────────────────────
class Semaphore {
  private permits: number;
  private waiters: Array<() => void> = [];
  constructor(n: number) { this.permits = n; }
  acquire(): Promise<void> {
    return new Promise(res => {
      if (this.permits > 0) { this.permits--; res(); }
      else this.waiters.push(res);
    });
  }
  release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.permits++;
  }
}

const activeJobs = new Map<string, AbortController>();
const scheduledJobs = new Set<string>();

// ── Global job queue: max 10 concurrent jobs, rest wait ──────────────────────────────────────
const MAX_CONCURRENT_JOBS = 10;
const jobQueue: string[] = [];
let runningJobs = 0;

async function dequeueNext() {
  if (runningJobs >= MAX_CONCURRENT_JOBS) return;
  const nextId = jobQueue.shift();
  if (!nextId) return;
  runningJobs++;
  try {
    await updateJob(nextId, { status: "queued" });
    await runJob(nextId);
  } finally {
    scheduledJobs.delete(nextId);
    runningJobs--;
    setImmediate(dequeueNext);
  }
}

async function updateJob(id: string, fields: Partial<typeof jobsTable.$inferSelect>) {
  await db.update(jobsTable).set({ ...fields, updatedAt: new Date() }).where(eq(jobsTable.id, id));
}

export async function startJob(jobId: string) {
  if (scheduledJobs.has(jobId) || activeJobs.has(jobId)) return;
  const [job] = await db.select().from(jobsTable).where(eq(jobsTable.id, jobId));
  if (!job) return;

  scheduledJobs.add(jobId);
  // If we have capacity, run immediately; otherwise queue it
  if (runningJobs < MAX_CONCURRENT_JOBS) {
    runningJobs++;
    try {
      await runJob(jobId);
    } finally {
      scheduledJobs.delete(jobId);
      runningJobs--;
      setImmediate(dequeueNext);
    }
  } else {
    jobQueue.push(jobId);
    try {
      await updateJob(jobId, {
        status: "queued",
        currentOperation: `Waiting in queue (position ${jobQueue.length})`,
      });
    } catch (err) {
      jobQueue.splice(jobQueue.lastIndexOf(jobId), 1);
      scheduledJobs.delete(jobId);
      throw err;
    }
    await logActivity("info", "job", "Queued", `title=${job.title}`, jobId);
  }
}

async function runJob(jobId: string) {
  const [job] = await db.select().from(jobsTable).where(eq(jobsTable.id, jobId));
  if (!job) return;
  const controller = new AbortController();
  activeJobs.set(jobId, controller);
  try {
    await logActivity("info", "job", "Pipeline started", `title=${job.title} type=${job.sourceType}`, jobId);
    await runJobPipeline(job, controller.signal);
    await logActivity("info", "job", "Pipeline complete", `title=${job.title}`, jobId);
  } catch (err: unknown) {
    if (controller.signal.aborted) {
      await updateJob(jobId, { status: "cancelled" });
      await logActivity("warn", "job", "Pipeline cancelled", `title=${job.title}`, jobId);
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error({ jobId, err }, "Job failed");
      await logActivity("error", "job", "Pipeline failed", msg, jobId);
      await updateJob(jobId, { status: "failed", errorMessage: msg });
    }
  } finally {
    activeJobs.delete(jobId);
  }
}

export function cancelJob(jobId: string) {
  const controller = activeJobs.get(jobId);
  if (controller) controller.abort();
  const queuedIndex = jobQueue.indexOf(jobId);
  if (queuedIndex >= 0) {
    jobQueue.splice(queuedIndex, 1);
    scheduledJobs.delete(jobId);
  }
}

export function getQueueStatus() {
  return {
    running: runningJobs,
    queued: jobQueue.length,
    maxConcurrent: MAX_CONCURRENT_JOBS,
  };
}

/**
 * Called once on server startup. Re-queues unfinished and waiting jobs while
 * preserving each job's durable pipeline stage and completed audio checkpoints.
 */
export async function resumeJobsOnStartup(): Promise<void> {
  try {
    const resumable = await db.select().from(jobsTable)
      .where(inArray(jobsTable.status, ["queued", "extracting", "formatting", "converting", "packaging"]));

    if (resumable.length === 0) return;
    logger.info({ count: resumable.length }, "Resuming stuck jobs from previous session");

    for (const job of resumable) {
      await db.update(jobsTable)
        .set({ status: "queued", currentOperation: "Resuming after server restart...", updatedAt: new Date() })
        .where(eq(jobsTable.id, job.id));
      setImmediate(() => startJob(job.id));
    }
  } catch (err) {
    logger.error({ err }, "Error resuming jobs on startup");
  }
}

async function runJobPipeline(job: typeof jobsTable.$inferSelect, signal: AbortSignal) {
  const options = job.options as Record<string, unknown>;
  const jobId = job.id;
  let pipelineStage = normalizePipelineStage(job.pipelineStage);

  if (pipelineStage === "done") {
    await updateJob(jobId, { status: "done", progress: 100, currentOperation: "Done" });
    return;
  }

  if (pipelineStage === "zipping") {
    await updateJob(jobId, {
      status: "packaging",
      currentOperation: "Resuming ZIP creation...",
      pipelineStage,
    });
    await createJobZipAndCleanup(jobId, job.title, signal);
    return;
  }

  if (pipelineStage === "cleaning") {
    await updateJob(jobId, {
      status: "packaging",
      currentOperation: "Resuming file cleanup...",
      pipelineStage,
    });
    await cleanupJobOutputs(jobId, job.title, signal);
    return;
  }

  await updateJob(jobId, {
    status: statusForPipelineStage(pipelineStage),
    currentOperation: pipelineStage === "extracting"
      ? labelForPipelineStage(pipelineStage)
      : `Resuming: ${labelForPipelineStage(pipelineStage)}`,
    pipelineStage,
    ...(pipelineStage === "extracting" ? { progress: 0 } : {}),
  });

  const advanceToStage = async (
    nextStage: PipelineStage,
    status: string,
    currentOperation: string,
    progress?: number,
  ) => {
    if (PIPELINE_STAGE_ORDER.indexOf(nextStage) < PIPELINE_STAGE_ORDER.indexOf(pipelineStage)) return;
    pipelineStage = nextStage;
    await updateJob(jobId, {
      status,
      currentOperation,
      pipelineStage,
      ...(progress === undefined ? {} : { progress }),
    });
  };

  // ── 1. EXTRACT ─────────────────────────────────────────────────────────────────────
  await advanceToStage("extracting", "extracting", "Reading text...", 0);

  let rawText = "";
  if (job.sourceType === "text" && job.sourceText) {
    rawText = job.sourceText;
  } else if (job.sourceType === "upload" && job.sourceFilePath) {
    await updateJob(jobId, { currentOperation: "Reading file..." });
    rawText = await readTxtFile(job.sourceFilePath, job.sourceFileName ?? "");
  }

  if (signal.aborted) return;

  if (!rawText || rawText.trim().length < 3) {
    await logActivity("error", "job", "No text found", `source=${job.sourceType}`, jobId);
    await updateJob(jobId, {
      status: "failed",
      errorMessage: "No text content found. Please provide text or a valid .txt file.",
    });
    return;
  }

  if (options.speakTitle === true && job.title.trim()) {
    const spokenTitle = job.title.trim();
    const punctuation = /[.!?؟…]$/.test(spokenTitle) ? "" : ".";
    rawText = `${spokenTitle}${punctuation} ${rawText}`;
  }

  // ── 2. CLEAN TEXT ─────────────────────────────────────────────────────────────────────
  await advanceToStage("formatting", "formatting", "Cleaning text...", 5);

  const language = String(options.language ?? "ar");
  const cleanedText = cleanText(rawText, {
    removeTashkeel: Boolean(options.removeTashkeel !== false),
    normalizeArabic: Boolean(options.normalizeArabic !== false),
    language,
  });

  if (signal.aborted) return;

  // ── 3. SEGMENT TEXT ─────────────────────────────────────────────────────────────────────
  const segmentMaxChars = Number(options.chunkMaxChars ?? 50000);
  const sampleOnly = Boolean(options.sampleOnly);
  const sourceText = sampleOnly ? cleanedText.substring(0, 300) : cleanedText;

  const segments = splitTextIntoChunks(sourceText, segmentMaxChars);
  if (segments.length === 0) {
    await logActivity("error", "job", "No segments after splitting", `chars=${sourceText.length}`, jobId);
    await updateJob(jobId, { status: "failed", errorMessage: "No text content found to convert." });
    return;
  }

  // Split each segment into TTS sub-chunks (internal, bounded by TTS engine limit)
  type SubChunk = { segIdx: number; subIdx: number; text: string; tmpFile: string };
  const allSubChunks: SubChunk[] = [];
  for (let s = 0; s < segments.length; s++) {
    const subs = splitTextIntoChunks(segments[s], TTS_MAX_CHARS);
    for (let sc = 0; sc < subs.length; sc++) {
      allSubChunks.push({
        segIdx: s, subIdx: sc, text: subs[sc],
        tmpFile: path.join(UPLOADS_DIR, `${jobId}_s${s}_c${sc}.mp3`),
      });
    }
  }

  const completedSegments = new Set<number>();
  for (let s = 0; s < segments.length; s++) {
    const segPath = path.join(UPLOADS_DIR, `${jobId}_seg${s}.mp3`);
    if (await isUsableMp3(segPath)) completedSegments.add(s);
  }

  const totalSubChunks = allSubChunks.length;
  await advanceToStage(
    "converting",
    "converting",
    `${segments.length} segment(s) · ${totalSubChunks} TTS tasks`,
    10,
  );
  await updateJob(jobId, { totalPages: totalSubChunks });

  // ── 4. TTS — FULLY PARALLEL (bounded semaphore) ─────────────────────────────────
  const sem = new Semaphore(TTS_CONCURRENCY);
  const voice = String(options.voice ?? "ar-SA-HamedNeural");
  const speedRate = Number(options.speedRate ?? 1.0);
  const rawPitch = String(options.pitch ?? "+0Hz");
  const pitch = /^[+-]\d+Hz$/.test(rawPitch) ? rawPitch : "+0Hz";

  const jobStartTime = Date.now();
  let completedCount = 0;

  const failedChunks: SubChunk[] = [];

  await Promise.allSettled(
    allSubChunks.map(async (sc) => {
      await sem.acquire();
      try {
        if (signal.aborted) return;

        const doneMarker = `${sc.tmpFile}.done`;
        let alreadyDone = completedSegments.has(sc.segIdx) ||
          (fs.existsSync(doneMarker) && fs.existsSync(sc.tmpFile) && fs.statSync(sc.tmpFile).size > 0);

        if (!alreadyDone && fs.existsSync(sc.tmpFile)) {
          alreadyDone = await isUsableMp3(sc.tmpFile);
          if (alreadyDone) fs.writeFileSync(doneMarker, "ok");
          else fs.unlinkSync(sc.tmpFile);
        }

        if (!alreadyDone) {
        let attempts = 0;
        const maxAttempts = 3;
        while (attempts < maxAttempts) {
          try {
            const written = await writeTTSChunk(sc, voice, speedRate, pitch, signal);
            if (signal.aborted) return;
            if (!written) throw new Error("TTS returned an empty audio chunk");
            break; // success
          } catch (e) {
            attempts++;
            const msg = e instanceof Error ? e.message : String(e);
            if (attempts >= maxAttempts) {
              failedChunks.push(sc);
              logger.warn({ jobId, segIdx: sc.segIdx, subIdx: sc.subIdx, err: e }, "TTS sub-chunk failed permanently");
              await logActivity("warn", "tts", `TTS chunk ${sc.segIdx}-${sc.subIdx} failed after ${maxAttempts} retries`, msg.substring(0, 200), jobId);
            } else {
              // Exponential backoff: 1s, 2s
              await new Promise(r => setTimeout(r, attempts * 1000));
            }
          }
        }
        }
      } finally {
        sem.release();
      }
      if (signal.aborted) return;
      completedCount++;
      if (completedCount % 4 === 0 || completedCount === totalSubChunks) {
        const elapsed = Math.max(0.1, (Date.now() - jobStartTime) / 1000);
        const rate = completedCount / elapsed;
        const remaining = totalSubChunks - completedCount;
        const eta = rate > 0 && remaining > 0 ? Math.round(remaining / rate) : 0;
        const pct = 10 + Math.round((completedCount / totalSubChunks) * 80);
        updateJob(jobId, {
          processedPages: completedCount,
          progress: pct,
          resumeOffset: completedCount,
          estimatedSecondsLeft: eta,
          currentOperation: `Converting ${completedCount} / ${totalSubChunks}...`,
        }).catch(() => {});
      }
    })
  );

  if (signal.aborted) return;

  // ── Retry failed chunks one more time sequentially (gentler on the service) ──
  if (failedChunks.length > 0) {
    await updateJob(jobId, {
      currentOperation: `Retrying ${failedChunks.length} failed chunk(s)...`,
      progress: 90,
    });
    const rescued: SubChunk[] = [];
    for (const sc of failedChunks) {
      if (signal.aborted) break;
      try {
        if (await writeTTSChunk(sc, voice, speedRate, pitch, signal)) rescued.push(sc);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        logger.warn({ jobId, segIdx: sc.segIdx, subIdx: sc.subIdx }, "Rescue retry failed");
        await logActivity("warn", "tts", `Chunk ${sc.segIdx}-${sc.subIdx} permanently lost`, msg.substring(0, 200), jobId);
      }
      // Small delay between rescue attempts
      await new Promise(r => setTimeout(r, 500));
    }
    if (rescued.length > 0) {
      await logActivity("info", "tts", `Rescued ${rescued.length} / ${failedChunks.length} chunks`, "Sequential retry succeeded", jobId);
    }
  }

  // ── 5. MERGE SUB-CHUNKS PER SEGMENT ───────────────────────────────────────────────
  await advanceToStage("merging_segments", "packaging", "Merging completed segments...", 93);

  const bitrate = String(options.bitrate ?? "24k");
  const channels = String(options.channels ?? "mono");
  const encodingMode = String(options.encodingMode ?? "abr");
  const sampleRate = Number(options.sampleRate ?? 22050);

  let missingChunks = 0;
  const segmentMp3s: string[] = [];
  for (let s = 0; s < segments.length; s++) {
    const segFile = path.join(UPLOADS_DIR, `${jobId}_seg${s}.mp3`);
    if (await isUsableMp3(segFile)) {
      segmentMp3s.push(segFile);
      continue;
    }

    const segChunks = allSubChunks.filter(sc => sc.segIdx === s).sort((a, b) => a.subIdx - b.subIdx);
    const subFiles: string[] = [];
    for (const sc of segChunks) {
      if (fs.existsSync(sc.tmpFile)) {
        subFiles.push(sc.tmpFile);
      } else {
        missingChunks++;
      }
    }

    if (subFiles.length === 0) continue;
    try { fs.unlinkSync(segFile); } catch { /* does not exist */ }
    await mergeMp3s(subFiles, segFile, { fastCopy: true, bitrate, channels, encodingMode, sampleRate });

    segmentMp3s.push(segFile);

    if (!(await isUsableMp3(segFile))) {
      throw new Error(`Segment merge ${s + 1} did not produce valid audio`);
    }

    // A verified atomic segment is the checkpoint; its TTS chunks can now be removed.
    for (const f of subFiles) {
      try { fs.unlinkSync(f); } catch { /* ignore */ }
      try { fs.unlinkSync(`${f}.done`); } catch { /* ignore */ }
    }
  }

  if (segmentMp3s.length === 0) {
    await updateJob(jobId, { status: "failed", errorMessage: "TTS produced no audio. Check voice and text settings." });
    return;
  }

  if (missingChunks > 0) {
    await logActivity("warn", "job", `${missingChunks} TTS chunk(s) missing from final audio`, "Some text may be skipped", jobId);
  }

  // ── 6. GROUP INTO 3-HOUR OUTPUT PARTS ──────────────────────────────────────────────
  const durations = await Promise.all(segmentMp3s.map(getMp3DurationSeconds));

  const parts: string[][] = [];
  let currentPart: string[] = [];
  let currentDuration = 0;
  for (let i = 0; i < segmentMp3s.length; i++) {
    const dur = durations[i];
    if (currentPart.length > 0 && currentDuration + dur > MAX_PART_SECONDS) {
      parts.push(currentPart);
      currentPart = [segmentMp3s[i]];
      currentDuration = dur;
    } else {
      currentPart.push(segmentMp3s[i]);
      currentDuration += dur;
    }
  }
  if (currentPart.length > 0) parts.push(currentPart);

  await advanceToStage("encoding_parts", "packaging", "Encoding final audio parts...", 94);
  const safeTitle = makeSafeTitle(job.title);
  const outputFileIds: string[] = [];
  const previousOutputs = await db.select().from(audioFilesTable).where(eq(audioFilesTable.jobId, jobId));
  const previousMp3s = previousOutputs.filter(file => file.type === "mp3");

  for (let pi = 0; pi < parts.length; pi++) {
    if (signal.aborted) return;
    const partLabel = parts.length === 1 ? "" : `_part${String(pi + 1).padStart(3, "0")}`;
    const outName = `${safeTitle}${partLabel}.mp3`;
    let existingOutput: typeof audioFilesTable.$inferSelect | undefined;
    for (const candidate of previousMp3s) {
      if (candidate.name === outName && fs.existsSync(candidate.filePath) && await isUsableMp3(candidate.filePath)) {
        existingOutput = candidate;
        break;
      }
    }

    const fileId = existingOutput?.id ?? uuidv5(`output-part-${pi}`, jobId);
    const outPath = existingOutput?.filePath ?? path.join(OUTPUT_DIR, `${fileId}.mp3`);
    if (!existingOutput || !(await isUsableMp3(outPath))) {
      await updateJob(jobId, {
        pipelineStage: "encoding_parts",
        currentOperation: parts.length === 1
          ? "Encoding final audio..."
          : `Encoding part ${pi + 1} / ${parts.length}...`,
        progress: 94 + Math.round(((pi + 1) / parts.length) * 4),
      });
      try { fs.unlinkSync(outPath); } catch { /* no previous output */ }
      await mergeMp3s(parts[pi], outPath, { bitrate, channels, encodingMode, sampleRate });
    }

    if (!(await isUsableMp3(outPath))) {
      throw new Error(`Final audio part ${pi + 1} is missing or invalid`);
    }
    const stats = fs.statSync(outPath);
    const [registeredOutput] = await db.select().from(audioFilesTable).where(eq(audioFilesTable.id, fileId));
    if (registeredOutput) {
      await db.update(audioFilesTable).set({
        name: outName,
        size: stats.size,
        type: "mp3",
        jobId,
        filePath: outPath,
      }).where(eq(audioFilesTable.id, fileId));
    } else {
      await db.insert(audioFilesTable).values({
        id: fileId, name: outName, size: stats.size,
        type: "mp3", jobId, filePath: outPath, archiveStatus: "idle",
      });
    }

    outputFileIds.push(fileId);
    await updateJob(jobId, { outputFileIds: [...outputFileIds] });
  }

  await advanceToStage(
    "zipping",
    "packaging",
    `Bundling ${outputFileIds.length} audio file(s) into ZIP...`,
    99,
  );
  await createJobZipAndCleanup(jobId, job.title, signal);
}

// ── Duration ───────────────────────────────────────────────────────────────────────

async function getMp3DurationSeconds(filePath: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "quiet", "-show_entries", "format=duration", "-of", "csv=p=0", filePath,
    ]);
    return parseFloat(stdout.trim()) || 0;
  } catch { return 0; }
}

async function isUsableMp3(filePath: string): Promise<boolean> {
  try {
    return fs.statSync(filePath).size > 0 && await getMp3DurationSeconds(filePath) > 0;
  } catch {
    return false;
  }
}

function makeSafeTitle(title: string): string {
  return title
    .replace(/[^\u0600-\u06FF\u0750-\u077F\u08A0-\u08FFa-zA-Z0-9 _-]/g, "")
    .trim().replace(/\s+/g, "_") || "audio";
}

function jobZipId(jobId: string): string {
  return uuidv5("kitabsawt-job-output-zip", jobId);
}

async function isUsableZip(filePath: string): Promise<boolean> {
  try {
    if (fs.statSync(filePath).size === 0) return false;
    await execFileAsync("python3", [
      "-c",
      "import sys, zipfile; z=zipfile.ZipFile(sys.argv[1]); sys.exit(1 if not z.namelist() or z.testzip() else 0)",
      filePath,
    ]);
    return true;
  } catch {
    return false;
  }
}

async function createJobZipAndCleanup(jobId: string, title: string, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;

  const [job] = await db.select().from(jobsTable).where(eq(jobsTable.id, jobId));
  if (!job) throw new Error("Cannot create job ZIP: job record is missing");

  const zipId = jobZipId(jobId);
  const zipPath = path.join(OUTPUT_DIR, `${zipId}.zip`);
  const partialZipPath = `${zipPath}.partial.zip`;
  const sourceIds = [...new Set((job.outputFileIds ?? []).filter(id => id !== zipId))];
  const sourceRows = sourceIds.length
    ? await db.select().from(audioFilesTable).where(inArray(audioFilesTable.id, sourceIds))
    : [];
  const sourceById = new Map(sourceRows.map(file => [file.id, file]));
  const sources = sourceIds.map(id => sourceById.get(id)).filter(
    (file): file is typeof audioFilesTable.$inferSelect => Boolean(file && file.type === "mp3"),
  );
  let zipValid = await isUsableZip(zipPath);
  let [zipRow] = await db.select().from(audioFilesTable).where(eq(audioFilesTable.id, zipId));

  if (!zipValid) {
    if (sources.length !== sourceIds.length || sources.length === 0) {
      throw new Error("Cannot create job ZIP: completed MP3 files are missing");
    }
    for (const source of sources) {
      if (!fs.existsSync(source.filePath) || !(await isUsableMp3(source.filePath))) {
        throw new Error(`Cannot create job ZIP: ${source.name} is missing or invalid`);
      }
    }

    try { fs.unlinkSync(partialZipPath); } catch { /* no interrupted archive */ }
    const zipPayload = JSON.stringify({
      out: partialZipPath,
      files: sources.map(file => ({ path: file.filePath, name: file.name })),
    });
    const zipScript = [
      "import json, sys, zipfile",
      "data = json.loads(sys.argv[1])",
      "with zipfile.ZipFile(data['out'], 'w', zipfile.ZIP_DEFLATED, allowZip64=True) as zf:",
      "    for item in data['files']:",
      "        zf.write(item['path'], item['name'])",
      "    if not zf.namelist() or zf.testzip():",
      "        raise RuntimeError('ZIP verification failed')",
    ].join("\n");

    try {
      await execFileAsync("python3", ["-c", zipScript, zipPayload], { signal });
      if (signal.aborted) {
        try { fs.unlinkSync(partialZipPath); } catch { /* ignore */ }
        return;
      }
      if (!(await isUsableZip(partialZipPath))) {
        throw new Error("Created ZIP failed integrity verification");
      }
      fs.renameSync(partialZipPath, zipPath);
      zipValid = true;
    } catch (err) {
      try { fs.unlinkSync(partialZipPath); } catch { /* ignore */ }
      throw err;
    }
  }

  if (!zipValid) throw new Error("Job ZIP is missing or invalid");
  const zipStats = fs.statSync(zipPath);
  const zipName = `${makeSafeTitle(title)}.zip`;

  if (!zipRow) {
    [zipRow] = await db.insert(audioFilesTable).values({
      id: zipId,
      name: zipName,
      size: zipStats.size,
      type: "zip",
      jobId,
      filePath: zipPath,
      archiveStatus: "idle",
    }).returning();
  } else if (zipRow.filePath !== zipPath || zipRow.size !== zipStats.size || zipRow.name !== zipName) {
    await db.update(audioFilesTable).set({
      name: zipName,
      size: zipStats.size,
      type: "zip",
      jobId,
      filePath: zipPath,
    }).where(eq(audioFilesTable.id, zipId));
  }

  await updateJob(jobId, {
    status: "packaging",
    pipelineStage: "cleaning",
    currentOperation: "Removing separate audio files...",
    progress: 99,
  });
  await cleanupJobOutputs(jobId, title, signal);
}

async function cleanupJobOutputs(jobId: string, title: string, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  const zipId = jobZipId(jobId);
  const [zip] = await db.select().from(audioFilesTable).where(eq(audioFilesTable.id, zipId));
  if (!zip || !(await isUsableZip(zip.filePath))) {
    await updateJob(jobId, { pipelineStage: "zipping", status: "packaging" });
    await createJobZipAndCleanup(jobId, title, signal);
    return;
  }

  const jobFiles = await db.select().from(audioFilesTable).where(eq(audioFilesTable.jobId, jobId));
  const oldMp3s = jobFiles.filter(file => file.type === "mp3");
  const filePathsToClean = new Set<string>();
  for (const file of oldMp3s) {
    filePathsToClean.add(file.filePath);
    filePathsToClean.add(`${file.filePath}.partial.mp3`);
  }
  const [job] = await db.select().from(jobsTable).where(eq(jobsTable.id, jobId));
  for (const id of job?.outputFileIds ?? []) {
    if (id !== zipId) {
      const outputPath = path.join(OUTPUT_DIR, `${id}.mp3`);
      filePathsToClean.add(outputPath);
      filePathsToClean.add(`${outputPath}.partial.mp3`);
    }
  }

  for (const filePath of filePathsToClean) {
    try { fs.unlinkSync(filePath); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  if (oldMp3s.length > 0) {
    await db.delete(audioFilesTable).where(inArray(audioFilesTable.id, oldMp3s.map(file => file.id)));
  }

  cleanupJobTemporaryFiles(jobId);
  try { fs.unlinkSync(`${zip.filePath}.partial.zip`); } catch { /* no interrupted archive */ }
  const uploadedSourceRemoved = job ? removeUploadedTextSource(job) : false;
  await updateJob(jobId, {
    status: "done",
    pipelineStage: "done",
    progress: 100,
    currentOperation: "ZIP ready",
    outputFileIds: [zipId],
    processedPages: job?.totalPages ?? 0,
    estimatedSecondsLeft: 0,
    ...(uploadedSourceRemoved ? { sourceFilePath: null, sourceFileName: null } : {}),
  });
  await logActivity("info", "zip", "Job outputs bundled", `${oldMp3s.length} MP3 file(s) added to ${zip.name}`, jobId).catch(() => {});
}

export async function cleanupCompletedJobsWithoutOutputs(jobIds: Iterable<string>): Promise<void> {
  for (const jobId of new Set(jobIds)) {
    const [job] = await db.select().from(jobsTable).where(eq(jobsTable.id, jobId));
    if (!job || job.status !== "done") continue;

    const remainingFiles = await db
      .select({ id: audioFilesTable.id })
      .from(audioFilesTable)
      .where(eq(audioFilesTable.jobId, jobId));
    if (remainingFiles.length > 0) continue;

    cleanupJobTemporaryFiles(jobId);
    const uploadedSourceRemoved = removeUploadedTextSource(job);
    await updateJob(jobId, {
      outputFileIds: [],
      ...(uploadedSourceRemoved ? { sourceFilePath: null, sourceFileName: null } : {}),
    });
  }
}

function removeUploadedTextSource(job: typeof jobsTable.$inferSelect): boolean {
  if (job.sourceType !== "upload" || !job.sourceFilePath) return false;

  const uploadRoot = path.resolve(UPLOADS_DIR);
  const sourcePath = path.resolve(job.sourceFilePath);
  if (
    !sourcePath.startsWith(`${uploadRoot}${path.sep}`) ||
    path.extname(sourcePath).toLowerCase() !== ".txt"
  ) {
    logger.warn({ jobId: job.id }, "Skipping cleanup of source outside the uploaded TXT folder");
    return false;
  }

  try {
    fs.unlinkSync(sourcePath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return true;
    logger.warn({ jobId: job.id, err }, "Could not remove uploaded TXT source");
    return false;
  }
}

function cleanupJobTemporaryFiles(jobId: string): void {
  for (const dir of [UPLOADS_DIR]) {
    let names: string[] = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (
        name.startsWith(`${jobId}_`) &&
        (name.endsWith(".mp3") || name.endsWith(".mp3.done") || name.endsWith(".list.txt"))
      ) {
        try { fs.unlinkSync(path.join(dir, name)); } catch { /* retry is safe */ }
      }
    }
  }
}

// ── TTS subprocess ───────────────────────────────────────────────────────────────────────

async function runEdgeTTS(
  text: string, voice: string, rate: number, pitch: string,
  outFile: string, signal: AbortSignal
): Promise<void> {
  const rateStr = rate >= 1
    ? `+${Math.round((rate - 1) * 100)}%`
    : `-${Math.round((1 - rate) * 100)}%`;

  return new Promise((resolve, reject) => {
    const proc = spawn("python3", [
      "-m", "edge_tts",
      "--voice", voice,
      "--rate", rateStr,
      "--pitch", pitch,
      "--text", text,
      "--write-media", outFile,
    ], { signal });
    let stderr = "";
    proc.stderr.on("data", (d) => { stderr += d.toString(); });
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`edge_tts (${code}): ${stderr.substring(0, 200)}`));
    });
    proc.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code === "ABORT_ERR") resolve();
      else reject(err);
    });
  });
}

async function writeTTSChunk(
  sc: { tmpFile: string; text: string },
  voice: string,
  rate: number,
  pitch: string,
  signal: AbortSignal,
): Promise<boolean> {
  const partialPath = `${sc.tmpFile}.partial.mp3`;
  const doneMarker = `${sc.tmpFile}.done`;
  try { fs.unlinkSync(partialPath); } catch { /* no interrupted attempt */ }

  try {
    await runEdgeTTS(sc.text, voice, rate, pitch, partialPath, signal);
    if (signal.aborted) return false;
    if (!(await isUsableMp3(partialPath))) {
      throw new Error("TTS did not produce a valid MP3 chunk");
    }
    fs.renameSync(partialPath, sc.tmpFile);
    fs.writeFileSync(doneMarker, "ok");
    return true;
  } catch (err) {
    try { fs.unlinkSync(partialPath); } catch { /* ignore */ }
    throw err;
  }
}

// ── MP3 merge ───────────────────────────────────────────────────────────────────────────

async function mergeMp3s(
  inputFiles: string[], outFile: string,
  opts: { bitrate: string; channels: string; encodingMode: string; sampleRate: number; fastCopy?: boolean }
): Promise<void> {
  if (inputFiles.length === 0) throw new Error("Cannot merge an empty audio part");
  const ch = opts.channels === "mono" ? "1" : "2";
  const partialOut = `${outFile}.partial.mp3`;

  const enc = opts.fastCopy
    ? ["-c:a", "copy"]
    : opts.encodingMode === "vbr"
      ? opts.bitrate === "24k" && opts.channels === "mono" && opts.sampleRate === 11025
        ? ["-c:a", "libmp3lame", "-q:a", "8", "-b:a", "24k"]
        : ["-c:a", "libmp3lame", "-q:a", "4"]
      : opts.encodingMode === "abr"
        ? ["-c:a", "libmp3lame", "-b:a", opts.bitrate, "-abr", "1"]
        : ["-c:a", "libmp3lame", "-b:a", opts.bitrate];

  let listFile: string | undefined;
  try {
    try { fs.unlinkSync(partialOut); } catch { /* remove an interrupted output */ }
    if (inputFiles.length === 1) {
      await execFileAsync("ffmpeg", [
        "-y", "-i", inputFiles[0], "-ar", String(opts.sampleRate), "-ac", ch, ...enc, partialOut,
      ]);
    } else {
      const validFiles = inputFiles.filter(f => {
        try {
          return fs.statSync(f).size > 0;
        } catch { return false; }
      });
      if (validFiles.length === 0) throw new Error("All files in this merge are missing or empty");
      listFile = `${partialOut}.list.txt`;
      fs.writeFileSync(listFile, validFiles.map(f => `file '${f.replace(/'/g, "'\\''")}'`).join("\n"));
      await execFileAsync("ffmpeg", [
        "-y", "-f", "concat", "-safe", "0", "-i", listFile,
        "-ar", String(opts.sampleRate), "-ac", ch, ...enc, partialOut,
      ]);
    }

    if (!fs.existsSync(partialOut) || fs.statSync(partialOut).size === 0) {
      throw new Error("ffmpeg completed without producing an audio file");
    }
    fs.renameSync(partialOut, outFile);
  } finally {
    try { fs.unlinkSync(partialOut); } catch { /* ignore */ }
    if (listFile) {
      try { fs.unlinkSync(listFile); } catch { /* ignore */ }
    }
  }
}

// ── File reading ───────────────────────────────────────────────────────────────────────

async function readTxtFile(filePath: string, fileName: string): Promise<string> {
  const ext = path.extname(fileName).toLowerCase();
  if (ext !== ".txt") {
    throw new Error(`Unsupported file type "${ext}". Only .txt files are accepted.`);
  }

  // Read raw bytes to verify UTF-8 BOM or valid UTF-8 encoding
  const raw = fs.readFileSync(filePath);

  // Detect BOM
  let content: string;
  if (raw.length >= 3 && raw[0] === 0xEF && raw[1] === 0xBB && raw[2] === 0xBF) {
    content = raw.toString("utf8", 3);
  } else if (raw.length >= 2 && raw[0] === 0xFF && raw[1] === 0xFE) {
    content = raw.toString("utf16le", 2);
  } else if (raw.length >= 2 && raw[0] === 0xFE && raw[1] === 0xFF) {
    // UTF-16 BE — manual decode
    const buf = Buffer.alloc(raw.length - 2);
    for (let i = 2; i < raw.length; i += 2) {
      buf[i - 2] = raw[i + 1];
      buf[i - 1] = raw[i];
    }
    content = buf.toString("utf16le");
  } else {
    // Try UTF-8 first
    try {
      content = raw.toString("utf8");
      // Verify no mojibake: check for common replacement character
      if (content.includes("\uFFFD")) {
        throw new Error("Contains replacement characters");
      }
    } catch {
      content = raw.toString("latin1");
    }
  }

  return content;
}

// ── Text cleaning ───────────────────────────────────────────────────────────────────────────

// ── Chunking ─────────────────────────────────────────────────────────────────────────────

/**
 * Split text into chunks of at most maxChars, breaking at paragraph →
 * sentence → word boundaries (never mid-word).
 */
function splitTextIntoChunks(text: string, maxChars: number): string[] {
  const chunks: string[] = [];
  const paragraphs = text.split(/\n+/).filter(p => p.trim().length > 0);
  let current = "";

  const flush = () => { const t = current.trim(); if (t) chunks.push(t); current = ""; };

  for (const para of paragraphs) {
    const tp = para.trim();
    if (!tp) continue;
    if (tp.length <= maxChars) {
      if (current.length + tp.length + 1 <= maxChars) current += (current ? "\n" : "") + tp;
      else { flush(); current = tp; }
    } else {
      flush();
      const sentences = tp.split(/(?<=[.!?؟।])\s+/);
      for (const sent of sentences) {
        const ts = sent.trim();
        if (!ts) continue;
        if (ts.length <= maxChars) {
          if (current.length + ts.length + 1 <= maxChars) current += (current ? " " : "") + ts;
          else { flush(); current = ts; }
        } else {
          flush();
          const words = ts.split(/\s+/);
          for (const word of words) {
            if (!word) continue;
            if (current.length + word.length + 1 <= maxChars) current += (current ? " " : "") + word;
            else {
              flush();
              if (word.length > maxChars) {
                for (let i = 0; i < word.length; i += maxChars) chunks.push(word.slice(i, i + maxChars));
              } else { current = word; }
            }
          }
        }
      }
    }
  }
  flush();
  return chunks.filter(c => c.trim().length > 0);
}

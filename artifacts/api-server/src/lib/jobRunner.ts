import { store, type AudioFile, type Job } from "@workspace/json-store";
import { logActivity } from "./activityLog";
import { v4 as uuidv4, v5 as uuidv5 } from "uuid";
import * as fs from "fs";
import * as path from "path";
import { execFile, spawn } from "child_process";
import { promisify } from "util";
import { logger } from "./logger";
import { cleanText } from "./textCleaner";
import { Semaphore, runBoundedWorkers } from "./boundedWork";
import { prependTitleToSpeech } from "./jobTitle";

const execFileAsync = promisify(execFile);

export const UPLOADS_DIR = path.join(process.cwd(), "data", "uploads");
export const OUTPUT_DIR = path.join(process.cwd(), "data", "output");

fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(OUTPUT_DIR, { recursive: true });

/** Maximum concurrent Edge TTS processes across all active jobs. */
export const DEFAULT_TTS_CONCURRENCY = 6;
/** Limit the number of queued sub-chunk workers created by a single job. */
export const DEFAULT_TTS_WORKERS_PER_JOB = 6;
/** Maximum chars per individual edge_tts call (internal limit) */
export const DEFAULT_TTS_MAX_CHARS = 6000;
/** Maximum audio duration per output MP3 (3 hours) */
const MAX_PART_SECONDS = 3 * 3600;

/** Performance tuning, read from settings and applied to each new job. */
let ttsConcurrency = DEFAULT_TTS_CONCURRENCY;
let ttsWorkersPerJob = DEFAULT_TTS_WORKERS_PER_JOB;
let ttsMaxChars = DEFAULT_TTS_MAX_CHARS;
const globalTtsSemaphore = new Semaphore(ttsConcurrency);

/** Re-read performance settings from the persisted app settings. */
export async function refreshPerformanceSettings(): Promise<void> {
  try {
    const settings = await store.getSettings();
    const options = settings?.conversionOptions ?? {};
    const concurrency = Number(options.ttsConcurrency ?? DEFAULT_TTS_CONCURRENCY);
    const workers = Number(options.ttsWorkersPerJob ?? DEFAULT_TTS_WORKERS_PER_JOB);
    const maxChars = Number(options.ttsMaxChars ?? DEFAULT_TTS_MAX_CHARS);
    if (!Number.isFinite(concurrency) || concurrency < 1) throw new Error("invalid ttsConcurrency");
    if (!Number.isFinite(workers) || workers < 1) throw new Error("invalid ttsWorkersPerJob");
    if (!Number.isFinite(maxChars) || maxChars < 100) throw new Error("invalid ttsMaxChars");
    ttsConcurrency = concurrency;
    ttsWorkersPerJob = workers;
    ttsMaxChars = maxChars;
    globalTtsSemaphore.setConcurrency(ttsConcurrency);
    logger.info({ ttsConcurrency, ttsWorkersPerJob, ttsMaxChars }, "Performance settings loaded");
  } catch (err) {
    logger.warn({ err }, "Failed to read performance settings; using defaults");
  }
}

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

const activeJobs = new Map<string, AbortController>();
const runningJobPromises = new Map<string, Promise<void>>();
const cancellationRequested = new Set<string>();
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
    await runTrackedJob(nextId);
  } finally {
    scheduledJobs.delete(nextId);
    runningJobs--;
    setImmediate(dequeueNext);
  }
}

async function updateJob(id: string, fields: Partial<Job>) {
  await store.updateJob(id, { ...fields, updatedAt: new Date() });
}

async function runTrackedJob(jobId: string): Promise<void> {
  const run = runJob(jobId);
  runningJobPromises.set(jobId, run);
  try {
    await run;
  } finally {
    if (runningJobPromises.get(jobId) === run) runningJobPromises.delete(jobId);
  }
}

export async function startJob(jobId: string) {
  if (cancellationRequested.has(jobId) || scheduledJobs.has(jobId) || activeJobs.has(jobId)) return;
  const job = await store.getJob(jobId);
  if (!job || job.status === "cancelled" || cancellationRequested.has(jobId)) return;

  scheduledJobs.add(jobId);
  // If we have capacity, run immediately; otherwise queue it
  if (runningJobs < MAX_CONCURRENT_JOBS) {
    runningJobs++;
    try {
      await runTrackedJob(jobId);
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
  const job = await store.getJob(jobId);
  if (!job) {
    cancellationRequested.delete(jobId);
    return;
  }
  const controller = new AbortController();
  activeJobs.set(jobId, controller);
  if (cancellationRequested.has(jobId)) controller.abort();
  try {
    await logActivity("info", "job", "Pipeline started", `title=${job.title} type=${job.sourceType}`, jobId);
    await refreshPerformanceSettings();
    await runJobPipeline(job, controller.signal);
    if (controller.signal.aborted) {
      await updateJob(jobId, { status: "cancelled" });
      await logActivity("warn", "job", "Pipeline cancelled", `title=${job.title}`, jobId);
    } else {
      await logActivity("info", "job", "Pipeline complete", `title=${job.title}`, jobId);
    }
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

export async function cancelJob(jobId: string): Promise<void> {
  const controller = activeJobs.get(jobId);
  cancellationRequested.add(jobId);
  controller?.abort();
  const queuedIndex = jobQueue.indexOf(jobId);
  if (queuedIndex >= 0) {
    jobQueue.splice(queuedIndex, 1);
    scheduledJobs.delete(jobId);
  }

  const running = runningJobPromises.get(jobId);
  if (running) {
    try {
      await running;
    } catch (err) {
      logger.warn({ jobId, err }, "Job stopped with an error during cancellation");
    }
  }

  const job = await store.getJob(jobId);
  if (!job) {
    cancellationRequested.delete(jobId);
    return;
  }
  const sourceRemoved = await removeJobArtifacts(jobId, job);
  await updateJob(jobId, {
    status: "cancelled",
    currentOperation: "Cancelled",
    estimatedSecondsLeft: 0,
    outputFileIds: [],
    sourceText: null,
    sourceUrl: null,
    sourceFilePath: sourceRemoved ? null : job.sourceFilePath,
    sourceFileName: sourceRemoved ? null : job.sourceFileName,
  });
}

export function forgetCancelledJob(jobId: string): void {
  cancellationRequested.delete(jobId);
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
    const resumable = await store.listJobsByStatus(["queued", "extracting", "formatting", "converting", "packaging"]);

    if (resumable.length === 0) return;
    logger.info({ count: resumable.length }, "Resuming stuck jobs from previous session");

    for (const job of resumable) {
      await updateJob(job.id, {
        status: "queued",
        currentOperation: "Resuming after server restart...",
      });
      setImmediate(() => startJob(job.id));
    }
  } catch (err) {
    logger.error({ err }, "Error resuming jobs on startup");
  }
}

async function runJobPipeline(job: Job, signal: AbortSignal) {
  const options = job.options as Record<string, unknown>;
  const jobId = job.id;
  let pipelineStage = normalizePipelineStage(job.pipelineStage);

  if (pipelineStage === "done") {
    await updateJob(jobId, { status: "done", progress: 100, currentOperation: "Done" });
    return;
  }

  if (pipelineStage === "zipping" || pipelineStage === "cleaning") {
    await updateJob(jobId, {
      status: "packaging",
      currentOperation: pipelineStage === "zipping" ? "Resuming ZIP creation..." : "Resuming output cleanup...",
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

  let stageStartedAt = Date.now();
  const advanceToStage = async (
    nextStage: PipelineStage,
    status: string,
    currentOperation: string,
    progress?: number,
  ) => {
    if (PIPELINE_STAGE_ORDER.indexOf(nextStage) < PIPELINE_STAGE_ORDER.indexOf(pipelineStage)) return;
    if (nextStage !== pipelineStage) {
      logger.info({
        jobId,
        stage: pipelineStage,
        durationMs: Date.now() - stageStartedAt,
      }, "Job pipeline stage completed");
      stageStartedAt = Date.now();
    }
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

  rawText = prependTitleToSpeech(rawText, job.title, options.speakTitle === true);

  // ── 2. CLEAN TEXT ─────────────────────────────────────────────────────────────────────
  await advanceToStage("formatting", "formatting", "Cleaning text...", 5);

  const language = String(options.language ?? "ar");
  const cleanedText = cleanText(rawText, {
    removeTashkeel: options.removeTashkeel === true,
    normalizeArabic: Boolean(options.normalizeArabic !== false),
    language,
    replaceNewlinesWithSpace: options.enableFormatting === true,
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
    const subs = splitTextIntoChunks(segments[s], ttsMaxChars);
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

  // ── 4. TTS — bounded workers with a process-wide concurrency limit ───────────────
  const voice = String(options.voice ?? "ar-SA-HamedNeural");
  const speedRate = Number(options.speedRate ?? 1.0);
  const rawPitch = String(options.pitch ?? "+0Hz");
  const pitch = /^[+-]\d+Hz$/.test(rawPitch) ? rawPitch : "+0Hz";

  const jobStartTime = Date.now();
  let completedCount = 0;
  let ttsAttempts = 0;
  let ttsRetries = 0;

  const failedChunks: SubChunk[] = [];

  const updateTtsProgress = () => {
    if (completedCount % 4 !== 0 && completedCount !== totalSubChunks) return;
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
  };

  const processSubChunk = async (sc: SubChunk) => {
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
      while (attempts < maxAttempts && !signal.aborted) {
        const acquired = await globalTtsSemaphore.acquire(signal);
        if (!acquired) return;
        if (signal.aborted) {
          globalTtsSemaphore.release();
          return;
        }

        let written = false;
        let attemptError: unknown;
        ttsAttempts++;
        try {
          written = await writeTTSChunk(sc, voice, speedRate, pitch, signal);
          if (!written && !signal.aborted) attemptError = new Error("TTS returned an empty audio chunk");
        } catch (error) {
          attemptError = error;
        } finally {
          globalTtsSemaphore.release();
        }

        if (signal.aborted) return;
        if (written) break;

        attempts++;
        const error = attemptError ?? new Error("TTS returned an empty audio chunk");
        const message = error instanceof Error ? error.message : String(error);
        if (attempts >= maxAttempts) {
          failedChunks.push(sc);
          logger.warn({ jobId, segIdx: sc.segIdx, subIdx: sc.subIdx, err: error }, "TTS sub-chunk failed permanently");
          await logActivity("warn", "tts", `TTS chunk ${sc.segIdx}-${sc.subIdx} failed after ${maxAttempts} retries`, message.substring(0, 200), jobId);
        } else {
          ttsRetries++;
          await new Promise(resolve => setTimeout(resolve, attempts * 1000));
        }
      }
    }

    if (signal.aborted) return;
    completedCount++;
    updateTtsProgress();
  };

  const workerErrors = await runBoundedWorkers(
    allSubChunks,
    ttsWorkersPerJob,
    processSubChunk,
    () => signal.aborted,
  );
  if (workerErrors.length > 0) {
    logger.warn({ jobId, workerErrorCount: workerErrors.length }, "TTS worker tasks failed unexpectedly");
  }

  // ── Retry failed chunks one more time sequentially (gentler on the service) ──
  if (failedChunks.length > 0) {
    await updateJob(jobId, {
      currentOperation: `Retrying ${failedChunks.length} failed chunk(s)...`,
      progress: 90,
    });
    const rescued: SubChunk[] = [];
    for (const sc of failedChunks) {
      if (signal.aborted) break;
      const acquired = await globalTtsSemaphore.acquire(signal);
      if (!acquired) break;
      if (signal.aborted) {
        globalTtsSemaphore.release();
        break;
      }
      ttsAttempts++;
      ttsRetries++;
      try {
        if (await writeTTSChunk(sc, voice, speedRate, pitch, signal)) rescued.push(sc);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        logger.warn({ jobId, segIdx: sc.segIdx, subIdx: sc.subIdx }, "Rescue retry failed");
        await logActivity("warn", "tts", `Chunk ${sc.segIdx}-${sc.subIdx} permanently lost`, msg.substring(0, 200), jobId);
      } finally {
        globalTtsSemaphore.release();
      }
      if (signal.aborted) break;
      // Small delay between rescue attempts
      await new Promise(r => setTimeout(r, 500));
    }
    if (rescued.length > 0) {
      await logActivity("info", "tts", `Rescued ${rescued.length} / ${failedChunks.length} chunks`, "Sequential retry succeeded", jobId);
    }
  }

  logger.info({
    jobId,
    inputChars: sourceText.length,
    totalSubChunks,
    processedSubChunks: completedCount,
    attempts: ttsAttempts,
    retries: ttsRetries,
    durationMs: Date.now() - jobStartTime,
    concurrencyLimit: ttsConcurrency,
    aborted: signal.aborted,
  }, "TTS stage completed");
  if (signal.aborted) return;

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
    let segmentUsable = false;
    if (subFiles.length === 1) {
      const doneMarker = `${subFiles[0]}.done`;
      const markerConfirmsValidChunk = fs.existsSync(doneMarker) &&
        fs.existsSync(subFiles[0]) && fs.statSync(subFiles[0]).size > 0;
      segmentUsable = markerConfirmsValidChunk || await isUsableMp3(subFiles[0]);
      if (segmentUsable) {
        if (!markerConfirmsValidChunk) fs.writeFileSync(doneMarker, "ok");
        fs.renameSync(subFiles[0], segFile);
        try { fs.unlinkSync(doneMarker); } catch { /* marker may not exist */ }
      }
    }
    if (!segmentUsable) {
      await mergeMp3s(subFiles, segFile, { fastCopy: true, bitrate, channels, encodingMode, sampleRate }, signal);
    }

    segmentMp3s.push(segFile);

    if (!segmentUsable && !(await isUsableMp3(segFile))) {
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
  const previousOutputs = await store.getAudioFilesByJobId(jobId);
  const previousMp3s = previousOutputs.filter(file => file.type === "mp3");

  for (let pi = 0; pi < parts.length; pi++) {
    if (signal.aborted) return;
    const partLabel = parts.length === 1 ? "" : `_part${String(pi + 1).padStart(3, "0")}`;
    const outName = `${safeTitle}${partLabel}.mp3`;
    let existingOutput: AudioFile | undefined;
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
      await mergeMp3s(parts[pi], outPath, { bitrate, channels, encodingMode, sampleRate }, signal);
    }

    if (!(await isUsableMp3(outPath))) {
      throw new Error(`Final audio part ${pi + 1} is missing or invalid`);
    }
    const stats = fs.statSync(outPath);
    const registeredOutput = await store.getAudioFile(fileId);
    if (registeredOutput) {
      await store.updateAudioFile(fileId, {
        name: outName,
        size: stats.size,
        type: "mp3",
        jobId,
        filePath: outPath,
      });
    } else {
      await store.createAudioFile({
        id: fileId, name: outName, size: stats.size,
        type: "mp3", jobId, filePath: outPath, archiveStatus: "idle",
      });
    }

    outputFileIds.push(fileId);
    await updateJob(jobId, { outputFileIds: [...outputFileIds] });
  }

  if (outputFileIds.length === 1) {
    await advanceToStage("cleaning", "packaging", "Keeping the single MP3 and removing temporary files...", 99);
  } else {
    await advanceToStage(
      "zipping",
      "packaging",
      `Bundling ${outputFileIds.length} audio files into ZIP...`,
      99,
    );
  }
  await cleanupJobOutputs(jobId, job.title, signal);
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
  const zipStartedAt = Date.now();

  const job = await store.getJob(jobId);
  if (!job) throw new Error("Cannot create job ZIP: job record is missing");

  const zipId = jobZipId(jobId);
  const zipPath = path.join(OUTPUT_DIR, `${zipId}.zip`);
  const partialZipPath = `${zipPath}.partial.zip`;
  const sourceIds = [...new Set((job.outputFileIds ?? []).filter(id => id !== zipId))];
  const sourceRows = sourceIds.length
    ? await store.getAudioFilesByIds(sourceIds)
    : [];
  const sourceById = new Map(sourceRows.map(file => [file.id, file]));
  const sources = sourceIds.map(id => sourceById.get(id)).filter(
    (file): file is AudioFile => Boolean(file && file.type === "mp3"),
  );
  let zipValid = await isUsableZip(zipPath);
  let zipRow = await store.getAudioFile(zipId);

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
  logger.info({ jobId, stage: "zipping", durationMs: Date.now() - zipStartedAt }, "Job pipeline stage completed");
  const zipStats = fs.statSync(zipPath);
  const zipName = `${makeSafeTitle(title)}.zip`;

  if (!zipRow) {
    zipRow = await store.createAudioFile({
      id: zipId,
      name: zipName,
      size: zipStats.size,
      type: "zip",
      jobId,
      filePath: zipPath,
      archiveStatus: "idle",
    });
  } else if (zipRow.filePath !== zipPath || zipRow.size !== zipStats.size || zipRow.name !== zipName) {
    zipRow = await store.updateAudioFile(zipId, {
      name: zipName,
      size: zipStats.size,
      type: "zip",
      jobId,
      filePath: zipPath,
    });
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

  const job = await store.getJob(jobId);
  if (!job) throw new Error("Cannot clean job outputs: job record is missing");

  const zipId = jobZipId(jobId);
  const zip = await store.getAudioFile(zipId);
  const expectedZipPath = path.join(OUTPUT_DIR, `${zipId}.zip`);
  const zipPath = zip?.filePath ?? expectedZipPath;

  if (await isUsableZip(zipPath)) {
    if (!zip) {
      await createJobZipAndCleanup(jobId, title, signal);
      return;
    }

    const jobFiles = await store.getAudioFilesByJobId(jobId);
    const obsoleteFiles = jobFiles.filter(file => file.id !== zipId);
    for (const file of obsoleteFiles) {
      removeOutputFile(file.filePath, jobId);
      removeOutputFile(`${file.filePath}.partial.mp3`, jobId);
      removeOutputFile(`${file.filePath}.partial.zip`, jobId);
    }
    for (const id of job.outputFileIds ?? []) {
      if (id === zipId) continue;
      const outputPath = path.join(OUTPUT_DIR, `${id}.mp3`);
      removeOutputFile(outputPath, jobId);
      removeOutputFile(`${outputPath}.partial.mp3`, jobId);
      removeOutputFile(`${outputPath}.partial.mp3.list.txt`, jobId);
    }
    await store.deleteAudioFiles(obsoleteFiles.map(file => file.id));
    cleanupJobTemporaryFiles(jobId);
    removeOutputFile(`${zipPath}.partial.zip`, jobId);
    await completeJobWithOutput(jobId, [zipId], "ZIP ready");
    await logActivity("info", "zip", "Job outputs bundled", `Outputs retained in ${zip.name}`, jobId).catch(() => {});
    return;
  }

  const jobFiles = await store.getAudioFilesByJobId(jobId);
  const validMp3s: AudioFile[] = [];
  for (const file of jobFiles) {
    if (file.type === "mp3" && await isUsableMp3(file.filePath)) validMp3s.push(file);
  }
  const validIds = new Set(validMp3s.map(file => file.id));
  const expectedIds = (job.outputFileIds ?? []).filter(id => id !== zipId);
  if (expectedIds.some(id => !validIds.has(id))) {
    throw new Error("A completed audio part is missing or invalid; keeping source files for recovery.");
  }

  if (validMp3s.length === 1) {
    const finalFile = validMp3s[0];
    const obsoleteFiles = jobFiles.filter(file => file.id !== finalFile.id);
    for (const file of obsoleteFiles) {
      removeOutputFile(file.filePath, jobId);
      removeOutputFile(`${file.filePath}.partial.mp3`, jobId);
      removeOutputFile(`${file.filePath}.partial.zip`, jobId);
    }
    for (const id of job.outputFileIds ?? []) {
      if (id === finalFile.id || id === zipId) continue;
      const outputPath = path.join(OUTPUT_DIR, `${id}.mp3`);
      removeOutputFile(outputPath, jobId);
      removeOutputFile(`${outputPath}.partial.mp3`, jobId);
      removeOutputFile(`${outputPath}.partial.mp3.list.txt`, jobId);
    }
    removeOutputFile(zipPath, jobId);
    removeOutputFile(`${expectedZipPath}.partial.zip`, jobId);
    await store.deleteAudioFiles(obsoleteFiles.map(file => file.id));
    cleanupJobTemporaryFiles(jobId);
    await completeJobWithOutput(jobId, [finalFile.id], "MP3 ready");
    await logActivity("info", "job", "Single audio file retained", finalFile.name, jobId).catch(() => {});
    return;
  }

  if (validMp3s.length > 1) {
    await updateJob(jobId, {
      pipelineStage: "zipping",
      status: "packaging",
      currentOperation: `Bundling ${validMp3s.length} audio files into ZIP...`,
      progress: 99,
    });
    await createJobZipAndCleanup(jobId, title, signal);
    return;
  }

  if (zip) {
    removeOutputFile(zipPath, jobId);
    await store.deleteAudioFiles([zipId]);
  }
  removeOutputFile(`${expectedZipPath}.partial.zip`, jobId);
  throw new Error("No valid final audio file was found to keep or package.");
}

async function completeJobWithOutput(
  jobId: string,
  outputFileIds: string[],
  currentOperation: string,
): Promise<void> {
  const job = await store.getJob(jobId);
  if (!job) throw new Error("Cannot finish job: job record is missing");
  const stage = job.pipelineStage || "cleaning";
  const stageStartedAt = job.updatedAt instanceof Date ? job.updatedAt.getTime() : Date.now();

  cleanupJobTemporaryFiles(jobId);
  const uploadedSourceRemoved = removeUploadedSourceFile(job);
  await updateJob(jobId, {
    status: "done",
    pipelineStage: "done",
    progress: 100,
    currentOperation,
    outputFileIds,
    processedPages: job.totalPages ?? 0,
    estimatedSecondsLeft: 0,
    sourceText: null,
    sourceUrl: null,
    sourceFileName: null,
    ...(uploadedSourceRemoved || job.sourceType !== "upload" || !job.sourceFilePath
      ? { sourceFilePath: null }
      : {}),
  });
  logger.info({
    jobId,
    stage,
    durationMs: Math.max(0, Date.now() - stageStartedAt),
  }, "Job pipeline stage completed");
}

function removeOutputFile(filePath: string, jobId: string): void {
  const outputRoot = path.resolve(OUTPUT_DIR);
  const resolvedPath = path.resolve(filePath);
  if (!resolvedPath.startsWith(`${outputRoot}${path.sep}`)) {
    logger.warn({ jobId }, "Skipping cleanup of an output outside the output folder");
    return;
  }
  try {
    fs.unlinkSync(resolvedPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

async function removeJobArtifacts(jobId: string, job: Job): Promise<boolean> {
  const files = await store.getAudioFilesByJobId(jobId);
  const zipId = jobZipId(jobId);
  const fileIds = new Set([
    ...files.map(file => file.id),
    ...(job.outputFileIds ?? []),
    zipId,
  ]);
  const paths = new Set<string>();

  for (const file of files) {
    paths.add(file.filePath);
    paths.add(`${file.filePath}.partial.mp3`);
    paths.add(`${file.filePath}.partial.zip`);
  }
  for (const id of fileIds) {
    const extension = id === zipId ? ".zip" : ".mp3";
    const outputPath = path.join(OUTPUT_DIR, `${id}${extension}`);
    paths.add(outputPath);
    paths.add(`${outputPath}.partial.mp3`);
    paths.add(`${outputPath}.partial.zip`);
    paths.add(`${outputPath}.partial.mp3.list.txt`);
  }

  for (const filePath of paths) removeOutputFile(filePath, jobId);
  cleanupJobTemporaryFiles(jobId);
  const sourceRemoved = removeUploadedSourceFile(job);
  await store.deleteAudioFiles([...fileIds]);
  return sourceRemoved || job.sourceType !== "upload" || !job.sourceFilePath;
}

export async function cleanupCompletedJobsWithoutOutputs(jobIds: Iterable<string>): Promise<void> {
  for (const jobId of new Set(jobIds)) {
    const job = await store.getJob(jobId);
    if (!job || job.status !== "done") continue;

    const remainingFiles = await store.getAudioFilesByJobId(jobId);
    if (remainingFiles.length > 0) continue;

    cleanupJobTemporaryFiles(jobId);
    const uploadedSourceRemoved = removeUploadedSourceFile(job);
    await updateJob(jobId, {
      outputFileIds: [],
      sourceText: null,
      sourceUrl: null,
      sourceFileName: null,
      ...(uploadedSourceRemoved || job.sourceType !== "upload" || !job.sourceFilePath
        ? { sourceFilePath: null }
        : {}),
    });
  }
}

function removeUploadedSourceFile(job: Job): boolean {
  if (job.sourceType !== "upload" || !job.sourceFilePath) return false;

  const uploadRoot = path.resolve(UPLOADS_DIR);
  const sourcePath = path.resolve(job.sourceFilePath);
  if (!sourcePath.startsWith(`${uploadRoot}${path.sep}`)) {
    logger.warn({ jobId: job.id }, "Skipping cleanup of source outside the uploads folder");
    return false;
  }

  try {
    fs.unlinkSync(sourcePath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return true;
    logger.warn({ jobId: job.id, err }, "Could not remove uploaded source file");
    throw err;
  }
}

function cleanupJobTemporaryFiles(jobId: string): void {
  let names: string[] = [];
  try { names = fs.readdirSync(UPLOADS_DIR); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  for (const name of names) {
    if (
      name.startsWith(`${jobId}_`) &&
      (name.endsWith(".mp3") || name.endsWith(".mp3.done") || name.endsWith(".list.txt") || name.endsWith(".txt"))
    ) {
      try {
        fs.unlinkSync(path.join(UPLOADS_DIR, name));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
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
      // Abort emits an error before the child has actually exited. Wait for
      // close so cancellation cleanup cannot race with late subprocess writes.
      if ((err as NodeJS.ErrnoException).code !== "ABORT_ERR") reject(err);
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
  opts: { bitrate: string; channels: string; encodingMode: string; sampleRate: number; fastCopy?: boolean },
  signal: AbortSignal,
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
      ], { signal });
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
      ], { signal });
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

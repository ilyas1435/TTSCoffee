import { Router, Request, Response } from "express";
import { v4 as uuidv4 } from "uuid";
import { store, type AudioFile } from "@workspace/json-store";
import * as fs from "fs";
import * as path from "path";
import { createHash } from "crypto";
import { execFile } from "child_process";
import { promisify } from "util";
import { cleanupCompletedJobsWithoutOutputs, OUTPUT_DIR } from "../../lib/jobRunner";
import { logger } from "../../lib/logger";
import { decryptSetting, readSettings } from "../../lib/settings";

const execFileAsync = promisify(execFile);
const router = Router();

function removeOutputFile(filePath: string): void {
  const outputRoot = path.resolve(OUTPUT_DIR);
  const resolvedPath = path.resolve(filePath);
  if (!resolvedPath.startsWith(`${outputRoot}${path.sep}`)) {
    throw new Error("Refusing to remove a file outside the output folder.");
  }
  try {
    fs.unlinkSync(resolvedPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

function removeAudioFileAndPartials(file: AudioFile): void {
  if (!file.filePath) return;
  for (const filePath of [
    file.filePath,
    `${file.filePath}.partial.mp3`,
    `${file.filePath}.partial.zip`,
    `${file.filePath}.partial.mp3.list.txt`,
  ]) {
    removeOutputFile(filePath);
  }
}

// ── List ──────────────────────────────────────────────────────────────────────

router.get("/", async (req: Request, res: Response) => {
  try {
    const files = await store.listAudioFiles();
    const totalBytes = files.reduce((acc, f) => acc + (f.size ?? 0), 0);
    res.json({ files: files.map(serializeFile), totalBytes });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to list files" });
  }
});

// ── Storage stats ─────────────────────────────────────────────────────────────

router.get("/storage", async (req: Request, res: Response) => {
  try {
    const files = await store.listAudioFiles();
    const totalBytes = files.reduce((sum, file) => sum + (file.size ?? 0), 0);
    res.json({ totalBytes, fileCount: files.length });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to get storage stats" });
  }
});

// ── Download ──────────────────────────────────────────────────────────────────

router.get("/:id/download", async (req: Request, res: Response) => {
  try {
    const file = await store.getAudioFile(String(req.params.id));
    if (!file || !fs.existsSync(file.filePath)) { res.status(404).json({ error: "Not found" }); return; }
    const stat = fs.statSync(file.filePath);
    if (!stat.isFile()) { res.status(404).json({ error: "Not found" }); return; }

    const contentType =
      file.type === "zip" ? "application/zip"
        : file.type === "txt" ? "text/plain; charset=utf-8"
          : "audio/mpeg";
    const total = stat.size;
    const lastModified = stat.mtime.toUTCString();
    let range = parseSingleByteRange(req.headers.range, total);

    // If-Range prevents a resumed download from combining bytes from different versions.
    const rawIfRange = req.headers["if-range"];
    const ifRange = Array.isArray(rawIfRange) ? rawIfRange[0] : rawIfRange;
    if (range && ifRange) {
      const ifRangeDate = Date.parse(ifRange);
      if (!Number.isFinite(ifRangeDate) || Math.floor(stat.mtimeMs / 1000) * 1000 > ifRangeDate) {
        range = null;
      }
    }

    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Last-Modified", lastModified);
    res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`);
    res.setHeader("Content-Type", contentType);

    if (range === false) {
      res.setHeader("Content-Range", `bytes */${total}`);
      res.status(416).end();
      return;
    }

    const streamOptions = range ? { start: range.start, end: range.end } : undefined;
    if (range) {
      res.status(206);
      res.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${total}`);
      res.setHeader("Content-Length", String(range.end - range.start + 1));
    } else {
      res.setHeader("Content-Length", String(total));
    }

    const downloadStream = fs.createReadStream(file.filePath, streamOptions);
    res.on("close", () => {
      if (!res.writableEnded) downloadStream.destroy();
    });
    downloadStream.on("error", (err) => {
      req.log.error(err, "File download stream failed");
      if (!res.headersSent) {
        res.status(500).json({ error: "Download failed" });
      } else {
        res.destroy(err);
      }
    });
    downloadStream.pipe(res);
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Download failed" });
  }
});

function parseSingleByteRange(
  header: string | undefined,
  total: number,
): { start: number; end: number } | null | false {
  if (!header || !/^bytes=/i.test(header)) return null;

  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || (!match[1] && !match[2]) || total === 0) return false;

  const startValue = match[1] ? Number(match[1]) : null;
  const endValue = match[2] ? Number(match[2]) : null;
  if ((startValue !== null && !Number.isSafeInteger(startValue)) ||
      (endValue !== null && !Number.isSafeInteger(endValue))) return false;

  if (startValue === null) {
    const suffixLength = endValue;
    if (suffixLength === null || suffixLength <= 0) return false;
    return { start: Math.max(total - suffixLength, 0), end: total - 1 };
  }

  const start = startValue;
  const end = endValue === null ? total - 1 : Math.min(endValue, total - 1);
  if (start >= total || end < start) return false;
  return { start, end };
}

// ── Stream (Range support) ────────────────────────────────────────────────────

router.get("/:id/stream", async (req: Request, res: Response) => {
  try {
    const file = await store.getAudioFile(String(req.params.id));
    if (!file || !fs.existsSync(file.filePath)) { res.status(404).json({ error: "Not found" }); return; }
    const stat = fs.statSync(file.filePath);
    const total = stat.size;
    const range = req.headers.range;
    if (range) {
      const [startStr, endStr] = range.replace(/bytes=/, "").split("-");
      const start = parseInt(startStr, 10);
      const end = endStr ? parseInt(endStr, 10) : total - 1;
      res.status(206);
      res.setHeader("Content-Range", `bytes ${start}-${end}/${total}`);
      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("Content-Length", end - start + 1);
      res.setHeader("Content-Type", "audio/mpeg");
      fs.createReadStream(file.filePath, { start, end }).pipe(res);
    } else {
      res.setHeader("Content-Length", total);
      res.setHeader("Content-Type", "audio/mpeg");
      res.setHeader("Accept-Ranges", "bytes");
      fs.createReadStream(file.filePath).pipe(res);
    }
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Stream failed" });
  }
});

// ── Archive batch (before /:id) ───────────────────────────────────────────────

router.post("/archive-batch", async (req: Request, res: Response) => {
  try {
    const { ids, identifier, title, description, accessKey, secretKey } = req.body;
    if (!ids?.length || !identifier || !title) {
      res.status(400).json({ error: "ids, identifier, and title required" }); return;
    }
    const identifierError = validateArchiveIdentifier(identifier);
    if (identifierError) { res.status(400).json({ error: identifierError }); return; }
    const { ak, sk } = await resolveArchiveKeys(accessKey, secretKey);
    if (!ak || !sk) { res.status(400).json({ error: "Archive.org API keys not configured." }); return; }

    const files = await store.getAudioFilesByIds(ids);
    if (!files.length) { res.status(404).json({ error: "No files found" }); return; }

    await store.updateAudioFiles(ids, {
      archiveStatus: "uploading",
      archiveProgress: 0,
      archiveIdentifier: identifier,
      archiveError: null,
    });

    setImmediate(() =>
      uploadBatchToArchive(files, identifier, title, description ?? "", ak, sk)
        .catch(e => logger.error({ err: e }, "Batch archive upload error"))
    );

    res.json({ status: "uploading", fileCount: files.length, identifier, url: `https://archive.org/details/${identifier}` });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to start batch archive upload" });
  }
});

// ── Cleanup old temporary text/audio files ─────────────────────────────────────
// Only untracked files older than the requested age are removed. Files that are
// still used by an active job or are visible in the audio library are protected.
router.post("/cleanup", async (req: Request, res: Response) => {
  try {
    const requestedDays = Number(req.body?.olderThanDays ?? 30);
    const olderThanDays = Number.isFinite(requestedDays)
      ? Math.min(3650, Math.max(7, Math.floor(requestedDays)))
      : 30;
    const candidates = await findCleanupCandidates(olderThanDays);
    let deletedCount = 0;
    let deletedBytes = 0;
    for (const candidate of candidates) {
      try {
        fs.unlinkSync(candidate.filePath);
        deletedCount++;
        deletedBytes += candidate.size;
      } catch (err) {
        logger.warn({ err, filePath: candidate.filePath }, "Could not remove cleanup candidate");
      }
    }
    res.json({ deletedCount, deletedBytes, olderThanDays });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to clean up old temporary files" });
  }
});

// ── Delete batch (before /:id) ────────────────────────────────────────────────

router.post("/delete-batch", async (req: Request, res: Response) => {
  try {
    const { ids } = req.body;
    if (!ids?.length) { res.status(400).json({ error: "ids required" }); return; }
    const files = await store.getAudioFilesByIds(ids);
    const relatedJobIds = [...new Set(files.map(file => file.jobId).filter((jobId): jobId is string => Boolean(jobId)))];
    for (const file of files) removeAudioFileAndPartials(file);
    await store.deleteAudioFiles(ids);
    await cleanupCompletedJobsWithoutOutputs(relatedJobIds);
    res.status(204).end();
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to delete files" });
  }
});

// ── Create ZIP (Python zipfile — Unicode-safe) ────────────────────────────────
// After successful compression, the source audio files are deleted automatically.

router.post("/zip", async (req: Request, res: Response) => {
  let outPath: string | undefined;
  let partialPath: string | undefined;
  let outputRegistered = false;
  try {
    const { ids, name } = req.body;
    if (!ids?.length || !name) { res.status(400).json({ error: "ids and name required" }); return; }

    const files = await store.getAudioFilesByIds(ids);
    if (!files.length) { res.status(404).json({ error: "No files found" }); return; }

    // Only compress files that exist on disk
    const existing = files.filter(f => f.filePath && fs.existsSync(f.filePath));
    if (!existing.length) { res.status(422).json({ error: "None of the selected files exist on disk" }); return; }
    if (existing.length === 1) {
      res.status(409).json({ error: "A single file does not need a ZIP archive." });
      return;
    }

    const fileId = uuidv4();
    const safeN = name.replace(/[^\u0600-\u06FF\u0750-\u077Fa-zA-Z0-9 _-]/g, "").trim() || "archive";
    const outName = safeN.endsWith(".zip") ? safeN : `${safeN}.zip`;
    outPath = path.join(OUTPUT_DIR, `${fileId}.zip`);
    partialPath = `${outPath}.partial.zip`;

    const zipInput = JSON.stringify({
      out: partialPath,
      files: existing.map(f => ({ path: f.filePath, name: f.name })),
    });

    await execFileAsync("python3", ["-c", `
import zipfile, json, os, sys
data = json.loads(sys.argv[1])
with zipfile.ZipFile(data['out'], 'w', zipfile.ZIP_DEFLATED, allowZip64=True) as zf:
    for f in data['files']:
        if os.path.exists(f['path']):
            zf.write(f['path'], f['name'])
    if not zf.namelist() or zf.testzip():
        raise RuntimeError('ZIP integrity check failed')
`, zipInput], { maxBuffer: 10 * 1024 * 1024 });

    if (!fs.existsSync(partialPath)) {
      res.status(500).json({ error: "ZIP file was not created" }); return;
    }
    fs.renameSync(partialPath, outPath);

    const stats = fs.statSync(outPath);
    const inserted = await store.createAudioFile({
      id: fileId, name: outName, size: stats.size,
      type: "zip", filePath: outPath, archiveStatus: "idle",
    });
    outputRegistered = true;

    // ── Cleanup: delete the source audio files that were compressed ──────────
    const sourceIds = existing.map(f => f.id);
    const relatedJobIds = [...new Set(existing.map(file => file.jobId).filter((jobId): jobId is string => Boolean(jobId)))];
    for (const f of existing) {
      removeAudioFileAndPartials(f);
    }
    await store.deleteAudioFiles(sourceIds);
    await cleanupCompletedJobsWithoutOutputs(relatedJobIds);

    res.status(201).json(serializeFile(inserted));
  } catch (err) {
    if (!outputRegistered) {
      if (partialPath) { try { fs.unlinkSync(partialPath); } catch { /* cleanup is best effort after failure */ } }
      if (outPath) { try { fs.unlinkSync(outPath); } catch { /* cleanup is best effort after failure */ } }
    }
    req.log.error(err);
    res.status(500).json({ error: `Failed to create ZIP: ${err instanceof Error ? err.message : String(err)}` });
  }
});

// ── Delete single ─────────────────────────────────────────────────────────────

router.delete("/:id", async (req: Request, res: Response) => {
  try {
    const file = await store.getAudioFile(String(req.params.id));
    if (file) removeAudioFileAndPartials(file);
    await store.deleteAudioFiles([String(req.params.id)]);
    if (file?.jobId) await cleanupCompletedJobsWithoutOutputs([file.jobId]);
    res.status(204).end();
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to delete file" });
  }
});

// ── Rename ────────────────────────────────────────────────────────────────────

router.patch("/:id/rename", async (req: Request, res: Response) => {
  try {
    const { name } = req.body;
    if (!name) { res.status(400).json({ error: "name required" }); return; }
    const file = await store.updateAudioFile(String(req.params.id), { name });
    if (!file) { res.status(404).json({ error: "Not found" }); return; }
    res.json(serializeFile(file));
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to rename" });
  }
});

// ── Archive single ────────────────────────────────────────────────────────────

router.post("/:id/archive", async (req: Request, res: Response) => {
  try {
    const file = await store.getAudioFile(String(req.params.id));
    if (!file) { res.status(404).json({ error: "Not found" }); return; }
    const { identifier, title, description, accessKey, secretKey } = req.body;
    if (!identifier || !title) { res.status(400).json({ error: "identifier and title required" }); return; }
    const identifierError = validateArchiveIdentifier(identifier);
    if (identifierError) { res.status(400).json({ error: identifierError }); return; }
    const { ak, sk } = await resolveArchiveKeys(accessKey, secretKey);
    if (!ak || !sk) { res.status(400).json({ error: "Archive.org API keys not configured." }); return; }

    await store.updateAudioFile(String(req.params.id), {
      archiveStatus: "uploading",
      archiveProgress: 0,
      archiveIdentifier: identifier,
      archiveError: null,
    });

    setImmediate(() =>
      uploadFileToArchive(String(req.params.id), file.filePath, file.name, identifier, title, description ?? "", ak, sk, true)
        .catch(e => logger.error({ err: e }, "Archive upload error"))
    );

    res.json({ fileId: req.params.id, status: "uploading", progress: 0, url: null, error: null });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to start archive upload" });
  }
});

// ── Archive status ────────────────────────────────────────────────────────────

router.get("/:id/archive-status", async (req: Request, res: Response) => {
  try {
    const file = await store.getAudioFile(String(req.params.id));
    if (!file) { res.status(404).json({ error: "Not found" }); return; }
    res.json({ fileId: req.params.id, status: file.archiveStatus ?? "idle", progress: file.archiveProgress ?? null, url: file.archiveUrl ?? null });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to get archive status" });
  }
});

// ── Archive helpers ───────────────────────────────────────────────────────────

async function resolveArchiveKeys(providedAccessKey?: string, providedSecretKey?: string) {
  const row = await store.getSettings();
  if (row?.archiveAccessKey && row?.archiveSecretKey) {
    return { ak: decryptSetting(row.archiveAccessKey), sk: decryptSetting(row.archiveSecretKey) };
  }
  const legacy = readSettings();
  return {
    ak: legacy.archiveAccessKey || providedAccessKey || "",
    sk: legacy.archiveSecretKey || providedSecretKey || "",
  };
}

function validateArchiveIdentifier(identifier: string): string | null {
  if (!/^[a-z0-9][a-z0-9-]{2,99}$/.test(identifier)) {
    return "Archive identifier must be 3–100 characters using lowercase letters, numbers, and dashes.";
  }
  if (identifier === "test") {
    return "The Archive.org identifier “test” is unavailable. Choose a unique identifier such as kitabsawt-book-2026.";
  }
  return null;
}

function archiveMeta(value: string): string {
  if (/^[\x00-\x7F]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

async function uploadFileToArchive(
  fileId: string, filePath: string, fileName: string,
  identifier: string, title: string, description: string,
  accessKey: string, secretKey: string, isFirst: boolean,
): Promise<boolean> {
  try {
    if (!fs.existsSync(filePath)) throw new Error(`File not found: ${filePath}`);
    const stats = fs.statSync(filePath);
    const uploadUrl = `https://s3.us.archive.org/${identifier}/${encodeURIComponent(fileName)}`;
    const digest = await getFileMd5(filePath);
    const isZip = fileName.toLowerCase().endsWith(".zip");
    const contentType = isZip ? "application/zip" : "audio/mpeg";
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "Content-Length": String(stats.size),
      "Content-MD5": digest.base64,
      "Authorization": `LOW ${accessKey}:${secretKey}`,
      "x-amz-auto-make-bucket": "1",
    };
    if (isFirst) {
      headers["x-archive-meta-mediatype"] = isZip ? "data" : "audio";
      headers["x-archive-meta-title"] = archiveMeta(title);
      if (description) headers["x-archive-meta-description"] = archiveMeta(description);
      headers["x-archive-meta01-collection"] = isZip ? "opensource" : "opensource_audio";
    }

    await store.updateAudioFile(fileId, {
      archiveStatus: "uploading",
      archiveProgress: 5,
      archiveError: null,
    });

    let uploaded = false;
    let lastUploadError = "";
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        // A new stream is required for every retry because fetch consumes the body.
        const response = await fetch(uploadUrl, {
          method: "PUT",
          headers,
          body: fs.createReadStream(filePath) as any,
          // @ts-ignore Node fetch requires this for streaming request bodies.
          duplex: "half",
        });
        if (response.ok) {
          uploaded = true;
          break;
        }
        const body = await response.text().catch(() => "");
        lastUploadError = `Archive.org ${response.status}: ${body.substring(0, 300)}`;
        // Archive.org can commit the object and then return a 500 while the
        // item-level bucket lock is being finalized. Reconcile before retrying
        // so a successful upload is never reported as failed.
        try {
          await verifyArchiveObject(uploadUrl, accessKey, secretKey, stats.size, digest.hex);
          uploaded = true;
          break;
        } catch {
          // The object is not complete yet; retry the PUT with a fresh stream.
        }
        if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
          break;
        }
      } catch (err) {
        lastUploadError = err instanceof Error ? err.message : String(err);
      }
      if (attempt < 3) await delay(attempt * 1500);
    }

    if (!uploaded) throw new Error(lastUploadError || "Archive.org upload failed");

    await store.updateAudioFile(fileId, { archiveProgress: 90 });

    await verifyArchiveObject(uploadUrl, accessKey, secretKey, stats.size, digest.hex);

    const archiveUrl = `https://archive.org/details/${identifier}`;
    await store.updateAudioFile(fileId, {
      archiveStatus: "done",
      archiveProgress: 100,
      archiveUrl,
      archiveError: null,
    });
    return true;
  } catch (err) {
    logger.error({ fileId, err }, "Archive upload failed");
    const message = err instanceof Error ? err.message : String(err);
    await store.updateAudioFile(fileId, {
      archiveStatus: "failed",
      archiveProgress: null,
      archiveError: message.slice(0, 1000),
    });
    return false;
  }
}

async function uploadBatchToArchive(
  files: AudioFile[],
  identifier: string, title: string, description: string,
  accessKey: string, secretKey: string,
) {
  let isFirst = true;
  const archiveUrl = `https://archive.org/details/${identifier}`;
  // Stable ordering makes retries and the first metadata-bearing object deterministic.
  const orderedFiles = [...files].sort((a, b) => a.name.localeCompare(b.name));
  for (const file of orderedFiles) {
    const uploaded = await uploadFileToArchive(
      file.id, file.filePath, file.name, identifier, title, description,
      accessKey, secretKey, isFirst,
    );
    if (uploaded) {
      isFirst = false;
      try { await store.updateAudioFile(file.id, { archiveUrl }); } catch { /* ignore */ }
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

const UPLOADS_DIR = path.join(process.cwd(), "data", "uploads");

async function findCleanupCandidates(olderThanDays: number): Promise<Array<{ filePath: string; size: number }>> {
  const cutoff = Date.now() - olderThanDays * 24 * 60 * 60 * 1000;
  const [libraryFiles, jobs] = await Promise.all([
    store.listAudioFiles(),
    store.listJobs(),
  ]);
  const protectedPaths = new Set(
    jobs
      .filter(job => ["queued", "running", "extracting", "formatting", "converting", "packaging"].includes(job.status))
      .map(job => job.sourceFilePath)
      .filter((filePath): filePath is string => Boolean(filePath))
      .map(filePath => path.resolve(filePath)),
  );
  const libraryPaths = new Set(libraryFiles.map(file => path.resolve(file.filePath)));
  const candidates: Array<{ filePath: string; size: number }> = [];

  for (const directory of [UPLOADS_DIR, OUTPUT_DIR]) {
    if (!fs.existsSync(directory)) continue;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !/\.(txt|mp3)$/i.test(entry.name)) continue;
      const filePath = path.resolve(directory, entry.name);
      if (protectedPaths.has(filePath) || libraryPaths.has(filePath)) continue;
      const stat = fs.statSync(filePath);
      if (stat.mtimeMs < cutoff) candidates.push({ filePath, size: stat.size });
    }
  }
  return candidates;
}

async function getFileMd5(filePath: string): Promise<{ hex: string; base64: string }> {
  return new Promise((resolve, reject) => {
    const hash = createHash("md5");
    const stream = fs.createReadStream(filePath);
    stream.on("data", chunk => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => {
      const digest = hash.digest();
      resolve({ hex: digest.toString("hex"), base64: digest.toString("base64") });
    });
  });
}

async function verifyArchiveObject(
  uploadUrl: string,
  accessKey: string,
  secretKey: string,
  expectedSize: number,
  expectedMd5: string,
): Promise<void> {
  let lastError = "Remote verification failed";
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const response = await fetch(uploadUrl, {
        method: "HEAD",
        headers: {
          "Authorization": `LOW ${accessKey}:${secretKey}`,
          "x-amz-auto-make-bucket": "1",
        },
      });
      if (!response.ok) {
        lastError = `Archive.org verification returned ${response.status}`;
      } else {
        const remoteLength = Number(response.headers.get("content-length"));
        if (!Number.isFinite(remoteLength) || remoteLength !== expectedSize) {
          throw new Error(`Archive.org size mismatch: expected ${expectedSize}, received ${response.headers.get("content-length") ?? "unknown"}`);
        }
        const remoteEtag = response.headers.get("etag")?.replace(/^"|"$/g, "").toLowerCase();
        // A normal single-object PUT has an MD5 ETag. Multipart-style ETags are
        // not comparable, but Content-MD5 above still made the upload atomic.
        if (remoteEtag && !remoteEtag.includes("-") && remoteEtag !== expectedMd5) {
          throw new Error(`Archive.org checksum mismatch: expected ${expectedMd5}, received ${remoteEtag}`);
        }
        return;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    if (attempt < 4) await delay(attempt * 1500);
  }
  throw new Error(lastError);
}

// ── Serialization ─────────────────────────────────────────────────────────────

function serializeFile(file: AudioFile) {
  return {
    id: file.id,
    name: file.name,
    size: file.size ?? 0,
    createdAt: file.createdAt.toISOString(),
    type: file.type ?? "mp3",
    jobId: file.jobId ?? null,
    archiveStatus: file.archiveStatus ?? "idle",
    archiveUrl: file.archiveUrl ?? null,
    archiveProgress: file.archiveProgress ?? null,
    archiveError: file.archiveError ?? null,
  };
}

export default router;

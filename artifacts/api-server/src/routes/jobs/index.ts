import { Router, Request, Response } from "express";
import multer from "multer";
import { v4 as uuidv4 } from "uuid";
import { db, jobsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { startJob, cancelJob, UPLOADS_DIR, getQueueStatus } from "../../lib/jobRunner";
import * as path from "path";
import * as fs from "fs";

const router = Router();

const storage = multer.diskStorage({
  destination: UPLOADS_DIR,
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `${uuidv4()}${ext}`);
  },
});
const upload = multer({ storage, limits: { fileSize: 500 * 1024 * 1024 } });

router.get("/", async (req: Request, res: Response) => {
  try {
    const jobs = await db.select().from(jobsTable).orderBy(jobsTable.createdAt);
    res.json(jobs.map(serializeJob));
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to list jobs" });
  }
});

router.get("/queue-status", async (_req: Request, res: Response) => {
  try {
    res.json(getQueueStatus());
  } catch (err) {
    res.status(500).json({ error: "Failed to get queue status" });
  }
});

function autoTitle(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.slice(0, 20) + (clean.length > 20 ? "..." : "");
}

router.post("/", async (req: Request, res: Response) => {
  try {
    const { title, text, options } = req.body;
    if (!text || !options) {
      res.status(400).json({ error: "text and options are required" });
      return;
    }
    const id = uuidv4();
    const jobTitle = (title && title.trim()) ? title.trim() : autoTitle(text);
    const [job] = await db
      .insert(jobsTable)
      .values({
        id,
        title: jobTitle,
        status: "queued",
        sourceType: "text",
        sourceText: text,
        options,
        outputFileIds: [],
        resumeOffset: 0,
        pipelineStage: "extracting",
      })
      .returning();

    setImmediate(() => startJob(id));
    res.status(201).json(serializeJob(job));
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to create job" });
  }
});

router.post("/upload", upload.array("files", 100), async (req: Request, res: Response) => {
  try {
    const files = req.files as Express.Multer.File[] | undefined;
    if (!files || files.length === 0) {
      res.status(400).json({ error: "No files uploaded" });
      return;
    }
    const optionsRaw = req.body.options;
    let options: Record<string, unknown> = {};
    try {
      options = JSON.parse(optionsRaw);
    } catch {
      res.status(400).json({ error: "Invalid options JSON" });
      return;
    }
    const requestedTitle = typeof req.body.title === "string" ? req.body.title.trim() : "";

    function decodeFilename(str: string): string {
      try {
        const buf = Buffer.from(str, "latin1");
        const utf8 = buf.toString("utf8");
        if (utf8 !== str && /[\u0600-\u06FF]/.test(utf8)) return utf8;
      } catch { /* ignore */ }
      return str;
    }

    const createdJobs: ReturnType<typeof serializeJob>[] = [];
    const failedFiles: { name: string; reason: string }[] = [];

    for (const file of files) {
      const ext = path.extname(file.originalname).toLowerCase();
      if (ext !== ".txt") {
        failedFiles.push({ name: file.originalname, reason: `Unsupported type "${ext}"` });
        fs.unlinkSync(file.path);
        continue;
      }

      // Validate UTF-8 encoding
      const raw = fs.readFileSync(file.path);
      let isUtf8 = true;
      try {
        const asUtf8 = raw.toString("utf8");
        if (asUtf8.includes("\uFFFD")) isUtf8 = false;
      } catch {
        isUtf8 = false;
      }
      if (!isUtf8) {
        failedFiles.push({ name: file.originalname, reason: "Not valid UTF-8" });
        fs.unlinkSync(file.path);
        continue;
      }

      const id = uuidv4();
      const decodedName = decodeFilename(file.originalname);
      const lastDot = decodedName.lastIndexOf(".");
      const fileTitle = lastDot > 0 ? decodedName.slice(0, lastDot) : decodedName;
      const title = requestedTitle || fileTitle;
      const [job] = await db
        .insert(jobsTable)
        .values({
          id,
          title,
          status: "queued",
          sourceType: "upload",
          sourceFilePath: file.path,
          sourceFileName: file.originalname,
          options,
          outputFileIds: [],
          resumeOffset: 0,
          pipelineStage: "extracting",
        })
        .returning();

      createdJobs.push(serializeJob(job));
      setImmediate(() => startJob(id));
    }

    res.status(201).json({
      jobs: createdJobs,
      failed: failedFiles,
      count: createdJobs.length,
    });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to upload jobs" });
  }
});

router.get("/:id", async (req: Request, res: Response) => {
  try {
    const [job] = await db.select().from(jobsTable).where(eq(jobsTable.id, String(req.params.id)));
    if (!job) { res.status(404).json({ error: "Not found" }); return; }
    res.json(serializeJob(job));
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to get job" });
  }
});

router.delete("/:id", async (req: Request, res: Response) => {
  try {
    cancelJob(String(req.params.id));
    await db.delete(jobsTable).where(eq(jobsTable.id, String(req.params.id)));
    res.status(204).end();
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to delete job" });
  }
});

router.post("/:id/cancel", async (req: Request, res: Response) => {
  try {
    cancelJob(String(req.params.id));
    await db.update(jobsTable).set({ status: "cancelled", updatedAt: new Date() }).where(eq(jobsTable.id, String(req.params.id)));
    const [job] = await db.select().from(jobsTable).where(eq(jobsTable.id, String(req.params.id)));
    if (!job) { res.status(404).json({ error: "Not found" }); return; }
    res.json(serializeJob(job));
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to cancel job" });
  }
});

router.post("/:id/resume", async (req: Request, res: Response) => {
  try {
    const [job] = await db.select().from(jobsTable).where(eq(jobsTable.id, String(req.params.id)));
    if (!job) { res.status(404).json({ error: "Not found" }); return; }
    await db.update(jobsTable).set({ status: "queued", updatedAt: new Date() }).where(eq(jobsTable.id, String(req.params.id)));
    const [updated] = await db.select().from(jobsTable).where(eq(jobsTable.id, String(req.params.id)));
    setImmediate(() => startJob(String(req.params.id)));
    res.json(serializeJob(updated));
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to resume job" });
  }
});

function serializeJob(job: typeof jobsTable.$inferSelect) {
  return {
    id: job.id,
    title: job.title,
    status: job.status,
    progress: job.progress ?? null,
    totalPages: job.totalPages ?? null,
    processedPages: job.processedPages ?? null,
    estimatedSecondsLeft: job.estimatedSecondsLeft ?? null,
    currentOperation: job.currentOperation ?? null,
    errorMessage: job.errorMessage ?? null,
    createdAt: job.createdAt.toISOString(),
    updatedAt: job.updatedAt ? job.updatedAt.toISOString() : null,
    options: job.options,
    sourceType: job.sourceType ?? null,
    outputFileIds: job.outputFileIds ?? [],
  };
}

export default router;

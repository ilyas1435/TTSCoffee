import { Router, type IRouter } from "express";
import healthRouter from "./health";
import voicesRouter from "./voices";
import jobsRouter from "./jobs";
import filesRouter from "./files";
import settingsRouter from "./settings";
import logsRouter from "./logs";
import { audioFilesTable, db } from "@workspace/db";
import { eq } from "drizzle-orm";
import * as fs from "fs";

const router: IRouter = Router();

router.use(healthRouter);
router.use("/voices", voicesRouter);
router.use("/jobs", jobsRouter);
router.use("/files", filesRouter);
router.use("/settings", settingsRouter);
router.use("/logs", logsRouter);

// Stream endpoint — supports Range requests for HTML5 audio seeking
router.get("/files/:id/stream", async (req, res) => {
  try {
    const [file] = await db.select().from(audioFilesTable).where(eq(audioFilesTable.id, String(req.params.id)));
    if (!file || !fs.existsSync(file.filePath)) {
      res.status(404).json({ error: "File not found" });
      return;
    }

    const stat = fs.statSync(file.filePath);
    const size = stat.size;
    const contentType = file.type === "zip" ? "application/zip" : file.type === "txt" ? "text/plain" : "audio/mpeg";
    const range = req.headers.range;

    if (range) {
      const parts = range.replace(/bytes=/, "").split("-");
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : size - 1;
      const chunkSize = end - start + 1;

      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${size}`,
        "Accept-Ranges": "bytes",
        "Content-Length": chunkSize,
        "Content-Type": contentType,
      });
      fs.createReadStream(file.filePath, { start, end }).pipe(res);
    } else {
      res.writeHead(200, {
        "Content-Length": size,
        "Content-Type": contentType,
        "Accept-Ranges": "bytes",
        "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      });
      fs.createReadStream(file.filePath).pipe(res);
    }
  } catch (err) {
    res.status(500).json({ error: "Stream failed" });
  }
});

// Download endpoint (forces download)
router.get("/files/:id/download", async (req, res) => {
  try {
    const [file] = await db.select().from(audioFilesTable).where(eq(audioFilesTable.id, String(req.params.id)));
    if (!file || !fs.existsSync(file.filePath)) {
      res.status(404).json({ error: "File not found" });
      return;
    }
    const contentType = file.type === "zip" ? "application/zip" : file.type === "txt" ? "text/plain" : "audio/mpeg";
    res.setHeader("Content-Type", contentType);
    res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`);
    res.setHeader("Content-Length", String(file.size));
    fs.createReadStream(file.filePath).pipe(res);
  } catch (err) {
    res.status(500).json({ error: "Download failed" });
  }
});

// Storage stats
router.get("/storage", async (_req, res) => {
  try {
    const files = await db.select().from(audioFilesTable);
    const totalBytes = files.reduce((acc, f) => acc + (f.size ?? 0), 0);
    res.json({ totalBytes, fileCount: files.length });
  } catch (err) {
    res.status(500).json({ error: "Failed to get storage stats" });
  }
});

export default router;

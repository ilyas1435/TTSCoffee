import { Router, Request, Response } from "express";
import { store } from "@workspace/json-store";

const router = Router();

router.get("/", async (req: Request, res: Response) => {
  try {
    const limit = Math.min(200, parseInt(String(req.query.limit ?? "50"), 10));
    const source = req.query.source as string | undefined;
    const level = req.query.level as string | undefined;

    const rows = await store.listActivityLogs({ source, level, limit });

    res.json(rows.map(r => ({
      id: r.id,
      level: r.level,
      source: r.source,
      message: r.message,
      details: r.details ?? null,
      jobId: r.jobId ?? null,
      createdAt: r.createdAt.toISOString(),
    })));
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch logs" });
  }
});

router.delete("/", async (_req: Request, res: Response) => {
  try {
    await store.clearActivityLogs();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: "Failed to clear logs" });
  }
});

export default router;

import { Router, Request, Response } from "express";
import { db, activityLogsTable } from "@workspace/db";
import { desc, eq, sql, and } from "drizzle-orm";

const router = Router();

router.get("/", async (req: Request, res: Response) => {
  try {
    const limit = Math.min(200, parseInt(String(req.query.limit ?? "50"), 10));
    const source = req.query.source as string | undefined;
    const level = req.query.level as string | undefined;

    const conditions = [];
    if (source) conditions.push(eq(activityLogsTable.source, source));
    if (level) conditions.push(eq(activityLogsTable.level, level));

    const rows = await db.select()
      .from(activityLogsTable)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(activityLogsTable.createdAt))
      .limit(limit);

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
    await db.delete(activityLogsTable);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: "Failed to clear logs" });
  }
});

export default router;

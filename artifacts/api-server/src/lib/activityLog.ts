import { db, activityLogsTable } from "@workspace/db";

export async function logActivity(
  level: "info" | "warn" | "error",
  source: string,
  message: string,
  details?: string,
  jobId?: string
) {
  try {
    await db.insert(activityLogsTable).values({
      level,
      source,
      message,
      details: details ?? null,
      jobId: jobId ?? null,
    });
  } catch {
    // Never let logging crash the app
  }
}

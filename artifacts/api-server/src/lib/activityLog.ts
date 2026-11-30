import { store } from "@workspace/json-store";

export async function logActivity(
  level: "info" | "warn" | "error",
  source: string,
  message: string,
  details?: string,
  jobId?: string
) {
  try {
    await store.appendActivityLog({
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

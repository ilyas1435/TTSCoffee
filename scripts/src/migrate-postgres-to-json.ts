import { existsSync, statSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { JsonStore, type StoreSnapshot } from "@workspace/json-store";

const { Pool } = pg;

function existsAsFile(filePath: string | null): boolean {
  if (!filePath) return false;
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

async function migrate(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is required only for this one-time PostgreSQL import.");
  }

  const targetPath = path.resolve(
    process.env.APP_STATE_FILE ?? path.join("artifacts", "api-server", "data", "app-state.json"),
  );
  if (existsSync(targetPath)) {
    throw new Error(`Refusing to overwrite existing JSON data at ${targetPath}.`);
  }

  const pool = new Pool({ connectionString });
  const client = await pool.connect();
  try {
    await client.query("BEGIN TRANSACTION READ ONLY");
    const jobsResult = await client.query(`
      SELECT id, title, status, progress, total_pages AS "totalPages",
        processed_pages AS "processedPages",
        estimated_seconds_left AS "estimatedSecondsLeft",
        current_operation AS "currentOperation", error_message AS "errorMessage",
        created_at AS "createdAt", updated_at AS "updatedAt", options,
        output_file_ids AS "outputFileIds", source_type AS "sourceType",
        source_text AS "sourceText", source_url AS "sourceUrl",
        source_file_path AS "sourceFilePath", source_file_name AS "sourceFileName",
        resume_offset AS "resumeOffset", pipeline_stage AS "pipelineStage"
      FROM jobs ORDER BY created_at ASC
    `);
    const filesResult = await client.query(`
      SELECT id, name, size, created_at AS "createdAt", type,
        job_id AS "jobId", file_path AS "filePath",
        archive_status AS "archiveStatus", archive_url AS "archiveUrl",
        archive_progress AS "archiveProgress", archive_identifier AS "archiveIdentifier",
        archive_error AS "archiveError"
      FROM audio_files ORDER BY created_at ASC
    `);
    // Do not select the encrypted Archive.org credential columns. They must
    // be entered again through settings and remain encrypted in the JSON file.
    const settingsResult = await client.query(`
      SELECT id, conversion_options AS "conversionOptions",
        gemini_language AS "geminiLanguage", updated_at AS "updatedAt"
      FROM settings
    `);
    const logsResult = await client.query(`
      SELECT id, level, source, message, details, job_id AS "jobId",
        created_at AS "createdAt"
      FROM activity_logs ORDER BY id ASC
    `);
    await client.query("COMMIT");

    const files = filesResult.rows
      .filter((file) => existsAsFile(file.filePath))
      .map((file) => ({ ...file, size: Number(file.size) }));
    const fileIds = new Set(files.map((file) => file.id));
    let missingSources = 0;
    const jobs = jobsResult.rows.map((job) => {
      let sourceFilePath = job.sourceFilePath as string | null;
      let sourceFileName = job.sourceFileName as string | null;
      let status = job.status as string;
      let errorMessage = job.errorMessage as string | null;
      if (job.sourceType === "upload" && sourceFilePath && !existsAsFile(sourceFilePath)) {
        missingSources++;
        sourceFilePath = null;
        sourceFileName = null;
        if (["queued", "extracting", "formatting", "converting", "packaging"].includes(status)) {
          status = "failed";
          errorMessage = "The uploaded source file was missing during the JSON migration; upload it again to resume.";
        }
      }
      return {
        ...job,
        status,
        errorMessage,
        sourceFilePath,
        sourceFileName,
        outputFileIds: (job.outputFileIds ?? []).filter((id: string) => fileIds.has(id)),
      };
    });

    const now = new Date();
    const settings = settingsResult.rows.map((row) => ({
      ...row,
      conversionOptions: row.conversionOptions ?? {},
      geminiLanguage: row.geminiLanguage ?? "ar",
      archiveAccessKey: null,
      archiveSecretKey: null,
    }));
    if (!settings.length) {
      settings.push({
        id: "default",
        conversionOptions: {},
        geminiLanguage: "ar",
        archiveAccessKey: null,
        archiveSecretKey: null,
        updatedAt: now,
      });
    }

    const snapshot: StoreSnapshot = {
      version: 1,
      jobs,
      audioFiles: files,
      settings,
      activityLogs: logsResult.rows,
      nextActivityLogId: Math.max(0, ...logsResult.rows.map((log) => Number(log.id))) + 1,
    };
    await new JsonStore(targetPath).importSnapshot(snapshot);
    process.stdout.write(JSON.stringify({
      imported: {
        jobs: jobs.length,
        audioFiles: files.length,
        settings: settings.length,
        activityLogs: logsResult.rows.length,
      },
      skippedMissingAudioFiles: (filesResult.rowCount ?? 0) - files.length,
      jobsWithMissingUploads: missingSources,
      jsonFile: targetPath,
      postgresChanged: false,
      archiveCredentialsImported: false,
    }) + "\n");
  } finally {
    client.release();
    await pool.end();
  }
}

migrate().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});

import { pgTable, text, bigint, real, timestamp } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const audioFilesTable = pgTable("audio_files", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  // ZIP archives can exceed PostgreSQL's 32-bit integer limit (~2 GB).
  size: bigint("size", { mode: "number" }).notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  type: text("type").notNull().default("mp3"),
  jobId: text("job_id"),
  filePath: text("file_path").notNull(),
  archiveStatus: text("archive_status").notNull().default("idle"),
  archiveUrl: text("archive_url"),
  archiveProgress: real("archive_progress"),
  archiveIdentifier: text("archive_identifier"),
  archiveError: text("archive_error"),
});

export const insertAudioFileSchema = createInsertSchema(audioFilesTable).omit({ createdAt: true });
export type InsertAudioFile = z.infer<typeof insertAudioFileSchema>;
export type AudioFile = typeof audioFilesTable.$inferSelect;

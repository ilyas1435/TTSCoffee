import { pgTable, text, integer, real, timestamp, jsonb } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const jobsTable = pgTable("jobs", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  status: text("status").notNull().default("queued"),
  progress: real("progress"),
  totalPages: integer("total_pages"),
  processedPages: integer("processed_pages"),
  estimatedSecondsLeft: real("estimated_seconds_left"),
  currentOperation: text("current_operation"),
  errorMessage: text("error_message"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  options: jsonb("options").notNull(),
  outputFileIds: text("output_file_ids").array().notNull().default([]),
  sourceType: text("source_type").notNull().default("text"),
  sourceText: text("source_text"),
  sourceUrl: text("source_url"),
  sourceFilePath: text("source_file_path"),
  sourceFileName: text("source_file_name"),
  resumeOffset: integer("resume_offset").notNull().default(0),
  pipelineStage: text("pipeline_stage").notNull().default("extracting"),
});

export const insertJobSchema = createInsertSchema(jobsTable).omit({ createdAt: true, updatedAt: true });
export type InsertJob = z.infer<typeof insertJobSchema>;
export type Job = typeof jobsTable.$inferSelect;

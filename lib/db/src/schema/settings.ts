import { pgTable, text, jsonb, timestamp } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const settingsTable = pgTable("settings", {
  id: text("id").primaryKey().default("default"),
  conversionOptions: jsonb("conversion_options").notNull().default({}),
  geminiLanguage: text("gemini_language").notNull().default("ar"),
  // Archive.org credentials are encrypted before they are written here.
  archiveAccessKey: text("archive_access_key"),
  archiveSecretKey: text("archive_secret_key"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
});

export const insertSettingsSchema = createInsertSchema(settingsTable).omit({ updatedAt: true });
export type InsertSettings = z.infer<typeof insertSettingsSchema>;
export type Settings = typeof settingsTable.$inferSelect;

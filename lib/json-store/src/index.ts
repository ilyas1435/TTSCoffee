import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type {
  ActivityLog,
  AudioFile,
  Job,
  NewActivityLog,
  NewAudioFile,
  NewJob,
  Settings,
  StoreSnapshot,
} from "./models";

export type {
  ActivityLog,
  AudioFile,
  Job,
  NewActivityLog,
  NewAudioFile,
  NewJob,
  Settings,
  StoreSnapshot,
} from "./models";

const STORE_VERSION = 1 as const;

function emptySnapshot(): StoreSnapshot {
  return {
    version: STORE_VERSION,
    jobs: [],
    audioFiles: [],
    settings: [],
    activityLogs: [],
    nextActivityLogId: 1,
  };
}

function asDate(value: unknown, field: string): Date {
  const date = value instanceof Date ? value : new Date(String(value));
  if (!Number.isFinite(date.getTime())) throw new Error(`Invalid date in JSON store field ${field}`);
  return date;
}

function hydrateSnapshot(value: unknown): StoreSnapshot {
  if (!value || typeof value !== "object") throw new Error("JSON store must contain an object");
  const candidate = value as Partial<StoreSnapshot>;
  if (candidate.version !== STORE_VERSION) {
    throw new Error(`Unsupported JSON store version: ${String(candidate.version)}`);
  }
  if (!Array.isArray(candidate.jobs) || !Array.isArray(candidate.audioFiles) ||
      !Array.isArray(candidate.settings) || !Array.isArray(candidate.activityLogs)) {
    throw new Error("JSON store is missing one or more required collections");
  }

  const snapshot: StoreSnapshot = {
    version: STORE_VERSION,
    jobs: candidate.jobs.map((job) => ({
      ...job,
      createdAt: asDate(job.createdAt, "jobs.createdAt"),
      updatedAt: asDate(job.updatedAt, "jobs.updatedAt"),
    } as Job)),
    audioFiles: candidate.audioFiles.map((file) => ({
      ...file,
      createdAt: asDate(file.createdAt, "audioFiles.createdAt"),
    } as AudioFile)),
    settings: candidate.settings.map((setting) => ({
      ...setting,
      passwordHash: setting.passwordHash ?? null,
      passwordProtectionEnabled: setting.passwordProtectionEnabled ?? false,
      authSecret: setting.authSecret ?? null,
      updatedAt: asDate(setting.updatedAt, "settings.updatedAt"),
    } as Settings)),
    activityLogs: candidate.activityLogs.map((log) => ({
      ...log,
      createdAt: asDate(log.createdAt, "activityLogs.createdAt"),
    } as ActivityLog)),
    nextActivityLogId: Number(candidate.nextActivityLogId),
  };
  if (!Number.isSafeInteger(snapshot.nextActivityLogId) || snapshot.nextActivityLogId < 1) {
    snapshot.nextActivityLogId = Math.max(0, ...snapshot.activityLogs.map((log) => log.id)) + 1;
  }
  return snapshot;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

export class JsonStore {
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(readonly filePath = path.resolve(
    process.env.APP_STATE_FILE ?? path.join(process.cwd(), "data", "app-state.json"),
  )) {}

  private async load(): Promise<StoreSnapshot> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return emptySnapshot();
      throw err;
    }
    try {
      return hydrateSnapshot(JSON.parse(raw));
    } catch (err) {
      throw new Error(`Could not read JSON store at ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async persist(snapshot: StoreSnapshot): Promise<void> {
    const directory = path.dirname(this.filePath);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const handle = await fs.open(temporaryPath, "wx", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(snapshot)}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await fs.rename(temporaryPath, this.filePath);
      await fs.chmod(this.filePath, 0o600);
      const directoryHandle = await fs.open(directory, "r");
      try {
        await directoryHandle.sync();
      } finally {
        await directoryHandle.close();
      }
    } catch (err) {
      await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  private async read<T>(select: (snapshot: StoreSnapshot) => T): Promise<T> {
    await this.writeQueue;
    return clone(select(await this.load()));
  }

  private async mutate<T>(update: (snapshot: StoreSnapshot) => T): Promise<T> {
    const operation = this.writeQueue.then(async () => {
      const snapshot = await this.load();
      const result = update(snapshot);
      await this.persist(snapshot);
      return clone(result);
    });
    this.writeQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  async importSnapshot(value: StoreSnapshot): Promise<void> {
    const snapshot = hydrateSnapshot(value);
    const operation = this.writeQueue.then(async () => {
      try {
        await fs.access(this.filePath);
        throw new Error(`Refusing to overwrite existing JSON store at ${this.filePath}`);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      await this.persist(snapshot);
    });
    this.writeQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  getSnapshot(): Promise<StoreSnapshot> {
    return this.read((snapshot) => snapshot);
  }

  listJobs(): Promise<Job[]> {
    return this.read((snapshot) => [...snapshot.jobs].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()));
  }

  getJob(id: string): Promise<Job | undefined> {
    return this.read((snapshot) => snapshot.jobs.find((job) => job.id === id));
  }

  listJobsByStatus(statuses: string[]): Promise<Job[]> {
    const allowed = new Set(statuses);
    return this.read((snapshot) => snapshot.jobs.filter((job) => allowed.has(job.status)));
  }

  createJob(input: NewJob): Promise<Job> {
    return this.mutate((snapshot) => {
      if (snapshot.jobs.some((job) => job.id === input.id)) throw new Error(`Job ${input.id} already exists`);
      const now = new Date();
      const job: Job = {
        id: input.id,
        title: input.title,
        status: input.status ?? "queued",
        progress: input.progress ?? null,
        totalPages: input.totalPages ?? null,
        processedPages: input.processedPages ?? null,
        estimatedSecondsLeft: input.estimatedSecondsLeft ?? null,
        currentOperation: input.currentOperation ?? null,
        errorMessage: input.errorMessage ?? null,
        createdAt: input.createdAt ?? now,
        updatedAt: input.updatedAt ?? now,
        options: input.options,
        outputFileIds: input.outputFileIds ?? [],
        sourceType: input.sourceType ?? "text",
        sourceText: input.sourceText ?? null,
        sourceUrl: input.sourceUrl ?? null,
        sourceFilePath: input.sourceFilePath ?? null,
        sourceFileName: input.sourceFileName ?? null,
        resumeOffset: input.resumeOffset ?? 0,
        pipelineStage: input.pipelineStage ?? "extracting",
      };
      snapshot.jobs.push(job);
      return job;
    });
  }

  updateJob(id: string, patch: Partial<Job>): Promise<Job | undefined> {
    return this.mutate((snapshot) => {
      const job = snapshot.jobs.find((item) => item.id === id);
      if (!job) return undefined;
      Object.assign(job, patch, { updatedAt: patch.updatedAt ?? new Date() });
      return job;
    });
  }

  async deleteJob(id: string): Promise<void> {
    await this.mutate((snapshot) => {
      snapshot.jobs = snapshot.jobs.filter((job) => job.id !== id);
    });
  }

  listAudioFiles(): Promise<AudioFile[]> {
    return this.read((snapshot) => [...snapshot.audioFiles].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()));
  }

  getAudioFile(id: string): Promise<AudioFile | undefined> {
    return this.read((snapshot) => snapshot.audioFiles.find((file) => file.id === id));
  }

  getAudioFilesByIds(ids: string[]): Promise<AudioFile[]> {
    const idSet = new Set(ids);
    return this.read((snapshot) => snapshot.audioFiles.filter((file) => idSet.has(file.id)));
  }

  getAudioFilesByJobId(jobId: string): Promise<AudioFile[]> {
    return this.read((snapshot) => snapshot.audioFiles.filter((file) => file.jobId === jobId));
  }

  createAudioFile(input: NewAudioFile): Promise<AudioFile> {
    return this.mutate((snapshot) => {
      if (snapshot.audioFiles.some((file) => file.id === input.id)) throw new Error(`Audio file ${input.id} already exists`);
      const file: AudioFile = {
        id: input.id,
        name: input.name,
        size: input.size ?? 0,
        createdAt: input.createdAt ?? new Date(),
        type: input.type ?? "mp3",
        jobId: input.jobId ?? null,
        filePath: input.filePath,
        archiveStatus: input.archiveStatus ?? "idle",
        archiveUrl: input.archiveUrl ?? null,
        archiveProgress: input.archiveProgress ?? null,
        archiveIdentifier: input.archiveIdentifier ?? null,
        archiveError: input.archiveError ?? null,
      };
      snapshot.audioFiles.push(file);
      return file;
    });
  }

  updateAudioFile(id: string, patch: Partial<AudioFile>): Promise<AudioFile | undefined> {
    return this.mutate((snapshot) => {
      const file = snapshot.audioFiles.find((item) => item.id === id);
      if (!file) return undefined;
      Object.assign(file, patch);
      return file;
    });
  }

  updateAudioFiles(ids: string[], patch: Partial<AudioFile>): Promise<AudioFile[]> {
    const idSet = new Set(ids);
    return this.mutate((snapshot) => {
      const updated: AudioFile[] = [];
      for (const file of snapshot.audioFiles) {
        if (idSet.has(file.id)) {
          Object.assign(file, patch);
          updated.push(file);
        }
      }
      return updated;
    });
  }

  async deleteAudioFiles(ids?: string[]): Promise<void> {
    await this.mutate((snapshot) => {
      if (ids === undefined) {
        snapshot.audioFiles = [];
        return;
      }
      const idSet = new Set(ids);
      snapshot.audioFiles = snapshot.audioFiles.filter((file) => !idSet.has(file.id));
    });
  }

  getSettings(): Promise<Settings | undefined> {
    return this.read((snapshot) => snapshot.settings.find((setting) => setting.id === "default"));
  }

  upsertSettings(patch: Partial<Settings>): Promise<Settings> {
    return this.mutate((snapshot) => {
      let setting = snapshot.settings.find((item) => item.id === "default");
      if (!setting) {
        setting = {
          id: "default",
          conversionOptions: {},
          geminiLanguage: "ar",
          archiveAccessKey: null,
          archiveSecretKey: null,
          passwordHash: null,
          passwordProtectionEnabled: false,
          authSecret: null,
          updatedAt: new Date(),
        };
        snapshot.settings.push(setting);
      }
      Object.assign(setting, patch, { id: "default", updatedAt: patch.updatedAt ?? new Date() });
      return setting;
    });
  }

  listActivityLogs(filters: { source?: string; level?: string; limit: number }): Promise<ActivityLog[]> {
    return this.read((snapshot) => snapshot.activityLogs
      .filter((log) => (!filters.source || log.source === filters.source) && (!filters.level || log.level === filters.level))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, filters.limit));
  }

  appendActivityLog(input: NewActivityLog): Promise<ActivityLog> {
    return this.mutate((snapshot) => {
      const log: ActivityLog = {
        id: snapshot.nextActivityLogId++,
        level: input.level,
        source: input.source,
        message: input.message,
        details: input.details ?? null,
        jobId: input.jobId ?? null,
        createdAt: input.createdAt ?? new Date(),
      };
      snapshot.activityLogs.push(log);
      return log;
    });
  }

  async clearActivityLogs(): Promise<void> {
    await this.mutate((snapshot) => {
      snapshot.activityLogs = [];
      snapshot.nextActivityLogId = 1;
    });
  }
}

export const store = new JsonStore();

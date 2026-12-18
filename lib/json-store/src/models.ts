export interface Job {
  id: string;
  title: string;
  status: string;
  progress: number | null;
  totalPages: number | null;
  processedPages: number | null;
  estimatedSecondsLeft: number | null;
  currentOperation: string | null;
  errorMessage: string | null;
  createdAt: Date;
  updatedAt: Date;
  options: Record<string, unknown>;
  outputFileIds: string[];
  sourceType: string;
  sourceText: string | null;
  sourceUrl: string | null;
  sourceFilePath: string | null;
  sourceFileName: string | null;
  resumeOffset: number;
  pipelineStage: string;
}

export interface AudioFile {
  id: string;
  name: string;
  size: number;
  createdAt: Date;
  type: string;
  jobId: string | null;
  filePath: string;
  archiveStatus: string;
  archiveUrl: string | null;
  archiveProgress: number | null;
  archiveIdentifier: string | null;
  archiveError: string | null;
}

export interface Settings {
  id: string;
  conversionOptions: Record<string, unknown>;
  geminiLanguage: string;
  /** Encrypted with SESSION_SECRET; never stored as plaintext in the JSON file. */
  archiveAccessKey: string | null;
  /** Encrypted with SESSION_SECRET; never stored as plaintext in the JSON file. */
  archiveSecretKey: string | null;
  /** Scrypt hash of the website password, or null when no password is set. */
  passwordHash: string | null;
  /** Whether visitors must sign in with the password. */
  passwordProtectionEnabled: boolean;
  /** Random secret used to sign login cookies. */
  authSecret: string | null;
  updatedAt: Date;
}

export interface ActivityLog {
  id: number;
  level: string;
  source: string;
  message: string;
  details: string | null;
  jobId: string | null;
  createdAt: Date;
}

export interface StoreSnapshot {
  version: 1;
  jobs: Job[];
  audioFiles: AudioFile[];
  settings: Settings[];
  activityLogs: ActivityLog[];
  nextActivityLogId: number;
}

export type NewJob = Pick<Job, "id" | "title" | "options"> & Partial<Omit<Job, "id" | "title" | "options">>;
export type NewAudioFile = Pick<AudioFile, "id" | "name" | "filePath"> & Partial<Omit<AudioFile, "id" | "name" | "filePath">>;
export type NewActivityLog = Pick<ActivityLog, "level" | "source" | "message"> & Partial<Pick<ActivityLog, "details" | "jobId" | "createdAt">>;

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { JsonStore } from "../src/index";

async function withStore(run: (store: JsonStore, filePath: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "kitabsawt-json-store-"));
  const filePath = path.join(directory, "app-state.json");
  try {
    await run(new JsonStore(filePath), filePath);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("serializes concurrent writes without dropping jobs", async () => {
  await withStore(async (store) => {
    await Promise.all(Array.from({ length: 20 }, (_, index) => store.createJob({
      id: `job-${index}`,
      title: `Job ${index}`,
      options: {},
    })));
    assert.equal((await store.listJobs()).length, 20);
  });
});

test("restores dates and encrypted settings after restart", async () => {
  await withStore(async (store, filePath) => {
    const createdAt = new Date("2026-01-01T12:00:00.000Z");
    await store.createJob({ id: "job-1", title: "Book", options: {}, createdAt });
    await store.upsertSettings({
      archiveAccessKey: "v1:encrypted-access",
      archiveSecretKey: "v1:encrypted-secret",
    });

    const restarted = new JsonStore(filePath);
    const job = await restarted.getJob("job-1");
    const settings = await restarted.getSettings();
    assert.equal(job?.createdAt.toISOString(), createdAt.toISOString());
    assert.equal(settings?.archiveAccessKey, "v1:encrypted-access");
    assert.equal(settings?.archiveSecretKey, "v1:encrypted-secret");

    const raw = await readFile(filePath, "utf8");
    assert.match(raw, /v1:encrypted-access/);
    assert.equal((await stat(filePath)).mode & 0o777, 0o600);
  });
});

test("refuses to overwrite an existing store during migration", async () => {
  await withStore(async (store) => {
    await store.createJob({ id: "existing", title: "Existing", options: {} });
    await assert.rejects(
      store.importSnapshot({
        version: 1,
        jobs: [],
        audioFiles: [],
        settings: [],
        activityLogs: [],
        nextActivityLogId: 1,
      }),
      /Refusing to overwrite existing JSON store/,
    );
  });
});

test("fails explicitly for corrupt JSON instead of resetting data", async () => {
  await withStore(async (store, filePath) => {
    await writeFile(filePath, "{broken", { mode: 0o600 });
    await assert.rejects(store.getSnapshot(), /Could not read JSON store/);
  });
});

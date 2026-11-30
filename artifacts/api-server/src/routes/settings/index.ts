import { Router, Request, Response } from "express";
import { db, settingsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { decryptSetting, encryptSetting, readSettings, writeSettings } from "../../lib/settings";

const router = Router();

async function readArchiveCredentials() {
  const [row] = await db.select({
    archiveAccessKey: settingsTable.archiveAccessKey,
    archiveSecretKey: settingsTable.archiveSecretKey,
  }).from(settingsTable).where(eq(settingsTable.id, "default"));
  if (row?.archiveAccessKey || row?.archiveSecretKey) {
    if (!row.archiveAccessKey || !row.archiveSecretKey) {
      return { accessKey: "", secretKey: "", locked: true };
    }
    try {
      return {
        accessKey: decryptSetting(row.archiveAccessKey),
        secretKey: decryptSetting(row.archiveSecretKey),
        locked: false,
      };
    } catch {
      // Keep encrypted credentials untouched; conversion preferences remain usable.
      return { accessKey: "", secretKey: "", locked: true };
    }
  }
  const legacy = readSettings();
  if (legacy.archiveAccessKey && legacy.archiveSecretKey) {
    const encryptedAccessKey = encryptSetting(legacy.archiveAccessKey);
    const encryptedSecretKey = encryptSetting(legacy.archiveSecretKey);
    if (row) {
      await db.update(settingsTable)
        .set({ archiveAccessKey: encryptedAccessKey, archiveSecretKey: encryptedSecretKey })
        .where(eq(settingsTable.id, "default"));
    } else {
      await db.insert(settingsTable).values({
        id: "default",
        archiveAccessKey: encryptedAccessKey,
        archiveSecretKey: encryptedSecretKey,
      });
    }
    // Keep only the non-secret settings in the legacy file after migration.
    writeSettings({ archiveAccessKey: undefined, archiveSecretKey: undefined });
  }
  return {
    accessKey: legacy.archiveAccessKey ?? "",
    secretKey: legacy.archiveSecretKey ?? "",
    locked: false,
  };
}

function maskedAccessKey(value: string): string {
  return value ? `${value.substring(0, 4)}****` : "";
}

router.get("/", async (_req: Request, res: Response) => {
  try {
    const [row] = await db.select().from(settingsTable).where(eq(settingsTable.id, "default"));
    const archive = await readArchiveCredentials();
    const legacy = readSettings();
    if (!row) {
      res.json({
        conversionOptions: {},
        hasArchiveKeys: Boolean(archive.accessKey && archive.secretKey),
        archiveAccessKey: maskedAccessKey(archive.accessKey),
        archiveSecretKeySet: Boolean(archive.secretKey),
        archiveCredentialsLocked: archive.locked,
        profileArchiveUrl: legacy.profileArchiveUrl ?? "",
      });
      return;
    }
    res.json({
      conversionOptions: row.conversionOptions ?? {},
      hasArchiveKeys: Boolean(archive.accessKey && archive.secretKey),
      archiveAccessKey: maskedAccessKey(archive.accessKey),
      archiveSecretKeySet: Boolean(archive.secretKey),
      archiveCredentialsLocked: archive.locked,
      profileArchiveUrl: legacy.profileArchiveUrl ?? "",
    });
  } catch (err) {
    res.status(500).json({ error: "Failed to load settings" });
  }
});

router.post("/", async (req: Request, res: Response) => {
  try {
    const body = req.body ?? {};
    const existing = await db.select().from(settingsTable).where(eq(settingsTable.id, "default"));

    if (Object.prototype.hasOwnProperty.call(body, "conversionOptions")) {
      const conversionOptions = body.conversionOptions ?? {};
      if (existing.length === 0) {
        await db.insert(settingsTable).values({ id: "default", conversionOptions });
      } else {
        await db.update(settingsTable)
          .set({ conversionOptions })
          .where(eq(settingsTable.id, "default"));
      }
    }

    if (
      Object.prototype.hasOwnProperty.call(body, "archiveAccessKey") ||
      Object.prototype.hasOwnProperty.call(body, "archiveSecretKey")
    ) {
      const current = readSettings();
      const accessKey = String(body.archiveAccessKey ?? current.archiveAccessKey ?? "").trim();
      const secretKey = String(body.archiveSecretKey ?? current.archiveSecretKey ?? "").trim();
      if (!accessKey || !secretKey) {
        res.status(400).json({ error: "Both Archive.org API keys are required." });
        return;
      }
      const encryptedAccessKey = encryptSetting(accessKey);
      const encryptedSecretKey = encryptSetting(secretKey);
      if (existing.length === 0) {
        await db.insert(settingsTable).values({
          id: "default",
          archiveAccessKey: encryptedAccessKey,
          archiveSecretKey: encryptedSecretKey,
        });
      } else {
        await db.update(settingsTable)
          .set({ archiveAccessKey: encryptedAccessKey, archiveSecretKey: encryptedSecretKey })
          .where(eq(settingsTable.id, "default"));
      }
      // Remove the old plaintext file copy after a successful DB write.
      writeSettings({ archiveAccessKey: undefined, archiveSecretKey: undefined });
    }

    if (Object.prototype.hasOwnProperty.call(body, "profileArchiveUrl")) {
      const profileArchiveUrl = String(body.profileArchiveUrl ?? "").trim();
      if (profileArchiveUrl && !/^https?:\/\//i.test(profileArchiveUrl)) {
        res.status(400).json({ error: "Profile Archive URL must start with http:// or https://" });
        return;
      }
      writeSettings({ profileArchiveUrl });
    }

    const [updated] = await db.select().from(settingsTable).where(eq(settingsTable.id, "default"));
    const archive = await readArchiveCredentials();
    const legacy = readSettings();
    res.json({
      ok: true,
      conversionOptions: updated?.conversionOptions ?? {},
      hasArchiveKeys: Boolean(archive.accessKey && archive.secretKey),
      archiveAccessKey: maskedAccessKey(archive.accessKey),
      archiveSecretKeySet: Boolean(archive.secretKey),
      archiveCredentialsLocked: archive.locked,
      profileArchiveUrl: legacy.profileArchiveUrl ?? "",
    });
  } catch (err) {
    res.status(500).json({ error: "Failed to save settings" });
  }
});

export default router;

import { Router, Request, Response } from "express";
import { store } from "@workspace/json-store";
import { decryptSetting, encryptSetting, readSettings, writeSettings } from "../../lib/settings";

const router = Router();

async function readArchiveCredentials() {
  const row = await store.getSettings();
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
    await store.upsertSettings({
      archiveAccessKey: encryptedAccessKey,
      archiveSecretKey: encryptedSecretKey,
    });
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
    const archive = await readArchiveCredentials();
    let row = await store.getSettings();
    let conversionOptions = row?.conversionOptions ?? {};
    if (row && conversionOptions.tashkeelPreferenceVersion !== 1) {
      conversionOptions = {
        ...conversionOptions,
        removeTashkeel: false,
        tashkeelPreferenceVersion: 1,
      };
      await store.upsertSettings({ conversionOptions });
      row = await store.getSettings();
    }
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
      conversionOptions: row?.conversionOptions ?? conversionOptions,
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

    if (Object.prototype.hasOwnProperty.call(body, "conversionOptions")) {
      const incoming = body.conversionOptions ?? {};
      const current = await store.getSettings();
      const existing = (current?.conversionOptions ?? {}) as Record<string, unknown>;
      const conversionOptions = { ...existing, ...incoming };
      await store.upsertSettings({ conversionOptions });
    }

    if (
      Object.prototype.hasOwnProperty.call(body, "archiveAccessKey") ||
      Object.prototype.hasOwnProperty.call(body, "archiveSecretKey")
    ) {
      const current = await readArchiveCredentials();
      const accessKey = String(body.archiveAccessKey ?? current.accessKey ?? "").trim();
      const secretKey = String(body.archiveSecretKey ?? current.secretKey ?? "").trim();
      if (!accessKey || !secretKey) {
        res.status(400).json({ error: "Both Archive.org API keys are required." });
        return;
      }
      const encryptedAccessKey = encryptSetting(accessKey);
      const encryptedSecretKey = encryptSetting(secretKey);
      await store.upsertSettings({
        archiveAccessKey: encryptedAccessKey,
        archiveSecretKey: encryptedSecretKey,
      });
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

    const updated = await store.getSettings();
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

import { Router, type Request, type Response } from "express";
import { store } from "@workspace/json-store";
import {
  AUTH_COOKIE,
  MIN_PASSWORD_LENGTH,
  authCookieOptions,
  clearAuthCookieOptions,
  createAuthSecret,
  createSessionToken,
  hashPassword,
  isPasswordProtectionEnabled,
  isRequestAuthenticated,
  verifyPassword,
} from "../../lib/auth";

const router = Router();

const MAX_FAILED_ATTEMPTS = 8;
const ATTEMPT_WINDOW_MS = 5 * 60 * 1000;
const failedAttempts = new Map<string, { count: number; resetAt: number }>();

function clientKey(req: Request): string {
  return req.ip || req.socket.remoteAddress || "unknown";
}

function activeAttempts(key: string): { count: number; resetAt: number } | undefined {
  const attempt = failedAttempts.get(key);
  if (!attempt) return undefined;
  if (attempt.resetAt <= Date.now()) {
    failedAttempts.delete(key);
    return undefined;
  }
  return attempt;
}

router.get("/status", async (req: Request, res: Response) => {
  try {
    const settings = await store.getSettings();
    const enabled = isPasswordProtectionEnabled(settings);
    res.json({
      enabled,
      hasPassword: Boolean(settings?.passwordHash),
      authenticated: isRequestAuthenticated(req, settings),
    });
  } catch {
    res.status(500).json({ error: "Failed to read security status" });
  }
});

router.post("/login", async (req: Request, res: Response) => {
  try {
    const settings = await store.getSettings();
    const enabled = isPasswordProtectionEnabled(settings);
    if (!enabled) {
      res.json({ ok: true, enabled: false, authenticated: true });
      return;
    }

    const key = clientKey(req);
    const attempts = activeAttempts(key);
    if (attempts && attempts.count >= MAX_FAILED_ATTEMPTS) {
      res.status(429).json({ error: "Too many failed attempts. Please try again later." });
      return;
    }

    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!verifyPassword(password, settings?.passwordHash)) {
      failedAttempts.set(key, {
        count: (attempts?.count ?? 0) + 1,
        resetAt: attempts?.resetAt ?? Date.now() + ATTEMPT_WINDOW_MS,
      });
      res.status(401).json({ error: "Incorrect password" });
      return;
    }

    failedAttempts.delete(key);
    res.cookie(AUTH_COOKIE, createSessionToken(settings!), authCookieOptions(req));
    res.json({ ok: true, enabled: true, authenticated: true });
  } catch {
    res.status(500).json({ error: "Login failed" });
  }
});

router.post("/logout", (req: Request, res: Response) => {
  res.clearCookie(AUTH_COOKIE, clearAuthCookieOptions(req));
  res.json({ ok: true });
});

router.post("/password", async (req: Request, res: Response) => {
  try {
    const current = await store.getSettings();
    const currentlyEnabled = isPasswordProtectionEnabled(current);
    if (currentlyEnabled && !isRequestAuthenticated(req, current)) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    const enabled = Boolean(req.body?.enabled);
    const rawPassword = typeof req.body?.password === "string" ? req.body.password : "";
    let passwordHash = current?.passwordHash ?? null;

    if (rawPassword) {
      if (rawPassword.length < MIN_PASSWORD_LENGTH) {
        res.status(400).json({
          error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`,
        });
        return;
      }
      passwordHash = hashPassword(rawPassword);
    }

    if (enabled && !passwordHash) {
      res.status(400).json({ error: "Set a password to enable protection." });
      return;
    }

    const authSecret = current?.authSecret ?? createAuthSecret();
    await store.upsertSettings({
      passwordHash,
      passwordProtectionEnabled: enabled,
      authSecret,
    });
    const updated = await store.getSettings();

    if (enabled && updated) {
      res.cookie(AUTH_COOKIE, createSessionToken(updated), authCookieOptions(req));
    } else {
      res.clearCookie(AUTH_COOKIE, clearAuthCookieOptions(req));
    }

    res.json({
      ok: true,
      enabled,
      hasPassword: Boolean(passwordHash),
      authenticated: true,
    });
  } catch {
    res.status(500).json({ error: "Failed to update password protection" });
  }
});

export default router;

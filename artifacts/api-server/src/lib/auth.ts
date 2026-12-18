import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { store, type Settings } from "@workspace/json-store";

export const AUTH_COOKIE = "tts_auth";
export const MIN_PASSWORD_LENGTH = 4;
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 30;

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const derived = scryptSync(password, salt, 64);
  return `scrypt:${salt.toString("base64")}:${derived.toString("base64")}`;
}

export function verifyPassword(password: string, stored: string | null | undefined): boolean {
  if (!stored) return false;
  const parts = stored.split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt" || !parts[1] || !parts[2]) return false;
  try {
    const salt = Buffer.from(parts[1], "base64");
    const expected = Buffer.from(parts[2], "base64");
    const actual = scryptSync(password, salt, expected.length);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

export function createAuthSecret(): string {
  return randomBytes(32).toString("hex");
}

export function isPasswordProtectionEnabled(settings: Settings | undefined): boolean {
  return Boolean(settings?.passwordProtectionEnabled && settings.passwordHash);
}

function signSession(secret: string, passwordHash: string, expiresAt: number): string {
  return createHmac("sha256", secret)
    .update(`tts-auth:${passwordHash}:${expiresAt}`)
    .digest("base64url");
}

export function createSessionToken(settings: Settings): string {
  const expiresAt = Date.now() + SESSION_TTL_MS;
  const signature = signSession(settings.authSecret!, settings.passwordHash!, expiresAt);
  return `${expiresAt}.${signature}`;
}

export function verifySessionToken(token: string, settings: Settings | undefined): boolean {
  if (!settings?.authSecret || !settings.passwordHash) return false;
  const [expiresRaw, signature] = token.split(".");
  const expiresAt = Number(expiresRaw);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now() || !signature) return false;
  const expected = signSession(settings.authSecret, settings.passwordHash, expiresAt);
  const actualBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  return (
    actualBuffer.length === expectedBuffer.length &&
    timingSafeEqual(actualBuffer, expectedBuffer)
  );
}

function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (!name) continue;
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

export function getAuthCookie(req: Request): string | undefined {
  return parseCookies(req.headers.cookie)[AUTH_COOKIE];
}

export function isRequestAuthenticated(
  req: Request,
  settings: Settings | undefined,
): boolean {
  if (!isPasswordProtectionEnabled(settings)) return true;
  const token = getAuthCookie(req);
  return Boolean(token && verifySessionToken(token, settings));
}

export function authCookieOptions(req: Request) {
  const forwardedProto = String(req.headers["x-forwarded-proto"] ?? "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: req.secure || forwardedProto === "https",
    path: "/",
    maxAge: SESSION_TTL_MS,
  };
}

export function clearAuthCookieOptions(req: Request) {
  const { maxAge: _maxAge, ...options } = authCookieOptions(req);
  return options;
}

export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const settings = await store.getSettings();
    if (!isRequestAuthenticated(req, settings)) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }
    next();
  } catch (err) {
    next(err);
  }
}

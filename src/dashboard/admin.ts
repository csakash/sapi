/**
 * The dashboard's sign-in (plan §14; ARI-42 MCP-3).
 *
 * - `sapi dashboard` creates a one-time code: 256 random bits, kept only as a SHA-256 hash in the
 *   database, valid for 5 minutes and usable once (the row is deleted as it is used).
 * - The page trades the code (POST /api/session) for a session: an HttpOnly, SameSite=Strict
 *   cookie plus a CSRF token that the page keeps in localStorage. Every other /api call needs
 *   both. Browsers send 127.0.0.1 cookies to every port, so a page served by another local
 *   program could see the cookie; it can't read the token, which localStorage ties to sapi's own
 *   origin (scheme, host and port).
 * - Sessions live in memory only, so a restart signs everyone out. Nothing here is ever logged.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { Db } from "../db.ts";

export const LOGIN_CODE_TTL_MS = 5 * 60_000;
export const SESSION_IDLE_MS = 8 * 3_600_000;
export const SESSION_MAX_MS = 24 * 3_600_000;
const MAX_SESSIONS = 8;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

const sha256 = (s: string) => createHash("sha256").update(s).digest();
const randomToken = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");

export function isToken(s: unknown): s is string {
  return typeof s === "string" && TOKEN_RE.test(s);
}

/** A new one-time sign-in code. Only its hash is stored. */
export function createLoginCode(db: Db, now = Date.now()): { code: string; expiresAt: number } {
  db.query("DELETE FROM admin_codes WHERE expires_at <= ?").run(now);
  const code = randomToken();
  const expiresAt = now + LOGIN_CODE_TTL_MS;
  db.query("INSERT INTO admin_codes (code_hash, created_at, expires_at) VALUES (?, ?, ?)").run(
    sha256(code).toString("hex"),
    now,
    expiresAt,
  );
  return { code, expiresAt };
}

/** Use a code: true exactly once, for a code that hasn't expired. */
export function consumeLoginCode(db: Db, code: unknown, now = Date.now()): boolean {
  if (!isToken(code)) return false;
  const row = db
    .query("DELETE FROM admin_codes WHERE code_hash = ? AND expires_at > ? RETURNING code_hash")
    .get(sha256(code).toString("hex"), now);
  return row !== null;
}

/** Whether a code is still waiting to be used (`sapi dashboard` waits for the browser). */
export function loginCodePending(db: Db, code: string, now = Date.now()): boolean {
  return (
    db
      .query("SELECT 1 FROM admin_codes WHERE code_hash = ? AND expires_at > ?")
      .get(sha256(code).toString("hex"), now) !== null
  );
}

export function deleteLoginCode(db: Db, code: string): void {
  db.query("DELETE FROM admin_codes WHERE code_hash = ?").run(sha256(code).toString("hex"));
}

/** The cookie name includes the port, so two sapi instances on one machine don't overwrite each other. */
export function cookieName(port: number): string {
  return `sapi_session_${port}`;
}

export function sessionCookie(port: number, value: string, maxAgeMs: number): string {
  return `${cookieName(port)}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(maxAgeMs / 1000)}`;
}

export function clearedCookie(port: number): string {
  return `${cookieName(port)}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
}

/** The session cookie's value, if it is present and well formed. */
export function readSessionCookie(req: Request, port: number): string | null {
  const header = req.headers.get("cookie");
  if (!header) return null;
  const name = cookieName(port);
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== name) continue;
    const v = part.slice(i + 1).trim();
    return isToken(v) ? v : null;
  }
  return null;
}

type Session = { csrf: Buffer; createdAt: number; lastSeenAt: number };

export class AdminSessions {
  /** Keyed by the SHA-256 of the cookie value. */
  private readonly items = new Map<string, Session>();

  constructor(private readonly now: () => number = Date.now) {}

  create(): { cookie: string; csrf: string; expiresAt: number } {
    this.prune();
    while (this.items.size >= MAX_SESSIONS) {
      const oldest = [...this.items.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
      if (!oldest) break;
      this.items.delete(oldest[0]);
    }
    const cookie = randomToken();
    const csrf = randomToken();
    const now = this.now();
    this.items.set(sha256(cookie).toString("hex"), { csrf: sha256(csrf), createdAt: now, lastSeenAt: now });
    return { cookie, csrf, expiresAt: now + SESSION_MAX_MS };
  }

  /** True when the cookie names a live session and the CSRF token is that session's. */
  check(cookie: string | null, csrf: string | null): boolean {
    if (!cookie || !isToken(csrf)) return false;
    const key = sha256(cookie).toString("hex");
    const s = this.items.get(key);
    if (!s) return false;
    const now = this.now();
    if (now - s.createdAt > SESSION_MAX_MS || now - s.lastSeenAt > SESSION_IDLE_MS) {
      this.items.delete(key);
      return false;
    }
    if (!timingSafeEqual(sha256(csrf), s.csrf)) return false;
    s.lastSeenAt = now;
    return true;
  }

  revoke(cookie: string | null): void {
    if (cookie) this.items.delete(sha256(cookie).toString("hex"));
  }

  clear(): void {
    this.items.clear();
  }

  get size(): number {
    return this.items.size;
  }

  private prune(): void {
    const now = this.now();
    for (const [k, s] of this.items)
      if (now - s.createdAt > SESSION_MAX_MS || now - s.lastSeenAt > SESSION_IDLE_MS) this.items.delete(k);
  }
}

/** Failed sign-ins: at most 10 a minute, then 429 until the minute is up. */
export class LoginThrottle {
  private window = { start: 0, failures: 0 };

  constructor(private readonly now: () => number = Date.now) {}

  blocked(): boolean {
    const now = this.now();
    if (now - this.window.start >= 60_000) this.window = { start: now, failures: 0 };
    return this.window.failures >= 10;
  }

  fail(): void {
    const now = this.now();
    if (now - this.window.start >= 60_000) this.window = { start: now, failures: 0 };
    this.window.failures++;
  }
}

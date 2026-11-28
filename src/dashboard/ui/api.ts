/**
 * Calls to sapi's /api (contract: ../types.ts). Same origin only, with the session cookie and the
 * CSRF token from sign-in on every call. Any 401 clears the token and hands control to the
 * sign-in screen.
 */
import type { ApiError, SessionResponse } from "../types.ts";

const CSRF_KEY = "sapi.csrf";
/** Sign-in codes and CSRF tokens are 32 random bytes in base64url (src/dashboard/admin.ts). */
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const MAX_MESSAGE = 300;
/** Kept as well as localStorage, so the page still works when storage is blocked. */
let memoryCsrf: string | null = null;

export class ApiFailure extends Error {
  readonly status: number;
  readonly kind: string;
  constructor(status: number, kind: string, message: string) {
    super(message);
    this.name = "ApiFailure";
    this.status = status;
    this.kind = kind;
  }
}

let unauthorized: () => void = () => {};
/** What to do when the session is gone (app.ts shows the sign-in screen). */
export function onUnauthorized(fn: () => void): void {
  unauthorized = fn;
}

export function getCsrf(): string | null {
  try {
    const v = localStorage.getItem(CSRF_KEY);
    return v && TOKEN_RE.test(v) ? v : null;
  } catch {
    return null;
  }
}

function setCsrf(v: string): void {
  try {
    localStorage.setItem(CSRF_KEY, v);
  } catch {
    // Storage blocked: this page works until it is reloaded.
  }
  memoryCsrf = v;
}

export function clearCsrf(): void {
  memoryCsrf = null;
  try {
    localStorage.removeItem(CSRF_KEY);
  } catch {
    // nothing stored
  }
}

function csrf(): string | null {
  return getCsrf() ?? memoryCsrf;
}

export function hasSession(): boolean {
  return csrf() !== null;
}

/** The headers every authenticated call sends. */
export function authHeaders(): Record<string, string> {
  const t = csrf();
  return t ? { "x-sapi-csrf": t } : {};
}

/** The message from an `{ error: { kind, message } }` body, cut to a sane length. */
async function failureFrom(res: Response): Promise<ApiFailure> {
  let kind = "http_error";
  let message = `sapi answered ${res.status}.`;
  try {
    const body = (await res.json()) as Partial<ApiError> | null;
    const e = body && typeof body === "object" ? body.error : undefined;
    if (e && typeof e.kind === "string") kind = e.kind.slice(0, 64);
    if (e && typeof e.message === "string" && e.message.trim()) message = e.message.slice(0, MAX_MESSAGE);
  } catch {
    // not JSON: keep the generic message
  }
  return new ApiFailure(res.status, kind, message);
}

export type Method = "GET" | "POST" | "PUT" | "DELETE";

/** Call /api. `path` is built by the caller from fixed parts and encodeURIComponent'd values. */
export async function api<T>(method: Method, path: string, body?: unknown): Promise<T> {
  if (!path.startsWith("/api/")) throw new Error("api paths start with /api/");
  const headers: Record<string, string> = { accept: "application/json", ...authHeaders() };
  const init: RequestInit = { method, headers, credentials: "same-origin", cache: "no-store", redirect: "error" };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch {
    throw new ApiFailure(0, "network", "Can't reach sapi. Is it still running?");
  }
  if (res.status === 401) {
    clearCsrf();
    unauthorized();
    throw new ApiFailure(401, "unauthorized", "Signed out. Open a new link with `sapi dashboard`.");
  }
  if (!res.ok) throw await failureFrom(res);
  if (res.status === 204) return undefined as T;
  try {
    return (await res.json()) as T;
  } catch {
    throw new ApiFailure(res.status, "bad_response", "sapi sent a reply the dashboard couldn't read.");
  }
}

/** A query string from fixed keys; empty and null values are left out. */
export function query(params: Record<string, string | number | null | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === null || v === undefined || v === "") continue;
    q.set(k, String(v));
  }
  const s = q.toString();
  return s ? `?${s}` : "";
}

/** A path segment from data (client names, provider ids). */
export const seg = (s: string): string => encodeURIComponent(s);

/**
 * The sign-in code from what the user pasted: the bare code, or a link with `code=` in its hash
 * or query. Null when there's no code-shaped value.
 */
export function parseCode(input: string): string | null {
  const s = input.trim();
  if (TOKEN_RE.test(s)) return s;
  const m = /[#?&]code=([^&#\s]+)/.exec(s) ?? /^code=([^&#\s]+)/.exec(s);
  if (!m?.[1]) return null;
  let v = m[1];
  try {
    v = decodeURIComponent(v);
  } catch {
    return null;
  }
  return TOKEN_RE.test(v) ? v : null;
}

/** Trade a one-time code for a session. Throws ApiFailure with the server's message. */
export async function signIn(code: string): Promise<void> {
  let res: Response;
  try {
    res = await fetch("/api/session", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ code }),
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
    });
  } catch {
    throw new ApiFailure(0, "network", "Can't reach sapi. Is it still running?");
  }
  if (!res.ok) {
    const f = await failureFrom(res);
    if (res.status === 401)
      throw new ApiFailure(401, f.kind, "That link has expired or was already used. Run `sapi dashboard` again.");
    throw f;
  }
  const body = (await res.json().catch(() => null)) as Partial<SessionResponse> | null;
  if (!body || typeof body.csrf !== "string" || !TOKEN_RE.test(body.csrf))
    throw new ApiFailure(res.status, "bad_response", "sapi sent a sign-in reply the dashboard couldn't read.");
  setCsrf(body.csrf);
}

/** End the session on the server (best effort) and forget the token here. */
export async function signOut(): Promise<void> {
  try {
    await fetch("/api/session", {
      method: "DELETE",
      headers: authHeaders(),
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
    });
  } catch {
    // Signed out locally either way.
  }
  clearCsrf();
}

/**
 * `sapi dashboard` and `sapi alerts`.
 *
 * `sapi dashboard` makes a one-time sign-in code and opens the dashboard with it. The code never
 * goes on a command line (another local user can read those): the browser is pointed at a 0600
 * redirect file in sapi's private run folder, which is deleted once the code is used. The link is
 * also printed, for SSH sessions and for when no browser opens.
 */
import { randomBytes } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { computeAlerts } from "../alerts.ts";
import { type Config, listenAddress } from "../config.ts";
import { openDb } from "../db.ts";
import { verifyLogs } from "../meter.ts";
import { ensurePrivateDir, type Paths } from "../paths.ts";
import { waitHealthy } from "../setup/machine.ts";
import { createLoginCode, LOGIN_CODE_TTL_MS, loginCodePending } from "./admin.ts";

function openFile(file: string): boolean {
  const env: Record<string, string> = { PATH: "/usr/bin:/bin:/usr/local/bin" };
  for (const k of ["HOME", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"])
    if (process.env[k]) env[k] = process.env[k]!;
  const argv =
    process.platform === "darwin" ? ["open", file] : env.DISPLAY || env.WAYLAND_DISPLAY ? ["xdg-open", file] : null;
  if (!argv) return false;
  try {
    Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore", env }).unref();
    return true;
  } catch {
    return false;
  }
}

/** The redirect page: the link only, no script (file:// pages get a meta refresh). */
export function redirectPage(link: string): string {
  const safe = link.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="refresh" content="0;url=${safe}"><title>Opening sapi</title><p>Opening the sapi dashboard. If nothing happens, open the link printed in your terminal.</p>\n`;
}

export async function dashboardCmd(
  args: string[],
  paths: Paths,
  cfg: Config,
  o: { open?: (file: string) => boolean; waitMs?: number; print?: (s: string) => void } = {},
): Promise<number> {
  const { values: v } = parseArgs({
    args,
    options: { "no-open": { type: "boolean", default: false } },
    strict: true,
  });
  const print = o.print ?? ((s: string) => console.log(s));
  const { hostname, port } = listenAddress(cfg);
  const host = hostname.includes(":") ? `[${hostname}]` : hostname;
  if (!(await waitHealthy(hostname, port, 2_000))) {
    print(`sapi isn't running on ${host}:${port}. Start it with: sapi start`);
    return 1;
  }
  const db = openDb(paths.dbFile);
  try {
    const { code } = createLoginCode(db);
    const link = `http://${host}:${port}/#code=${code}`;
    const ssh = !!process.env.SSH_CONNECTION && process.platform === "linux" && !process.env.DISPLAY;
    print(`Dashboard sign-in link (works once, for ${LOGIN_CODE_TTL_MS / 60_000} minutes):\n  ${link}`);
    if (ssh) {
      print(
        `\nOn your laptop, forward the port first, then open the link there:\n  ssh -N -L ${port}:127.0.0.1:${port} <you>@<this-machine>`,
      );
      return 0;
    }
    if (v["no-open"]) return 0;
    const file = join(ensurePrivateDir(paths.runDir), `dashboard-${randomBytes(8).toString("hex")}.html`);
    writeFileSync(file, redirectPage(link), { mode: 0o600, flag: "wx" });
    try {
      if (!(o.open ?? openFile)(file)) {
        print("Couldn't open a browser here; open the link above.");
        return 0;
      }
      print("Opening your browser…");
      const until = Date.now() + (o.waitMs ?? 120_000);
      while (Date.now() < until) {
        if (!loginCodePending(db, code)) {
          print("Signed in.");
          return 0;
        }
        await Bun.sleep(400);
      }
      print("The browser hasn't used the link yet. It still works until it expires.");
      return 0;
    } finally {
      rmSync(file, { force: true });
    }
  } finally {
    db.close();
  }
}

const ICON: Record<string, string> = { warning: "!", serious: "!!", critical: "!!!" };

export function alertsCmd(args: string[], paths: Paths): { code: number; out: string } {
  const { values: v } = parseArgs({ args, options: { json: { type: "boolean", default: false } }, strict: true });
  const db = openDb(paths.dbFile);
  try {
    const alerts = computeAlerts(db, Date.now(), { chain: verifyLogs(db) });
    if (v.json) return { code: 0, out: JSON.stringify({ alerts }, null, 2) };
    if (!alerts.length) return { code: 0, out: "No alerts in the last 7 days." };
    const lines = alerts.map(
      (a) =>
        `${(ICON[a.severity] ?? "!").padEnd(3)} ${new Date(a.at).toLocaleString()}  ${a.title}${a.count > 1 ? ` (×${a.count})` : ""}\n    ${a.text}`,
    );
    return { code: 0, out: `${lines.join("\n")}\n\nDismiss them on the dashboard (sapi dashboard).` };
  } finally {
    db.close();
  }
}

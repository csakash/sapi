/**
 * Wiring the dashboard into a running gateway: sessions, the live feed and the counters it shows.
 */
import { computeAlerts } from "../alerts.ts";
import { onEventRecorded } from "../db.ts";
import type { Gateway } from "../gateway.ts";
import type { Paths } from "../paths.ts";
import { AdminSessions, LoginThrottle } from "./admin.ts";
import { LiveHub } from "./live.ts";
import { requestBySeq } from "./stats.ts";
import { ChainCache, type DashboardContext, type EgressCounter, switchState } from "./views.ts";

export function attachDashboard(o: {
  gateway: Gateway;
  paths: Paths;
  port: number;
  url: string;
  launcherName: string | null;
  egress: EgressCounter;
}): { ctx: DashboardContext; dispose: () => void } {
  const live = new LiveHub();
  const ctx: DashboardContext = {
    gateway: o.gateway,
    paths: o.paths,
    port: o.port,
    url: o.url,
    startedAt: Date.now(),
    launcherName: o.launcherName,
    sessions: new AdminSessions(),
    login: new LoginThrottle(),
    live,
    egress: o.egress,
    chain: new ChainCache(o.gateway.db),
  };

  const offRequest = o.gateway.onRequest((seq) => {
    if (live.size === 0) return;
    const row = requestBySeq(o.gateway.db, seq);
    if (row) live.publish({ event: "request", data: row });
  });
  const offSwitches = o.gateway.onSwitches((s) => {
    if (live.size > 0) live.publish({ event: "switches", data: switchState(o.gateway.db, s) });
  });

  // The alert count, recomputed at most every 5 s after new events, only while someone watches.
  let alertTimer: ReturnType<typeof setTimeout> | null = null;
  const offEvents = onEventRecorded(() => {
    if (live.size === 0 || alertTimer) return;
    alertTimer = setTimeout(() => {
      alertTimer = null;
      try {
        const count = computeAlerts(o.gateway.db, Date.now(), { chain: ctx.chain.get().value }).length;
        live.publish({ event: "alerts", data: { count } });
      } catch {
        // the database closed during shutdown
      }
    }, 5_000);
    alertTimer.unref?.();
  });

  return {
    ctx,
    dispose: () => {
      offRequest();
      offSwitches();
      offEvents();
      if (alertTimer) clearTimeout(alertTimer);
      ctx.sessions.clear();
    },
  };
}

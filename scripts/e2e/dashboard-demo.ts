/**
 * Phase 4 exit check: the dashboard with real traffic.
 *
 *   bun scripts/e2e/dashboard-demo.ts [--minutes 6] [--exit]
 *
 * It starts a throwaway gateway in a temporary folder (your config, keys and request log are not
 * touched) that uses sapi's own Claude profile and your ChatGPT sign-in, then:
 *
 *   1. three clients make real calls through three doors: notes-app (Anthropic SDK, haiku),
 *      scripts (openai-node chat, gpt) and agent (openai-node Responses, auto);
 *   2. scripts has a 4-requests-a-day budget, so its next call is a budget halt;
 *   3. ChatGPT is paused with the kill switch, a call is refused, and it's resumed;
 *   4. a connection to a host off the Claude allowlist is attempted through the egress proxy;
 *   5. a Claude call every minute for --minutes, so the 5-hour window has readings to project.
 *
 * A dashboard sign-in link is printed at the start, so you can watch it happen. Afterwards the
 * gateway keeps running until Ctrl-C (or stops with --exit); everything is deleted at the end.
 * The prompts are fixed one-word probes; only statuses are printed, never a key or a token.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { createClient } from "../../src/auth.ts";
import { loadConfig, parseConfig } from "../../src/config.ts";
import { createLoginCode } from "../../src/dashboard/admin.ts";
import { openEgress } from "../../src/egress-fetch.ts";
import { setPaused } from "../../src/killswitch.ts";
import { resolvePaths } from "../../src/paths.ts";
import { ChatGptAdapter } from "../../src/providers/chatgpt-sub/adapter.ts";
import { chatgptManifest } from "../../src/providers/chatgpt-sub/manifest.ts";
import { ChatGptAuth } from "../../src/providers/chatgpt-sub/session.ts";
import { openSecretStore } from "../../src/secrets.ts";
import { startGateway } from "../../src/start.ts";

const { values: v } = parseArgs({
  options: { minutes: { type: "string", default: "6" }, exit: { type: "boolean", default: false } },
  strict: true,
});
const minutes = Math.max(0, Math.min(60, Number(v.minutes) || 0));
process.env.SAPI_LOG = "off";

const real = resolvePaths();
const realCfg = loadConfig(real.configFile);
const gptModel = Object.values(realCfg.models).find((m) => "provider" in m && m.provider === "chatgpt-sub");
if (!gptModel || !("model" in gptModel)) {
  console.error("Your config has no ChatGPT alias. Add one (see docs/providers/chatgpt-sub.md) and retry.");
  process.exit(2);
}

const egress = await openEgress(chatgptManifest.egressHosts);
const auth = new ChatGptAuth({ openStore: () => openSecretStore(real, realCfg.secrets.backend), fetch: egress.fetch });
const chatgpt = new ChatGptAdapter({ auth, fetch: egress.fetch });

const root = mkdtempSync(join(tmpdir(), "sapi-dashboard-demo-"));
const paths = {
  ...resolvePaths({
    SAPI_CONFIG_DIR: join(root, "config"),
    SAPI_DATA_DIR: join(root, "data"),
    SAPI_RUN_DIR: join(root, "run"),
  }),
  // sapi's own Claude profile, where `sapi login claude` signed in.
  claudeProfileDir: real.claudeProfileDir,
};
const cfg = parseConfig({
  models: {
    haiku: { provider: "claude-sub", model: "claude-haiku-5-5" },
    gpt: { provider: "chatgpt-sub", model: gptModel.model },
    auto: { route: ["haiku", "gpt"], switch_at_window_pct: 90 },
  },
  claude: { ...realCfg.claude },
});
const running = await startGateway({ paths, cfg, port: 0, adapters: { "chatgpt-sub": chatgpt } });

const cleanup = async () => {
  await running.stop();
  await egress.close();
  rmSync(root, { recursive: true, force: true });
};
process.on("SIGINT", () => void cleanup().then(() => process.exit(0)));

const link = () => `${running.url}/#code=${createLoginCode(running.db).code}`;
console.log(`Throwaway gateway on ${running.url}\nDashboard (one-time link, 5 minutes):\n  ${link()}\n`);

const key = (name: string, budget = {}) => createClient(running.db, { name, budget }).key;
const notes = new Anthropic({ apiKey: key("notes-app"), baseURL: running.url, maxRetries: 0, timeout: 120_000 });
const scripts = new OpenAI({
  apiKey: key("scripts", { requestsPerDay: 4 }),
  baseURL: `${running.url}/v1`,
  maxRetries: 0,
  timeout: 120_000,
});
const agent = new OpenAI({ apiKey: key("agent"), baseURL: `${running.url}/v1`, maxRetries: 0, timeout: 120_000 });
const probe = "Reply with exactly one word: pong";

async function step(name: string, fn: () => Promise<unknown>): Promise<void> {
  const t = performance.now();
  try {
    await fn();
    console.log(`✓ ${name} (${Math.round(performance.now() - t)} ms)`);
  } catch (e) {
    const status = (e as { status?: number }).status;
    console.log(`· ${name}: ${status ? `HTTP ${status}` : (e as Error).message.slice(0, 120)}`);
  }
}

const viaNotes = () =>
  notes.messages.create({ model: "haiku", max_tokens: 32, messages: [{ role: "user", content: probe }] });
const viaScripts = () =>
  scripts.chat.completions.create({ model: "gpt", messages: [{ role: "user", content: probe }] });
const viaAgent = () => agent.responses.create({ model: "auto", input: probe });

for (let i = 0; i < 2; i++) {
  await step("notes-app → /v1/messages (haiku)", viaNotes);
  await step("scripts → /v1/chat/completions (gpt)", viaScripts);
  await step("agent → /v1/responses (auto)", viaAgent);
}
await step("scripts → gpt", viaScripts);
await step("scripts → gpt (its 4th today)", viaScripts);
await step("scripts → gpt (over budget: expect 429)", viaScripts);

setPaused(running.db, { scope: "provider", target: "chatgpt-sub" }, true);
running.gateway.refreshSwitches();
await step("agent → gpt while ChatGPT is paused (expect 503)", () =>
  agent.chat.completions.create({ model: "gpt", messages: [{ role: "user", content: probe }] }),
);
setPaused(running.db, { scope: "provider", target: "chatgpt-sub" }, false);
running.gateway.refreshSwitches();

await step("a connection to example.com through the Claude proxy (expect refused)", async () => {
  const port = running.proxy.tcpPort;
  if (!port) throw new Error("the proxy isn't listening");
  const reply = await new Promise<string>((resolve, reject) => {
    let buf = "";
    Bun.connect({
      hostname: "127.0.0.1",
      port,
      socket: {
        open: (s) => void s.write("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n"),
        data: (s, d) => {
          buf += d.toString();
          if (buf.includes("\r\n\r\n")) {
            s.end();
            resolve(buf.split("\r\n")[0]!);
          }
        },
        error: (_s, e) => reject(e),
        close: () => resolve(buf.split("\r\n")[0] ?? ""),
      },
    }).catch(reject);
  });
  if (!/ 403 /.test(reply)) throw new Error(`proxy said: ${reply}`);
});

for (let m = 1; m <= minutes; m++) {
  await Bun.sleep(60_000);
  await step(`notes-app → haiku, minute ${m} of ${minutes} (window readings)`, viaNotes);
}

console.log(`\nDone. A fresh dashboard link: ${link()}`);
if (v.exit) {
  await cleanup();
  process.exit(0);
}
console.log("The gateway keeps running for the dashboard. Ctrl-C ends it and deletes the temporary folder.");

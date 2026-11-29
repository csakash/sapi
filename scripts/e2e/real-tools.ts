/**
 * Phase 5 exit check: tool calling and JSON output against real subscriptions.
 *
 *   bun scripts/e2e/real-tools.ts [--only haiku|gpt]
 *
 * It starts a throwaway gateway in a temporary folder (your config, keys and request log are not
 * touched) that uses sapi's own Claude profile and your ChatGPT sign-in, then for Claude (haiku)
 * and ChatGPT (the gpt alias in your config) runs a weather-tool round trip through each door
 * (Chat Completions streamed and not, Responses, Anthropic Messages) and a JSON answer
 * (Chat Completions with a Zod schema, Messages with output_config). The script plays the app: it
 * runs the tool itself and sends the result back; sapi never runs it. The prompts are fixed
 * probes; only pass/fail, timings, tool names and the checked fields are printed, never a key or
 * a token. About 14 small calls per provider.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { zodResponseFormat } from "openai/helpers/zod";
import { z } from "zod";
import { createClient } from "../../src/auth.ts";
import { loadConfig, parseConfig } from "../../src/config.ts";
import { openEgress } from "../../src/egress-fetch.ts";
import { resolvePaths } from "../../src/paths.ts";
import { ChatGptAdapter } from "../../src/providers/chatgpt-sub/adapter.ts";
import { chatgptManifest } from "../../src/providers/chatgpt-sub/manifest.ts";
import { ChatGptAuth } from "../../src/providers/chatgpt-sub/session.ts";
import { openSecretStore } from "../../src/secrets.ts";
import { startGateway } from "../../src/start.ts";

const { values: v } = parseArgs({ options: { only: { type: "string" } }, strict: true });
process.env.SAPI_LOG = "off";

type Result = { check: string; ok: boolean; ms: number; detail: string };
const results: Result[] = [];

async function check(name: string, fn: () => Promise<string>): Promise<void> {
  const t = performance.now();
  try {
    const detail = await fn();
    results.push({ check: name, ok: true, ms: Math.round(performance.now() - t), detail });
  } catch (e) {
    const err = e as { status?: number; message?: string };
    const detail = `${err.status ? `HTTP ${err.status} · ` : ""}${(err.message ?? String(e)).slice(0, 220)}`;
    results.push({ check: name, ok: false, ms: Math.round(performance.now() - t), detail });
  }
}

const real = resolvePaths();
const realCfg = loadConfig(real.configFile);
const gptModel = Object.values(realCfg.models).find((m) => "provider" in m && m.provider === "chatgpt-sub");

const egress = await openEgress(chatgptManifest.egressHosts);
const auth = new ChatGptAuth({ openStore: () => openSecretStore(real, realCfg.secrets.backend), fetch: egress.fetch });
const chatgpt = new ChatGptAdapter({ auth, fetch: egress.fetch });

const root = mkdtempSync(join(tmpdir(), "sapi-e2e-tools-"));
const paths = {
  ...resolvePaths({
    SAPI_CONFIG_DIR: join(root, "config"),
    SAPI_DATA_DIR: join(root, "data"),
    SAPI_RUN_DIR: join(root, "run"),
  }),
  // sapi's own Claude profile, where `sapi login claude` signed in.
  claudeProfileDir: real.claudeProfileDir,
};
const models: Record<string, unknown> = { haiku: { provider: "claude-sub", model: "claude-haiku-5-5" } };
if (gptModel && "model" in gptModel) models.gpt = { provider: "chatgpt-sub", model: gptModel.model };
const cfg = parseConfig({ models, claude: { ...realCfg.claude } });
const running = await startGateway({ paths, cfg, port: 0, adapters: { "chatgpt-sub": chatgpt } });

const WEATHER = {
  type: "object" as const,
  properties: { city: { type: "string", description: "City name, e.g. Paris" } },
  required: ["city"],
  additionalProperties: false,
};
const ASK = "What's the weather in Paris right now? Use the tool.";
const RESULT = "18°C and sunny";
const Weather = z.object({ city: z.string(), temp_c: z.number().int() });
const JSON_ASK = "Paris is 18°C today. Give the city and the temperature in Celsius as JSON.";

function cityOf(args: string | unknown): string {
  const a = (typeof args === "string" ? JSON.parse(args) : args) as { city?: unknown };
  if (typeof a.city !== "string" || !/paris/i.test(a.city)) throw new Error("the call didn't ask about Paris");
  return a.city;
}

function mentions(text: string | null | undefined): string {
  const t = text ?? "";
  if (!/18|sunny/i.test(t)) throw new Error("the answer didn't use the tool result");
  return `${t.length} chars, uses the result`;
}

try {
  const key = createClient(running.db, { name: "e2e-tools" }).key;
  const openai = new OpenAI({ apiKey: key, baseURL: `${running.url}/v1`, maxRetries: 0, timeout: 180_000 });
  const anthropic = new Anthropic({ apiKey: key, baseURL: running.url, maxRetries: 0, timeout: 180_000 });
  const chatTools = [
    {
      type: "function" as const,
      function: { name: "get_weather", description: "Current weather for a city", parameters: WEATHER },
    },
  ];

  const aliases = (v.only ? [v.only] : ["haiku", "gpt"]).filter((a) => a in models);
  if (!aliases.includes("gpt") && !v.only) console.log("No ChatGPT alias in your config: ChatGPT is skipped.\n");
  for (const model of aliases) {
    await check(`${model} · chat: tool call, then the answer from its result`, async () => {
      const messages: OpenAI.ChatCompletionMessageParam[] = [{ role: "user", content: ASK }];
      const r = await openai.chat.completions.create({ model, messages, tools: chatTools });
      const call = r.choices[0]?.message.tool_calls?.[0];
      if (r.choices[0]?.finish_reason !== "tool_calls" || call?.type !== "function")
        throw new Error(`finish ${r.choices[0]?.finish_reason}, no call`);
      const city = cityOf(call.function.arguments);
      messages.push(r.choices[0]!.message, { role: "tool", tool_call_id: call.id, content: RESULT });
      const again = await openai.chat.completions.create({ model, messages, tools: chatTools });
      return `${call.function.name}(${city}) → ${mentions(again.choices[0]?.message.content)}`;
    });
    await check(`${model} · chat: streamed, forced tool`, async () => {
      const s = openai.chat.completions.stream({
        model,
        messages: [{ role: "user", content: ASK }],
        tools: chatTools,
        tool_choice: { type: "function", function: { name: "get_weather" } },
      });
      const done = await s.finalChatCompletion();
      const call = done.choices[0]?.message.tool_calls?.[0];
      if (call?.type !== "function") throw new Error("no call");
      return `${call.function.name}(${cityOf(call.function.arguments)}) · id ${call.id.slice(0, 5)}…`;
    });
    await check(`${model} · responses: function call and output`, async () => {
      const tools = [
        {
          type: "function" as const,
          name: "get_weather",
          description: "Current weather for a city",
          parameters: WEATHER,
          strict: true,
        },
      ];
      const r = await openai.responses.create({ model, input: ASK, tools });
      const call = r.output.find((i) => i.type === "function_call");
      if (call?.type !== "function_call") throw new Error("no function call");
      const city = cityOf(call.arguments);
      const again = await openai.responses.create({
        model,
        tools,
        input: [
          { role: "user", content: ASK },
          { type: "function_call", call_id: call.call_id, name: call.name, arguments: call.arguments },
          { type: "function_call_output", call_id: call.call_id, output: RESULT },
        ],
      });
      return `${call.name}(${city}) → ${mentions(again.output_text)}`;
    });
    await check(`${model} · messages: tool_use and tool_result (Anthropic SDK, streamed)`, async () => {
      const tools = [{ name: "get_weather", description: "Current weather for a city", input_schema: WEATHER }];
      const messages: Anthropic.MessageParam[] = [{ role: "user", content: ASK }];
      const first = await anthropic.messages.stream({ model, max_tokens: 512, messages, tools }).finalMessage();
      const use = first.content.find((b) => b.type === "tool_use");
      if (first.stop_reason !== "tool_use" || use?.type !== "tool_use")
        throw new Error(`stop ${first.stop_reason}, no tool_use`);
      const city = cityOf(use.input);
      messages.push(
        { role: "assistant", content: first.content },
        { role: "user", content: [{ type: "tool_result", tool_use_id: use.id, content: RESULT }] },
      );
      const again = await anthropic.messages.create({ model, max_tokens: 512, messages, tools });
      const text = again.content.find((b) => b.type === "text");
      return `${use.name}(${city}) → ${mentions(text?.type === "text" ? text.text : "")}`;
    });
    await check(`${model} · chat: JSON answer parsed with a Zod schema`, async () => {
      const r = await openai.chat.completions.parse({
        model,
        messages: [{ role: "user", content: JSON_ASK }],
        response_format: zodResponseFormat(Weather, "weather"),
      });
      const p = r.choices[0]?.message.parsed;
      if (!p || !/paris/i.test(p.city) || p.temp_c !== 18) throw new Error("unexpected fields");
      return `{ city, temp_c: ${p.temp_c} }`;
    });
    await check(`${model} · messages: JSON answer with output_config`, async () => {
      const r = await anthropic.messages.create({
        model,
        max_tokens: 512,
        messages: [{ role: "user", content: JSON_ASK }],
        output_config: { format: { type: "json_schema", schema: z.toJSONSchema(Weather) as Record<string, unknown> } },
      });
      const t = r.content[0]?.type === "text" ? r.content[0].text : "";
      const p = Weather.parse(JSON.parse(t));
      return `{ city, temp_c: ${p.temp_c} }`;
    });
  }
  const rows = running.db
    .query("SELECT model_alias, status, error_kind, template_version, tool_calls_json FROM requests ORDER BY seq")
    .all() as Array<Record<string, string | null>>;
  console.log("request log (metadata only):");
  for (const r of rows)
    console.log(
      `  ${r.model_alias} · ${r.status}${r.error_kind ? ` ${r.error_kind}` : ""} · ${r.template_version} · ${r.tool_calls_json ?? "-"}`,
    );
  console.log("");
} finally {
  await running.stop();
  await egress.close();
  rmSync(root, { recursive: true, force: true });
}

const width = Math.max(...results.map((r) => r.check.length));
for (const r of results)
  console.log(`${r.ok ? "✓" : "✗"} ${r.check.padEnd(width)}  ${String(r.ms).padStart(6)} ms  ${r.detail}`);
const failed = results.filter((r) => !r.ok).length;
console.log(failed ? `\n${failed} of ${results.length} failed.` : `\nAll ${results.length} passed.`);
process.exit(failed ? 1 : 0);

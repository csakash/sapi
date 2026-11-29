// Shared helpers for the Node examples: models from the environment and a PASS/FAIL line per check.
import { readFileSync } from "node:fs";

export const PROMPT = "Reply with just the word OK.";
// Tool calling: the program plays the app. sapi only hands back the model's call; it never runs it.
export const TOOL_PROMPT = "What's the weather in Paris right now? Use the tool.";
export const WEATHER_SCHEMA = {
  type: "object",
  properties: { city: { type: "string", description: "City name" } },
  required: ["city"],
  additionalProperties: false,
};
export const CLAUDE = process.env.SAPI_CLAUDE_MODEL ?? "haiku";
// Empty skips the ChatGPT checks (for a gateway without ChatGPT set up).
export const CHATGPT = process.env.SAPI_CHATGPT_MODEL ?? "gpt";

let failed = 0;

export async function check(name, fn, { skip = false } = {}) {
  if (skip) {
    console.log(`SKIP  ${name}`);
    return;
  }
  try {
    const text = ((await fn()) ?? "").trim();
    if (!text) throw new Error("empty reply");
    console.log(`PASS  ${name}: ${JSON.stringify(text.slice(0, 60))}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name}: ${e?.constructor?.name ?? "Error"}: ${e?.message ?? e}`);
  }
}

export function done() {
  process.exitCode = failed ? 1 : 0;
}

/** The installed version of a package (some packages don't export their package.json). */
export function versionOf(pkg) {
  return JSON.parse(readFileSync(new URL(`./node_modules/${pkg}/package.json`, import.meta.url), "utf8")).version;
}

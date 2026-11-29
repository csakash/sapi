// The Anthropic TypeScript SDK against sapi's Messages endpoint (/v1/messages): plain, streaming and
// a tool call.
// Reads OPENAI_BASE_URL and OPENAI_API_KEY; the Anthropic base URL is the same address without /v1.
import Anthropic from "@anthropic-ai/sdk";
import { CLAUDE, check, done, PROMPT, TOOL_PROMPT, versionOf, WEATHER_SCHEMA } from "./check.mjs";

const client = new Anthropic({
  baseURL: process.env.OPENAI_BASE_URL.replace(/\/v1$/, ""),
  apiKey: process.env.OPENAI_API_KEY,
});
const body = { model: CLAUDE, max_tokens: 50, messages: [{ role: "user", content: PROMPT }] };

console.log(`@anthropic-ai/sdk ${versionOf("@anthropic-ai/sdk")}`);
await check(`messages, ${CLAUDE}`, async () => {
  const r = await client.messages.create(body);
  return r.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("");
});
await check(`messages streaming, ${CLAUDE}`, async () => {
  let text = "";
  const s = client.messages.stream(body).on("text", (t) => {
    text += t;
  });
  await s.finalMessage();
  return text;
});
await check(`messages tool use, ${CLAUDE}`, async () => {
  const r = await client.messages.create({
    model: CLAUDE,
    max_tokens: 256,
    messages: [{ role: "user", content: TOOL_PROMPT }],
    tools: [{ name: "get_weather", input_schema: WEATHER_SCHEMA }],
  });
  const use = r.content.find((b) => b.type === "tool_use");
  return use && `${use.name}(${JSON.stringify(use.input)})`;
});
done();

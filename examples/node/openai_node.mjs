// openai-node against sapi: Chat Completions (plain, streaming and a tool call) and the Responses API.
// Reads OPENAI_BASE_URL and OPENAI_API_KEY from the environment, as the SDK does on its own.
import OpenAI from "openai";
import { CHATGPT, CLAUDE, check, done, PROMPT, TOOL_PROMPT, versionOf, WEATHER_SCHEMA } from "./check.mjs";

const client = new OpenAI();
const messages = [{ role: "user", content: PROMPT }];

console.log(`openai-node ${versionOf("openai")}`);
await check(`chat completions, ${CLAUDE}`, async () => {
  const r = await client.chat.completions.create({ model: CLAUDE, messages });
  return r.choices[0].message.content;
});
await check(`chat completions streaming, ${CLAUDE}`, async () => {
  const s = await client.chat.completions.create({ model: CLAUDE, messages, stream: true });
  let text = "";
  for await (const c of s) text += c.choices[0]?.delta?.content ?? "";
  return text;
});
await check(`chat completions tool call, ${CLAUDE}`, async () => {
  const tools = [{ type: "function", function: { name: "get_weather", parameters: WEATHER_SCHEMA } }];
  const r = await client.chat.completions.create({
    model: CLAUDE,
    messages: [{ role: "user", content: TOOL_PROMPT }],
    tools,
  });
  const call = r.choices[0].message.tool_calls?.[0];
  return call && `${call.function.name}(${call.function.arguments})`;
});
await check(
  `responses, ${CHATGPT || "ChatGPT"}`,
  async () => (await client.responses.create({ model: CHATGPT, input: PROMPT })).output_text,
  { skip: !CHATGPT },
);
done();

// The Vercel AI SDK (ai and @ai-sdk/openai) against sapi: Chat Completions (generateText,
// streamText and a tool loop) and the Responses API. Reads OPENAI_BASE_URL and OPENAI_API_KEY from
// the environment.
import { createOpenAI } from "@ai-sdk/openai";
import { generateText, stepCountIs, streamText, tool } from "ai";
import { z } from "zod";
import { CHATGPT, CLAUDE, check, done, PROMPT, TOOL_PROMPT, versionOf } from "./check.mjs";

const sapi = createOpenAI({ baseURL: process.env.OPENAI_BASE_URL, apiKey: process.env.OPENAI_API_KEY });

console.log(`ai ${versionOf("ai")}, @ai-sdk/openai ${versionOf("@ai-sdk/openai")}`);
await check(`generateText via chat completions, ${CLAUDE}`, async () => {
  const { text } = await generateText({ model: sapi.chat(CLAUDE), prompt: PROMPT });
  return text;
});
await check(`streamText via chat completions, ${CLAUDE}`, async () => {
  // streamText reports errors through onError and ends the stream; surface them as a FAIL.
  let error;
  const r = streamText({
    model: sapi.chat(CLAUDE),
    prompt: PROMPT,
    onError: ({ error: e }) => {
      error = e;
    },
  });
  let text = "";
  for await (const t of r.textStream) text += t;
  if (error) throw error;
  return text;
});
await check(`generateText with a tool, ${CLAUDE}`, async () => {
  // The SDK runs the tool here, in your program, and sends the result back; sapi never runs it.
  const getWeather = tool({
    description: "Current weather for a city",
    inputSchema: z.object({ city: z.string() }),
    execute: async () => "18°C and sunny",
  });
  const r = await generateText({
    model: sapi.chat(CLAUDE),
    prompt: TOOL_PROMPT,
    tools: { get_weather: getWeather },
    stopWhen: stepCountIs(3),
  });
  return r.steps.some((s) => s.toolCalls.length) ? r.text : "";
});
await check(
  `generateText via responses, ${CHATGPT || "ChatGPT"}`,
  // sapi is stateless, so tell the SDK not to refer back to stored responses.
  async () =>
    (
      await generateText({
        model: sapi.responses(CHATGPT),
        prompt: PROMPT,
        providerOptions: { openai: { store: false } },
      })
    ).text,
  { skip: !CHATGPT },
);
done();

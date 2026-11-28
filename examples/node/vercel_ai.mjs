// The Vercel AI SDK (ai and @ai-sdk/openai) against sapi: Chat Completions (generateText and
// streamText) and the Responses API. Reads OPENAI_BASE_URL and OPENAI_API_KEY from the environment.
import { createOpenAI } from "@ai-sdk/openai";
import { generateText, streamText } from "ai";
import { CHATGPT, CLAUDE, check, done, PROMPT, versionOf } from "./check.mjs";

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
await check(
  `generateText via responses, ${CHATGPT || "ChatGPT"}`,
  async () => (await generateText({ model: sapi.responses(CHATGPT), prompt: PROMPT })).text,
  { skip: !CHATGPT },
);
done();

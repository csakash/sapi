/**
 * Contract tests for Phase 5, tool calling and JSON output: real client SDKs against sapi, for
 * both kinds of provider behind the gateway (the fake provider, and the ChatGPT adapter on a fake
 * OpenAI). Every SDK runs the whole loop: the model asks for a call, the test (as the app) runs
 * the tool, sends the result back, and gets the final answer. sapi itself never runs a tool.
 *
 *   openai-node      Chat Completions (tools, streaming, parse with a Zod response_format) and
 *                    Responses (function calls, streaming, parse with a Zod text format)
 *   anthropic-sdk    Messages (tool_use, streaming, output_config JSON)
 *   Vercel AI SDK    generateText with a tool and a step limit, and with an object output
 *   openai-python, LangChain and the Anthropic Python SDK, when installed
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createOpenAI } from "@ai-sdk/openai";
import Anthropic from "@anthropic-ai/sdk";
import { generateText, Output, stepCountIs, tool } from "ai";
import OpenAI from "openai";
import { zodResponseFormat, zodTextFormat } from "openai/helpers/zod";
import { z } from "zod";
import { ChatGptAdapter } from "../../src/providers/chatgpt-sub/adapter.ts";
import { ChatGptAuth, SESSION_SECRET } from "../../src/providers/chatgpt-sub/session.ts";
import { fakeOpenAi, memoryStore, testSession } from "../fixtures/fake-openai.ts";
import { startTestGateway, TEST_MODELS, type TestGateway } from "../helpers.ts";

let gw: TestGateway;
let key: string;
let root: string;

beforeAll(async () => {
  const up = fakeOpenAi();
  const store = memoryStore({ [SESSION_SECRET]: JSON.stringify(testSession()) });
  const auth = new ChatGptAuth({ openStore: async () => store, fetch: up.fetch });
  gw = await startTestGateway({
    config: { models: { ...TEST_MODELS, gpt: { provider: "chatgpt-sub", model: "gpt-test-1" } } },
    start: { adapters: { "chatgpt-sub": new ChatGptAdapter({ auth, fetch: up.fetch }) } },
  });
  key = gw.addClient("sdk-tools");
  root = `http://127.0.0.1:${gw.server.port}`;
});
afterAll(() => gw.cleanup());

const WEATHER_SCHEMA: {
  type: "object";
  properties: Record<string, { type: string }>;
  required: string[];
  additionalProperties: boolean;
} = {
  type: "object",
  properties: { city: { type: "string" } },
  required: ["city"],
  additionalProperties: false,
};

/** Each provider, and what it answers once the tool result "sunny" comes back. */
const PROVIDERS: Array<[string, string, string]> = [
  ["fake provider", "tools", "result: sunny"],
  ["ChatGPT (fake OpenAI)", "gpt", "chatgpt: result: sunny"],
];

const Weather = z.object({ city: z.string(), degrees: z.number().int() });

describe.each(PROVIDERS)("openai-node Chat Completions → %s", (_name, model, final) => {
  const client = () => new OpenAI({ apiKey: key, baseURL: `${root}/v1`, maxRetries: 0 });
  const tools = [
    {
      type: "function" as const,
      function: { name: "get_weather", description: "Weather for a city", parameters: WEATHER_SCHEMA, strict: true },
    },
  ];

  test("a tool call, then the answer once the app sends the result back", async () => {
    const messages: OpenAI.ChatCompletionMessageParam[] = [{ role: "user", content: "Weather in Paris?" }];
    const r = await client().chat.completions.create({ model, messages, tools });
    const choice = r.choices[0]!;
    expect(choice.finish_reason).toBe("tool_calls");
    const call = choice.message.tool_calls?.[0];
    expect(call?.type).toBe("function");
    if (call?.type !== "function") throw new Error("expected a function call");
    expect(call.id).toMatch(/^call_/);
    expect(call.function.name).toBe("get_weather");
    expect(JSON.parse(call.function.arguments)).toEqual({ city: "x" });

    messages.push(choice.message, { role: "tool", tool_call_id: call.id, content: "sunny" });
    const again = await client().chat.completions.create({ model, messages, tools });
    expect(again.choices[0]?.finish_reason).toBe("stop");
    expect(again.choices[0]?.message.content).toBe(final);
  });

  test("streamed: the SDK's stream helper assembles the call", async () => {
    const stream = client().chat.completions.stream({
      model,
      messages: [{ role: "user", content: "Weather in Paris?" }],
      tools,
      tool_choice: { type: "function", function: { name: "get_weather" } },
    });
    const done = await stream.finalChatCompletion();
    const call = done.choices[0]?.message.tool_calls?.[0];
    expect(done.choices[0]?.finish_reason).toBe("tool_calls");
    expect(call?.type === "function" && JSON.parse(call.function.arguments)).toEqual({ city: "x" });
  });

  test("parse() with a Zod response_format", async () => {
    const r = await client().chat.completions.parse({
      model,
      messages: [{ role: "user", content: "Weather in Paris, as JSON" }],
      response_format: zodResponseFormat(Weather, "weather"),
    });
    expect(r.choices[0]?.message.parsed).toEqual({ city: "x", degrees: 1 });
  });
});

describe.each(PROVIDERS)("openai-node Responses → %s", (_name, model, final) => {
  const client = () => new OpenAI({ apiKey: key, baseURL: `${root}/v1`, maxRetries: 0 });
  const tools = [
    {
      type: "function" as const,
      name: "get_weather",
      description: "Weather for a city",
      parameters: WEATHER_SCHEMA,
      strict: true,
    },
  ];

  test("a function call, then the answer from function_call_output", async () => {
    const r = await client().responses.create({ model, input: "Weather in Paris?", tools });
    const call = r.output.find((i) => i.type === "function_call");
    if (call?.type !== "function_call") throw new Error("expected a function call");
    expect(call.name).toBe("get_weather");
    expect(call.call_id).toMatch(/^call_/);
    expect(JSON.parse(call.arguments)).toEqual({ city: "x" });

    const again = await client().responses.create({
      model,
      tools,
      input: [
        { role: "user", content: "Weather in Paris?" },
        { type: "function_call", call_id: call.call_id, name: call.name, arguments: call.arguments },
        { type: "function_call_output", call_id: call.call_id, output: "sunny" },
      ],
    });
    expect(again.output_text).toBe(final);
  });

  test("streamed, with the final response", async () => {
    const stream = client().responses.stream({ model, input: "Weather in Paris?", tools, tool_choice: "required" });
    const kinds = new Set<string>();
    for await (const ev of stream) kinds.add(ev.type);
    const done = await stream.finalResponse();
    expect(kinds).toContain("response.function_call_arguments.delta");
    const call = done.output.find((i) => i.type === "function_call");
    expect(call?.type === "function_call" && JSON.parse(call.arguments)).toEqual({ city: "x" });
  });

  test("parse() with a Zod text format", async () => {
    const r = await client().responses.parse({
      model,
      input: "Weather in Paris, as JSON",
      text: { format: zodTextFormat(Weather, "weather") },
    });
    expect(r.output_parsed).toEqual({ city: "x", degrees: 1 });
  });
});

describe.each(PROVIDERS)("anthropic-sdk Messages → %s", (_name, model, final) => {
  const client = () => new Anthropic({ apiKey: key, baseURL: root, maxRetries: 0 });
  const tools = [{ name: "get_weather", description: "Weather for a city", input_schema: WEATHER_SCHEMA }];

  test("tool_use, then the answer from tool_result", async () => {
    const messages: Anthropic.MessageParam[] = [{ role: "user", content: "Weather in Paris?" }];
    const r = await client().messages.create({ model, max_tokens: 256, messages, tools });
    expect(r.stop_reason).toBe("tool_use");
    const use = r.content.find((b) => b.type === "tool_use");
    if (use?.type !== "tool_use") throw new Error("expected tool_use");
    expect(use.id).toMatch(/^toolu_/);
    expect(use.input).toEqual({ city: "x" });

    messages.push(
      { role: "assistant", content: r.content },
      { role: "user", content: [{ type: "tool_result", tool_use_id: use.id, content: "sunny" }] },
    );
    const again = await client().messages.create({ model, max_tokens: 256, messages, tools });
    expect(again.stop_reason).toBe("end_turn");
    expect(again.content[0]?.type === "text" && again.content[0].text).toBe(final);
  });

  test("streamed, with the final message", async () => {
    const stream = client().messages.stream({
      model,
      max_tokens: 256,
      messages: [{ role: "user", content: "Weather in Paris?" }],
      tools,
      tool_choice: { type: "tool", name: "get_weather" },
    });
    const done = await stream.finalMessage();
    const use = done.content.find((b) => b.type === "tool_use");
    expect(use?.type === "tool_use" && use.input).toEqual({ city: "x" });
    expect(done.stop_reason).toBe("tool_use");
  });

  test("output_config with a JSON Schema", async () => {
    const r = await client().messages.create({
      model,
      max_tokens: 256,
      messages: [{ role: "user", content: "Weather in Paris, as JSON" }],
      output_config: {
        format: {
          type: "json_schema",
          schema: { ...WEATHER_SCHEMA, properties: { ...WEATHER_SCHEMA.properties, degrees: { type: "integer" } } },
        },
      },
    });
    const text = r.content[0]?.type === "text" ? r.content[0].text : "";
    expect(JSON.parse(text)).toEqual({ city: "x" });
  });
});

describe.each(PROVIDERS)("Vercel AI SDK → %s", (_name, model, final) => {
  const provider = () => createOpenAI({ apiKey: key, baseURL: `${root}/v1` });
  const ran: unknown[] = [];
  const getWeather = tool({
    description: "Weather for a city",
    inputSchema: z.object({ city: z.string() }),
    execute: async (input) => {
      ran.push(input);
      return "sunny";
    },
  });

  test.each([
    ["chat", (m: string) => provider().chat(m)],
    ["responses", (m: string) => provider().responses(m)],
  ] as const)("generateText runs the app's tool and finishes (%s)", async (_api, make) => {
    ran.length = 0;
    const r = await generateText({
      model: make(model),
      prompt: "Weather in Paris?",
      tools: { get_weather: getWeather },
      stopWhen: stepCountIs(3),
      maxRetries: 0,
      // sapi is stateless: without this the SDK refers to earlier output by item_reference.
      providerOptions: { openai: { store: false } },
    });
    expect(ran).toEqual([{ city: "x" }]);
    expect(r.steps[0]?.toolCalls[0]?.toolName).toBe("get_weather");
    expect(r.text).toContain(final.replace(/sunny$/, ""));
  });

  test("generateText with an object output", async () => {
    const r = await generateText({
      model: provider().chat(model),
      output: Output.object({ schema: Weather }),
      prompt: "Weather in Paris, as JSON",
      maxRetries: 0,
    });
    expect(r.output).toEqual({ city: "x", degrees: 1 });
  });
});

const PY = `
import json, os
from openai import OpenAI
import pydantic
model = os.environ["MODEL"]
out = {}
c = OpenAI(max_retries=0)
tools = [{"type": "function", "function": {"name": "get_weather", "description": "Weather for a city",
  "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"], "additionalProperties": False}}}]
msgs = [{"role": "user", "content": "Weather in Paris?"}]
r = c.chat.completions.create(model=model, messages=msgs, tools=tools)
call = r.choices[0].message.tool_calls[0]
out["call"] = [r.choices[0].finish_reason, call.function.name, json.loads(call.function.arguments)]
msgs += [r.choices[0].message.model_dump(exclude_none=True), {"role": "tool", "tool_call_id": call.id, "content": "sunny"}]
out["final"] = c.chat.completions.create(model=model, messages=msgs, tools=tools).choices[0].message.content
s = c.chat.completions.create(model=model, messages=msgs[:1], tools=tools, stream=True)
args = "".join(ch.choices[0].delta.tool_calls[0].function.arguments or "" for ch in s if ch.choices and ch.choices[0].delta.tool_calls)
out["stream_args"] = json.loads(args)
class Weather(pydantic.BaseModel):
    city: str
    degrees: int
p = c.beta.chat.completions.parse(model=model, messages=[{"role": "user", "content": "as JSON"}], response_format=Weather)
out["parsed"] = p.choices[0].message.parsed.model_dump()
if LANGCHAIN:
    from langchain_openai import ChatOpenAI
    from langchain_core.tools import tool as lc_tool
    @lc_tool
    def get_weather(city: str) -> str:
        """Weather for a city."""
        return "sunny"
    llm = ChatOpenAI(model=model, max_retries=0)
    m = llm.bind_tools([get_weather]).invoke("Weather in Paris?")
    out["lc_call"] = [m.tool_calls[0]["name"], m.tool_calls[0]["args"]]
    out["lc_structured"] = llm.with_structured_output(Weather).invoke("as JSON").model_dump()
if ANTHROPIC:
    import anthropic
    a = anthropic.Anthropic(api_key=os.environ["OPENAI_API_KEY"], base_url=os.environ["ROOT"], max_retries=0)
    am = a.messages.create(model=model, max_tokens=128, messages=[{"role": "user", "content": "Weather?"}],
      tools=[{"name": "get_weather", "input_schema": tools[0]["function"]["parameters"]}])
    use = [b for b in am.content if b.type == "tool_use"][0]
    out["anthropic"] = [am.stop_reason, use.name, use.input]
print(json.dumps(out))
`;

const hasPy = (mod: string) =>
  spawnSync("python3", ["-c", `import ${mod}`], { stdio: "ignore", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } })
    .status === 0;
const pyOpenAI = hasPy("openai") && hasPy("pydantic");
const pyLangChain = pyOpenAI && hasPy("langchain_openai");
const pyAnthropic = hasPy("anthropic");

describe.skipIf(!pyOpenAI)("openai-python, LangChain and anthropic-python", () => {
  test.each(PROVIDERS)(
    `%s${pyLangChain ? " (with LangChain)" : ""}${pyAnthropic ? " (with anthropic)" : ""}`,
    async (_name, model, final) => {
      // Async spawn: the gateway runs in this same process and must keep serving.
      const child = Bun.spawn(
        [
          "python3",
          "-c",
          `LANGCHAIN = ${pyLangChain ? "True" : "False"}\nANTHROPIC = ${pyAnthropic ? "True" : "False"}\n${PY}`,
        ],
        {
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            HOME: gw.root,
            OPENAI_BASE_URL: `${root}/v1`,
            OPENAI_API_KEY: key,
            ROOT: root,
            MODEL: model,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect({ code, stderr: code === 0 ? "" : stderr.slice(-3000) }).toEqual({ code: 0, stderr: "" });
      const out = JSON.parse(stdout.trim().split("\n").pop()!);
      expect(out.call).toEqual(["tool_calls", "get_weather", { city: "x" }]);
      expect(out.final).toBe(final);
      expect(out.stream_args).toEqual({ city: "x" });
      expect(out.parsed).toEqual({ city: "x", degrees: 1 });
      if (pyLangChain) {
        expect(out.lc_call).toEqual(["get_weather", { city: "x" }]);
        expect(out.lc_structured).toEqual({ city: "x", degrees: 1 });
      }
      if (pyAnthropic) expect(out.anthropic).toEqual(["tool_use", "get_weather", { city: "x" }]);
    },
    90_000,
  );
});

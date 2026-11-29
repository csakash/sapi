/**
 * Unit tests for Phase 5: the schema checker and the output-check worker, tool parsing in the
 * three doors, the doors' tool-call answers and streams, the output check, the `tools-v1` and
 * `transcript-v2` templates, the Claude parser's structured mode, and the ChatGPT request body
 * and stream (ARI-42 OUT-1, INJ-3, EVAL-3).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CanonicalEvent, CanonicalRequest, ToolCall } from "../../src/canonical.ts";
import { GatewayError } from "../../src/canonical.ts";
import { chatDoor } from "../../src/doors/chat.ts";
import { messagesDoor } from "../../src/doors/messages.ts";
import { responsesDoor } from "../../src/doors/responses.ts";
import type { Door, DoorMeta, ParsedRequest } from "../../src/doors/types.ts";
import { checkSchema, type JsonSchema, validate } from "../../src/json-schema.ts";
import { OutputChecker } from "../../src/output-check.ts";
import { guardOutput } from "../../src/output-guard.ts";
import { templateVersion } from "../../src/prompts/index.ts";
import { decodeEnvelope, ENVELOPES, envelopeKind, renderSystem } from "../../src/prompts/tools-v1.ts";
import { escapeTags, renderPromptV2 } from "../../src/prompts/transcript-v2.ts";
import { responsesBody } from "../../src/providers/chatgpt-sub/adapter.ts";
import { ClaudeStreamParser } from "../../src/providers/claude-sub/stream.ts";
import { exampleFor } from "../../src/providers/fake/adapter.ts";
import { FIXTURES } from "../helpers.ts";

const WEATHER = {
  type: "object",
  properties: { city: { type: "string" } },
  required: ["city"],
  additionalProperties: false,
};

const checker = new OutputChecker(1000);
afterAll(() => checker.close());

function refused(fn: () => unknown): GatewayError {
  try {
    fn();
  } catch (e) {
    if (e instanceof GatewayError) return e;
    throw e;
  }
  throw new Error("expected a refusal");
}

describe("checkSchema (request time)", () => {
  test("accepts common schemas, including Zod's and Pydantic's output", () => {
    for (const s of [
      WEATHER,
      { type: "object", properties: { a: { anyOf: [{ type: "string" }, { type: "null" }] } } },
      {
        type: "object",
        $defs: { P: { type: "object", properties: { next: { $ref: "#/$defs/P" } } } },
        properties: { p: { $ref: "#/$defs/P" } },
      },
      { type: "object", properties: { e: { type: "string", format: "email", pattern: "^(?!\\.)[^@]+@[^@]+$" } } },
      { type: "object", properties: { t: { type: "array", prefixItems: [{ type: "string" }], items: false } } },
      { type: "object", definitions: { X: { type: "integer" } }, properties: { x: { $ref: "#/definitions/X" } } },
      { type: "object", additionalProperties: { type: "number" }, propertyNames: { pattern: "^[a-z]+$" } },
      { type: "object", "x-vendor": { anything: true }, title: "T", examples: [{}] },
    ]) {
      expect(checkSchema(s, "tools[0].parameters", { rootMustBeObject: true })).toBe(s as JsonSchema);
    }
  });

  test.each([
    ["not an object", 5, "a JSON Schema must be an object."],
    ["a non-object root", { type: "string" }, 'the schema must describe an object ("type": "object").'],
    ["an unknown type", { type: "object", properties: { a: { type: "str" } } }, "expected a JSON Schema type"],
    [
      "unevaluatedProperties",
      { type: "object", unevaluatedProperties: false },
      '"unevaluatedProperties" isn\'t supported',
    ],
    ["a dangling $ref", { type: "object", properties: { a: { $ref: "#/$defs/nope" } } }, '"$ref" must point'],
    ["a remote $ref", { type: "object", properties: { a: { $ref: "http://x/s.json" } } }, '"$ref" must point'],
    [
      "a bad pattern",
      { type: "object", properties: { a: { type: "string", pattern: "([" } } },
      "valid regular expression",
    ],
    [
      "a huge pattern",
      { type: "object", properties: { a: { type: "string", pattern: "a".repeat(1001) } } },
      "valid regular expression",
    ],
    [
      "a negative minLength",
      { type: "object", properties: { a: { type: "string", minLength: -1 } } },
      "a whole number",
    ],
    ["an empty anyOf", { type: "object", properties: { a: { anyOf: [] } } }, "a list of schemas"],
  ])("refuses %s", (_n, schema, message) => {
    const e = refused(() => checkSchema(schema, "tools[0].parameters", { rootMustBeObject: true }));
    expect(e.kind).toBe("bad_request");
    expect(e.param).toBe("tools[0].parameters");
    expect(e.message).toContain(message);
  });

  test("limits: size, depth and node count", () => {
    const deep = JSON.parse(`${'{"type":"object","properties":{"a":'.repeat(40)}{}${"}}".repeat(40)}`);
    expect(refused(() => checkSchema(deep, "p")).message).toContain("nested more than 32 levels");
    const big = { type: "object", description: "x".repeat(70_000) };
    expect(refused(() => checkSchema(big, "p")).message).toContain("larger than 64 KB");
    const wide = {
      type: "object",
      properties: Object.fromEntries(Array.from({ length: 2100 }, (_, i) => [`p${i}`, {}])),
    };
    expect(refused(() => checkSchema(wide, "p")).message).toContain("more than 2000 parts");
  });

  test("schema paths mask names that aren't plain", () => {
    const e = refused(() => checkSchema({ type: "object", properties: { "<b>evil</b>": { type: "nope" } } }, "p"));
    expect(e.message).toBe("Invalid request: p.properties.(name).type: expected a JSON Schema type or a list of them.");
  });
});

describe("validate (in the worker)", () => {
  const ok = (s: unknown, v: unknown) => expect(validate(s as JsonSchema, v)).toBeNull();
  const bad = (s: unknown, v: unknown, path: string, msg: string) =>
    expect(validate(s as JsonSchema, v)).toEqual({ path, message: expect.stringContaining(msg) });

  test("types, required and additional properties", () => {
    ok(WEATHER, { city: "Paris" });
    bad(WEATHER, { city: 5 }, "$.city", "should be string, not number");
    bad(WEATHER, {}, "$", "is missing the required property city");
    bad(WEATHER, { city: "P", extra: 1 }, "$", "has a property that isn't allowed");
    bad({ type: "integer" }, 1.5, "$", "should be integer");
    ok({ type: ["string", "null"] }, null);
    ok({ type: "string", nullable: true }, null);
  });

  test("strings, numbers, enums and consts", () => {
    bad({ type: "string", minLength: 3 }, "ab", "$", "shorter than 3");
    bad({ type: "string", maxLength: 2 }, "😀😀😀", "$", "longer than 2");
    ok({ type: "string", maxLength: 2 }, "😀😀");
    bad({ type: "string", pattern: "^[a-z]+$" }, "A", "$", "doesn't match the required pattern");
    ok({ type: "string", pattern: "b" }, "abc");
    bad({ type: "string", format: "date" }, "2026-02-30", "$", "isn't a valid date");
    ok({ type: "string", format: "date-time" }, "2026-11-29T10:00:00Z");
    bad({ type: "string", format: "email" }, "nope", "$", "isn't a valid email");
    ok({ type: "string", format: "unknown-format" }, "anything");
    bad({ type: "number", minimum: 0 }, -1, "$", "below the minimum");
    bad({ type: "number", exclusiveMaximum: 10 }, 10, "$", "should be below 10");
    bad({ type: "number", multipleOf: 0.1 }, 0.35, "$", "multiple of 0.1");
    ok({ type: "number", multipleOf: 0.1 }, 0.3);
    bad({ enum: ["a", { b: [1] }] }, { b: [2] }, "$", "isn't one of the allowed values");
    ok({ enum: ["a", { b: [1], c: 2 }] }, { c: 2, b: [1] });
    bad({ const: 3 }, 4, "$", "isn't the required value");
  });

  test("arrays, composition, refs and conditionals", () => {
    bad({ type: "array", items: { type: "string" } }, ["a", 1], "$[1]", "should be string");
    bad({ type: "array", prefixItems: [{ type: "string" }], items: false }, ["a", "b"], "$[1]", "isn't allowed here");
    bad({ type: "array", uniqueItems: true }, [{ a: 1 }, { a: 1 }], "$", "duplicate items");
    bad({ type: "array", contains: { const: 2 } }, [1, 3], "$", "doesn't contain");
    bad({ anyOf: [{ type: "string" }, { type: "number" }] }, true, "$", "doesn't match any");
    bad({ oneOf: [{ type: "number" }, { type: "integer" }] }, 1, "$", "more than one");
    bad({ not: { type: "string" } }, "x", "$", "isn't allowed");
    bad(
      // Built from JSON: a literal "then" key reads as a thenable to the linter.
      JSON.parse('{"if":{"properties":{"k":{"const":"a"}}},"then":{"required":["a"]}}'),
      { k: "a" },
      "$",
      "required property a",
    );
    const tree = {
      type: "object",
      properties: { kids: { type: "array", items: { $ref: "#" } }, n: { type: "integer" } },
    };
    ok(tree, { n: 1, kids: [{ n: 2, kids: [] }] });
    bad(tree, { kids: [{ kids: [{ n: "x" }] }] }, "$.kids[0].kids[0].n", "should be integer");
    bad({ type: "object", dependentRequired: { a: ["b"] } }, { a: 1 }, "$", "required property b");
  });

  test("an unsafe key from the model is masked in the path", () => {
    expect(validate({ type: "object", additionalProperties: { type: "string" } }, { "<script>": 1 })).toEqual({
      path: "$.(name)",
      message: "should be string, not number",
    });
  });

  test("an exponential schema stops at the step budget", () => {
    let s: unknown = { type: "null" };
    for (let i = 0; i < 12; i++) s = { anyOf: [{ type: "number" }, { type: "integer" }, s, s] };
    expect(validate(s as JsonSchema, "x", 10_000)).toEqual({
      path: "$",
      message: "is too complex to check against this schema",
    });
  });
});

describe("OutputChecker", () => {
  test("checks in the worker, one result per value", async () => {
    expect(
      await checker.check([
        { schema: WEATHER, value: { city: "P" } },
        { schema: WEATHER, value: {} },
      ]),
    ).toEqual([null, { path: "$", message: "is missing the required property city" }]);
  });

  test("an overrun stops the worker, fails as too slow, and the next check gets a fresh one", async () => {
    const c = new OutputChecker(300);
    try {
      const branch = { type: "string", pattern: "^(x+)+y$" };
      const slow = { anyOf: Array.from({ length: 10 }, () => branch) };
      const [p] = await c.check([{ schema: slow, value: "x".repeat(40) }]);
      expect(p?.message).toBe("took too long to check against this schema");
      expect(c.restarts).toBe(1);
      expect(await c.check([{ schema: WEATHER, value: { city: "P" } }])).toEqual([null]);
    } finally {
      c.close();
    }
  });

  test("after close, nothing passes", async () => {
    const c = new OutputChecker();
    c.close();
    expect(await c.check([{ schema: true, value: 1 }])).toEqual([{ path: "$", message: "couldn't be checked" }]);
  });
});

describe("doors: parsing tools", () => {
  const chat = (extra: Record<string, unknown>) =>
    chatDoor.parse({ model: "m", messages: [{ role: "user", content: "hi" }], ...extra }, false);

  test("chat: tools, a named choice, parallel calls off, a JSON Schema format", () => {
    const p = chat({
      tools: [
        { type: "function", function: { name: "get_weather", description: "d", parameters: WEATHER, strict: true } },
      ],
      tool_choice: { type: "function", function: { name: "get_weather" } },
      parallel_tool_calls: false,
      response_format: { type: "json_schema", json_schema: { name: "w", schema: WEATHER, strict: true } },
    });
    expect(p.tools).toEqual([{ name: "get_weather", description: "d", parameters: WEATHER, strict: true }]);
    expect(p.toolChoice).toEqual({ type: "tool", name: "get_weather" });
    expect(p.parallelToolCalls).toBe(false);
    expect(p.output).toEqual({ type: "json_schema", name: "w", schema: WEATHER, strict: true });
    expect(p.ignoredParams).toEqual([]);
  });

  test("chat: allowed_tools narrows the list; the strict default is false", () => {
    const tool = (name: string) => ({ type: "function", function: { name } });
    const p = chat({
      tools: [tool("a"), tool("b"), tool("c")],
      tool_choice: { type: "allowed_tools", allowed_tools: { mode: "required", tools: [tool("b")] } },
    });
    expect(p.tools?.map((t) => t.name)).toEqual(["b"]);
    expect(p.tools?.[0]?.strict).toBe(false);
    expect(p.tools?.[0]?.parameters).toEqual({ type: "object", properties: {} });
    expect(p.toolChoice).toEqual({ type: "required" });
  });

  test("chat: a tool round trip becomes calls and a result with the tool's name", () => {
    const p = chatDoor.parse(
      {
        model: "m",
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"P"}' } },
            ],
          },
          { role: "tool", tool_call_id: "call_1", content: [{ type: "text", text: "sunny" }] },
        ],
      },
      false,
    );
    expect(p.messages).toEqual([
      { role: "user", text: "hi" },
      { role: "assistant", text: "", toolCalls: [{ id: "call_1", name: "get_weather", arguments: '{"city":"P"}' }] },
      { role: "tool", callId: "call_1", name: "get_weather", text: "sunny" },
    ]);
  });

  test.each([
    [{ tools: [{ type: "function", function: { name: "a b" } }] }, 'a tool name is 1-64 letters, digits, "_" or "-"'],
    [
      {
        tools: [
          { type: "function", function: { name: "a" } },
          { type: "function", function: { name: "a" } },
        ],
      },
      "Two tools are named",
    ],
    [{ tool_choice: "required" }, 'tool_choice "required" needs at least one tool.'],
    [
      {
        tools: [{ type: "function", function: { name: "a" } }],
        tool_choice: { type: "function", function: { name: "b" } },
      },
      "tool_choice names a tool that isn't in tools.",
    ],
    [
      { tools: Array.from({ length: 129 }, (_, i) => ({ type: "function", function: { name: `t${i}` } })) },
      "At most 128 tools",
    ],
    [{ response_format: { type: "json_schema" } }, "response_format.json_schema is required"],
    [{ response_format: { type: "json_schema", json_schema: { name: "w" } } }, "a JSON Schema is required"],
    [{ functions: [{ name: "f" }] }, "The legacy functions and function_call parameters aren't supported"],
  ])("chat refuses %j", (extra, message) => {
    expect(refused(() => chat(extra)).message).toContain(message);
  });

  test("responses: function tools default to strict, as the API does; history items map across", () => {
    const p = responsesDoor.parse(
      {
        model: "m",
        tools: [{ type: "function", name: "get_weather", parameters: WEATHER }],
        tool_choice: { type: "allowed_tools", mode: "auto", tools: [{ type: "function", name: "get_weather" }] },
        text: { format: { type: "json_object" } },
        input: [
          { role: "user", content: "hi" },
          { type: "function_call", call_id: "call_1", name: "get_weather", arguments: '{"city":"P"}' },
          { type: "function_call", call_id: "call_2", name: "get_weather", arguments: '{"city":"Q"}' },
          { type: "function_call_output", call_id: "call_1", output: "sunny" },
          { type: "function_call_output", call_id: "call_2", output: [{ type: "input_text", text: "rain" }] },
        ],
      },
      false,
    );
    expect(p.tools?.[0]?.strict).toBe(true);
    expect(p.toolChoice).toEqual({ type: "auto" });
    expect(p.output).toEqual({ type: "json_object" });
    expect(p.messages[1]).toMatchObject({ role: "assistant", text: "" });
    expect((p.messages[1] as { toolCalls: ToolCall[] }).toolCalls.map((c) => c.id)).toEqual(["call_1", "call_2"]);
    expect(p.messages.slice(2)).toEqual([
      { role: "tool", callId: "call_1", name: "get_weather", text: "sunny" },
      { role: "tool", callId: "call_2", name: "get_weather", text: "rain" },
    ]);
  });

  test("messages: tool_use and tool_result blocks, any → required, disable_parallel_tool_use", () => {
    const p = messagesDoor.parse(
      {
        model: "m",
        tools: [{ name: "get_weather", input_schema: WEATHER, type: "custom" }],
        tool_choice: { type: "any", disable_parallel_tool_use: true },
        output_config: { format: { type: "json_schema", schema: WEATHER } },
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            content: [
              { type: "text", text: "Checking." },
              { type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "P" } },
            ],
          },
          {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "toolu_1", content: "sunny", is_error: true },
              { type: "text", text: "thanks" },
            ],
          },
        ],
      },
      false,
    );
    expect(p.toolChoice).toEqual({ type: "required" });
    expect(p.parallelToolCalls).toBe(false);
    expect(p.output).toEqual({ type: "json_schema", name: "response", schema: WEATHER, strict: true });
    expect(p.messages).toEqual([
      { role: "user", text: "hi" },
      {
        role: "assistant",
        text: "Checking.",
        toolCalls: [{ id: "toolu_1", name: "get_weather", arguments: '{"city":"P"}' }],
      },
      { role: "tool", callId: "toolu_1", name: "get_weather", text: "sunny", isError: true },
      { role: "user", text: "thanks" },
    ]);
  });

  test.each([
    [
      [{ role: "user", content: [{ type: "tool_use", id: "t", name: "f", input: {} }] }],
      "tool_use blocks belong in assistant messages",
    ],
    [
      [{ role: "assistant", content: [{ type: "tool_result", tool_use_id: "t" }] }],
      "tool_result blocks belong in user messages",
    ],
    [
      [{ role: "user", content: [{ type: "tool_result", tool_use_id: "nope", content: "x" }] }],
      "answers a tool call that isn't earlier",
    ],
    [
      [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: [
            { type: "tool_use", id: "t1", name: "f", input: {} },
            { type: "tool_use", id: "t1", name: "f", input: {} },
          ],
        },
        { role: "user", content: "x" },
      ],
      "Two tool calls in the conversation have the same ID.",
    ],
  ])("messages refuses a bad conversation: %#", (messages, message) => {
    expect(refused(() => messagesDoor.parse({ model: "m", messages }, false)).message).toContain(message);
  });
});

describe("doors: answers and streams with tool calls", () => {
  const meta: DoorMeta = { requestId: "req_abc", created: 1_700_000_000, model: "m" };
  const parsed: ParsedRequest = {
    alias: "m",
    messages: [{ role: "user", text: "hi" }],
    stream: true,
    ignoredParams: [],
    tools: [{ name: "get_weather", parameters: WEATHER, strict: true }],
    toolChoice: { type: "auto" },
    parallelToolCalls: true,
  };
  const call: ToolCall = { id: "call_X1", name: "get_weather", arguments: '{"city":"P"}' };
  const events: CanonicalEvent[] = [
    { type: "start", providerModel: "m" },
    { type: "text", delta: "Checking." },
    { type: "tool_call", call },
    { type: "done", finish: "tool_calls" },
  ];
  const dec = new TextDecoder();
  const frames = (door: Door) => {
    const w = door.stream(meta, parsed);
    return events.flatMap((e) => w.frames(e)).map((f) => dec.decode(f));
  };
  const answer = { text: "Checking.", toolCalls: [call], finish: "tool_calls" as const, usage: undefined };

  test("chat: tool_calls with content, finish tool_calls; the stream sends the call whole", () => {
    const body = chatDoor.complete(meta, parsed, answer) as any;
    expect(body.choices[0].message).toEqual({
      role: "assistant",
      content: "Checking.",
      refusal: null,
      tool_calls: [{ id: "call_X1", type: "function", function: { name: "get_weather", arguments: '{"city":"P"}' } }],
    });
    expect(body.choices[0].finish_reason).toBe("tool_calls");
    expect((chatDoor.complete(meta, parsed, { ...answer, text: "" }) as any).choices[0].message.content).toBeNull();
    const f = frames(chatDoor).join("");
    expect(f).toContain(
      '"tool_calls":[{"index":0,"id":"call_X1","type":"function","function":{"name":"get_weather","arguments":"{\\"city\\":\\"P\\"}"}}]',
    );
    expect(f).toContain('"finish_reason":"tool_calls"');
  });

  test("messages: a text block, then a tool_use block; the stream closes text before the call", () => {
    const body = messagesDoor.complete(meta, parsed, { ...answer, toolCalls: [{ ...call, id: "toolu_X1" }] }) as any;
    expect(body.content).toEqual([
      { type: "text", text: "Checking." },
      { type: "tool_use", id: "toolu_X1", name: "get_weather", input: { city: "P" } },
    ]);
    expect(body.stop_reason).toBe("tool_use");
    const names = frames(messagesDoor).flatMap((f) => [...f.matchAll(/^event: (\S+)/gm)].map((m) => m[1]));
    expect(names).toEqual([
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
    expect(frames(messagesDoor).join("")).toContain(
      '"index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"city\\":\\"P\\"}"}',
    );
  });

  test("responses: a message item, then a function_call item; tools and choice echoed", () => {
    const body = responsesDoor.complete(meta, parsed, answer) as any;
    expect(body.output[1]).toEqual({
      type: "function_call",
      id: "fc_X1",
      call_id: "call_X1",
      name: "get_weather",
      arguments: '{"city":"P"}',
      status: "completed",
    });
    expect(body.tools).toEqual([
      { type: "function", name: "get_weather", description: null, parameters: WEATHER, strict: true },
    ]);
    expect(body.parallel_tool_calls).toBe(true);
    const f = frames(responsesDoor);
    const names = f.map((x) => /^event: (\S+)/.exec(x)?.[1]);
    expect(names.slice(-5)).toEqual([
      "response.output_item.added",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.done",
      "response.output_item.done",
      "response.completed",
    ]);
    const completed = JSON.parse(f[f.length - 1]!.split("data: ")[1]!);
    expect(completed.response.output.map((i: { type: string }) => i.type)).toEqual(["message", "function_call"]);
  });
});

describe("the output check", () => {
  const base: CanonicalRequest = {
    id: "req_g",
    clientId: "c",
    door: "chat",
    alias: "m",
    provider: "fake",
    model: "fake-tools-1",
    messages: [{ role: "user", text: "hi" }],
    stream: true,
    ignoredParams: [],
    tools: [{ name: "get_weather", parameters: WEATHER, strict: false }],
    toolChoice: { type: "auto" },
  };
  async function run(req: CanonicalRequest, evs: CanonicalEvent[]) {
    async function* src() {
      for (const e of evs) yield e;
    }
    const out: CanonicalEvent[] = [];
    const log = { called: [] as string[] };
    for await (const e of guardOutput(req, src(), checker, { log })) out.push(e);
    return { out, log };
  }
  const raw = (name: string, args: string): CanonicalEvent => ({
    type: "tool_call",
    call: { id: "upstream", name, arguments: args },
  });

  test("text streams; calls wait for the end, get sapi's IDs, and are logged by name", async () => {
    const { out, log } = await run(base, [
      { type: "text", delta: "a" },
      raw("get_weather", '{"city":"P"}'),
      { type: "text", delta: "b" },
      { type: "done", finish: "stop" },
    ]);
    expect(out.map((e) => e.type)).toEqual(["text", "progress", "text", "tool_call", "done"]);
    const c = out.find((e) => e.type === "tool_call") as { call: ToolCall };
    expect(c.call.id).toMatch(/^call_/);
    expect(c.call.id).not.toBe("upstream");
    expect(out[out.length - 1]).toEqual({ type: "done", finish: "tool_calls" });
    expect(log.called).toEqual(["get_weather"]);
  });

  test("Messages requests get toolu_ IDs", async () => {
    const { out } = await run({ ...base, door: "messages" }, [
      raw("get_weather", '{"city":"P"}'),
      { type: "done", finish: "stop" },
    ]);
    expect((out.find((e) => e.type === "tool_call") as { call: ToolCall }).call.id).toMatch(/^toolu_/);
  });

  test("JSON is held whole, checked, then sent as one delta", async () => {
    const req: CanonicalRequest = {
      ...base,
      tools: [],
      output: { type: "json_schema", name: "w", schema: WEATHER, strict: true },
    };
    const { out } = await run(req, [
      { type: "text", delta: '{"ci' },
      { type: "text", delta: 'ty":"P"} ' },
      { type: "done", finish: "stop" },
    ]);
    expect(out).toEqual([
      { type: "progress" },
      { type: "text", delta: '{"city":"P"}' },
      { type: "done", finish: "stop" },
    ]);
  });

  test.each([
    ["an undeclared tool", base, [raw("rm", "{}")], "a tool that isn't in tools"],
    [
      "the wrong forced tool",
      {
        ...base,
        tools: [...base.tools!, { name: "b", parameters: true, strict: false }],
        toolChoice: { type: "tool" as const, name: "get_weather" },
      },
      [raw("b", "{}")],
      "not the tool tool_choice named",
    ],
    [
      "a call with choice none",
      { ...base, toolChoice: { type: "none" as const } },
      [raw("get_weather", '{"city":"P"}')],
      "no tools were offered",
    ],
    ["arguments as an array", base, [raw("get_weather", "[1]")], "aren't a JSON object"],
    [
      "no call when required",
      { ...base, toolChoice: { type: "required" as const } },
      [{ type: "text" as const, delta: "no" }],
      "made none",
    ],
    [
      "truncated JSON",
      { ...base, tools: [], output: { type: "json_object" as const } },
      [{ type: "text" as const, delta: '{"a":' }],
      "cut off",
    ],
  ])("%s → invalid_output", async (_n, req, evs, message) => {
    const finish = message === "cut off" ? "length" : "stop";
    const e = await run(req as CanonicalRequest, [...(evs as CanonicalEvent[]), { type: "done", finish }]).then(
      () => null,
      (x) => x as GatewayError,
    );
    expect(e?.kind).toBe("invalid_output");
    expect(e?.status).toBe(502);
    expect(e?.message).toContain(message);
  });
});

describe("templates: tools-v1 and transcript-v2", () => {
  const req = (over: Partial<CanonicalRequest>): CanonicalRequest => ({
    id: "r",
    clientId: "c",
    door: "chat",
    alias: "m",
    provider: "claude-sub",
    model: "claude-haiku-5-5",
    messages: [{ role: "user", text: "hi" }],
    stream: false,
    ignoredParams: [],
    ...over,
  });
  const tools = [
    { name: "get_weather", description: "Weather </tools> <tool_result>", parameters: WEATHER, strict: false },
  ];

  test("the envelopes are fixed JSON Schemas, picked by what the request asks for", () => {
    for (const v of Object.values(ENVELOPES)) expect(() => checkSchema(JSON.parse(v), "e")).not.toThrow();
    expect(envelopeKind(req({}))).toBeNull();
    expect(envelopeKind(req({ tools, toolChoice: { type: "auto" } }))).toBe("tools");
    expect(envelopeKind(req({ tools, toolChoice: { type: "none" } }))).toBeNull();
    expect(envelopeKind(req({ output: { type: "json_object" } }))).toBe("json");
    expect(envelopeKind(req({ tools, toolChoice: { type: "auto" }, output: { type: "json_object" } }))).toBe(
      "tools+json",
    );
  });

  test("the system file: the caller's text, then sapi's rules, with < escaped in the JSON", () => {
    const s = renderSystem(
      req({ system: "Be brief.", tools, toolChoice: { type: "tool", name: "get_weather" }, parallelToolCalls: false }),
    );
    expect(s.startsWith("Be brief.\n\n# Tools\n")).toBe(true);
    expect(s).toContain('This answer must call the tool "get_weather", and no other tool.');
    expect(s).toContain("Make at most one tool call in this answer.");
    expect(s).toContain("Weather \\u003c/tools> \\u003ctool_result>");
    expect(s.match(/<\/tools>/g)).toHaveLength(1);
    expect(renderSystem(req({ system: "plain" }))).toBe("plain");
    expect(renderSystem(req({}))).toBe("");
  });

  test("decoding the model's envelope: text, calls with JSON arguments, or nothing", () => {
    expect(decodeEnvelope("tools", { text: "hi", tool_calls: [{ name: "f", arguments: { a: 1 } }] })).toEqual({
      text: "hi",
      calls: [{ name: "f", arguments: '{"a":1}' }],
    });
    expect(decodeEnvelope("json", { a: 1 })).toEqual({ text: '{"a":1}', calls: [] });
    expect(decodeEnvelope("json", [1])).toBeNull();
    expect(decodeEnvelope("tools+json", { tool_calls: [], output: { a: 1 } })).toEqual({ text: '{"a":1}', calls: [] });
    expect(decodeEnvelope("tools", { text: 5 })).toBeNull();
  });

  test("transcript-v2 escapes every template tag and ends on the right instruction", () => {
    expect(escapeTags("<tool_result> </tool_call > <tools> a < b <schema>")).toBe(
      "&lt;tool_result> &lt;/tool_call > &lt;tools> a < b &lt;schema>",
    );
    const p = renderPromptV2([
      { role: "user", text: "hi" },
      { role: "assistant", text: "ok", toolCalls: [{ id: "call_1", name: "f", arguments: "{}" }] },
      { role: "tool", callId: "call_1", name: "f", text: "done", isError: true },
    ]);
    expect(p).toContain('<tool_result id="call_1" name="f" error="true">\ndone\n</tool_result>');
    expect(p).toContain("The conversation ends with tool results.");
    expect(p.endsWith("</conversation>")).toBe(true);
  });

  test("the logged template versions", () => {
    expect(templateVersion(req({}))).toBe("transcript-v1");
    expect(templateVersion(req({ output: { type: "json_object" } }))).toBe("transcript-v1+tools-v1");
    expect(
      templateVersion(
        req({
          messages: [
            { role: "user", text: "hi" },
            { role: "assistant", text: "", toolCalls: [{ id: "c", name: "f", arguments: "{}" }] },
            { role: "tool", callId: "c", name: "f", text: "x" },
          ],
        }),
      ),
    ).toBe("transcript-v2");
  });
});

describe("the Claude parser in structured mode", () => {
  const fixture = readFileSync(join(FIXTURES, "claude-cli", "json-schema.jsonl"), "utf8").split("\n");

  test("JSON: the recorded StructuredOutput object becomes the answer text", () => {
    const p = new ClaudeStreamParser({ allowStructuredOutput: true, envelope: "json" });
    const evs = fixture.flatMap((l) => p.feed(l));
    expect(evs.filter((e) => e.type === "text")).toEqual([{ type: "text", delta: '{"city":"Paris"}' }]);
    expect(evs.filter((e) => e.type === "progress")).toHaveLength(1);
    expect(evs[evs.length - 1]).toEqual({ type: "done", finish: "stop" });
  });

  const se = (event: Record<string, unknown>) => JSON.stringify({ type: "stream_event", event });
  const init = JSON.stringify({
    type: "system",
    subtype: "init",
    tools: ["StructuredOutput"],
    mcp_servers: [],
    model: "claude-haiku-5-5",
  });
  const outOfTurns = JSON.stringify({
    type: "result",
    subtype: "error_max_turns",
    is_error: true,
    stop_reason: "tool_use",
  });

  test("tools: a call written straight to the caller's tool is read, with the text before it", () => {
    const p = new ClaudeStreamParser({ allowStructuredOutput: true, envelope: "tools" });
    const evs = [
      init,
      se({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Checking. " } }),
      se({
        type: "content_block_start",
        index: 1,
        content_block: { type: "tool_use", name: "get_weather", input: {} },
      }),
      se({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"city":' } }),
      se({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"Paris"}' } }),
      se({ type: "content_block_start", index: 2, content_block: { type: "tool_use", name: "get_time", input: {} } }),
      outOfTurns,
    ].flatMap((l) => p.feed(l));
    expect(evs.filter((e) => e.type !== "usage")).toEqual([
      { type: "start", providerModel: "claude-haiku-5-5" },
      { type: "progress" },
      { type: "text", delta: "Checking." },
      { type: "tool_call", call: { id: "pending", name: "get_weather", arguments: '{"city":"Paris"}' } },
      { type: "tool_call", call: { id: "pending", name: "get_time", arguments: "{}" } },
      { type: "done", finish: "stop" },
    ]);
  });

  test("a refused StructuredOutput attempt is read leniently; a JSON request never takes direct calls", () => {
    const attempt = [
      init,
      se({
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", name: "StructuredOutput", input: {} },
      }),
      se({
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '{"text":"hi","tool_calls":[]}' },
      }),
      outOfTurns,
    ];
    const p = new ClaudeStreamParser({ allowStructuredOutput: true, envelope: "tools" });
    expect(attempt.flatMap((l) => p.feed(l)).filter((e) => e.type === "text")).toEqual([{ type: "text", delta: "hi" }]);
    const direct = [
      init,
      se({
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", name: "get_weather", input: {} },
      }),
      outOfTurns,
    ];
    const j = new ClaudeStreamParser({ allowStructuredOutput: true, envelope: "json" });
    expect(() => {
      for (const l of direct) j.feed(l);
    }).toThrow(/no structured answer/);
  });

  test("any other error result is still classified as before", () => {
    const p = new ClaudeStreamParser({ allowStructuredOutput: true, envelope: "tools" });
    expect(() => {
      for (const l of [
        init,
        JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "boom" }),
      ])
        p.feed(l);
    }).toThrow(/claude process reported an error/);
  });

  test("tools: an object that isn't sapi's envelope is invalid output", () => {
    const p = new ClaudeStreamParser({ allowStructuredOutput: true, envelope: "tools" });
    expect(() => {
      for (const l of fixture) p.feed(l);
    }).toThrow(/no structured answer/);
  });
});

describe("ChatGPT: the request body and the stream", () => {
  const req: CanonicalRequest = {
    id: "r",
    clientId: "c",
    door: "responses",
    alias: "gpt",
    provider: "chatgpt-sub",
    model: "gpt-test-1",
    messages: [
      { role: "user", text: "hi" },
      {
        role: "assistant",
        text: "Checking.",
        toolCalls: [{ id: "call_1", name: "get_weather", arguments: '{"city":"P"}' }],
      },
      { role: "tool", callId: "call_1", name: "get_weather", text: "sunny" },
    ],
    stream: true,
    ignoredParams: [],
    tools: [{ name: "get_weather", parameters: WEATHER, strict: true }],
    toolChoice: { type: "required" },
    parallelToolCalls: false,
    output: { type: "json_schema", name: "w", schema: WEATHER, strict: true },
  };

  test("tools, choice, parallel, format and history as Responses items; nothing else", () => {
    expect(responsesBody(req)).toEqual({
      model: "gpt-test-1",
      input: [
        { type: "message", role: "user", content: "hi" },
        { type: "message", role: "assistant", content: "Checking." },
        { type: "function_call", call_id: "call_1", name: "get_weather", arguments: '{"city":"P"}' },
        { type: "function_call_output", call_id: "call_1", output: "sunny" },
      ],
      tools: [{ type: "function", name: "get_weather", parameters: WEATHER, strict: true }],
      tool_choice: "required",
      parallel_tool_calls: false,
      text: { format: { type: "json_schema", name: "w", schema: WEATHER, strict: true } },
      store: false,
      stream: true,
    });
  });
});

describe("the fake provider's example values", () => {
  test("fit their schema", () => {
    for (const s of [
      WEATHER,
      {
        type: "object",
        properties: { n: { type: "integer", minimum: -9007199254740991 }, d: { type: "string", format: "date" } },
        required: ["n", "d"],
      },
      { type: "object", properties: { l: { type: "array", minItems: 2, items: { enum: ["a"] } } }, required: ["l"] },
    ])
      expect(validate(s as JsonSchema, exampleFor(s as JsonSchema))).toBeNull();
  });
});

describe("review fixes: the output-check pool", () => {
  // Ten catastrophic branches: about 3 s of regex work on 40 "x"s, beyond any budget below.
  const slowSchema = { anyOf: Array.from({ length: 10 }, () => ({ type: "string", pattern: "^(x+)+y$" })) };
  const slow = { schema: slowSchema as JsonSchema, value: "x".repeat(40) };
  const quick = { schema: WEATHER as JsonSchema, value: { city: "P" } };

  test("one app's slow batches delay another app's check by at most one budget", async () => {
    const c = new OutputChecker(400, 1);
    try {
      const a = [1, 2, 3].map(() => c.check([slow], { key: "app-a" }));
      await Bun.sleep(50);
      const t = performance.now();
      expect(await c.check([quick], { key: "app-b" })).toEqual([null]);
      // In arrival order it would wait behind all three of app A's batches (1.2 s).
      expect(performance.now() - t).toBeLessThan(700);
      expect((await Promise.all(a)).map((r) => r[0]?.message)).toEqual(
        Array(3).fill("took too long to check against this schema"),
      );
    } finally {
      c.close();
    }
  });

  test("an aborted request's queued batch is dropped and never runs", async () => {
    const c = new OutputChecker(400, 1);
    try {
      const running = c.check([slow], { key: "app-a" });
      const ac = new AbortController();
      const queued = c.check([quick], { key: "app-b", signal: ac.signal });
      ac.abort(new Error("client gone"));
      await expect(queued).rejects.toThrow("client gone");
      await running;
      await Bun.sleep(50);
      expect(c.stats).toEqual({ started: 1, timedOut: 1, cancelled: 1 });
    } finally {
      c.close();
    }
  });

  test("an aborted request's running batch is stopped, and the next one gets a fresh worker", async () => {
    const c = new OutputChecker(5000, 1);
    try {
      const ac = new AbortController();
      const t = performance.now();
      const running = c.check([slow], { signal: ac.signal });
      await Bun.sleep(100);
      ac.abort(new Error("kill switch"));
      await expect(running).rejects.toThrow("kill switch");
      expect(await c.check([quick])).toEqual([null]);
      expect(performance.now() - t).toBeLessThan(2000);
      expect(c.stats.cancelled).toBe(1);
    } finally {
      c.close();
    }
  });
});

describe("review fixes: the output check", () => {
  const req: CanonicalRequest = {
    id: "req_b",
    clientId: "cli_b",
    door: "chat",
    alias: "m",
    provider: "fake",
    model: "fake-tools-1",
    messages: [{ role: "user", text: "hi" }],
    stream: false,
    ignoredParams: [],
    tools: [{ name: "get_weather", parameters: WEATHER, strict: false }],
    toolChoice: { type: "auto" },
  };
  const call = (n: number): CanonicalEvent => ({
    type: "tool_call",
    call: { id: "up", name: "get_weather", arguments: `{"city":"c${n}"}` },
  });
  async function drain(events: CanonicalEvent[], c: Pick<OutputChecker, "check">) {
    async function* src() {
      for (const e of events) yield e;
    }
    const out: CanonicalEvent[] = [];
    for await (const e of guardOutput(req, src(), c as OutputChecker)) out.push(e);
    return out;
  }

  test("all of an answer's calls are checked in one batch, keyed by client", async () => {
    const batches: Array<{ n: number; key: string | undefined }> = [];
    const spy = {
      check: async (checks: unknown[], opts?: { key?: string }) => {
        batches.push({ n: checks.length, key: opts?.key });
        return checks.map(() => null);
      },
    };
    const out = await drain([call(1), call(2), call(3), { type: "done", finish: "stop" }], spy);
    expect(batches).toEqual([{ n: 3, key: "cli_b" }]);
    expect(out.filter((e) => e.type === "tool_call")).toHaveLength(3);
  });

  test("more than 128 calls in one answer is invalid output, before any check runs", async () => {
    let ran = 0;
    const spy = {
      check: async (checks: unknown[]) => {
        ran++;
        return checks.map(() => null);
      },
    };
    const events = [
      ...Array.from({ length: 129 }, (_, i) => call(i)),
      { type: "done", finish: "stop" } as CanonicalEvent,
    ];
    await expect(drain(events, spy)).rejects.toThrow("more than 128 tool calls in one answer");
    expect(ran).toBe(0);
  });

  test("a later call that fails names that call's tool; none of the calls is sent", async () => {
    const spy = {
      check: async (checks: unknown[]) =>
        checks.map((_, i) => (i === 1 ? { path: "$.city", message: "is wrong" } : null)),
    };
    await expect(drain([call(1), call(2), { type: "done", finish: "stop" }], spy)).rejects.toThrow(
      "in the call to get_weather, city is wrong",
    );
  });
});

describe("review fixes: the reserved tool name and failed tool results", () => {
  test.each([
    [
      chatDoor,
      {
        model: "m",
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "function", function: { name: "StructuredOutput" } }],
      },
    ],
    [responsesDoor, { model: "m", input: "hi", tools: [{ type: "function", name: "structuredoutput" }] }],
    [
      messagesDoor,
      {
        model: "m",
        messages: [{ role: "user", content: "hi" }],
        tools: [{ name: "STRUCTUREDOUTPUT", input_schema: { type: "object" } }],
      },
    ],
  ] as Array<[Door, unknown]>)("%#: a tool named StructuredOutput (any case) is a 400 at every door", (door, body) => {
    const e = refused(() => door.parse(body, false));
    expect(e.status).toBe(400);
    expect(e.message).toContain('the tool name "StructuredOutput" is reserved');
  });

  test("a tool_result marked is_error reaches ChatGPT marked in words", () => {
    const p = messagesDoor.parse(
      {
        model: "gpt",
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "P" } }],
          },
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "city not found", is_error: true }],
          },
        ],
      },
      false,
    );
    const body = responsesBody({
      id: "r",
      clientId: "c",
      door: "messages",
      alias: "gpt",
      provider: "chatgpt-sub",
      model: "gpt-test-1",
      messages: p.messages,
      stream: false,
      ignoredParams: [],
    }) as { input: Array<Record<string, unknown>> };
    expect(body.input[2]).toEqual({
      type: "function_call_output",
      call_id: "toolu_1",
      output: "Error: city not found",
    });
    expect(renderPromptV2(p.messages)).toContain('error="true"');
  });
});

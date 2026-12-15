import { beforeEach, expect, test, vi } from "vitest";
import { z } from "zod";
import { agent, defineGraph, runGraph, script, type Node } from "@hms1499/servkit";
import sentiment from "../examples/sentiment/graph.ts";
import { chatReply, raw, sentBodies, stubFetch } from "./helpers.js";

const local = { backend: "local" } as const;
const guardOk = chatReply("OK");
const text = { text: " I love it " };
const fails = (run: Promise<unknown>) => run.then(() => expect.unreachable("expected an error"), (e) => e);

beforeEach(() => vi.stubEnv("SERV_API_KEY", "k"));

/** A graph without a guard, whose output is { answer: string }. */
const graphOf = (...nodes: Node[]) =>
  defineGraph({ name: "g", input: z.object({}), output: z.object({ answer: z.string() }), nodes });
const ask = (model = "gpt-6-luna") =>
  agent("ask", { model, schema: z.object({ answer: z.string() }), prompt: "Answer.", input: () => ({}) });

test("runs nodes in order and returns the last node's output", async () => {
  stubFetch(guardOk, chatReply({ verdict: "POSITIVE" }), chatReply({ reason: "They love it." }));
  const r = await runGraph(sentiment, text, local);
  expect(r.output).toEqual({ verdict: "POSITIVE", reason: "They love it." });
  expect(r.trace.map((t) => [t.type, t.node])).toEqual([
    ["guard", "prompt-guard"],
    ["script", "clean"],
    ["decision", "tone"],
    ["agent", "explain"],
    ["script", "assemble"],
  ]);
  expect(r.trace[1]).toMatchObject({ model: null, costUsd: 0, inputTokens: 0, requestId: null });
  // Each stubbed reply reports 274 input and 41 output tokens.
  expect(r.trace[2]).toMatchObject({ model: "gpt-6-luna", inputTokens: 274, outputTokens: 41, requestId: "req-1" });
  expect(r.usage).toEqual({ inputTokens: 3 * 274, outputTokens: 3 * 41 });
  expect(r.costUsd).toBeCloseTo((3 * (274 * 13 + 41 * 65)) / 1e8, 12);
  expect(r).toMatchObject({ backend: "local", servRunId: null, recordedAt: null });
  expect(r.runId).toMatch(/^[0-9a-f-]{36}$/);
});

test("skips a node whose when is false", async () => {
  const f = stubFetch(guardOk, chatReply({ verdict: "NEUTRAL" }));
  const r = await runGraph(sentiment, text, local);
  expect(r.output).toEqual({ verdict: "NEUTRAL", reason: "No strong sentiment." });
  expect(r.trace.map((t) => t.node)).not.toContain("explain");
  expect(sentBodies(f)).toHaveLength(2);
});

test("ctx.stop ends the run with that output", async () => {
  const f = stubFetch();
  const stop = (output: unknown) => script("early", (ctx) => ctx.stop(output));
  const r = await runGraph(graphOf(stop({ answer: "done" }), ask()), {}, local);
  expect(r.output).toEqual({ answer: "done" });
  expect(r.trace.map((t) => t.node)).toEqual(["early"]);
  expect(await fails(runGraph(graphOf(stop({ wrong: 1 }), ask()), {}, local))).toMatchObject({
    name: "OutputInvalid",
  });
  expect(f).not.toHaveBeenCalled();
});

test("a model node sends its prompt, its input as JSON, and a strict schema", async () => {
  const f = stubFetch(guardOk, chatReply({ verdict: "NEUTRAL" }));
  await runGraph(sentiment, text, local);
  const tone = sentBodies(f)[1];
  expect(tone.model).toBe("gpt-6-luna");
  expect(tone.messages).toEqual([
    { role: "system", content: "Classify the sentiment of the text." },
    { role: "user", content: '{"text":"I love it"}' },
  ]);
  expect(tone.response_format).toMatchObject({
    type: "json_schema",
    json_schema: { name: "tone", strict: true, schema: { required: ["verdict"], additionalProperties: false } },
  });
});

test("waits for an async script", async () => {
  const r = await runGraph(graphOf(script("slow", async () => ({ answer: "later" }))), {}, local);
  expect(r.output).toEqual({ answer: "later" });
});

test("bad input throws InputInvalid before any request", async () => {
  const f = stubFetch();
  const error = await fails(runGraph(sentiment, { text: 5 }, { ...local, runId: "r1" }));
  expect(error).toMatchObject({ name: "InputInvalid", runId: "r1" });
  expect(error.message).toContain("text");
  expect(f).not.toHaveBeenCalled();
});

test.each([
  ["breaks the schema", { body: chatReply({ verdict: "GREAT" }).body }, '{"verdict":"GREAT"}'],
  ["is not JSON", chatReply(null, { message: { content: "Sure!" } }), "Sure!"],
  ["is a refusal", chatReply(null, { message: { content: null, refusal: "I can't." } }), "I can't."],
])("a node reply that %s throws OutputInvalid with the raw text", async (_name, reply, rawText) => {
  stubFetch(guardOk, reply);
  const error = await fails(runGraph(sentiment, text, { ...local, runId: "r1" }));
  expect(error).toMatchObject({ name: "OutputInvalid", rawText, runId: "r1" });
  expect(error.message).toContain('"tone"');
});

test("a reply cut off by the token limit throws OutputTruncated", async () => {
  stubFetch(guardOk, chatReply({ verdict: "POSITIVE" }, { finish_reason: "length" }));
  expect(await fails(runGraph(sentiment, text, local))).toMatchObject({ name: "OutputTruncated" });
});

test("the guard sees the input first, and a block stops the run", async () => {
  const f = stubFetch({ body: raw("guard").body, headers: { "x-openserv-request-id": "guard-1" } });
  const error = await fails(runGraph(sentiment, text, { ...local, runId: "r1" }));
  expect(error).toMatchObject({ name: "GuardBlocked", servRunId: "guard-1", runId: "r1" });
  const bodies = sentBodies(f);
  expect(bodies).toHaveLength(1);
  expect(bodies[0].tools).toEqual([{ type: "function", function: { name: "serv_prompt_guard" } }]);
  expect(bodies[0].messages[1].content).toBe(JSON.stringify(text));
});

test.each([
  ["content null", { content: null }],
  ["content empty", { content: "" }],
  ["no content", {}],
])("synthetic: a guard refusal with %s is also GuardBlocked", async (_name, content) => {
  const message = { ...content, refusal: "I can't share that." };
  stubFetch(chatReply(null, { finish_reason: "stop", message }));
  expect(await fails(runGraph(sentiment, text, local))).toMatchObject({ name: "GuardBlocked" });
});

test("an error inside a script names the node and keeps the cause", async () => {
  const broken = script("broken", () => {
    throw new TypeError("oops");
  });
  const error = await fails(runGraph(graphOf(broken), {}, { ...local, runId: "r1" }));
  expect(error).toMatchObject({ name: "GraphRunFailed", runId: "r1" });
  expect(error.message).toMatch(/"broken".*oops/);
  expect(error.cause).toBeInstanceOf(TypeError);
});

test("a graph without nodes cannot run locally", async () => {
  const contract = defineGraph({ name: "g", input: z.object({}), output: z.object({}) });
  const error = await fails(runGraph(contract, {}, local));
  expect(error.name).toBe("GraphInvalid");
  expect(error.message).toContain("nodes");
});

test("an unknown model price gives costUsd null, not 0", async () => {
  stubFetch(chatReply({ answer: "a" }));
  const r = await runGraph(graphOf(ask("brand-new-model")), {}, local);
  expect(r.trace[0]!.costUsd).toBeNull();
  expect(r.costUsd).toBeNull();
});

test.each([["no choices", { usage: {} }], ["no usage", { choices: [{ message: { content: "{}" } }] }]])(
  "a reply with %s is a typed error, also from the guard",
  async (_name, body) => {
    stubFetch({ body });
    expect(await fails(runGraph(sentiment, text, local))).toMatchObject({ name: "OutputInvalid" });
  },
);

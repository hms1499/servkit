import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { z } from "zod";
import { defineGraph, runGraph } from "@hms1499/servkit";
import sentiment from "../examples/sentiment/graph.ts";
import { chatReply, raw, sentBodies, stubFetch } from "./helpers.js";

// Only a contract: the nodes live in the console.
const contract = defineGraph({ name: "sentiment", input: sentiment.input, output: sentiment.output });
const text = { text: "I love this product" };
const live = { backend: "console", graphId: "gr_0000000000000001" } as const;
const headers = { "x-openserv-request-id": "run-1" };
/** Our real graph run, with some top-level fields of the body changed. */
const graphReply = (change: Record<string, unknown> = {}) => ({
  body: { ...raw("graph-run").body, ...change },
  headers,
});

beforeEach(() => vi.stubEnv("SERV_API_KEY", "k"));

test("returns the validated output of our real recorded run", async () => {
  const f = stubFetch(graphReply());
  const r = await runGraph(contract, text, { ...live, runId: "r1" });
  expect(r.output).toEqual({
    verdict: "POSITIVE",
    reason: "The text expresses love for the product, indicating a positive sentiment.",
  });
  expect(r).toMatchObject({ runId: "r1", servRunId: "run-1", backend: "console", costUsd: null });
  expect(r.usage).toEqual({ inputTokens: 593, outputTokens: 72 });
  expect(r.trace).toMatchObject([{ node: "sentiment", type: "graph", model: live.graphId, costUsd: null }]);
  expect(sentBodies(f)).toEqual([{ model: live.graphId, instructions: JSON.stringify(text) }]);
});

test("falls back to output[].content[].text", async () => {
  stubFetch(graphReply({ output_text: undefined }));
  const r = await runGraph(contract, text, live);
  expect(r.output.verdict).toBe("POSITIVE");
});

test.each([
  ["a tool call", "ToolCallUnsupported", /lookup_order/,
    { status: "incomplete", output: [{ type: "function_call", name: "lookup_order" }] }],
  ["status incomplete", "OutputTruncated", /incomplete/, { status: "incomplete" }],
  ["status failed", "GraphRunFailed", /failed/, { status: "failed" }],
  ["no text at all", "OutputInvalid", /JSON/, { output_text: undefined, output: [] }],
  ["an output that breaks the contract", "OutputInvalid", /verdict/, { output_text: '{"verdict":"GREAT"}' }],
])("synthetic: %s is a typed error with both run ids", async (_name, name, message, change) => {
  stubFetch(graphReply(change));
  const error = await runGraph(contract, text, { ...live, runId: "r1" }).catch((e) => e);
  expect(error).toMatchObject({ name, runId: "r1", servRunId: "run-1" });
  expect(error.message).toMatch(message);
});

test("a missing graphId throws InputInvalid before any request", async () => {
  const f = stubFetch();
  await expect(runGraph(sentiment, text, { backend: "console" })).rejects.toMatchObject({ name: "InputInvalid" });
  await expect(runGraph(sentiment, text, { backend: "replay", from: "console" })).rejects.toMatchObject({
    name: "InputInvalid",
  });
  expect(f).not.toHaveBeenCalled();
});

test("the guard runs before the graph, and a block means the graph never runs", async () => {
  const ok = stubFetch(chatReply("OK"), graphReply());
  const r = await runGraph(sentiment, text, live);
  expect(r.trace.map((t) => t.type)).toEqual(["guard", "graph"]);
  expect(sentBodies(ok)[1].model).toBe(live.graphId);

  const blocked = stubFetch({ body: raw("guard").body });
  await expect(runGraph(sentiment, text, live)).rejects.toMatchObject({ name: "GuardBlocked" });
  expect(sentBodies(blocked)).toHaveLength(1);
});

test("a console replay is keyed by graphVersion", async () => {
  const fixturesDir = mkdtempSync(join(tmpdir(), "servkit-"));
  onTestFinished(() => rmSync(fixturesDir, { recursive: true }));
  stubFetch(graphReply());
  const recorded = await runGraph(contract, text, { ...live, record: true, fixturesDir });

  const f = stubFetch();
  const replay = { ...live, backend: "replay", from: "console", fixturesDir } as const;
  const same = await runGraph(contract, text, { ...replay, graphVersion: "1" });
  expect(same.output).toEqual(recorded.output);
  expect(same).toMatchObject({ backend: "replay", servRunId: "run-1" });
  await expect(runGraph(contract, text, { ...replay, graphVersion: "2" })).rejects.toMatchObject({
    name: "FixtureMissing",
  });
  expect(f).not.toHaveBeenCalled();
});

test("the output type follows the contract", async () => {
  const g = defineGraph({ name: "n", input: z.object({}), output: z.object({ n: z.number() }) });
  stubFetch(graphReply({ output_text: '{"n":2}' }));
  const r = await runGraph(g, {}, live);
  expect(r.output.n + 1).toBe(3);
});

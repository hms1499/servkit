import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { defineGraph, runGraph, script, type ModelNode } from "@hms1499/servkit";
import sentiment from "../examples/sentiment/graph.ts";
import { chatReply, raw, stubFetch } from "./helpers.js";

const text = { text: "I love it" };
let fixturesDir: string;

beforeEach(() => {
  fixturesDir = mkdtempSync(join(tmpdir(), "servkit-"));
  vi.stubEnv("SERV_API_KEY", "");
});
afterEach(() => rmSync(fixturesDir, { recursive: true }));

const record = () => {
  stubFetch(chatReply("OK"), chatReply({ verdict: "POSITIVE" }), chatReply({ reason: "They love it." }));
  return runGraph(sentiment, text, { backend: "local", record: true, fixturesDir, apiKey: "sk-secret" });
};
const replay = (graph = sentiment) => runGraph(graph, text, { backend: "replay", fixturesDir });
const files = () =>
  readdirSync(fixturesDir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".json")).sort();

test("record then replay gives the same result, with no request and no API key", async () => {
  const live = await record();
  const f = stubFetch();
  const again = await replay();
  expect(again.output).toEqual(live.output);
  expect(again.usage).toEqual(live.usage);
  expect(again.costUsd).toBe(live.costUsd);
  expect(again.trace.map((t) => t.node)).toEqual(live.trace.map((t) => t.node));
  expect(again.backend).toBe("replay");
  expect(Date.parse(again.recordedAt!)).toBeGreaterThan(0);
  expect(live.recordedAt).toBeNull();
  expect(f).not.toHaveBeenCalled();
});

test("editing a prompt makes replay fail and name the node", async () => {
  await record();
  const nodes = sentiment.nodes!.map((n) => (n.name === "tone" ? { ...(n as ModelNode), prompt: "New." } : n));
  const error = await replay(defineGraph({ ...sentiment, nodes })).catch((e) => e);
  expect(error.name).toBe("FixtureMissing");
  expect(error.message).toContain('"tone"');
  expect(error.message).toContain("servkit record");
});

test("scripts run for real on replay", async () => {
  await record();
  const assemble = script("assemble", (ctx) => ({ verdict: ctx.out.tone.verdict, reason: "new code" }));
  const r = await replay(defineGraph({ ...sentiment, nodes: [...sentiment.nodes!.slice(0, -1), assemble] }));
  expect(r.output.reason).toBe("new code");
});

test("a recorded guard block replays as GuardBlocked", async () => {
  stubFetch({ body: raw("guard").body });
  const opts = { backend: "local", record: true, fixturesDir, apiKey: "k" } as const;
  await expect(runGraph(sentiment, text, opts)).rejects.toMatchObject({ name: "GuardBlocked" });
  await expect(replay()).rejects.toMatchObject({ name: "GuardBlocked" });
});

test("fixtures are small, named after their node, and hold no secrets", async () => {
  await record();
  expect(files()).toEqual([
    expect.stringMatching(/^sentiment\/guard\/[0-9a-f]{64}\.json$/),
    expect.stringMatching(/^sentiment\/local\/explain-[0-9a-f]{64}\.json$/),
    expect.stringMatching(/^sentiment\/local\/tone-[0-9a-f]{64}\.json$/),
  ]);
  for (const file of files()) {
    const content = readFileSync(join(fixturesDir, file), "utf8");
    expect(content).not.toContain("sk-secret");
    expect(Object.keys(JSON.parse(content)).sort()).toEqual(["body", "costUsd", "recordedAt", "servRunId"]);
  }
});

test("nothing is written unless record is true", async () => {
  stubFetch(chatReply("OK"), chatReply({ verdict: "NEUTRAL" }));
  await runGraph(sentiment, text, { backend: "local", fixturesDir, apiKey: "k" });
  expect(files()).toEqual([]);
});

test("a replay cannot be recorded", async () => {
  await expect(
    runGraph(sentiment, text, { backend: "replay", record: true, fixturesDir }),
  ).rejects.toMatchObject({ name: "InputInvalid" });
});

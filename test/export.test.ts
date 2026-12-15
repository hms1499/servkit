import { expect, test } from "vitest";
import { z } from "zod";
import { defineGraph, exportGraph, script } from "@hms1499/servkit";
import { main } from "../src/cli.js";
import sentiment from "../examples/sentiment/graph.ts";
import { stubFetch } from "./helpers.js";

const io = { input: z.object({ text: z.string() }), output: z.object({ ok: z.boolean() }) };

test("draws the nodes in order and marks conditional ones", () => {
  expect(exportGraph(sentiment).mermaid).toBe(
    [
      "flowchart TD",
      "  start([Start])",
      '  n1["SCRIPT clean"]',
      '  n2["DECISION tone"]',
      '  n3["AGENT explain (conditional)"]',
      '  n4["SCRIPT assemble"]',
      "  start --> n1 --> n2 --> n3 --> n4",
    ].join("\n"),
  );
});

test("a node named like a Mermaid keyword cannot break the diagram", () => {
  const graph = defineGraph({ name: "g", ...io, nodes: [script("end", () => ({ ok: true }))] });
  expect(exportGraph(graph).mermaid).toContain('n1["SCRIPT end"]');
});

test("the draft prompt covers the contract and each node, in order", () => {
  const { prompt } = exportGraph(sentiment);
  const parts = [
    '"sentiment"',
    '"text"',
    "Step 1 (Script) clean",
    "ctx.input.text.trim()",
    "Step 2 (Decision) tone",
    "Classify the sentiment of the text.",
    "Step 3 (Agent) explain",
    '!== "NEUTRAL"',
    "Explain in one sentence why the text has this sentiment.",
    "Step 4 (Script) assemble",
    "No strong sentiment.",
    "Return only JSON",
    '"POSITIVE"',
  ];
  let from = 0;
  for (const part of parts) {
    const at = prompt.indexOf(part, from);
    expect(at, `"${part}" is missing or out of order`).toBeGreaterThanOrEqual(0);
    from = at;
  }
});

test("the output schema can be pasted into the console", () => {
  expect(exportGraph(sentiment).outputSchema).toEqual({
    type: "object",
    properties: {
      verdict: { type: "string", enum: ["POSITIVE", "NEGATIVE", "NEUTRAL"] },
      reason: { type: "string" },
    },
    required: ["verdict", "reason"],
    additionalProperties: false,
  });
});

test("consolePrompt replaces the draft", () => {
  const graph = defineGraph({ ...sentiment, consolePrompt: "My own prompt." });
  expect(exportGraph(graph).prompt).toBe("My own prompt.");
  expect(exportGraph(graph).mermaid).toContain("flowchart TD");
});

test("without nodes, consolePrompt is required", () => {
  expect(() => exportGraph(defineGraph({ name: "g", ...io }))).toThrow(/consolePrompt/);
  expect(exportGraph(defineGraph({ name: "g", ...io, consolePrompt: "Do it." }))).toMatchObject({
    mermaid: null,
    prompt: "Do it.",
  });
});

test("the CLI prints the three parts and calls nothing", async () => {
  const f = stubFetch();
  let out = "";
  const code = await main(["export", "examples/sentiment/graph.ts"], { out: (s) => (out += s), err: () => {} });
  expect(code).toBe(0);
  expect(out.match(/^## .*/gm)).toEqual(["## Diagram", "## Console prompt", "## Output schema"]);
  expect(f).not.toHaveBeenCalled();
});

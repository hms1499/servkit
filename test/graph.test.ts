import { expect, test } from "vitest";
import { z } from "zod";
import { agent, decision, defineGraph, GraphInvalid, script, type Node } from "@hms1499/servkit";

const io = { input: z.object({ text: z.string() }), output: z.object({ verdict: z.string() }) };
const last = script("last", () => ({ verdict: "x" }));
const model = { model: "gpt-6-luna", prompt: "Do it.", input: () => ({}) };
const define = (...nodes: Node[]) => defineGraph({ name: "g", ...io, nodes });

/** Runs fn, checks that it throws GraphInvalid, and returns the message. */
function invalid(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(GraphInvalid);
    return (error as Error).message;
  }
  throw new Error("expected GraphInvalid, but nothing was thrown");
}

test("rejects duplicate node names", () => {
  const a = script("a", () => 1);
  expect(invalid(() => define(a, a, last))).toMatch(/two nodes.*"a"/);
});

test("rejects names that are unsafe in file paths", () => {
  expect(invalid(() => defineGraph({ name: "../x", ...io }))).toContain('"../x"');
  expect(invalid(() => script("a b", () => 1))).toContain('"a b"');
});

test("rejects when on the last node", () => {
  const maybe = script("maybe", () => 1, { when: () => true });
  expect(invalid(() => define(last, maybe))).toMatch(/last node/);
  expect(() => define(maybe, last)).not.toThrow();
});

test("rejects a Decision with a free string", () => {
  const message = invalid(() => decision("d", { ...model, schema: z.object({ reason: z.string() }) }));
  expect(message).toContain('"d"');
  expect(message).toContain('"reason"');
});

test("accepts a Decision with booleans and string enums", () => {
  const schema = z.object({ ok: z.boolean(), tone: z.enum(["GOOD", "BAD"]), kind: z.literal("a") });
  expect(() => define(decision("d", { ...model, schema }), last)).not.toThrow();
});

test("rejects an optional field in a model schema", () => {
  const message = invalid(() => agent("a", { ...model, schema: z.object({ note: z.string().optional() }) }));
  expect(message).toContain('"note"');
  expect(message).toContain(".nullable()");
});

test.each([
  ["array", z.object({ items: z.array(z.object({ deep: z.string().optional() })) })],
  ["union", z.object({ either: z.union([z.string(), z.object({ deep: z.string().optional() })]) })],
  // A field called "properties" must not confuse the search.
  ["field named properties", z.object({ properties: z.object({ deep: z.string().optional() }) })],
])("rejects an optional field nested in: %s", (_name, schema) => {
  expect(invalid(() => agent("a", { ...model, schema }))).toContain('"deep"');
});

test.each([
  ["z.record", z.object({ tags: z.record(z.string(), z.string()) })],
  ["z.looseObject", z.object({ tags: z.looseObject({ a: z.string() }) })],
  ["z.record in an array", z.object({ list: z.array(z.record(z.string(), z.string())) })],
])("rejects %s, whose field names are open", (_name, schema) => {
  const message = invalid(() => agent("a", { ...model, schema }));
  expect(message).toMatch(/"tags"|"list"/);
  expect(message).toMatch(/fixed/);
});

test("rejects an agent schema that is itself open", () => {
  expect(invalid(() => agent("a", { ...model, schema: z.looseObject({ a: z.string() }) }))).toMatch(/fixed/);
});

test("rejects a schema JSON Schema cannot express", () => {
  expect(invalid(() => agent("a", { ...model, schema: z.object({ at: z.date() }) }))).toContain('"a"');
  const output = z.object({ at: z.date() });
  expect(invalid(() => defineGraph({ name: "g", input: io.input, output }))).toContain("output");
});

test("rejects an empty prompt before any run is paid for", () => {
  const schema = z.object({ ok: z.boolean() });
  expect(invalid(() => agent("a", { ...model, schema, prompt: " " }))).toContain("prompt");
});

test("rejects an empty node list, but accepts a graph without nodes", () => {
  expect(invalid(() => define())).toContain("nodes");
  expect(defineGraph({ name: "g", ...io }).nodes).toBeUndefined();
});

test("model nodes carry a strict JSON Schema without $schema", () => {
  expect(agent("a", { ...model, schema: z.object({ note: z.string() }) })).toMatchObject({
    type: "agent",
    jsonSchema: {
      type: "object",
      properties: { note: { type: "string" } },
      required: ["note"],
      additionalProperties: false,
    },
  });
  expect(agent("a", { ...model, schema: z.object({ note: z.string() }) })).not.toHaveProperty("jsonSchema.$schema");
});

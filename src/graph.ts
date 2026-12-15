import { z } from "zod";
import { GraphInvalid } from "./errors.js";

/** What every node function receives. Loosely typed: node outputs are checked by their schemas at run time. */
export interface Ctx {
  /** The graph's input, already validated. */
  input: any;
  /** Outputs of earlier nodes, by node name. Undefined for a node that was skipped. */
  out: Record<string, any>;
  /** Ends the graph now, with this output. */
  stop(output: unknown): never;
}

type When = (ctx: Ctx) => boolean;

export interface ModelNodeDef {
  model: string;
  /** The shape the model must answer in. */
  schema: z.ZodObject;
  /** The system prompt. */
  prompt: string;
  /** What the model gets to see, sent as JSON in the user message. */
  input: (ctx: Ctx) => unknown;
  /** Skips the node when it returns false. */
  when?: When;
}

export interface ScriptNode {
  type: "script";
  name: string;
  run: (ctx: Ctx) => unknown;
  when?: When;
}

export interface ModelNode extends ModelNodeDef {
  type: "decision" | "agent";
  name: string;
  jsonSchema: JsonSchema;
}

export type Node = ScriptNode | ModelNode;

export interface Graph<I extends z.ZodObject = z.ZodObject, O extends z.ZodObject = z.ZodObject> {
  name: string;
  input: I;
  output: O;
  /** Only the local backend needs nodes. The last one produces the output. */
  nodes?: Node[];
  /** Calls SERV's Prompt Guard on the input before the graph runs. */
  guard?: boolean;
  /** A hand-written prompt for the console, used instead of the generated draft. */
  consolePrompt?: string;
}

type JsonSchema = Record<string, any>;

/** A step in plain TypeScript. Costs nothing. */
export function script(name: string, run: ScriptNode["run"], opts: { when?: When } = {}): ScriptNode {
  checkName("Node", name);
  return { type: "script", name, run, ...opts };
}

/** A model step that only answers with booleans and fixed choices. */
export function decision(name: string, def: ModelNodeDef): ModelNode {
  const node = modelNode("decision", name, def);
  for (const [field, schema] of Object.entries<JsonSchema>(node.jsonSchema.properties)) {
    const choice = schema.type === "string" && (schema.enum || schema.const !== undefined);
    if (schema.type !== "boolean" && !choice) {
      throw new GraphInvalid(
        `Node "${name}": a Decision can only answer with z.boolean() or z.enum([...]), but "${field}" is something else. Use an Agent for free text.`,
      );
    }
  }
  return node;
}

/** A model step that writes text or structured data. */
export function agent(name: string, def: ModelNodeDef): ModelNode {
  return modelNode("agent", name, def);
}

/** Checks the definition and returns it. Mistakes show up here, before any run is paid for. */
export function defineGraph<I extends z.ZodObject, O extends z.ZodObject>(def: Graph<I, O>): Graph<I, O> {
  checkName("Graph", def.name);
  const where = `Graph "${def.name}"`;
  toJsonSchema(def.output, `${where}, output`);

  if (def.nodes) {
    const seen = new Set<string>();
    for (const { name } of def.nodes) {
      if (seen.has(name)) throw new GraphInvalid(`${where}: two nodes are named "${name}".`);
      seen.add(name);
    }
    const last = def.nodes.at(-1);
    if (!last) throw new GraphInvalid(`${where}: "nodes" is empty. Add a node, or leave "nodes" out.`);
    if (last.when) {
      throw new GraphInvalid(
        `${where}: the last node ("${last.name}") produces the output, so it cannot have "when". End with a script that always runs.`,
      );
    }
  }
  return def;
}

export function toJsonSchema(schema: z.ZodObject, where: string): JsonSchema {
  try {
    const { $schema, ...jsonSchema } = z.toJSONSchema(schema);
    return jsonSchema;
  } catch (cause) {
    const error = new GraphInvalid(`${where}: ${(cause as Error).message}.`);
    error.cause = cause;
    throw error;
  }
}

function modelNode(type: ModelNode["type"], name: string, def: ModelNodeDef): ModelNode {
  checkName("Node", name);
  if (!def.prompt.trim()) throw new GraphInvalid(`Node "${name}": the prompt is empty, and SERV requires one.`);
  const jsonSchema = toJsonSchema(def.schema, `Node "${name}"`);
  const problem = findStrictProblem(jsonSchema, "the schema");
  if (problem) throw new GraphInvalid(`Node "${name}": ${problem}`);
  return { type, name, ...def, jsonSchema };
}

/** Names end up in file names and in SERV requests. */
function checkName(kind: string, name: string): void {
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(name)) {
    throw new GraphInvalid(
      `${kind} name "${name}" is not valid. Start with a letter, then use only letters, digits, "_" and "-".`,
    );
  }
}

/**
 * Models must answer in a strict JSON Schema: every field present, and no field names left open.
 * Returns what breaks that, at any depth.
 */
function findStrictProblem(schema: JsonSchema, where: string): string | undefined {
  if (schema.type === "object" && schema.additionalProperties !== false) {
    return `${where} must have fixed field names. Use z.object() instead of z.record() or z.looseObject().`;
  }
  const fields = Object.entries<JsonSchema>(schema.properties ?? {});
  for (const [field] of fields) {
    if (!schema.required?.includes(field)) {
      return `"${field}" is optional, but SERV needs every field to be present. Use .nullable() instead.`;
    }
  }
  const children: [string, JsonSchema][] = [
    ...fields.map(([field, child]): [string, JsonSchema] => [`"${field}"`, child]),
    ...[
      ...Object.values<JsonSchema>(schema.$defs ?? {}),
      ...["anyOf", "oneOf", "allOf", "prefixItems"].flatMap((key) => schema[key] ?? []),
      ...(schema.items ? [schema.items] : []),
    ].map((child): [string, JsonSchema] => [where, child]),
  ];
  for (const [name, child] of children) {
    const problem = findStrictProblem(child, name);
    if (problem) return problem;
  }
  return undefined;
}

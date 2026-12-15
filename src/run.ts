import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  GraphInvalid,
  GraphRunFailed,
  GuardBlocked,
  InputInvalid,
  OutputInvalid,
  OutputTruncated,
  ServkitError,
} from "./errors.js";
import type { Ctx, Graph, ModelNode, Node } from "./graph.js";
import { chat, costUsd, listModels, type ChatBody, type ServReply } from "./serv.js";

const GUARD_MODEL = "gpt-6-luna";

export interface RunOptions {
  backend: "local" | "replay" | "console";
  /** Links this run to a payment. Generated when left out. */
  runId?: string;
  /** Defaults to the SERV_API_KEY environment variable. */
  apiKey?: string;
  timeoutMs?: number;
}

export interface TraceEntry {
  node: string;
  type: "guard" | "script" | "decision" | "agent" | "graph";
  model: string | null;
  ms: number;
  inputTokens: number;
  outputTokens: number;
  /** Null when the price is not known. */
  costUsd: number | null;
  requestId: string | null;
}

export interface RunResult<T> {
  output: T;
  trace: TraceEntry[];
  usage: { inputTokens: number; outputTokens: number };
  /** Null when the cost of any step is not known. */
  costUsd: number | null;
  runId: string;
  /** The run's id in the OpenServ console. Null for local runs. */
  servRunId: string | null;
  backend: RunOptions["backend"];
  /** When the replayed recording was made. Null for live runs. */
  recordedAt: string | null;
}

/** Thrown by ctx.stop() and caught by the runner. */
class Stop {
  constructor(readonly output: unknown) {}
}

/** Runs a graph. Every error it throws carries the run's id. */
export async function runGraph<I extends z.ZodObject, O extends z.ZodObject>(
  graph: Graph<I, O>,
  input: unknown,
  opts: RunOptions,
): Promise<RunResult<z.output<O>>> {
  const runId = opts.runId ?? randomUUID();
  try {
    const parsed = graph.input.safeParse(input);
    if (!parsed.success) {
      throw new InputInvalid(`Graph "${graph.name}" got a bad input.\n${z.prettifyError(parsed.error)}`);
    }
    const trace: TraceEntry[] = [];
    if (opts.backend !== "local") throw new GraphInvalid(`The ${opts.backend} backend is not available yet.`);
    if (!graph.nodes) {
      throw new GraphInvalid(`Graph "${graph.name}" has no nodes, so it can only run on the console backend.`);
    }
    if (graph.guard) await checkGuard(parsed.data, opts, trace);
    const output = await runNodes(graph.nodes, parsed.data, opts, trace);

    return {
      output: checkOutput(`Graph "${graph.name}"`, graph.output, output, JSON.stringify(output)),
      trace,
      usage: {
        inputTokens: trace.reduce((sum, t) => sum + t.inputTokens, 0),
        outputTokens: trace.reduce((sum, t) => sum + t.outputTokens, 0),
      },
      costUsd: trace.reduce<number | null>(
        (sum, t) => (sum === null || t.costUsd === null ? null : sum + t.costUsd),
        0,
      ),
      runId,
      servRunId: null,
      backend: opts.backend,
      recordedAt: null,
    };
  } catch (error) {
    if (error instanceof ServkitError) error.runId = runId;
    throw error;
  }
}

async function runNodes(nodes: Node[], input: unknown, opts: RunOptions, trace: TraceEntry[]): Promise<unknown> {
  const ctx: Ctx = {
    input,
    out: {},
    stop(output) {
      throw new Stop(output);
    },
  };
  let output: unknown;
  for (const node of nodes) {
    const started = Date.now();
    try {
      if (node.when && !node.when(ctx)) continue;
      if (node.type === "script") {
        try {
          output = await node.run(ctx);
        } finally {
          trace.push(scriptEntry(node.name, Date.now() - started));
        }
      } else {
        output = await runModelNode(node, node.input(ctx), opts, trace);
      }
      ctx.out[node.name] = output;
    } catch (error) {
      if (error instanceof Stop) return error.output;
      if (error instanceof ServkitError) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      const failed = new GraphRunFailed(`Node "${node.name}" failed: ${reason}`);
      failed.cause = error;
      throw failed;
    }
  }
  return output;
}

async function runModelNode(
  node: ModelNode,
  input: unknown,
  opts: RunOptions,
  trace: TraceEntry[],
): Promise<unknown> {
  const reply = await callModel(node.name, node.type, opts, trace, {
    model: node.model,
    messages: [
      { role: "system", content: node.prompt },
      { role: "user", content: JSON.stringify(input) },
    ],
    response_format: {
      type: "json_schema",
      json_schema: { name: node.name, strict: true, schema: node.jsonSchema },
    },
  });
  const where = `Node "${node.name}"`;
  const { message, finish_reason } = reply.body.choices[0];
  return withRunId(reply, () => {
    if (finish_reason === "length") {
      throw new OutputTruncated(`${where}: the model's answer was cut off by its token limit.`);
    }
    return checkText(where, node.schema, message.content ?? message.refusal ?? "");
  });
}

/** Prompt Guard does not run inside graphs, so it gets its own call on the raw input. */
async function checkGuard(input: unknown, opts: RunOptions, trace: TraceEntry[]): Promise<void> {
  const reply = await callModel("prompt-guard", "guard", opts, trace, {
    model: GUARD_MODEL,
    messages: [
      { role: "system", content: "Reply with OK." },
      { role: "user", content: JSON.stringify(input) },
    ],
    tools: [{ type: "function", function: { name: "serv_prompt_guard" } }],
  });
  const { message, finish_reason } = reply.body.choices[0];
  // SERV reports a block as HTTP 200, in one of these two formats.
  if (finish_reason === "content_filter" || (message.content === null && message.refusal)) {
    withRunId(reply, () => {
      throw new GuardBlocked("Prompt Guard blocked the input, so the graph did not run.");
    });
  }
}

async function callModel(
  node: string,
  type: TraceEntry["type"],
  opts: RunOptions,
  trace: TraceEntry[],
  body: ChatBody,
): Promise<ServReply> {
  const reply = await chat(body, servOptions(opts));
  if (!reply.body.choices?.[0]?.message || !reply.body.usage) {
    withRunId(reply, () => {
      throw new OutputInvalid(`"${node}": SERV's reply has an unexpected shape.`, JSON.stringify(reply.body));
    });
  }
  const { prompt_tokens: inputTokens, completion_tokens: outputTokens } = reply.body.usage;
  // The answer is already paid for, so a missing price list must not lose it.
  const models = await listModels(servOptions(opts)).catch(() => []);
  trace.push({
    node,
    type,
    model: body.model,
    ms: reply.ms,
    inputTokens,
    outputTokens,
    costUsd: costUsd(body.model, inputTokens, outputTokens, models),
    requestId: reply.servRunId,
  });
  return reply;
}

function servOptions({ apiKey, timeoutMs }: RunOptions) {
  return { ...(apiKey !== undefined && { apiKey }), ...(timeoutMs !== undefined && { timeoutMs }) };
}

function scriptEntry(node: string, ms: number): TraceEntry {
  return { node, type: "script", model: null, ms, inputTokens: 0, outputTokens: 0, costUsd: 0, requestId: null };
}

/** Parses a model's text as JSON and checks it. */
function checkText<S extends z.ZodObject>(where: string, schema: S, text: string): z.output<S> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new OutputInvalid(`${where} did not return JSON: ${text.slice(0, 200)}`, text);
  }
  return checkOutput(where, schema, value, text);
}

function checkOutput<S extends z.ZodObject>(where: string, schema: S, value: unknown, text: string): z.output<S> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new OutputInvalid(`${where} returned an output that breaks its schema.\n${z.prettifyError(parsed.error)}`, text);
}

/** Adds the request's id to any error thrown while reading its reply. */
function withRunId<T>(reply: ServReply, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof ServkitError) error.servRunId = reply.servRunId;
    throw error;
  }
}

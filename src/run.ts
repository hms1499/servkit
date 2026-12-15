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
  ToolCallUnsupported,
} from "./errors.js";
import { loadFixture, saveFixture, type FixtureRef } from "./fixtures.js";
import type { Ctx, Graph, ModelNode, Node } from "./graph.js";
import { callGraph, chat, costUsd, listModels, type ChatBody, type ServReply } from "./serv.js";

const GUARD_MODEL = "gpt-6-luna";

export interface RunOptions {
  backend: "local" | "replay" | "console";
  /** The console graph's id (gr_…). Required for console runs and their replays. */
  graphId?: string;
  /** Your own label for the graph's current state, "1" by default. Change it after editing the graph in the console. */
  graphVersion?: string;
  /** Which recordings to replay. Defaults to "local". */
  from?: "local" | "console";
  /** Links this run to a payment. Generated when left out. */
  runId?: string;
  /** Defaults to the SERV_API_KEY environment variable. */
  apiKey?: string;
  timeoutMs?: number;
  /** Saves every model reply, so the run can be replayed. */
  record?: boolean;
  /** Where recordings live. Defaults to "fixtures". */
  fixturesDir?: string;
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

/** The state of one run. */
interface Run {
  graph: string;
  opts: RunOptions;
  trace: TraceEntry[];
  /** Date of the oldest recording used so far. */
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
    if (opts.record && opts.backend === "replay") {
      throw new InputInvalid("A replay cannot be recorded. Record on the local or console backend.");
    }
    const onConsole = opts.backend === "console" || (opts.backend === "replay" && opts.from === "console");
    if (onConsole && !opts.graphId) {
      throw new InputInvalid(`Graph "${graph.name}" needs a graphId (gr_…) to run on the console backend.`);
    }
    if (!onConsole && !graph.nodes) {
      throw new GraphInvalid(`Graph "${graph.name}" has no nodes, so it can only run on the console backend.`);
    }
    const run: Run = { graph: graph.name, opts, trace: [], recordedAt: null };
    if (graph.guard) await checkGuard(run, parsed.data);

    let output: z.output<O>;
    let servRunId: string | null = null;
    if (onConsole) {
      const reply = await runConsole(run, opts.graphId!, parsed.data);
      servRunId = reply.servRunId;
      output = withRunId(reply, () => checkText(`Graph "${graph.name}"`, graph.output, graphText(reply.body)));
    } else {
      const value = await runNodes(run, graph.nodes!, parsed.data);
      output = checkOutput(`Graph "${graph.name}"`, graph.output, value, JSON.stringify(value));
    }
    const { trace } = run;

    return {
      output,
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
      servRunId,
      backend: opts.backend,
      recordedAt: run.recordedAt,
    };
  } catch (error) {
    if (error instanceof ServkitError) error.runId = runId;
    throw error;
  }
}

async function runNodes(run: Run, nodes: Node[], input: unknown): Promise<unknown> {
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
          run.trace.push(scriptEntry(node.name, Date.now() - started));
        }
      } else {
        output = await runModelNode(run, node, node.input(ctx));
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

async function runModelNode(run: Run, node: ModelNode, input: unknown): Promise<unknown> {
  const reply = await callModel(run, node.name, node.type, {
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

/** The console's own steps are not visible here, so the whole run is one trace entry. */
async function runConsole(run: Run, graphId: string, input: unknown): Promise<ServReply> {
  const ref: FixtureRef = { graph: run.graph, kind: "console", key: [graphId, run.opts.graphVersion ?? "1", input] };
  // SERV reports no cost for a graph run, and its steps may use different models.
  const noPrice = async () => null;
  const { reply, cost } = await send(run, ref, () => callGraph(graphId, input, servOptions(run.opts)), noPrice);
  run.trace.push({
    node: run.graph,
    type: "graph",
    model: graphId,
    ms: reply.ms,
    inputTokens: reply.body.usage?.input_tokens ?? 0,
    outputTokens: reply.body.usage?.output_tokens ?? 0,
    costUsd: cost,
    requestId: reply.servRunId,
  });
  return reply;
}

/** The text a graph answered with, or the reason why there is none. */
function graphText(body: any): string {
  const items: any[] = body.output ?? [];
  const call = items.find((item) => item.type === "function_call");
  if (call) {
    throw new ToolCallUnsupported(`The graph asked for the tool "${call.name}". servkit cannot run tools for a graph yet.`);
  }
  if (body.status === "incomplete") {
    throw new OutputTruncated("The graph's answer was cut off: SERV reported the run as incomplete.");
  }
  if (body.status !== "completed") {
    throw new GraphRunFailed(`The graph run ended with status "${body.status}". Open it in the graph's Runs panel.`);
  }
  const content = items.flatMap((item) => item.content ?? []);
  return body.output_text || (content.find((part) => part.type === "output_text")?.text ?? "");
}

/** Prompt Guard does not run inside graphs, so it gets its own call on the raw input. */
async function checkGuard(run: Run, input: unknown): Promise<void> {
  const reply = await callModel(run, "prompt-guard", "guard", {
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

async function callModel(run: Run, node: string, type: TraceEntry["type"], body: ChatBody): Promise<ServReply> {
  const opts = servOptions(run.opts);
  const ref: FixtureRef =
    type === "guard"
      ? { graph: run.graph, kind: "guard", key: body }
      : { graph: run.graph, kind: "local", node, key: body };

  const { reply, cost } = await send(run, ref, () => chat(body, opts), async (reply) => {
    if (!reply.body.choices?.[0]?.message || !reply.body.usage) {
      withRunId(reply, () => {
        throw new OutputInvalid(`"${node}": SERV's reply has an unexpected shape.`, JSON.stringify(reply.body));
      });
    }
    // The answer is already paid for, so a missing price list must not lose it.
    const models = await listModels(opts).catch(() => []);
    return costUsd(body.model, reply.body.usage.prompt_tokens, reply.body.usage.completion_tokens, models);
  });
  run.trace.push({
    node,
    type,
    model: body.model,
    ms: reply.ms,
    inputTokens: reply.body.usage.prompt_tokens,
    outputTokens: reply.body.usage.completion_tokens,
    costUsd: cost,
    requestId: reply.servRunId,
  });
  return reply;
}

/** The one place where a model call goes live, gets recorded, or is replayed. */
async function send(
  run: Run,
  ref: FixtureRef,
  call: () => Promise<ServReply>,
  price: (reply: ServReply) => Promise<number | null>,
): Promise<{ reply: ServReply; cost: number | null }> {
  const { backend, record, fixturesDir = "fixtures" } = run.opts;
  if (backend === "replay") {
    const { body, servRunId, costUsd, recordedAt } = await loadFixture(fixturesDir, ref);
    if (run.recordedAt === null || recordedAt < run.recordedAt) run.recordedAt = recordedAt;
    return { reply: { body, servRunId, ms: 0 }, cost: costUsd };
  }
  const reply = await call();
  const cost = await price(reply);
  if (record) await saveFixture(fixturesDir, ref, reply, cost);
  return { reply, cost };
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

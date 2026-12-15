#!/usr/bin/env node
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { ServkitError } from "./errors.js";
import { exportGraph } from "./export.js";
import type { Graph } from "./graph.js";
import { runGraph, type RunOptions, type RunResult } from "./run.js";

const USAGE = `Usage:
  servkit run <graph.ts> --input '<json>' [options]      Run a graph
  servkit record <graph.ts> --input '<json>' [options]   Run it for real and save the replies for replay
  servkit export <graph.ts>                              Print what to paste into the OpenServ console

Options:
  --backend <name>         local (default) or console; "run" also accepts replay
  --from <name>            which recordings to replay: local (default) or console
  --graph-id <gr_…>        the console graph's id
  --graph-version <label>  your label for the console graph's current state (default: 1)
  --run-id <id>            links this run to a payment
  --fixtures <folder>      where recordings live (default: fixtures)

The API key is read from SERV_API_KEY, also from a .env file in the current folder.`;

export interface Io {
  out(text: string): void;
  err(text: string): void;
}

/** The command was typed wrong: nothing ran. */
class UsageError extends Error {}

/** Runs one command and returns its exit code: 0 ok, 1 the run failed, 2 wrong usage. */
export async function main(argv: string[], io: Io): Promise<number> {
  try {
    const { values, positionals } = parse(argv);
    if (values.help) {
      io.out(`${USAGE}\n`);
      return 0;
    }
    const [command, file] = positionals;
    if (!command || !["run", "record", "export"].includes(command) || !file) throw new UsageError(USAGE);
    if (command === "export") {
      io.out(formatExport(await loadGraph(file)));
      return 0;
    }

    const record = command === "record";
    const backends = record ? (["local", "console"] as const) : (["local", "console", "replay"] as const);
    const opts: RunOptions = {
      backend: oneOf("--backend", values.backend ?? "local", backends),
      from: oneOf("--from", values.from ?? "local", ["local", "console"] as const),
      graphId: values["graph-id"],
      graphVersion: values["graph-version"],
      runId: values["run-id"],
      fixturesDir: values.fixtures,
      record,
    };
    const input = parseInput(values.input);
    const result = await runGraph(await loadGraph(file), input, opts);
    io.err(formatRun(result, opts));
    io.out(`${JSON.stringify(result.output, null, 2)}\n`);
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(`${error.message}\n`);
      return 2;
    }
    const { name, message } = error instanceof Error ? error : new Error(String(error));
    io.err(`${name}: ${message}\n`);
    if (error instanceof ServkitError && error.servRunId) io.err(`SERV run id: ${error.servRunId}\n`);
    return 1;
  }
}

/** Imports a graph file and returns its default export. */
export async function loadGraph(file: string): Promise<Graph> {
  const path = resolve(file);
  if (!existsSync(path)) throw new UsageError(`There is no file at ${file}.`);
  const graph = (await import(pathToFileURL(path).href)).default;
  if (!graph?.name || !graph.input?.safeParse || !graph.output?.safeParse) {
    throw new UsageError(`${file} does not export a graph. Add "export default defineGraph({ … })".`);
  }
  return graph;
}

function parse(argv: string[]) {
  const text = { type: "string" } as const;
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        input: text,
        backend: text,
        from: text,
        "graph-id": text,
        "graph-version": text,
        "run-id": text,
        fixtures: text,
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}

function oneOf<T extends string>(option: string, value: string, allowed: readonly T[]): T {
  const found = allowed.find((name) => name === value);
  if (!found) throw new UsageError(`${option} must be one of: ${allowed.join(", ")}. Got "${value}".`);
  return found;
}

function parseInput(text: string | undefined): unknown {
  if (text === undefined) throw new UsageError(`--input is missing. Example: --input '{"text":"hello"}'`);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new UsageError(`--input is not valid JSON: ${(error as Error).message}`);
  }
}

function formatExport(graph: Graph): string {
  const { mermaid, prompt, outputSchema } = exportGraph(graph);
  const diagram = mermaid ? `\`\`\`mermaid\n${mermaid}\n\`\`\`` : "This graph has no nodes to draw.";
  const schema = JSON.stringify(outputSchema, null, 2);
  return `## Diagram\n\n${diagram}\n\n## Console prompt\n\n${prompt}\n\n## Output schema\n\n${schema}\n`;
}

function formatRun(result: RunResult<unknown>, opts: RunOptions): string {
  const rows = result.trace.map((t) => [
    t.node,
    t.type,
    t.model ?? "-",
    `${t.ms} ms`,
    `${t.inputTokens} in`,
    `${t.outputTokens} out`,
    formatCost(t.costUsd),
  ]);
  const widths = rows[0]?.map((_, column) => Math.max(...rows.map((row) => row[column]!.length))) ?? [];
  const lines = rows.map((row) => row.map((cell, column) => cell.padEnd(widths[column]!)).join("  ").trimEnd());

  const onConsole = opts.backend === "console" || (opts.backend === "replay" && opts.from === "console");
  if (result.recordedAt) {
    const version = onConsole ? `, graph version ${opts.graphVersion ?? "1"}` : "";
    lines.unshift(`[REPLAY] recorded ${result.recordedAt}${version}. Nothing was called or billed now.`);
  }
  lines.push(`Run id: ${result.runId}`);
  if (onConsole) {
    lines.push(`Console run id: ${result.servRunId ?? "none"}. Its cost and steps are in the console's Runs panel.`);
  } else {
    lines.push(`Total cost: ${formatCost(result.costUsd)}`);
  }
  return `${lines.join("\n")}\n`;
}

function formatCost(usd: number | null): string {
  return usd === null ? "cost unknown" : `$${usd.toFixed(6)}`;
}

// Compare real paths, because npm runs the command through a symlink.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (existsSync(".env")) process.loadEnvFile();
  process.exitCode = await main(process.argv.slice(2), {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  });
}

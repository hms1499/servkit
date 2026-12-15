# servkit

[![CI](https://github.com/hms1499/servkit/actions/workflows/ci.yml/badge.svg)](https://github.com/hms1499/servkit/actions/workflows/ci.yml)

servkit is a TypeScript library and command line tool for [OpenServ](https://www.openserv.ai/) SERV Graphs. You write one input/output contract in code, use it with three backends, and can pay for data over x402 on [Kite](https://gokite.ai/), with a receipt that links each payment to the graph run it was for.

| Backend | What it does | What it needs |
|---|---|---|
| `local` | Runs the steps you wrote in code. Model steps call the SERV Reasoning API | A SERV API key |
| `console` | Calls a graph you built in the OpenServ console, by its `gr_…` id | A SERV API key and Graph Sharding beta access |
| `replay` | Answers from recordings of earlier runs | Nothing. Free and offline, made for tests and CI |

> **Status: early.** The local and console backends have been run for real. Payments are tested against a fake seller on localhost, and have **not yet** been run against a real one.

## Try it without any key

You need Node 22.18 or newer.

```bash
git clone https://github.com/hms1499/servkit.git
cd servkit
npm install
node dist/cli.js run examples/sentiment/graph.ts \
  --input '{"text":"I love this product"}' \
  --backend replay --fixtures examples/sentiment/fixtures
```

This replays a real run we recorded. The answer goes to stdout and the trace to stderr, so you can pipe the answer into other tools.

## Install

```bash
npm install github:hms1499/servkit zod
```

servkit is not on npm yet. Put your key in the `SERV_API_KEY` environment variable. The `servkit` command also reads a `.env` file in the current folder.

## Define a graph

```ts
// sentiment.ts
import { agent, decision, defineGraph, script } from "@hms1499/servkit";
import { z } from "zod";

const verdict = z.enum(["POSITIVE", "NEGATIVE", "NEUTRAL"]);

export default defineGraph({
  name: "sentiment",
  input: z.object({ text: z.string() }),
  output: z.object({ verdict, reason: z.string() }),
  guard: true, // check the input with SERV's Prompt Guard first
  nodes: [
    script("clean", (ctx) => ({ text: ctx.input.text.trim() })),
    decision("tone", {
      model: "gpt-6-luna",
      schema: z.object({ verdict }),
      prompt: "Classify the sentiment of the text.",
      input: (ctx) => ctx.out.clean,
    }),
    agent("explain", {
      model: "gpt-6-luna",
      schema: z.object({ reason: z.string() }),
      prompt: "Explain in one sentence why the text has this sentiment.",
      input: (ctx) => ({ text: ctx.out.clean.text, verdict: ctx.out.tone.verdict }),
    }),
    script("assemble", (ctx) => ({ ...ctx.out.tone, ...ctx.out.explain })),
  ],
});
```

- **script** is plain TypeScript and costs nothing.
- **decision** only answers with booleans and fixed choices.
- **agent** writes text or structured data.
- Nodes run in order, and the last one produces the output. Add `when` to skip a node, or call `ctx.stop(output)` to end early.
- Mistakes in the definition throw right away, before a run costs anything.

## Run it

```ts
import { runGraph } from "@hms1499/servkit";
import sentiment from "./sentiment.ts";

const result = await runGraph(sentiment, { text: "I love it" }, { backend: "local" });
console.log(result.output.verdict, result.costUsd);
```

Or from the terminal:

```bash
npx servkit run sentiment.ts --input '{"text":"I love it"}'
```

### In the OpenServ console

1. Run `npx servkit export sentiment.ts`. It prints a diagram, a prompt and an output schema.
2. In the console, choose **New graph**, and paste the prompt and the output schema.
3. Run the new graph by its id:

```bash
npx servkit run sentiment.ts --input '{"text":"I love it"}' --backend console --graph-id gr_…
```

servkit prints the run's console id, so you can find every step and its cost in the graph's Runs panel. servkit never retries a console run, because a retry can be billed twice.

### Record and replay

```bash
npx servkit record sentiment.ts --input '{"text":"I love it"}'
npx servkit run sentiment.ts --input '{"text":"I love it"}' --backend replay
```

Recordings are stored per model call. Your scripts still run for real, and if you change a prompt, model, schema or input, the replay fails and names the node instead of giving you an old answer.

Console recordings are different, because servkit cannot see when you edit a graph in the console. Give `--graph-version` a new label after each edit, and record again.

## Pay for data on Kite

```ts
import { linkReceipt, payX402, runGraph, ServkitError } from "@hms1499/servkit";
import sentiment from "./sentiment.ts";

const { response, receiptPath } = await payX402("https://seller.example/review", {
  network: "kite-testnet",
  maxUsd: 0.02, // a higher price is refused
  runId: "review-42",
});
if (!response.ok) throw new Error(`The seller answered HTTP ${response.status}`);

try {
  const result = await runGraph(sentiment, { text: await response.text() }, {
    backend: "console",
    graphId: "gr_…",
    runId: "review-42",
  });
  if (receiptPath) linkReceipt(receiptPath, result);
} catch (error) {
  // The data is paid for either way, so note which run used it.
  if (receiptPath && error instanceof ServkitError) linkReceipt(receiptPath, error);
  throw error;
}
```

The wallet key is read from `KITE_PRIVATE_KEY`. **Use a wallet made only for testing.** Payments use pieUSD on testnet and USDC.e on mainnet. The seller cannot change the token.

**servkit never pays twice while the first payment is in doubt.** The receipt is written to `receipts/` before the payment is sent. If the connection drops after that, you get a `PaymentOutcomeUnknown` error, and paying for the same request again is refused. Ask the chain what happened:

```ts
import { checkReceipt } from "@hms1499/servkit";

const receipt = await checkReceipt("receipts/….json");
// "settled": the money moved. "failed": it never will, so you can pay again.
// "pending" or "unknown": too early to tell. Try again later.
```

If the payment went through but something after it failed, such as a cut-off download, you get `PaidWithError`. It carries the transaction hash and whatever the seller sent.

This protection lives in the `receipts/` folder of the current directory. Programs that share a wallet should also share that folder (`receiptsDir`).

Receipts never contain your key or a signature. Keep the folder out of git if the URLs are private.

## Errors

Every error servkit throws on purpose extends `ServkitError` and has its own class, such as `BalanceTooLow`, `GraphNotFound`, `GuardBlocked` or `OutputInvalid`. Errors from a run carry `runId`, and `servRunId` when SERV returned one.

## Good to know

- **A console graph may behave differently from the local run.** OpenServ splits your prompt into steps itself. What the backends share is the contract: servkit checks every output against the same schema.
- Console scripts run in a sandbox. If you plan to export a graph, keep its scripts free of network, files and imports.
- Prompt Guard is one extra model call before the graph. It took 6 seconds in our one real run with it.
- servkit cannot run tools for a console graph yet. It throws `ToolCallUnsupported`.
- Graph Sharding is a beta, so its API can change.

## Development

```bash
npm run check   # build, typecheck and tests. No network, no keys.
```

MIT licence.

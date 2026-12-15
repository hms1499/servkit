import { agent, decision, defineGraph, script } from "@hms1499/servkit";
import { z } from "zod";

const verdict = z.enum(["POSITIVE", "NEGATIVE", "NEUTRAL"]);

export default defineGraph({
  name: "sentiment",
  input: z.object({ text: z.string() }),
  output: z.object({ verdict, reason: z.string() }),
  guard: true,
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
      when: (ctx) => ctx.out.tone.verdict !== "NEUTRAL",
    }),
    script("assemble", (ctx) => ({
      verdict: ctx.out.tone.verdict,
      reason: ctx.out.explain?.reason ?? "No strong sentiment.",
    })),
  ],
});

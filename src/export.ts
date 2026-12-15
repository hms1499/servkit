import { GraphInvalid } from "./errors.js";
import { toJsonSchema, type Graph, type Node } from "./graph.js";

export interface ExportedGraph {
  /** A Mermaid flowchart, or null when the graph has no nodes. */
  mermaid: string | null;
  /** Paste this into "New graph" in the OpenServ console. */
  prompt: string;
  /** Paste this into the console graph's Output schema field. */
  outputSchema: object;
}

/** Everything needed to build the same graph in the OpenServ console by hand. */
export function exportGraph(graph: Graph): ExportedGraph {
  const { name, nodes, consolePrompt } = graph;
  const prompt = consolePrompt ?? (nodes && draftPrompt(graph, nodes));
  if (!prompt) {
    throw new GraphInvalid(`Graph "${name}" has no nodes to write a prompt from. Add nodes or a consolePrompt.`);
  }
  return {
    mermaid: nodes ? drawNodes(nodes) : null,
    prompt,
    outputSchema: toJsonSchema(graph.output, `Graph "${name}", output`),
  };
}

function drawNodes(nodes: Node[]): string {
  // Numbered ids, because a node called "end" would break the diagram.
  const boxes = nodes.map(
    ({ type, name, when }, i) => `  n${i + 1}["${type.toUpperCase()} ${name}${when ? " (conditional)" : ""}"]`,
  );
  const path = ["start", ...nodes.map((_, i) => `n${i + 1}`)].join(" --> ");
  return ["flowchart TD", "  start([Start])", ...boxes, `  ${path}`].join("\n");
}

function draftPrompt(graph: Graph, nodes: Node[]): string {
  const where = `Graph "${graph.name}"`;
  return [
    `You are the graph "${graph.name}". Follow the steps below in order.`,
    `The input is a JSON object matching this schema:\n${json(toJsonSchema(graph.input, `${where}, input`))}`,
    "In the code below, ctx.input is that input, ctx.out.<step> is the result of an earlier step (undefined if it was skipped), and ctx.stop(value) ends the graph with that value.",
    ...nodes.map(describeNode),
    `The result of the last step is the answer. Return only JSON matching this schema:\n${json(toJsonSchema(graph.output, `${where}, output`))}`,
  ].join("\n\n");
}

function describeNode(node: Node, index: number): string {
  const kind = node.type[0]!.toUpperCase() + node.type.slice(1);
  const lines = [`Step ${index + 1} (${kind}) ${node.name}`];
  if (node.when) lines.push(`Run this step only when this returns true: ${node.when}`);
  if (node.type === "script") {
    lines.push(`Run this code: ${node.run}`);
  } else {
    lines.push(
      `The step sees only what this returns: ${node.input}`,
      `Task: ${node.prompt}`,
      `Answer with JSON matching this schema: ${JSON.stringify(node.jsonSchema)}`,
    );
  }
  return lines.join("\n");
}

function json(value: object): string {
  return JSON.stringify(value, null, 2);
}

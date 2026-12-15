import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { main } from "../src/cli.js";
import { chatReply, raw, stubFetch } from "./helpers.js";

const file = "test/graph-files/sentiment.ts";
const input = '{"text":"I love it"}';

beforeEach(() => vi.stubEnv("SERV_API_KEY", "k"));

async function cli(...argv: string[]) {
  let out = "";
  let err = "";
  const code = await main(argv, { out: (s) => (out += s), err: (s) => (err += s) });
  return { code, out, err };
}

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "servkit-"));
  onTestFinished(() => rmSync(dir, { recursive: true }));
  return dir;
}

const positive = () => [chatReply("OK"), chatReply({ verdict: "POSITIVE" }), chatReply({ reason: "Love." })];
const graphRun = () => ({ body: raw("graph-run").body, headers: { "x-openserv-request-id": "run-1" } });

test("run prints only the output JSON on stdout, and the trace on stderr", async () => {
  stubFetch(...positive());
  const { code, out, err } = await cli("run", file, "--input", input, "--run-id", "r1");
  expect(code).toBe(0);
  expect(JSON.parse(out)).toEqual({ verdict: "POSITIVE", reason: "Love." });
  for (const node of ["prompt-guard", "clean", "tone", "explain", "assemble"]) expect(err).toContain(node);
  expect(err).toContain("r1");
  expect(err).toMatch(/\$0\.000/);
  expect(err).not.toContain("[REPLAY]");
});

test("record writes fixtures that replay can use, and a replay is labelled", async () => {
  const dir = tempDir();
  stubFetch(...positive());
  expect((await cli("record", file, "--input", input, "--fixtures", dir)).code).toBe(0);
  const f = stubFetch();
  const { code, out, err } = await cli("run", file, "--input", input, "--backend", "replay", "--fixtures", dir);
  expect(code).toBe(0);
  expect(JSON.parse(out).verdict).toBe("POSITIVE");
  expect(err).toContain("[REPLAY]");
  expect(err).toContain(new Date().toISOString().slice(0, 10));
  expect(f).not.toHaveBeenCalled();
});

test("a console run prints its console id and says where to find the cost", async () => {
  stubFetch(chatReply("OK"), graphRun());
  const { code, err } = await cli("run", file, "--input", input, "--backend", "console", "--graph-id", "gr_1");
  expect(code).toBe(0);
  expect(err).toContain("run-1");
  expect(err).toMatch(/cost.*console/i);
});

test("a console replay prints the graph version", async () => {
  const dir = tempDir();
  const graph = ["--input", input, "--graph-id", "gr_1", "--graph-version", "v7", "--fixtures", dir];
  stubFetch(chatReply("OK"), graphRun());
  expect((await cli("record", file, "--backend", "console", ...graph)).code).toBe(0);
  const { code, err } = await cli("run", file, "--backend", "replay", "--from", "console", ...graph);
  expect(code).toBe(0);
  expect(err).toContain("[REPLAY]");
  expect(err).toContain("v7");
});

test.each([
  ["broken --input JSON", ["run", file, "--input", "{"], /--input/],
  ["no --input", ["run", file], /--input/],
  ["a file with no graph", ["run", "test/graph-files/empty.ts", "--input", "{}"], /empty\.ts.*export default defineGraph/],
  ["a missing file", ["run", "nope.ts", "--input", "{}"], /nope\.ts/],
  ["no file", ["run", "--input", "{}"], /Usage/],
  ["an unknown command", ["fly"], /Usage/],
  ["an unknown backend", ["run", file, "--input", input, "--backend", "moon"], /--backend/],
  ["an unknown --from", ["run", file, "--input", input, "--from", "moon"], /--from/],
  ["an unknown option", ["run", file, "--input", input, "--fast"], /--fast/],
  ["recording a replay", ["record", file, "--input", input, "--backend", "replay"], /--backend/],
])("%s exits 2 with a readable message and no request", async (_name, argv, message) => {
  const f = stubFetch();
  const { code, out, err } = await cli(...argv);
  expect(code).toBe(2);
  expect(err).toMatch(message);
  expect(err).not.toMatch(/\n\s+at /);
  expect(out).toBe("");
  expect(f).not.toHaveBeenCalled();
});

test("a failed run exits 1 and prints the error without a stack trace", async () => {
  stubFetch({ body: raw("guard").body });
  const { code, out, err } = await cli("run", file, "--input", input);
  expect(code).toBe(1);
  expect(err).toMatch(/^GuardBlocked: /m);
  expect(err).not.toMatch(/\n\s+at /);
  expect(out).toBe("");
});

test("a failed console run prints its console id, so it can be looked up", async () => {
  const headers = { "x-openserv-request-id": "run-9" };
  stubFetch(chatReply("OK"), { status: 502, body: { error: { message: "step failed" } }, headers });
  const { code, err } = await cli("run", file, "--input", input, "--backend", "console", "--graph-id", "gr_1");
  expect(code).toBe(1);
  expect(err).toContain("run-9");
});

test("--help exits 0", async () => {
  const { code, out } = await cli("--help");
  expect(code).toBe(0);
  expect(out).toContain("servkit run");
});

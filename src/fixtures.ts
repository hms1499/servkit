import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { FixtureMissing } from "./errors.js";
import type { ServReply } from "./serv.js";

/** Which recording a call belongs to. */
export interface FixtureRef {
  graph: string;
  kind: "local" | "guard" | "console";
  /** Only for kind "local". */
  node?: string;
  /** Whatever decides the answer. If it changes, the recording no longer matches. */
  key: unknown;
}

export interface Fixture {
  recordedAt: string;
  servRunId: string | null;
  costUsd: number | null;
  body: unknown;
}

export function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function fixturePath(dir: string, { graph, kind, node, key }: FixtureRef): string {
  return join(dir, graph, kind, `${node ? `${node}-` : ""}${sha256(key)}.json`);
}

export async function saveFixture(
  dir: string,
  ref: FixtureRef,
  reply: ServReply,
  costUsd: number | null,
): Promise<void> {
  const fixture: Fixture = {
    recordedAt: new Date().toISOString(),
    servRunId: reply.servRunId,
    costUsd,
    body: reply.body,
  };
  const path = fixturePath(dir, ref);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(fixture, null, 2)}\n`);
}

export async function loadFixture(dir: string, ref: FixtureRef): Promise<Fixture> {
  const path = fixturePath(dir, ref);
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    const what = ref.kind === "local" ? `node "${ref.node}"` : `the ${ref.kind} call`;
    throw new FixtureMissing(
      `No recording of ${what} in graph "${ref.graph}" for this exact request. It was never recorded, or something in it changed since. Run "servkit record" again. Looked for ${path}`,
    );
  }
}

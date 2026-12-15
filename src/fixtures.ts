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
  const { servRunId, body } = reply;
  await write(fixturePath(dir, ref), { recordedAt: new Date().toISOString(), servRunId, costUsd, body });
}

export async function loadFixture(dir: string, ref: FixtureRef): Promise<Fixture> {
  const path = fixturePath(dir, ref);
  const what = ref.kind === "local" ? `node "${ref.node}"` : `the ${ref.kind} call`;
  return read<Fixture>(
    path,
    `No recording of ${what} in graph "${ref.graph}" for this exact request. It was never recorded, or something in it changed since. Run "servkit record" again. Looked for ${path}`,
  );
}

/** A paid response. Never holds the signature that paid for it. */
export interface PaymentFixture {
  recordedAt: string;
  status: number;
  contentType: string | null;
  body: string;
  /** Set when the body is not text, and is stored as base64. */
  base64?: boolean;
  txHash: string;
  amountUsd: number;
  payTo: string;
}

const paymentPath = (dir: string, requestHash: string) => join(dir, "payments", `${requestHash}.json`);

export function savePayment(dir: string, requestHash: string, fixture: PaymentFixture): Promise<void> {
  return write(paymentPath(dir, requestHash), fixture);
}

export function loadPayment(dir: string, requestHash: string, url: string): Promise<PaymentFixture> {
  const path = paymentPath(dir, requestHash);
  return read<PaymentFixture>(path, `No recorded payment for ${url}. Pay once with mode "record". Looked for ${path}`);
}

async function write(path: string, fixture: Fixture | PaymentFixture): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(fixture, null, 2)}\n`);
}

async function read<T>(path: string, missing: string): Promise<T> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") throw new FixtureMissing(missing);
    throw cause;
  }
}

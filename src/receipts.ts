import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import { InputInvalid, PaymentOutcomeUnknown, PaymentRefused } from "./errors.js";
import { authorizationStatus, NETWORKS, type KiteNetwork } from "./kite.js";

/** How far past the deadline our own clock must be before we trust it over a quiet chain. */
const CLOCK_MARGIN_S = 600;

export interface Receipt {
  /**
   * pending: signed, result not recorded yet. settled: the money moved.
   * unknown: sent, but nobody confirmed it. failed: it can no longer happen.
   */
  status: "pending" | "settled" | "unknown" | "failed";
  url: string;
  method: string;
  /** Identifies the request: network, method, URL and body. */
  requestHash: string;
  network: KiteNetwork;
  asset: string;
  amountUsd: number;
  payer: string;
  payTo: string;
  nonce: string;
  /** Unix seconds. After this, the signed payment is worthless. */
  validBefore: number;
  txHash: string | null;
  runId: string;
  /** The graph run's id in the OpenServ console. See linkReceipt. */
  servRunId: string | null;
  createdAt: string;
  replayed?: true;
  note?: string;
}

export function readReceipt(path: string): Receipt {
  try {
    const receipt = JSON.parse(readFileSync(path, "utf8"));
    if (receipt === null || typeof receipt !== "object") throw new TypeError("Not a JSON object.");
    return receipt;
  } catch (cause) {
    const error = new InputInvalid(`The receipt ${path} cannot be read. Fix or move it before paying again.`);
    error.cause = cause;
    throw error;
  }
}

/**
 * Writes a new receipt and returns its path. Refuses when an earlier payment for the same
 * request is unresolved; a replay pays nothing, so it is never refused. Synchronous and locked,
 * so neither two calls nor two processes can both get through.
 */
export function createReceipt(dir: string, receipt: Receipt): string {
  if (!/^[A-Za-z0-9_-]+$/.test(receipt.runId)) {
    throw new InputInvalid(`The run id "${receipt.runId}" can only use letters, digits, "_" and "-".`);
  }
  mkdirSync(dir, { recursive: true });
  if (receipt.replayed) return writeNew(dir, receipt);

  const unlock = lock(join(dir, ".lock"));
  try {
    refuseIfUnresolved(dir, receipt.requestHash);
    return writeNew(dir, receipt);
  } finally {
    unlock();
  }
}

/** Held only while checking and writing, so waiting a second is plenty. */
function lock(path: string): () => void {
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      writeFileSync(path, "", { flag: "wx" });
      return () => rmSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  throw new PaymentRefused(
    `Another process is writing a receipt, so nothing was signed. If none is running, one crashed: delete ${path} and try again.`,
  );
}

function refuseIfUnresolved(dir: string, hash: string): void {
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".json"))) {
    const path = join(dir, file);
    const { requestHash, status } = readReceipt(path);
    if (requestHash === hash && (status === "pending" || status === "unknown")) {
      throw new PaymentOutcomeUnknown(
        `An earlier payment for this request may have gone through, so nothing was signed. Run checkReceipt("${path}") first.`,
        path,
      );
    }
  }
}

function writeNew(dir: string, receipt: Receipt): string {
  const name = `${receipt.createdAt.replaceAll(":", "-")}-${receipt.runId}`;
  for (let n = 1; ; n++) {
    const path = join(dir, `${name}${n > 1 ? `-${n}` : ""}.json`);
    try {
      writeFileSync(path, format(receipt), { flag: "wx" });
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

/** Replaces the file in one step, so a crash cannot leave half a receipt. */
export function updateReceipt(path: string, patch: Partial<Receipt>): Receipt {
  const receipt = { ...readReceipt(path), ...patch };
  writeFileSync(`${path}.tmp`, format(receipt));
  renameSync(`${path}.tmp`, path);
  return receipt;
}

/**
 * Asks the chain what became of a pending or unknown payment.
 * "settled" and "failed" are final. Otherwise it is too early to tell: try again after validBefore.
 */
export async function checkReceipt(path: string): Promise<Receipt> {
  const receipt = readReceipt(path);
  if (receipt.status === "settled" || receipt.status === "failed") return receipt;

  const { used, chainTime } = await authorizationStatus(
    receipt.network,
    receipt.payer as Address,
    receipt.nonce as Hex,
  );
  if (used) return updateReceipt(path, { status: "settled" });
  // On a chain that idles, the chain's clock can stand still for hours, so ours has to do.
  // On any other chain, an old block means the node lags behind and cannot be trusted yet.
  const ourClockSaysSo = Date.now() / 1000 > receipt.validBefore + CLOCK_MARGIN_S;
  const expired = chainTime >= receipt.validBefore || (NETWORKS[receipt.network].idles && ourClockSaysSo);
  return expired ? updateReceipt(path, { status: "failed" }) : receipt;
}

/** Records which console run a payment belongs to. Takes a run's result, or the error it failed with. */
export function linkReceipt(path: string, { servRunId }: { servRunId: string | null }): Receipt {
  return servRunId ? updateReceipt(path, { servRunId }) : readReceipt(path);
}

function format(receipt: Receipt): string {
  return `${JSON.stringify(receipt, null, 2)}\n`;
}

import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import { InputInvalid, PaymentOutcomeUnknown } from "./errors.js";
import { authorizationStatus, type KiteNetwork } from "./kite.js";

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
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (cause) {
    const error = new InputInvalid(`The receipt ${path} cannot be read. Fix or move it before paying again.`);
    error.cause = cause;
    throw error;
  }
}

/**
 * Writes a new receipt and returns its path. Refuses when an earlier payment for the same
 * request is unresolved; a replay pays nothing, so it is never refused. Synchronous, so two calls in one process cannot both get through.
 */
export function createReceipt(dir: string, receipt: Receipt): string {
  if (!/^[A-Za-z0-9_-]+$/.test(receipt.runId)) {
    throw new InputInvalid(`The run id "${receipt.runId}" can only use letters, digits, "_" and "-".`);
  }
  mkdirSync(dir, { recursive: true });
  // shortcut: two processes can still race, add a lock file if that happens
  const others = receipt.replayed ? [] : readdirSync(dir).filter((name) => name.endsWith(".json"));
  for (const file of others) {
    const path = join(dir, file);
    const { requestHash, status } = readReceipt(path);
    if (requestHash === receipt.requestHash && (status === "pending" || status === "unknown")) {
      throw new PaymentOutcomeUnknown(
        `An earlier payment for this request may have gone through, so nothing was signed. Run checkReceipt("${path}") first.`,
        path,
      );
    }
  }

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
  // Kite testnet makes no blocks while idle, so the chain's clock alone could stand still forever.
  const expired =
    chainTime >= receipt.validBefore || Date.now() / 1000 > receipt.validBefore + CLOCK_MARGIN_S;
  return expired ? updateReceipt(path, { status: "failed" }) : receipt;
}

/** Records which console run a payment belongs to. Takes a run's result, or the error it failed with. */
export function linkReceipt(path: string, { servRunId }: { servRunId: string | null }): Receipt {
  return servRunId ? updateReceipt(path, { servRunId }) : readReceipt(path);
}

function format(receipt: Receipt): string {
  return `${JSON.stringify(receipt, null, 2)}\n`;
}

import { randomBytes, randomUUID } from "node:crypto";
import { formatUnits, isAddress, isAddressEqual, parseUnits, toHex, type Address, type PrivateKeyAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { InputInvalid, NetworkFailed, PaymentOutcomeUnknown, PaymentRefused, TimedOut } from "./errors.js";
import { loadPayment, savePayment, sha256 } from "./fixtures.js";
import { NETWORKS, signAuthorization, type Authorization, type KiteNetwork } from "./kite.js";
import { createReceipt, updateReceipt } from "./receipts.js";

/** No signed payment stays valid longer than this, whatever the seller asks for. */
const MAX_VALIDITY_S = 600;

export interface PayOptions {
  network: KiteNetwork;
  /** The most this call may cost. A higher price is refused. */
  maxUsd: number;
  /** Links the payment to a graph run. Generated when left out. */
  runId?: string;
  init?: { method?: string; headers?: Record<string, string>; body?: string };
  /**
   * live (default) pays. record pays and saves the response.
   * replay pays nothing: it answers from a recording and needs no wallet.
   */
  mode?: "live" | "record" | "replay";
  /** Where recordings live. Defaults to "fixtures". */
  fixturesDir?: string;
  /** Where receipts are written. Defaults to "receipts". */
  receiptsDir?: string;
  /** For each of the two requests. Defaults to 60 seconds. */
  timeoutMs?: number;
}

export interface PayResult {
  response: Response;
  /** Null when the URL turned out to be free. */
  txHash: string | null;
  amountUsd: number;
  payTo: string | null;
  receiptPath: string | null;
}

interface Terms {
  value: bigint;
  payTo: Address;
  validitySeconds: number;
  /** Sent back to the seller exactly as received. */
  accepted: unknown;
  resource: unknown;
}

/**
 * Requests a URL and pays for it over x402 when asked to. The wallet key comes from KITE_PRIVATE_KEY.
 *
 * The receipt is written before the payment leaves. When nobody confirms the payment, this throws
 * PaymentOutcomeUnknown and refuses to pay for the same request again until checkReceipt settles it.
 */
export async function payX402(url: string, opts: PayOptions): Promise<PayResult> {
  const { network, maxUsd, runId = randomUUID(), init = {}, mode = "live", timeoutMs = 60_000 } = opts;
  const { receiptsDir = "receipts", fixturesDir = "fixtures" } = opts;
  if (!Number.isFinite(maxUsd) || maxUsd <= 0) throw new InputInvalid(`maxUsd must be above 0. Got ${maxUsd}.`);
  checkUrl(url);
  const method = init.method?.toUpperCase() ?? "GET";
  const requestHash = sha256([network, method, url, init.body ?? ""]);
  const request = { url, method, requestHash, network, asset: NETWORKS[network].asset, runId, servRunId: null };

  if (mode === "replay") {
    const { status, contentType, body, txHash, amountUsd, payTo } = await loadPayment(fixturesDir, requestHash, url);
    const receiptPath = createReceipt(receiptsDir, {
      ...request,
      status: "settled",
      amountUsd,
      payer: "",
      payTo,
      nonce: "",
      validBefore: 0,
      txHash,
      createdAt: new Date().toISOString(),
      replayed: true,
      note: "REPLAY: no payment was made",
    });
    const headers: Record<string, string> = contentType ? { "content-type": contentType } : {};
    return { response: new Response(body || null, { status, headers }), txHash, amountUsd, payTo, receiptPath };
  }

  const first = await firstRequest(url, init, timeoutMs);
  if (first.status !== 402) return { response: first, txHash: null, amountUsd: 0, payTo: null, receiptPath: null };
  if (first.redirected) throw new PaymentRefused(`${url} redirects to ${first.url}. Call that address directly.`);

  const terms = readTerms(await readPaymentRequired(first), network, maxUsd);
  const account = loadAccount();
  const now = Math.floor(Date.now() / 1000);
  const auth: Authorization = {
    from: account.address,
    to: terms.payTo,
    value: terms.value.toString(),
    validAfter: "0",
    validBefore: String(now + terms.validitySeconds),
    nonce: toHex(randomBytes(32)),
  };
  const amountUsd = Number(formatUnits(terms.value, NETWORKS[network].decimals));
  const receiptPath = createReceipt(receiptsDir, {
    ...request,
    status: "pending",
    amountUsd,
    payer: auth.from,
    payTo: auth.to,
    nonce: auth.nonce,
    validBefore: Number(auth.validBefore),
    txHash: null,
    createdAt: new Date().toISOString(),
  });

  const signature = await signAuthorization(network, account, auth);
  const header = toBase64({
    x402Version: 2,
    resource: terms.resource,
    accepted: terms.accepted,
    payload: { signature, authorization: auth },
  });
  const unknown = (reason: string, cause?: unknown) => {
    updateReceipt(receiptPath, { status: "unknown" });
    // Sellers can echo what they received. A signature must not end up in a log.
    const safe = reason.replaceAll(header, "[payment]").replaceAll(signature, "[signature]").slice(0, 300);
    const error = new PaymentOutcomeUnknown(
      `The payment was not confirmed (${safe}). It may still go through. Run checkReceipt("${receiptPath}") before paying again.`,
      receiptPath,
    );
    error.cause = cause;
    return error;
  };

  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers: { ...init.headers, "PAYMENT-SIGNATURE": header },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (cause) {
    throw unknown(describe(cause), cause);
  }

  const settlement = fromBase64(response.headers.get("payment-response"));
  if (settlement?.success !== true || !/^0x[0-9a-f]{64}$/i.test(settlement.transaction)) {
    throw unknown(`HTTP ${response.status}: ${await sellerReason(response, settlement)}`);
  }
  // Settled even if the response is an error: the money is spent.
  const txHash: string = settlement.transaction;
  updateReceipt(receiptPath, { status: "settled", txHash });
  if (mode === "record") {
    await savePayment(fixturesDir, requestHash, {
      recordedAt: new Date().toISOString(),
      status: response.status,
      contentType: response.headers.get("content-type"),
      body: await response.clone().text(),
      txHash,
      amountUsd,
      payTo: terms.payTo,
    });
  }
  return { response, txHash, amountUsd, payTo: terms.payTo, receiptPath };
}

function checkUrl(url: string): void {
  const { protocol, hostname } = new URL(url);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
  if (protocol !== "https:" && !(protocol === "http:" && local)) {
    throw new PaymentRefused(`${url} is not https, so others could read or change the payment.`);
  }
}

async function firstRequest(url: string, init: PayOptions["init"], timeoutMs: number): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (cause) {
    const Type = (cause as Error).name === "TimeoutError" ? TimedOut : NetworkFailed;
    const error = new Type(`Could not reach ${url} (${describe(cause)}). Nothing was paid.`);
    error.cause = cause;
    throw error;
  }
}

/** The payment terms are in a header in x402 v2. Some sellers put them in the body. */
async function readPaymentRequired(response: Response): Promise<any> {
  const fromHeader = fromBase64(response.headers.get("payment-required"));
  return fromHeader ?? parseJson(await response.text().catch(() => ""));
}

function readTerms(required: any, network: KiteNetwork, maxUsd: number): Terms {
  if (required?.x402Version !== 2 || !Array.isArray(required.accepts)) {
    throw new PaymentRefused("The seller asked for payment, but not with x402 v2 terms.");
  }
  const { caip2, asset, symbol, decimals } = NETWORKS[network];
  const accepted = required.accepts.find(
    (a: any) =>
      a?.scheme === "exact" && a.network === caip2 && isAddress(a.asset) && isAddressEqual(a.asset, asset),
  );
  if (!accepted) {
    throw new PaymentRefused(`The seller does not accept an "exact" payment in ${symbol} on ${network}.`);
  }
  if (!isAddress(accepted.payTo)) throw new PaymentRefused("The seller's payTo is not a valid address.");
  if (!/^\d{1,78}$/.test(accepted.amount)) throw new PaymentRefused("The seller's amount is not a whole number.");

  const value = BigInt(accepted.amount);
  // Six decimals, because toFixed(18) turns 0.3 into 0.29999…
  if (value > parseUnits(maxUsd.toFixed(6), decimals)) {
    throw new PaymentRefused(`The price is ${formatUnits(value, decimals)} ${symbol}, above maxUsd ${maxUsd}.`);
  }
  const seconds = Number(accepted.maxTimeoutSeconds);
  return {
    value,
    payTo: accepted.payTo,
    validitySeconds: seconds > 0 ? Math.floor(Math.min(seconds, MAX_VALIDITY_S)) : 60,
    accepted,
    resource: required.resource,
  };
}

function loadAccount(): PrivateKeyAccount {
  const key = (process.env.KITE_PRIVATE_KEY ?? "").trim().replace(/^0x/, "");
  try {
    if (/^[0-9a-f]{64}$/i.test(key)) return privateKeyToAccount(`0x${key}`);
  } catch {
    // Fall through, without the original error: it may quote the key.
  }
  throw new PaymentRefused(
    "KITE_PRIVATE_KEY is missing or is not a private key (64 hex digits). Use a wallet made only for testing.",
  );
}

async function sellerReason(response: Response, settlement: any): Promise<string> {
  const body = await response.text().catch(() => "");
  return String(
    settlement?.errorReason ||
      settlement?.errorMessage ||
      fromBase64(response.headers.get("payment-required"))?.error ||
      parseJson(body)?.error ||
      body ||
      "the seller gave no reason",
  );
}

function describe(error: unknown): string {
  const { message, cause } = error as Error;
  return cause instanceof Error ? `${message}: ${cause.message}` : message;
}

function toBase64(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64");
}

function fromBase64(header: string | null): any {
  return header ? parseJson(Buffer.from(header, "base64").toString()) : undefined;
}

function parseJson(text: string): any {
  try {
    return JSON.parse(text) ?? undefined;
  } catch {
    return undefined;
  }
}

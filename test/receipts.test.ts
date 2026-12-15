import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { numberToHex } from "viem";
import { checkReceipt, GraphRunFailed, linkReceipt, type Receipt } from "@hms1499/servkit";
import { createReceipt, readReceipt, updateReceipt } from "../src/receipts.js";

const now = () => Math.floor(Date.now() / 1000);
let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "servkit-"))));
afterEach(() => rmSync(dir, { recursive: true }));

const receipt = (change: Partial<Receipt> = {}): Receipt => ({
  status: "pending",
  url: "https://shop.example/quote",
  method: "GET",
  requestHash: "hash-1",
  network: "kite-testnet",
  asset: "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A",
  amountUsd: 0.02,
  payer: "0x0000000000000000000000000000000000000001",
  payTo: "0x0000000000000000000000000000000000000002",
  nonce: `0x${"ab".repeat(32)}`,
  validBefore: now() + 60,
  txHash: null,
  runId: "r1",
  servRunId: null,
  createdAt: "2026-12-15T03:00:00.000Z",
  ...change,
});

/** Answers the two chain questions checkReceipt asks. */
function stubChain({ used, blockTime }: { used: boolean; blockTime: number }) {
  const mock = vi.fn(async (_url: unknown, init: RequestInit) => {
    const { id, method } = JSON.parse(String(init.body));
    const result =
      method === "eth_call"
        ? numberToHex(used ? 1 : 0, { size: 32 })
        : { number: "0x1", timestamp: numberToHex(blockTime), transactions: [] };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
      headers: { "content-type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", mock);
  return mock;
}

test("a receipt file is named after its time and run", () => {
  const path = createReceipt(dir, receipt());
  expect(path).toBe(join(dir, "2026-12-15T03-00-00.000Z-r1.json"));
  expect(readReceipt(path)).toEqual(receipt({ validBefore: readReceipt(path).validBefore }));
});

test("two different payments of one run in the same millisecond both get a file", () => {
  createReceipt(dir, receipt());
  createReceipt(dir, receipt({ requestHash: "hash-2" }));
  expect(readdirSync(dir)).toHaveLength(2);
});

test("a run id that is unsafe in a file name is refused", () => {
  expect(() => createReceipt(dir, receipt({ runId: "../../x" }))).toThrow(/run id/i);
});

test.each(["pending", "unknown"] as const)("a %s receipt blocks paying the same request again", (status) => {
  const first = createReceipt(dir, receipt({ status }));
  let error: any;
  try {
    createReceipt(dir, receipt({ runId: "r2" }));
  } catch (e) {
    error = e;
  }
  expect(error).toMatchObject({ name: "PaymentOutcomeUnknown", receiptPath: first });
  expect(error.message).toContain("checkReceipt");
  expect(readdirSync(dir)).toHaveLength(1);
});

test.each(["settled", "failed"] as const)("a %s receipt does not block", (status) => {
  createReceipt(dir, receipt({ status }));
  expect(() => createReceipt(dir, receipt({ runId: "r2" }))).not.toThrow();
});

test.each(["{", "null", "5"])("an unreadable receipt (%s) stops payments and names the file", (content) => {
  writeFileSync(join(dir, "broken.json"), content);
  expect(() => createReceipt(dir, receipt())).toThrow(/broken\.json/);
});

test("updating a receipt keeps the rest and leaves no temporary file", () => {
  const path = createReceipt(dir, receipt());
  updateReceipt(path, { status: "settled", txHash: "0x1" });
  expect(readReceipt(path)).toMatchObject({ status: "settled", txHash: "0x1", runId: "r1" });
  expect(readdirSync(dir)).toHaveLength(1);
});

test.each<[string, Receipt["status"], { used: boolean; validBefore: number; blockTime: number }]>([
  ["used on chain", "settled", { used: true, validBefore: now() + 60, blockTime: now() }],
  ["used, even if expired since", "settled", { used: true, validBefore: now() - 60, blockTime: now() }],
  ["unused, and the chain is past its deadline", "failed", { used: false, validBefore: now() - 5, blockTime: now() }],
  ["unused, quiet chain, 10 minutes past on our clock", "failed",
    { used: false, validBefore: now() - 601, blockTime: now() - 5000 }],
  ["unused, quiet chain, only just past on our clock", "unknown",
    { used: false, validBefore: now() - 30, blockTime: now() - 5000 }],
  ["unused and still valid", "unknown", { used: false, validBefore: now() + 60, blockTime: now() }],
])("checkReceipt: %s → %s", async (_name, expected, { used, validBefore, blockTime }) => {
  const path = createReceipt(dir, receipt({ status: "unknown", validBefore }));
  stubChain({ used, blockTime });
  expect((await checkReceipt(path)).status).toBe(expected);
  expect(readReceipt(path)).toMatchObject({ status: expected, txHash: null });
});

test("checkReceipt: on mainnet a stale block means a lagging node, not a failed payment", async () => {
  const path = createReceipt(dir, receipt({ status: "unknown", network: "kite-mainnet", validBefore: now() - 3000 }));
  stubChain({ used: false, blockTime: now() - 5000 });
  expect((await checkReceipt(path)).status).toBe("unknown");
});

test("checkReceipt reads the payment's state at the block whose time it used", async () => {
  const path = createReceipt(dir, receipt({ status: "unknown" }));
  const chain = stubChain({ used: false, blockTime: now() });
  await checkReceipt(path);
  const calls = chain.mock.calls.map(([, init]) => JSON.parse(String(init.body)));
  expect(calls.find((c) => c.method === "eth_call").params[1]).toBe("0x1");
});

test("another process that is writing a receipt right now blocks this one", () => {
  writeFileSync(join(dir, ".lock"), "");
  expect(() => createReceipt(dir, receipt())).toThrow(/\.lock/);
  expect(readdirSync(dir)).toEqual([".lock"]);
});

test("the lock is released after success and after a refusal", () => {
  createReceipt(dir, receipt());
  expect(() => createReceipt(dir, receipt())).toThrow(/checkReceipt/);
  expect(readdirSync(dir).filter((f) => f.startsWith(".lock"))).toEqual([]);
});

test.each(["settled", "failed"] as const)("checkReceipt leaves a %s receipt alone", async (status) => {
  const path = createReceipt(dir, receipt({ status }));
  const chain = stubChain({ used: true, blockTime: now() });
  expect((await checkReceipt(path)).status).toBe(status);
  expect(chain).not.toHaveBeenCalled();
});

test("linkReceipt takes a result or an error, and ignores a missing console id", () => {
  const path = createReceipt(dir, receipt());
  expect(linkReceipt(path, { servRunId: "run-1" }).servRunId).toBe("run-1");
  const error = new GraphRunFailed("x");
  error.servRunId = "run-2";
  expect(linkReceipt(path, error).servRunId).toBe("run-2");
  const before = readFileSync(path, "utf8");
  linkReceipt(path, { servRunId: null });
  expect(readFileSync(path, "utf8")).toBe(before);
});

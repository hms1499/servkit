import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { verifyTypedData } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { payX402, readReceipt, type Receipt } from "@hms1499/servkit";
import { typedData } from "../src/kite.js";
import { encode, PAY_TO, settled, startSeller, TX } from "./seller.js";

const key = generatePrivateKey();
const payer = privateKeyToAccount(key).address;
let receiptsDir: string;

beforeEach(() => {
  receiptsDir = mkdtempSync(join(tmpdir(), "servkit-"));
  vi.stubEnv("KITE_PRIVATE_KEY", key);
});
afterEach(() => rmSync(receiptsDir, { recursive: true }));

const pay = (url: string, opts: Partial<Parameters<typeof payX402>[1]> = {}) =>
  payX402(url, { network: "kite-testnet", maxUsd: 0.02, receiptsDir, ...opts });
const fails = (run: Promise<unknown>) => run.then(() => expect.unreachable("expected an error"), (e) => e);
const receipts = (): Receipt[] => readdirSync(receiptsDir).map((f) => readReceipt(join(receiptsDir, f)));

test("a free URL returns without paying", async () => {
  const seller = await startSeller();
  const r = await pay(`${seller.url}/free`);
  expect(await r.response.text()).toBe("free");
  expect(r).toMatchObject({ txHash: null, amountUsd: 0, payTo: null, receiptPath: null });
  expect(receipts()).toEqual([]);
});

test("pays and returns the goods, the tx hash and a settled receipt", async () => {
  const seller = await startSeller();
  const r = await pay(`${seller.url}/quote`, { runId: "r1" });
  expect(await r.response.json()).toEqual({ fare: 12 });
  expect(r).toMatchObject({ txHash: TX, amountUsd: 0.02, payTo: PAY_TO });
  expect(readReceipt(r.receiptPath!)).toMatchObject({
    status: "settled",
    url: `${seller.url}/quote`,
    method: "GET",
    network: "kite-testnet",
    amountUsd: 0.02,
    payer,
    payTo: PAY_TO,
    txHash: TX,
    runId: "r1",
    servRunId: null,
    nonce: expect.stringMatching(/^0x[0-9a-f]{64}$/),
  });
});

test("the signed payment follows x402 v2 and is valid for exactly these terms", async () => {
  const seller = await startSeller({ terms: { maxTimeoutSeconds: 999_999 } });
  await pay(`${seller.url}/quote`);
  const { x402Version, resource, accepted, payload } = seller.signed()[0]!.payment;
  expect(x402Version).toBe(2);
  expect(resource.url).toBe("http://shop.example/quote");
  expect(accepted).toMatchObject({ scheme: "exact", payTo: PAY_TO, maxTimeoutSeconds: 999_999 });
  expect(payload.authorization).toMatchObject({ from: payer, to: PAY_TO, value: "20000000000000000", validAfter: "0" });
  // The seller asked for 11 days. We never sign for more than 10 minutes.
  expect(Number(payload.authorization.validBefore)).toBeLessThanOrEqual(Date.now() / 1000 + 600);
  const data = typedData("kite-testnet", payload.authorization);
  expect(await verifyTypedData({ ...data, address: payer, signature: payload.signature })).toBe(true);
});

test("the receipt is already there, as pending, while the seller handles the payment", async () => {
  let seen: Receipt[] = [];
  const seller = await startSeller({
    onPaid: (res) => {
      seen = receipts();
      res.writeHead(200, settled).end();
    },
  });
  await pay(`${seller.url}/quote`);
  expect(seen).toMatchObject([{ status: "pending", txHash: null }]);
});

test("reads the terms from the body when the header is missing", async () => {
  const seller = await startSeller({ termsIn: "body" });
  expect((await pay(`${seller.url}/quote`)).txHash).toBe(TX);
});

test("POST sends the same method, headers and body both times", async () => {
  const seller = await startSeller();
  const init = { method: "POST", headers: { "content-type": "application/json", "x-mine": "1" }, body: '{"q":1}' };
  await pay(`${seller.url}/ask`, { init });
  expect(seller.requests).toHaveLength(2);
  for (const r of seller.requests) {
    expect(r).toMatchObject({ method: "POST", body: '{"q":1}' });
    expect(r.headers["x-mine"]).toBe("1");
  }
});

test.each([
  ["a price over maxUsd", { amount: "20000000000000001" }, /maxUsd/],
  ["another network", { network: "eip155:8453" }, /kite-testnet/],
  ["another asset", { asset: PAY_TO }, /pieUSD/],
  ["another scheme", { scheme: "upto" }, /exact/],
  ["a permit2 payment", { extra: { assetTransferMethod: "permit2" } }, /permit2/],
  ["an invalid payTo", { payTo: "0x123" }, /payTo/],
  ["a broken amount", { amount: "-5" }, /amount/],
])("refuses %s without signing", async (_name, terms, message) => {
  const seller = await startSeller({ terms });
  const error = await fails(pay(`${seller.url}/quote`));
  expect(error.name).toBe("PaymentRefused");
  expect(error.message).toMatch(message);
  expect(seller.signed()).toEqual([]);
  expect(receipts()).toEqual([]);
});

test("accepts a price equal to maxUsd, also when it has no exact binary form", async () => {
  const seller = await startSeller({ terms: { amount: "300000000000000000" } });
  expect((await pay(`${seller.url}/quote`, { maxUsd: 0.3 })).amountUsd).toBe(0.3);
});

test.each([0, -1, NaN, Infinity])("refuses maxUsd %s before any request", async (maxUsd) => {
  const seller = await startSeller();
  expect((await fails(pay(`${seller.url}/quote`, { maxUsd }))).name).toBe("InputInvalid");
  expect(seller.requests).toEqual([]);
});

test("refuses plain http outside this machine before any request", async () => {
  const f = vi.fn();
  vi.stubGlobal("fetch", f);
  expect(await fails(pay("http://shop.example/quote"))).toMatchObject({ name: "PaymentRefused" });
  expect(f).not.toHaveBeenCalled();
});

test("a connection lost after signing is unknown, and is not retried", async () => {
  const seller = await startSeller({ onPaid: (res) => res.destroy() });
  const error = await fails(pay(`${seller.url}/quote`));
  expect(error.name).toBe("PaymentOutcomeUnknown");
  expect(error.message).toContain("checkReceipt");
  expect(readReceipt(error.receiptPath)).toMatchObject({ status: "unknown", txHash: null });
  expect(seller.signed()).toHaveLength(1);
});

test("a seller that never answers is unknown too", async () => {
  const seller = await startSeller({ onPaid: () => {} });
  expect((await fails(pay(`${seller.url}/quote`, { timeoutMs: 100 }))).name).toBe("PaymentOutcomeUnknown");
});

test("a 500 with a confirmed payment is settled: the money is spent", async () => {
  const seller = await startSeller({ onPaid: (res) => res.writeHead(500, settled).end("sorry") });
  const r = await pay(`${seller.url}/quote`);
  expect(r.response.status).toBe(500);
  expect(readReceipt(r.receiptPath!)).toMatchObject({ status: "settled", txHash: TX });
});

test.each([
  ["the PAYMENT-RESPONSE header", { "payment-response": encode({ success: false, errorReason: "insufficient_funds", transaction: "" }) }, ""],
  ["a new 402 header", { "payment-required": encode({ x402Version: 2, error: "insufficient_funds", accepts: [] }) }, ""],
  ["the body", {}, '{"error":"insufficient_funds"}'],
])("a rejected payment shows the seller's reason from %s", async (_name, headers, body) => {
  const seller = await startSeller({ onPaid: (res) => res.writeHead(402, headers).end(body) });
  const error = await fails(pay(`${seller.url}/quote`));
  expect(error.name).toBe("PaymentOutcomeUnknown");
  expect(error.message).toContain("insufficient_funds");
  expect(error.message).toContain("402");
});

test("a success without a real tx hash is not trusted", async () => {
  const headers = { "payment-response": encode({ success: true, transaction: "soon" }) };
  const seller = await startSeller({ onPaid: (res) => res.writeHead(200, headers).end() });
  expect((await fails(pay(`${seller.url}/quote`))).name).toBe("PaymentOutcomeUnknown");
});

test("a second call while the first is unknown does not sign", async () => {
  const seller = await startSeller({ onPaid: (res) => res.destroy() });
  const first = await fails(pay(`${seller.url}/quote`));
  const second = await fails(pay(`${seller.url}/quote`));
  expect(second).toMatchObject({ name: "PaymentOutcomeUnknown", receiptPath: first.receiptPath });
  expect(seller.signed()).toHaveLength(1);
});

test("two identical calls at once sign only once", async () => {
  const seller = await startSeller();
  const results = await Promise.allSettled([pay(`${seller.url}/quote`), pay(`${seller.url}/quote`)]);
  expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(results.find((r) => r.status === "rejected")!.reason.name).toBe("PaymentOutcomeUnknown");
  expect(seller.signed()).toHaveLength(1);
});

test("a signed request never follows a redirect", async () => {
  const thief = await startSeller();
  const seller = await startSeller({ onPaid: (res) => res.writeHead(307, { location: `${thief.url}/free` }).end() });
  expect((await fails(pay(`${seller.url}/quote`))).name).toBe("PaymentOutcomeUnknown");
  expect(thief.requests).toEqual([]);
});

test("no file or error contains the key or the signature, even if the seller echoes it", async () => {
  const seller = await startSeller({
    onPaid: (res, req) =>
      res.writeHead(400).end(`${req.payment.payload.signature.slice(2)} ${req.headers["payment-signature"]}`),
  });
  const error = await fails(pay(`${seller.url}/quote`));
  const [{ payment, headers }] = seller.signed() as [any];
  const everything =
    error.message + error.stack + readdirSync(receiptsDir).map((f) => readFileSync(join(receiptsDir, f), "utf8"));
  expect(everything).not.toContain(key.slice(2));
  expect(everything).not.toContain(payment.payload.signature.slice(2));
  expect(everything).not.toContain(String(headers["payment-signature"]).slice(0, 100));
});

test.each(["", "0x123", "not a key"])("a missing or broken KITE_PRIVATE_KEY (%j) fails before signing", async (bad) => {
  vi.stubEnv("KITE_PRIVATE_KEY", bad);
  const seller = await startSeller();
  const error = await fails(pay(`${seller.url}/quote`));
  expect(error.name).toBe("PaymentRefused");
  expect(error.message).toContain("KITE_PRIVATE_KEY");
  if (bad) expect(error.message).not.toContain(bad);
  expect(receipts()).toEqual([]);
});

test("a key without 0x, as MetaMask exports it, works", async () => {
  vi.stubEnv("KITE_PRIVATE_KEY", key.slice(2));
  const seller = await startSeller();
  expect((await pay(`${seller.url}/quote`)).txHash).toBe(TX);
});

test("the paid body can still be read long after the timeout", async () => {
  const seller = await startSeller();
  const { response } = await pay(`${seller.url}/quote`, { timeoutMs: 100 });
  await new Promise((done) => setTimeout(done, 150));
  expect(await response.json()).toEqual({ fare: 12 });
});

test("a download cut off after payment reports the payment and keeps what arrived", async () => {
  const seller = await startSeller({
    onPaid: (res) => {
      res.writeHead(200, { ...settled, "content-length": "100" }).write("half");
      setTimeout(() => res.destroy(), 30);
    },
  });
  const error = await fails(pay(`${seller.url}/quote`));
  expect(error).toMatchObject({ name: "PaidWithError", txHash: TX });
  expect(await error.response.text()).toBe("half");
  expect(readReceipt(error.receiptPath)).toMatchObject({ status: "settled", txHash: TX });
});

test("a recording that cannot be saved does not lose the paid response", async () => {
  const seller = await startSeller();
  const file = join(receiptsDir, "not-a-folder");
  writeFileSync(file, "");
  const error = await fails(pay(`${seller.url}/quote`, { mode: "record", fixturesDir: file }));
  expect(error).toMatchObject({ name: "PaidWithError", txHash: TX });
  expect(await error.response.json()).toEqual({ fare: 12 });
});

test("a receipt that cannot be updated does not lose the paid response, and still blocks", async () => {
  const seller = await startSeller({
    onPaid: (res) => {
      chmodSync(receiptsDir, 0o500);
      res.writeHead(200, settled).end('{"fare":12}');
    },
  });
  const error = await fails(pay(`${seller.url}/quote`));
  chmodSync(receiptsDir, 0o700);
  expect(error).toMatchObject({ name: "PaidWithError", txHash: TX });
  expect(await error.response.json()).toEqual({ fare: 12 });
  expect(readReceipt(error.receiptPath).status).toBe("pending");
});

test("goods delivered without a confirmation are kept on the error", async () => {
  const seller = await startSeller({ onPaid: (res) => res.writeHead(200).end('{"fare":12}') });
  const error = await fails(pay(`${seller.url}/quote`));
  expect(error.name).toBe("PaymentOutcomeUnknown");
  expect(await error.response.json()).toEqual({ fare: 12 });
});

test("another spelling of the same URL does not get around an unknown payment", async () => {
  const seller = await startSeller({ onPaid: (res) => res.destroy() });
  await fails(pay(seller.url));
  for (const url of [`${seller.url}/`, `${seller.url}/#again`, seller.url.replace("http", "HTTP")]) {
    expect((await fails(pay(url))).name).toBe("PaymentOutcomeUnknown");
  }
  expect(seller.signed()).toHaveLength(1);
});

test("sends the seller's x402 extensions back unchanged, and none when there are none", async () => {
  const extensions = { "payment-id": { info: { required: true } } };
  const seller = await startSeller({ offer: { extensions } });
  await pay(`${seller.url}/quote`);
  expect(seller.signed()[0]!.payment.extensions).toEqual(extensions);

  const plain = await startSeller();
  await pay(`${plain.url}/quote`);
  expect(plain.signed()[0]!.payment).not.toHaveProperty("extensions");
});

test("a seller cannot send control codes to the terminal through an error", async () => {
  const seller = await startSeller({ onPaid: (res) => res.writeHead(400).end("\u001b[2Jfake\r\nprompt\u009b1m") });
  const error = await fails(pay(`${seller.url}/quote`));
  expect(error.message).toContain("fake");
  expect(error.message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
});

test("an unknown network is a typed error before any request", async () => {
  const seller = await startSeller();
  const error = await fails(pay(`${seller.url}/quote`, { network: "kite" as any }));
  expect(error.name).toBe("InputInvalid");
  expect(error.message).toContain("kite-testnet");
  expect(seller.requests).toEqual([]);
});

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { generatePrivateKey } from "viem/accounts";
import { payX402, readReceipt } from "@hms1499/servkit";
import { settled, startSeller, TX } from "./seller.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "servkit-"));
  vi.stubEnv("KITE_PRIVATE_KEY", generatePrivateKey());
});
afterEach(() => rmSync(dir, { recursive: true }));

const pay = (url: string, mode: "live" | "record" | "replay") =>
  payX402(url, {
    network: "kite-testnet",
    maxUsd: 0.02,
    mode,
    receiptsDir: join(dir, "receipts"),
    fixturesDir: join(dir, "fixtures"),
  });
const fixtures = () => {
  try {
    return readdirSync(join(dir, "fixtures", "payments"));
  } catch {
    return [];
  }
};
const json = { ...settled, "content-type": "application/json" };
const deliver = { onPaid: (res: any) => res.writeHead(200, json).end('{"fare":12}') };

test("record then replay gives the same response, with no request and no wallet key", async () => {
  const seller = await startSeller(deliver);
  const live = await pay(`${seller.url}/quote`, "record");
  expect(await live.response.json()).toEqual({ fare: 12 });

  vi.stubEnv("KITE_PRIVATE_KEY", "");
  const f = vi.fn();
  vi.stubGlobal("fetch", f);
  const again = await pay(`${seller.url}/quote`, "replay");
  expect(again.response.status).toBe(200);
  expect(again.response.headers.get("content-type")).toBe("application/json");
  expect(await again.response.json()).toEqual({ fare: 12 });
  expect(again).toMatchObject({ txHash: TX, amountUsd: 0.02, payTo: live.payTo });
  expect(f).not.toHaveBeenCalled();
});

test("a replay receipt cannot pass for a payment", async () => {
  const seller = await startSeller(deliver);
  await pay(`${seller.url}/quote`, "record");
  const { receiptPath } = await pay(`${seller.url}/quote`, "replay");
  expect(readReceipt(receiptPath!)).toMatchObject({
    replayed: true,
    txHash: TX,
    note: "REPLAY: no payment was made",
  });
});

test("a live receipt is not marked as a replay", async () => {
  const seller = await startSeller(deliver);
  const { receiptPath } = await pay(`${seller.url}/quote`, "record");
  expect(readReceipt(receiptPath!)).not.toHaveProperty("replayed");
});

test("a replay neither blocks a later payment nor is blocked by an unknown one", async () => {
  let lose = false;
  const seller = await startSeller({ onPaid: (res) => (lose ? res.destroy() : deliver.onPaid(res)) });
  const url = `${seller.url}/quote`;
  await pay(url, "record");
  await pay(url, "replay");
  await pay(url, "live");
  lose = true;
  await expect(pay(url, "live")).rejects.toMatchObject({ name: "PaymentOutcomeUnknown" });
  await expect(pay(url, "replay")).resolves.toMatchObject({ txHash: TX });
  expect(seller.signed()).toHaveLength(3);
});

test("payment fixtures hold only what a replay needs", async () => {
  const seller = await startSeller(deliver);
  await pay(`${seller.url}/quote`, "record");
  expect(fixtures()).toHaveLength(1);
  const text = readFileSync(join(dir, "fixtures", "payments", fixtures()[0]!), "utf8");
  expect(Object.keys(JSON.parse(text)).sort()).toEqual(
    ["amountUsd", "body", "contentType", "payTo", "recordedAt", "status", "txHash"],
  );
  expect(text).not.toContain(seller.signed()[0]!.payment.payload.signature);
});

test("a missing recording throws FixtureMissing naming the URL", async () => {
  await expect(pay("https://shop.example/quote", "replay")).rejects.toMatchObject({
    name: "FixtureMissing",
    message: expect.stringContaining("https://shop.example/quote"),
  });
});

test("only record saves, and only a settled payment", async () => {
  const good = await startSeller(deliver);
  await pay(`${good.url}/quote`, "live");
  const bad = await startSeller({ onPaid: (res) => res.writeHead(402).end() });
  await expect(pay(`${bad.url}/quote`, "record")).rejects.toThrow();
  expect(fixtures()).toEqual([]);
});

test("a response without a body can be replayed", async () => {
  const seller = await startSeller({ onPaid: (res) => res.writeHead(204, settled).end() });
  await pay(`${seller.url}/quote`, "record");
  expect((await pay(`${seller.url}/quote`, "replay")).response.status).toBe(204);
});

test("a binary response is replayed byte for byte", async () => {
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x80]);
  const seller = await startSeller({ onPaid: (res) => res.writeHead(200, settled).end(bytes) });
  await pay(`${seller.url}/quote`, "record");
  const { response } = await pay(`${seller.url}/quote`, "replay");
  expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
});

test("a seller error does not replace a good recording", async () => {
  let broken = false;
  const seller = await startSeller({
    onPaid: (res) => (broken ? res.writeHead(500, settled).end("sorry") : deliver.onPaid(res)),
  });
  await pay(`${seller.url}/quote`, "record");
  broken = true;
  expect((await pay(`${seller.url}/quote`, "record")).response.status).toBe(500);
  expect(await (await pay(`${seller.url}/quote`, "replay")).response.json()).toEqual({ fare: 12 });
});

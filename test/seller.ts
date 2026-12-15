import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { onTestFinished } from "vitest";
import { NETWORKS } from "../src/kite.js";

export const PAY_TO = "0x706F739AE390375A1Df4046879a47DC2D46389cc";
export const TX = `0x${"cd".repeat(32)}`;

export const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");
export const decode = (header: string) => JSON.parse(Buffer.from(header, "base64").toString());
export const settled = { "payment-response": encode({ success: true, transaction: TX, network: "eip155:2368" }) };

interface SellerRequest {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: string;
  /** The decoded PAYMENT-SIGNATURE header, or null for an unpaid request. */
  payment: any;
}

interface SellerOptions {
  /** Changes to the payment terms. */
  terms?: Record<string, unknown>;
  /** More fields next to the terms. */
  offer?: Record<string, unknown>;
  termsIn?: "header" | "body";
  /** Answers a paid request. The default delivers the goods and confirms the payment. */
  onPaid?: (res: ServerResponse, req: SellerRequest) => void;
}

/** A real HTTP server that sells one thing over x402, for testing how we pay. */
export async function startSeller({ terms, offer, termsIn = "header", onPaid }: SellerOptions = {}) {
  const requests: SellerRequest[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const signature = req.headers["payment-signature"];
    const request: SellerRequest = {
      method: req.method!,
      path: req.url!,
      headers: req.headers,
      body,
      payment: signature ? decode(String(signature)) : null,
    };
    requests.push(request);

    if (req.url === "/free") return void res.end("free");
    if (request.payment) {
      if (onPaid) return onPaid(res, request);
      return void res.writeHead(200, settled).end('{"fare":12}');
    }
    const required = {
      x402Version: 2,
      error: "Payment required",
      resource: { url: "http://shop.example/quote", description: "A quote", mimeType: "application/json" },
      accepts: [
        {
          scheme: "exact",
          network: "eip155:2368",
          amount: "20000000000000000",
          asset: NETWORKS["kite-testnet"].asset,
          payTo: PAY_TO,
          maxTimeoutSeconds: 60,
          extra: { name: "pieUSD", version: "1" },
          ...terms,
        },
      ],
      ...offer,
    };
    if (termsIn === "header") res.writeHead(402, { "payment-required": encode(required) }).end("{}");
    else res.writeHead(402).end(JSON.stringify(required));
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    signed: () => requests.filter((r) => r.payment),
  };
}

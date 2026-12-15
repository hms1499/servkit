import { expect, test, vi } from "vitest";
import {
  ApiError,
  AuthFailed,
  BalanceTooLow,
  GraphNeedsRegenerating,
  GraphNotFound,
  GraphRunFailed,
  InputInvalid,
  TimedOut,
} from "@hms1499/servkit";
import { callGraph, chat, costUsd, listModels } from "../src/serv.js";
import { raw, stubFetch } from "./helpers.js";

const key = { apiKey: "sk-secret" };
const body = {
  model: "gpt-6-luna",
  messages: [
    { role: "system", content: "s" },
    { role: "user", content: "u" },
  ],
};

test("callGraph sends only model and instructions", async () => {
  const f = stubFetch({ body: raw("graph-run").body, headers: { "x-openserv-request-id": "run-1" } });
  const r = await callGraph("gr_1", { text: "hi" }, key);
  const [url, init] = f.mock.calls[0]!;
  expect(url).toBe("https://inference-api.openserv.ai/v1/responses");
  expect(JSON.parse(init.body!)).toEqual({ model: "gr_1", instructions: '{"text":"hi"}' });
  expect(new Headers(init.headers).get("authorization")).toBe("Bearer sk-secret");
  expect(r.servRunId).toBe("run-1");
  expect(r.body).toEqual(raw("graph-run").body);
});

test.each([
  [402, BalanceTooLow],
  [404, GraphNotFound],
  [409, GraphNeedsRegenerating],
  [502, GraphRunFailed],
  [401, AuthFailed],
  [403, AuthFailed],
  [400, ApiError],
  [429, ApiError],
  [500, ApiError],
])("synthetic: graph status %i is typed and never retried", async (status, Type) => {
  const f = stubFetch({
    status,
    body: { error: { message: "why" } },
    headers: { "x-openserv-request-id": "run-2" },
  });
  const error = await callGraph("gr_1", {}, key).catch((e) => e);
  expect(error).toBeInstanceOf(Type);
  expect(error.servRunId).toBe("run-2");
  expect(f).toHaveBeenCalledTimes(1);
});

test("our real 404 has no run id", async () => {
  stubFetch({ status: 404, body: raw("unknown-graph").body });
  await expect(callGraph("gr_0", {}, key)).rejects.toMatchObject({ name: "GraphNotFound", servRunId: null });
});

test("chat retries once on 429", async () => {
  const f = stubFetch({ status: 429, body: {} }, { body: raw("chat").body });
  await chat(body, key);
  expect(f).toHaveBeenCalledTimes(2);
});

test("chat gives up after one retry", async () => {
  const f = stubFetch({ status: 500, body: {} }, { status: 500, body: {} });
  await expect(chat(body, key)).rejects.toMatchObject({ name: "ApiError", status: 500 });
  expect(f).toHaveBeenCalledTimes(2);
});

test("chat does not retry a bad request, and keeps SERV's reason", async () => {
  const f = stubFetch({ status: 400, body: raw("no-system").body });
  await expect(chat(body, key)).rejects.toThrow(/A system prompt is required/);
  expect(f).toHaveBeenCalledTimes(1);
});

test("an HTML error page becomes ApiError with its status", async () => {
  stubFetch({ status: 503, body: "<html>" }, { status: 503, body: "<html>" });
  await expect(chat(body, key)).rejects.toMatchObject({ name: "ApiError", status: 503 });
});

test("a 200 that is not JSON becomes ApiError", async () => {
  stubFetch({ body: "<html>" });
  await expect(chat(body, key)).rejects.toMatchObject({ name: "ApiError", status: 200 });
});

test("a graph run answering 200 without JSON warns about billing", async () => {
  stubFetch({ body: "<html>" });
  const error = await callGraph("gr_1", {}, key).catch((e) => e);
  expect(error).toMatchObject({ name: "ApiError", status: 200 });
  expect(error.message).toMatch(/may still finish and be billed/);
});

test("a missing key or system prompt fails before any request", async () => {
  vi.stubEnv("SERV_API_KEY", "");
  const f = stubFetch();
  await expect(chat(body)).rejects.toThrow(AuthFailed);
  const noSystem = chat({ ...body, messages: [body.messages[1]!] }, key);
  await expect(noSystem).rejects.toThrow(InputInvalid);
  await expect(noSystem).rejects.toThrow(/system prompt/);
  expect(f).not.toHaveBeenCalled();
});

test("the key can come from SERV_API_KEY", async () => {
  vi.stubEnv("SERV_API_KEY", "sk-env");
  const f = stubFetch({ body: raw("chat").body });
  await chat(body);
  expect(new Headers(f.mock.calls[0]![1].headers).get("authorization")).toBe("Bearer sk-env");
});

test("a lost connection on a graph run warns about billing", async () => {
  const f = stubFetch(new TypeError("fetch failed"));
  const error = await callGraph("gr_1", {}, key).catch((e) => e);
  expect(error.name).toBe("NetworkFailed");
  expect(error.message).toMatch(/may still finish and be billed/);
  expect(f).toHaveBeenCalledTimes(1);
});

test("a timeout is TimedOut, and warns about billing only for graph runs", async () => {
  vi.stubGlobal("fetch", (_url: string, init: RequestInit) =>
    new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason))),
  );
  const slow = { ...key, timeoutMs: 5 };
  const graph = await callGraph("gr_1", {}, slow).catch((e) => e);
  expect(graph).toBeInstanceOf(TimedOut);
  expect(graph.message).toMatch(/may still finish and be billed/);
  const local = await chat(body, slow).catch((e) => e);
  expect(local).toBeInstanceOf(TimedOut);
  expect(local.message).not.toMatch(/billed/);
});

test("prices are cents per million tokens", async () => {
  stubFetch();
  const models = await listModels(key);
  expect(models[0]).toEqual({
    id: "gpt-6-luna",
    priceIn: 13,
    priceOut: 65,
    endpoints: ["chatCompletions", "responses"],
  });
  expect(costUsd("gpt-6-luna", 1_000_000, 0, models)).toBeCloseTo(0.13);
  expect(costUsd("gpt-6-luna", 0, 1_000_000, models)).toBeCloseTo(0.65);
  expect(costUsd("nope", 1, 1, models)).toBeNull();
});

test("the price list is fetched once, but a failed fetch is not remembered", async () => {
  vi.resetModules();
  const fresh = await import("../src/serv.js");
  vi.stubGlobal("fetch", async () => new Response("{}", { status: 400 }));
  await expect(fresh.listModels(key)).rejects.toThrow();
  const f = stubFetch();
  await fresh.listModels(key);
  await fresh.listModels(key);
  expect(f).toHaveBeenCalledTimes(1);
});

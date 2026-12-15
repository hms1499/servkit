import { setTimeout as sleep } from "node:timers/promises";
import {
  ApiError,
  AuthFailed,
  BalanceTooLow,
  GraphNeedsRegenerating,
  GraphNotFound,
  GraphRunFailed,
  InputInvalid,
  NetworkFailed,
  ServkitError,
  TimedOut,
} from "./errors.js";

const BASE_URL = "https://inference-api.openserv.ai/v1";
const RETRY_DELAY_MS = 500;
const BILLING_WARNING =
  "The run may still finish and be billed: check the graph's Runs panel in the console before trying again.";

export interface ServOptions {
  /** Defaults to the SERV_API_KEY environment variable. */
  apiKey?: string;
  timeoutMs?: number;
}

export interface ServReply {
  body: any;
  /** The x-openserv-request-id header. For a graph run, this is the run's id in the console. */
  servRunId: string | null;
  /** Total time the client waited, including the network. */
  ms: number;
}

export interface ChatBody {
  model: string;
  messages: { role: string; content: string }[];
  [option: string]: unknown;
}

export interface Model {
  id: string;
  /** Cents per million input tokens. */
  priceIn: number;
  /** Cents per million output tokens. */
  priceOut: number;
  endpoints: string[];
}

/** Calls a model directly. Retries once on 429 and 5xx. */
export async function chat(body: ChatBody, opts: ServOptions = {}): Promise<ServReply> {
  if (!body.messages.some((m) => m.role === "system" && m.content.trim())) {
    throw new InputInvalid("SERV requires a system prompt. Add a system message that is not empty.");
  }
  const send = () => request("/chat/completions", body, { timeoutMs: 120_000, ...opts }, "model");
  try {
    return await send();
  } catch (error) {
    if (!(error instanceof ApiError) || (error.status !== 429 && error.status < 500)) throw error;
    await sleep(RETRY_DELAY_MS);
    return send();
  }
}

/** Runs a console graph. Never retries, because a retry can bill twice. */
export function callGraph(graphId: string, input: unknown, opts: ServOptions = {}): Promise<ServReply> {
  const body = { model: graphId, instructions: JSON.stringify(input) };
  return request("/responses", body, { timeoutMs: 600_000, ...opts }, "graph");
}

let models: Promise<Model[]> | undefined;

/** SERV's models and prices. Fetched once per process. */
export function listModels(opts: ServOptions = {}): Promise<Model[]> {
  models ??= request("/models", undefined, { timeoutMs: 30_000, ...opts }, "model").then(
    ({ body }) =>
      body.items.map((item: any) => ({
        id: item.modelId,
        priceIn: item.pricing.input,
        priceOut: item.pricing.output,
        endpoints: item.endpoints,
      })),
  );
  models.catch(() => (models = undefined));
  return models;
}

/** Cost in USD, or null when the model is not in the price list. */
export function costUsd(
  modelId: string,
  inputTokens: number,
  outputTokens: number,
  priceList: Model[],
): number | null {
  const model = priceList.find((m) => m.id === modelId);
  if (!model) return null;
  return (inputTokens * model.priceIn + outputTokens * model.priceOut) / 100 / 1_000_000;
}

type Target = "graph" | "model";

async function request(
  path: string,
  body: unknown,
  { apiKey = process.env.SERV_API_KEY, timeoutMs }: ServOptions,
  target: Target,
): Promise<ServReply> {
  if (!apiKey) throw new AuthFailed("No SERV API key. Set SERV_API_KEY or pass apiKey.");

  const started = Date.now();
  let response: Response;
  let text: string;
  try {
    response = await fetch(BASE_URL + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs!),
    });
    text = await response.text();
  } catch (cause) {
    const timedOut = cause instanceof Error && cause.name === "TimeoutError";
    const what = timedOut ? `SERV did not answer within ${timeoutMs} ms.` : "Could not reach SERV.";
    const message = target === "graph" ? `${what} ${BILLING_WARNING}` : what;
    const error = timedOut ? new TimedOut(message) : new NetworkFailed(message);
    error.cause = cause;
    throw error;
  }

  const ms = Date.now() - started;
  const servRunId = response.headers.get("x-openserv-request-id");
  const json = parseJson(text);
  if (response.ok && json !== undefined) return { body: json, servRunId, ms };

  const error = statusError(response.status, json?.error?.message, target);
  error.servRunId = servRunId;
  throw error;
}

function parseJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function statusError(status: number, reason: string | undefined, target: Target): ServkitError {
  const detail = `SERV answered HTTP ${status}: ${(reason ?? "no readable reason").replace(/\.$/, "")}.`;
  if (status === 401 || status === 403) {
    return new AuthFailed(`SERV rejected the API key (HTTP ${status}). Check SERV_API_KEY.`);
  }
  if (status === 402) {
    return new BalanceTooLow(
      `${detail} Add credit: a graph run can need about $1 of spare balance, far more than it costs.`,
    );
  }
  if (target === "graph") {
    if (status === 404) {
      return new GraphNotFound(
        `${detail} Check for a wrong id, a regenerated graph (its id changes), or an API key from another workspace.`,
      );
    }
    if (status === 409) {
      return new GraphNeedsRegenerating(`${detail} Regenerate the graph in the console, then use its new id.`);
    }
    if (status === 502) {
      return new GraphRunFailed(`${detail} Open the run in the graph's Runs panel to see which step failed.`);
    }
    // A success without a readable answer may have run, just like a server error.
    if (status >= 500 || status < 300) return new ApiError(`${detail} ${BILLING_WARNING}`, status);
  }
  return new ApiError(detail, status);
}

import { readFileSync } from "node:fs";
import { vi } from "vitest";

export interface Reply {
  status?: number;
  /** Objects are sent as JSON, strings as they are. */
  body: unknown;
  headers?: Record<string, string>;
}

/** A real SERV response saved in test/raw. */
export function raw(name: string): any {
  return JSON.parse(readFileSync(new URL(`./raw/${name}.json`, import.meta.url), "utf8"));
}

/**
 * Replaces fetch. Each request takes the next reply; an Error is thrown instead of answered.
 * The price list (/models) is always answered and uses up no reply.
 */
export function stubFetch(...replies: (Reply | Error)[]) {
  const queue = [...replies];
  const mock = vi.fn(async (url: string, _init: RequestInit & { body?: string }) => {
    const reply: Reply | Error | undefined = url.endsWith("/models") ? { body: raw("models").body } : queue.shift();
    if (!reply) throw new Error(`Unexpected request to ${url}`);
    if (reply instanceof Error) throw reply;
    const text = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
    return new Response(text, { status: reply.status ?? 200, headers: reply.headers });
  });
  vi.stubGlobal("fetch", mock);
  return mock;
}

/** A chat reply in SERV's real format, with this JSON as the model's answer. */
export function chatReply(answer: unknown, change: Record<string, unknown> = {}): Reply {
  const body = raw("chat").body;
  Object.assign(body.choices[0].message, { content: JSON.stringify(answer) });
  Object.assign(body.choices[0], change);
  return { body, headers: { "x-openserv-request-id": "req-1" } };
}

/** The JSON bodies sent to SERV, without the price list requests. */
export function sentBodies(mock: ReturnType<typeof stubFetch>): any[] {
  return mock.mock.calls.filter(([, init]) => init.body).map(([, init]) => JSON.parse(init.body!));
}

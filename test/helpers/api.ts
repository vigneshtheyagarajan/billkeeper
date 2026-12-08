/** A real API server on a loopback port for one test, and a small client for it. */
import type { AddressInfo } from "node:net";
import { onTestFinished } from "vitest";
import { type ServerOptions, createApp } from "../../src/api/server.js";
import type { PaymentGateway } from "../../src/gateway/gateway.js";
import type { TestBilling } from "./engine.js";

export const API_KEY = "test-api-key-0123456789";

export interface ApiReply {
  readonly status: number;
  readonly body: any;
  readonly text: string;
  readonly headers: Headers;
}

export type ApiCall = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<ApiReply>;

export async function serveApi<G extends PaymentGateway>(t: TestBilling<G>, options: Partial<ServerOptions> = {}): Promise<ApiCall> {
  const { server } = createApp(t.billing, { apiKey: API_KEY, rateLimitPerMinute: 0, ...options });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return async (method, path, body, headers = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${API_KEY}`, "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    return { status: res.status, body: parsed, text, headers: res.headers };
  };
}

/** The error object of an error response, in either shape (BUG-20 nests it twice). */
export const errorOf = (body: any): { code?: string; message?: string } => body?.error?.error ?? body?.error ?? {};

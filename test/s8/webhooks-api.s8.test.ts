/**
 * Slice 8, item 9: webhook endpoints managed through the API (create, list, change, disable, delete), secrets, and
 * private or local targets.
 *
 * Slice 4b (test/api/webhooks.s6.test.ts) covers each call on its own; this file walks the whole life of an
 * endpoint, then scans the answer of every read route of the API (and every write answer after creation) for any
 * endpoint's secret. The only place a full secret may appear is the 201 answer to its creation. A replay of that
 * creation under the same Idempotency-Key shows it again, because the answer is stored (BUG-49).
 */
import { describe, expect, it } from "vitest";
import { isPrivateHost } from "../../src/billing/dispatcher.js";
import { errorOf, useBilling } from "../helpers/index.js";
import { startApi } from "./http.s8.js";
import { ROUTES, World, routeKey } from "./routes.s8.js";

describe("the life of an endpoint", () => {
  it("create, list, disable, re-enable, delete; the full secret only in the creation answer", async () => {
    const t = useBilling();
    const api = await startApi(t);
    const made = await api.req("POST", "/v1/webhooks", { body: { url: "https://hooks.example.test/billing", events: ["invoice.*", "refund.created"] } });
    expect(made.status).toBe(201);
    const { id, secret } = made.body;
    expect(made.body).toEqual({ id, url: "https://hooks.example.test/billing", secret, events: ["invoice.*", "refund.created"], active: true, createdAt: t.now() });
    expect(secret).toMatch(/^whsec_[0-9a-f]{48}$/);
    const masked = `${secret.slice(0, 10)}***`;

    const listed = await api.req("GET", "/v1/webhooks");
    expect(listed.body.items).toEqual([{ ...made.body, secret: masked }]);

    const off = await api.req("PATCH", `/v1/webhooks/${id}`, { body: { active: false } });
    expect(off.body).toEqual({ ...made.body, active: false, secret: masked });
    expect((await api.req("GET", "/v1/webhooks")).body.items[0].active).toBe(false);
    const on = await api.req("PATCH", `/v1/webhooks/${id}`, { body: { active: true } });
    expect(on.body.active).toBe(true);

    expect((await api.req("PATCH", `/v1/webhooks/${id}`, { body: { url: "https://elsewhere.example.test/" } })).status).toBe(400); // only `active` can change
    expect((await api.req("DELETE", `/v1/webhooks/${id}`)).body).toEqual({ deleted: true });
    expect((await api.req("GET", "/v1/webhooks")).body.items).toEqual([]);
    for (const [m, body] of [["DELETE", undefined], ["PATCH", { active: true }]] as const) {
      const r = await api.req(m, `/v1/webhooks/${id}`, { body });
      expect([r.status, errorOf(r.body).code]).toEqual([404, "not_found"]);
    }
    expect(t.store.getWebhook(id)).toBeUndefined();
  });

  it("no secret in any answer of any read route, nor in any answer after creation", async () => {
    const t = useBilling();
    const api = await startApi(t);
    const w = new World(t);
    const secrets: string[] = [];
    // Private addresses: POST /v1/webhooks/dispatch (real fetch) never contacts them.
    for (const url of ["https://172.16.0.1/a", "https://[fd00::1]/b"]) secrets.push((await api.req("POST", "/v1/webhooks", { body: { url, events: ["*"] } })).body.secret);
    // Activity, so events, deliveries and reports all have something to show.
    await w.active();
    await w.open();
    const answers: Array<[string, string]> = [];
    for (const rc of ROUTES) {
      if (routeKey(rc) === "POST /v1/webhooks") continue; // the one answer allowed to carry a (new) secret
      const call = await rc.prepare(w);
      answers.push([routeKey(rc), (await api.req(rc.method, call.path, { body: call.body })).text]);
    }
    const hooks = (await api.req("GET", "/v1/webhooks")).body.items as Array<{ id: string }>;
    for (const h of hooks) {
      answers.push([`GET deliveries ${h.id}`, (await api.req("GET", `/v1/webhooks/${h.id}/deliveries?limit=200`)).text]);
      answers.push([`PATCH ${h.id}`, (await api.req("PATCH", `/v1/webhooks/${h.id}`, { body: { active: false } })).text]);
    }
    answers.push(["GET /openapi.json", (await api.req("GET", "/openapi.json")).text]);
    answers.push(["GET /v1/events?limit=500", (await api.req("GET", "/v1/events?limit=500")).text]);
    expect(answers.length).toBeGreaterThan(65);
    for (const [where, text] of answers) {
      for (const s of secrets) {
        expect(text.includes(s), where).toBe(false);
        expect(text.includes(s.slice(10)), `${where} (the hidden part)`).toBe(false);
      }
    }
  });

  it("BUG-49 fixed: a creation replayed with its Idempotency-Key shows the secret masked, and only the masked form is kept", async () => {
    const t = useBilling();
    const api = await startApi(t);
    const key = "create-hook-0001";
    const first = await api.req("POST", "/v1/webhooks", { body: { url: "https://hooks.example.test/x" }, headers: { "idempotency-key": key } });
    const again = await api.req("POST", "/v1/webhooks", { body: { url: "https://hooks.example.test/x" }, headers: { "idempotency-key": key } });
    expect(again.headers["idempotent-replay"]).toBe("true");
    expect(again.body.secret).toBe(`${first.body.secret.slice(0, 10)}***`); // before the fix: the full secret again
    expect(again.body.id).toBe(first.body.id);
    const stored = t.store.db.all("SELECT response FROM idempotency_keys").map((r) => String(r["response"]));
    expect(stored.some((r) => r.includes(first.body.secret))).toBe(false);
  });

  it("BUG-49: the secret is kept only in the webhooks table, also when the creation used an Idempotency-Key", async () => {
    const t = useBilling();
    const api = await startApi(t);
    const first = await api.req("POST", "/v1/webhooks", { body: { url: "https://hooks.example.test/x" }, headers: { "idempotency-key": "create-hook-0002" } });
    const stored = t.store.db.all("SELECT response FROM idempotency_keys").map((r) => String(r["response"]));
    expect(stored.some((r) => r.includes(first.body.secret))).toBe(false);
  });
});

describe("private and local targets", () => {
  // The creation-time check is partial by design (D33); delivery checks again with isPrivateHost, which has gaps (BUG-3).
  const REFUSED_AT_CREATION = [
    "http://localhost/h", "http://LOCALHOST:8080/h", "http://127.0.0.1/h", "http://127.1.2.3/h", "http://2130706433/h", "http://0x7f000001/h",
    "http://10.0.0.5/h", "http://192.168.1.1/h", "http://127.0.0.1.nip.io/h",
  ];
  const REFUSED_AT_DELIVERY = ["http://172.16.0.1/h", "http://169.254.169.254/latest", "http://[::1]/h", "http://0.0.0.0/h", "http://[fd00::1]/h", "http://[fe80::1]/h"];
  const NOT_REFUSED = ["http://localhost./h", "http://100.64.0.1/h", "http://[::ffff:127.0.0.1]/h"]; // BUG-3

  it("refuses localhost, 127.*, 10.* and 192.168.* when the endpoint is created, whatever notation the URL uses", async () => {
    const t = useBilling();
    const api = await startApi(t);
    for (const url of REFUSED_AT_CREATION) {
      const r = await api.req("POST", "/v1/webhooks", { body: { url } });
      expect([r.status, errorOf(r.body).message], url).toEqual([400, "webhook endpoints must be public addresses"]);
    }
    expect(t.store.listWebhooks()).toEqual([]);
  });

  it("accepts other private targets at creation, and never contacts them (D33); since the BUG-3 fix no form gets through", async () => {
    const t = useBilling();
    const api = await startApi(t);
    for (const url of [...REFUSED_AT_DELIVERY, ...NOT_REFUSED]) {
      const r = await api.req("POST", "/v1/webhooks", { body: { url } });
      expect(r.status, url).toBe(201);
      expect(isPrivateHost(new URL(r.body.url).hostname), url).toBe(true); // the NOT_REFUSED three were false before the fix
    }
  });

  it("accepts every one of them when the server allows private targets (development)", async () => {
    const t = useBilling();
    const api = await startApi(t, { allowPrivateWebhookHosts: true });
    for (const url of [...REFUSED_AT_CREATION, ...REFUSED_AT_DELIVERY]) expect((await api.req("POST", "/v1/webhooks", { body: { url } })).status, url).toBe(201);
  });
});

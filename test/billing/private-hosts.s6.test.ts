/**
 * The private-address check (dispatcher.isPrivateHost, used at delivery time; SECURITY.md: "webhook targets on private
 * networks are refused by default"). Every private, loopback and link-local range, in IPv4 and IPv6 form, plus names
 * that resolve to private addresses. Hosts are written as a user would put them in a URL, and normalized by the URL
 * parser exactly as the dispatcher does (new URL(hook.url).hostname).
 */
import { describe, expect, it, vi } from "vitest";
import { dispatchDue, isPrivateHost } from "../../src/billing/dispatcher.js";
import { useBilling, webhookFixture } from "../helpers/index.js";

// Names used below resolve to private addresses. Tests never use real DNS: a fix that resolves names through node:dns
// sees these answers. (Today nothing resolves names at all; see BUG-34.)
vi.mock("node:dns", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:dns")>();
  const answer = (host: string) => (host === "intranet.example.test" ? "10.0.0.7" : host === "loop.example.test" ? "127.0.0.1" : null);
  const lookup = (host: string, ...rest: unknown[]) => {
    const cb = rest.at(-1) as (e: Error | null, a?: string | { address: string; family: number }[], f?: number) => void;
    const opts = rest.length > 1 ? rest[0] : {};
    const a = answer(host);
    if (!a) return cb(Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" })); // never real DNS
    if (typeof opts === "object" && opts && (opts as { all?: boolean }).all) return cb(null, [{ address: a, family: 4 }]);
    return cb(null, a, 4);
  };
  return { ...real, default: { ...real, lookup, promises: { ...real.promises, lookup: async (h: string) => ({ address: answer(h) ?? "", family: 4 }) } }, lookup, promises: { ...real.promises, lookup: async (h: string) => ({ address: answer(h) ?? "", family: 4 }) } };
});
vi.mock("node:dns/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:dns/promises")>();
  const lookup = async (h: string) => ({ address: h === "intranet.example.test" ? "10.0.0.7" : h === "loop.example.test" ? "127.0.0.1" : "", family: 4 });
  return { ...real, default: { ...real, lookup }, lookup };
});

const hostOf = (host: string) => new URL(`http://${host}/`).hostname;
const blocked = (host: string) => isPrivateHost(hostOf(host));

describe("blocked today", () => {
  it.each([
    // IPv4 loopback, private, link-local, "this network"
    "127.0.0.1", "127.255.255.254", "10.0.0.1", "10.255.255.255", "172.16.0.1", "172.31.255.255", "192.168.0.1", "192.168.255.255",
    "169.254.0.1", "169.254.169.254", "0.0.0.0", "0.1.2.3",
    // the same addresses in the other notations the URL parser accepts
    "2130706433", "0x7f000001", "0177.0.0.1", "127.1", "127.0.0.1.", "0x0a.0.0.1",
    // IPv6 loopback, unique local (fc00::/7), the first link-local block
    "[::1]", "[0:0:0:0:0:0:0:1]", "[fc00::1]", "[fd12:3456::1]", "[fd00:ec2::254]", "[fe80::1]", // (zone ids like [fe80::1%25eth0] are refused by the URL parser, so no webhook can have one)
    // names
    "localhost", "LOCALHOST", "api.localhost", "metadata.google.internal", "printer.local",
  ])("%s", (host) => {
    expect(blocked(host)).toBe(true);
  });
});

describe("public addresses are allowed", () => {
  it.each(["8.8.8.8", "1.1.1.1", "172.15.255.255", "172.32.0.1", "192.169.0.1", "169.255.0.1", "11.0.0.1", "hooks.example.com", "[2001:4860:4860::8888]", "[2606:4700:4700::1111]"])("%s", (host) => {
    expect(blocked(host)).toBe(false);
  });
});

// BUG-3 (docs/testing.md), every form that gets through today. Each line flips on its own when fixed.
describe("gaps: private, loopback and link-local forms that are not blocked (BUG-3)", () => {
  for (const [host, why] of [
    ["[::]", "the unspecified address (reaches the host itself)"],
    ["[::ffff:127.0.0.1]", "IPv4-mapped loopback"],
    ["[::ffff:10.0.0.1]", "IPv4-mapped private"],
    ["[::ffff:169.254.169.254]", "IPv4-mapped cloud metadata address"],
    ["[::127.0.0.1]", "IPv4-compatible loopback"],
    ["[fe90::1]", "link-local fe80::/10 beyond fe80"],
    ["[febf::1]", "link-local fe80::/10, last block"],
    ["[fec0::1]", "site-local fec0::/10 (deprecated, still routed privately)"],
    ["100.64.0.1", "shared address space 100.64.0.0/10 (carrier-grade NAT)"],
    ["localhost.", "localhost with a trailing dot"],
    ["api.localhost.", "a localhost subdomain with a trailing dot"],
  ] as const) {
    it(`BUG-3: blocks ${host} (${why})`, () => {
      expect(blocked(host)).toBe(true);
    });
  }
});

describe("public names that are blocked by mistake (BUG-3)", () => {
  for (const host of ["fdic.gov", "fcbarcelona.com", "fe80.example.com"]) {
    it(`BUG-3: allows ${host}, a public name that merely starts like an IPv6 prefix`, () => {
      expect(blocked(host)).toBe(false);
    });
  }
});

// BUG-34 (docs/testing.md): the check looks at the host name as text and never resolves it, so any name that resolves to
// a private address (an internal DNS name, a public wildcard-DNS service, or a DNS rebinding attack) is contacted. The
// route comment "delivery re-checks, since DNS can change" suggests the opposite was intended.
describe("names that resolve to private addresses (BUG-34)", () => {
  for (const host of ["intranet.example.test", "loop.example.test"]) {
    it(`BUG-34: never contacts ${host}, which resolves to a private address`, async () => {
      const t = useBilling();
      t.store.tx(() => t.store.putWebhook(webhookFixture({ id: "whk_a", url: `https://${host}/h` })));
      t.customer();
      const sent: string[] = [];
      await dispatchDue(t.ctx, { fetcher: async (url) => (sent.push(url), { status: 200 }) });
      expect(sent).toEqual([]);
    });
  }

  it("(since the BUG-34 fix the name is resolved and refused; before, it was contacted)", async () => {
    const t = useBilling();
    t.store.tx(() => t.store.putWebhook(webhookFixture({ id: "whk_a", url: "https://intranet.example.test/h" })));
    t.customer();
    const sent: string[] = [];
    await dispatchDue(t.ctx, { fetcher: async (url) => (sent.push(url), { status: 200 }) });
    expect(sent).toEqual([]);
    expect(t.store.listDeliveries("whk_a", 10)[0]?.lastError).toBe("the endpoint resolves to a private address");
  });
});

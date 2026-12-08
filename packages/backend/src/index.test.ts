import { test, expect, describe, afterEach, mock } from "bun:test";

// The real ./http re-exports fetch from "caido:http", which only exists inside Caido.
// Route it to globalThis.fetch so each test can stub that.
mock.module("./http", () => ({ fetch: (url: any, init: any) => globalThis.fetch(url, init) }));
const { lookup } = await import("./index.ts");
import type { LookupApiResponse } from "./types";

// A body recorded verbatim from lookup.disclose.io (2026-07-05) — pins the contract.
const RECORDED: LookupApiResponse = {
  input: "cloudflare.com",
  assetType: "domain",
  status: "complete",
  requestId: "req_recorded",
  attribution: { confidence: "high", organization: "Cloudflare", jurisdiction: "US" },
  contacts: [
    { type: "bug_bounty", value: "https://www.cloudflare.com/disclosure/", confidence: "high", verified: true, label: "Cloudflare (Bounty)" },
    { type: "security_txt", value: "https://www.cloudflare.com/abuse/", confidence: "high", verified: true },
  ],
  contactGroups: [
    {
      entity: "Cloudflare",
      relation: "self",
      routeClass: "first_party",
      rationale: "First-party reporting route.",
      contacts: [
        { type: "bug_bounty", value: "https://www.cloudflare.com/disclosure/", confidence: "high", verified: true },
      ],
    },
    {
      entity: "CERT/CC",
      relation: "coordinator",
      routeClass: "coordinator",
      contacts: [{ type: "cert", value: "https://kb.cert.org/vuls/report/" }],
    },
  ],
  routeSummary: {
    routeClass: "first_party",
    headline: "First-party reporting route found",
    firstPartyFound: true,
    ownerRouteFound: true,
    coordinatorAvailable: true,
  },
};

const sdk = { console: { log: () => {} } } as any;
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function mockFetch(fn: (url: string, init: RequestInit) => Response | Promise<Response>) {
  globalThis.fetch = (async (url: any, init: any) => fn(String(url), init)) as any;
}

describe("backend lookup()", () => {
  test("empty / whitespace input short-circuits without a network call", async () => {
    let called = false;
    mockFetch(() => { called = true; return Response.json(RECORDED); });
    const r = await lookup(sdk, "   ");
    expect(called).toBe(false);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/no asset/i);
  });

  test("maps a successful response into ok:true with contacts + attribution", async () => {
    mockFetch(() => Response.json(RECORDED));
    const r = await lookup(sdk, "cloudflare.com");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.input).toBe("cloudflare.com");
      expect(r.assetType).toBe("domain");
      expect(r.status).toBe("complete");
      expect(r.attribution.organization).toBe("Cloudflare");
      expect(r.contacts).toHaveLength(2);
      expect(r.contacts[0].verified).toBe(true);
      expect(r.contactGroups.map((group) => group.entity)).toEqual(["Cloudflare", "CERT/CC"]);
      expect(r.routeSummary?.routeClass).toBe("first_party");
    }
  });

  test("privacy: request body contains ONLY the input asset — nothing else", async () => {
    let sentBody: any = null;
    mockFetch((_url, init) => { sentBody = JSON.parse(String(init.body)); return Response.json(RECORDED); });
    await lookup(sdk, "github.com");
    expect(Object.keys(sentBody)).toEqual(["input"]);
    expect(sentBody.input).toBe("github.com");
  });

  test("identifies the exact client without sending authorization", async () => {
    let sentHeaders: Headers | undefined;
    mockFetch((_url, init) => {
      sentHeaders = new Headers(init.headers);
      return Response.json(RECORDED);
    });
    await lookup(sdk, "github.com");
    expect(sentHeaders?.get("user-agent")).toBe(
      "caido-lookup/0.2.2 (+https://github.com/disclose/caido-lookup)",
    );
    expect(sentHeaders?.get("x-lookup-client")).toBe("caido-lookup/0.2.2");
    expect(sentHeaders?.get("authorization")).toBeNull();
  });

  test("non-2xx JSON response becomes a renderable ok:false", async () => {
    mockFetch(() => Response.json(
      { status: "rate_limited" },
      { status: 429, headers: { "RateLimit-Limit": "600", "Retry-After": "7" } },
    ));
    const r = await lookup(sdk, "cloudflare.com");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain("rate_limited");
      expect(r.error).toContain("429");
      expect(r.error).toContain("600");
      expect(r.error).toContain("7s");
    }
  });

  test("non-JSON body becomes ok:false, not a thrown error", async () => {
    mockFetch(() => new Response("<html>oops</html>", { status: 200 }));
    const r = await lookup(sdk, "cloudflare.com");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/non-JSON/i);
  });

  test("network failure is caught and returned as ok:false", async () => {
    mockFetch(() => { throw new Error("ECONNREFUSED"); });
    const r = await lookup(sdk, "cloudflare.com");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/failed/i);
  });

  test("an AbortError surfaces as a timeout message", async () => {
    mockFetch(() => { const e = new Error("aborted"); e.name = "AbortError"; throw e; });
    const r = await lookup(sdk, "cloudflare.com");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/timed out/i);
  });

  test("a 503 busy response is retried once after Retry-After", async () => {
    let calls = 0;
    mockFetch(() => {
      calls++;
      return calls === 1
        ? Response.json({ status: "error" }, { status: 503, headers: { "Retry-After": "1" } })
        : Response.json(RECORDED);
    });
    const r = await lookup(sdk, "github.com");
    expect(calls).toBe(2);
    expect(r.ok).toBe(true);
  });

  test("a repeated 503 surfaces a busy message, not a bare failure", async () => {
    let calls = 0;
    mockFetch(() => {
      calls++;
      return Response.json({ status: "error" }, { status: 503, headers: { "Retry-After": "1" } });
    });
    const r = await lookup(sdk, "github.com");
    expect(calls).toBe(2);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/busy; try again in 1s/i);
  });

  test("missing contacts array degrades to []", async () => {
    mockFetch(() => Response.json({ status: "partial", attribution: {} }));
    const r = await lookup(sdk, "x.com");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.contacts).toEqual([]);
      expect(r.contactGroups).toEqual([]);
    }
  });
});

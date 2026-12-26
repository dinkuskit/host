import { isIP } from "node:net";
import { afterEach, describe, expect, test, vi } from "vitest";
import { readTrustedReturnOrigin, visitorIp } from "../../src/index.ts";

const STORE = "https://store.example";
const read = (site: unknown, more: Record<string, unknown> = {}) => readTrustedReturnOrigin({ EMDASH_SITE_URL: site, ...more });

describe("the store's own origin", () => {
  afterEach(() => vi.unstubAllEnvs());

  test("is the bare https origin its settings name", () => {
    expect(read(STORE)).toBe(STORE);
    expect(read(`${STORE}/`)).toBe(STORE);
    expect(read("https://STORE.example:443")).toBe(STORE);
    expect(read("https://store.example:8443")).toBe("https://store.example:8443");
    vi.stubEnv("EMDASH_SITE_URL", STORE);
    expect(readTrustedReturnOrigin()).toBe(STORE);
  });

  test("is null when the setting is absent, blank or no origin", () => {
    expect(readTrustedReturnOrigin({})).toBeNull();
    for (const site of [undefined, null, 1, {}, [STORE], new URL(STORE), "", "   ", "not a url", "store.example", "ftp://store.example",
      "http://store.example", "http://127.0.0.1:4397", "https://user:pw@store.example", `${STORE}/shop`, `${STORE}/?x=1`, `${STORE}/#top`]) {
      expect(read(site), String(site)).toBeNull();
    }
  });

  test("may be a loopback http address only for a local proof", () => {
    const proof = { DINKUS_LOCAL_PROOF: "1" };
    for (const site of ["http://127.0.0.1:4397", "http://localhost:4397", "http://[::1]:4397"]) {
      expect(read(site, proof)).toBe(site);
      for (const off of [{}, { DINKUS_LOCAL_PROOF: "0" }, { DINKUS_LOCAL_PROOF: "true" }, { DINKUS_LOCAL_PROOF: 1 }]) expect(read(site, off)).toBeNull();
    }
    for (const site of ["http://store.example", "http://127.0.0.1.evil.example", "http://localhost.evil.example", "http://localhost@evil.example"]) expect(read(site, proof), site).toBeNull();
  });

  // Each would send a shopper who has just paid somewhere else, if a setting like it were ever passed on.
  test.each([
    "//evil.example", "///evil.example", "\\\\evil.example", "/\\evil.example",
    "javascript:alert(1)", "JavaScript:alert(1)//https://store.example", "data:text/html,<script>alert(1)</script>", "blob:https://store.example/1", "file:///etc/hosts",
    "https://store.example@evil.example", "https://store.example:pw@evil.example", "https://store.example\\@evil.example", "https://store.example%40evil.example",
    "https://store.example/@evil.example", "https://store.example/%2F%2Fevil.example", "https://store.example//evil.example", "https://store.example/\\evil.example",
    "https://store.example/checkout/success", "https://store.example?next=https://evil.example", "https://store.example/?next=//evil.example",
    "https://store.example#@evil.example", "https://store.example/#//evil.example", "https://store.example https://evil.example",
  ])("is never read from %s", (site) => {
    expect(read(site)).toBeNull();
    expect(read(site, { DINKUS_LOCAL_PROOF: "1" })).toBeNull();
  });

  test("is never another site's, whatever a request claims about where it came from", () => {
    for (const evil of ["https://evil.example", "//evil.example", "javascript:alert(1)", "https://store.example@evil.example", "https://store.example\\@evil.example"]) {
      const request = new Request(`https://evil.example/checkout?${new URLSearchParams({ EMDASH_SITE_URL: evil, return: evil, returnTo: evil, next: evil, origin: evil })}`, {
        headers: { origin: evil, referer: evil, host: "evil.example", "x-forwarded-host": "evil.example", "x-forwarded-proto": "https", forwarded: "host=evil.example", "x-original-host": "evil.example" },
      });
      // As a server that hands headers and the query on beside its settings would have them.
      const headers = Object.fromEntries([...request.headers].flatMap(([name, value]) => [[name, value], [`HTTP_${name.toUpperCase().replaceAll("-", "_")}`, value]]));
      const { EMDASH_SITE_URL: _asked, ...query } = Object.fromEntries(new URL(request.url).searchParams);
      const said = { ...headers, ...query, ORIGIN: evil, HOST: "evil.example", REFERER: evil, SITE_URL: evil, URL: evil };
      expect(readTrustedReturnOrigin({ ...said, EMDASH_SITE_URL: STORE })).toBe(STORE);
      // Without the setting there is no origin at all: nothing falls back to what the request said.
      expect(readTrustedReturnOrigin(said)).toBeNull();
    }
  });
});

describe("the visitor's IP", () => {
  const from = (headers: Record<string, string>) => visitorIp(new Request(STORE, { headers }));

  test("is the one Cloudflare names", () => {
    expect(from({ "cf-connecting-ip": "203.0.113.7" })).toBe("203.0.113.7");
    expect(from({ "cf-connecting-ip": " 2001:db8::1 " })).toBe("2001:db8::1");
  });

  test.each([
    "::", "::1", "1::", "2001:db8::1", "2001:DB8::A", "fe80::1", "2001:db8:0:0:0:0:0:1", "1:2:3:4:5:6:7:8", "1:2:3:4:5:6:7::", "::2:3:4:5:6:7:8", "1:2:3::6:7:8",
    "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "::ffff:192.0.2.1", "::192.0.2.1", "64:ff9b::192.0.2.33", "1:2:3:4:5:6:192.0.2.1", "ffff:ffff:ffff:ffff:ffff:ffff:255.255.255.255",
  ])("may be the IPv6 address %s", (ip) => {
    expect(isIP(ip)).toBe(6);
    expect(from({ "cf-connecting-ip": ip })).toBe(ip);
  });

  test.each([
    ":", ":::", "::::", "1:::2", "2001::1::2", "::1::", ":1", "1:", ":1::", "::1:", "1:2:3:4:5:6:7", "1:2:3:4:5:6:7:8:9", "1:2:3:4:5:6:7:8:9:10", "1:2:3:4::5:6:7:8", "1:2:3:4:5:6:7:8::",
    "12345::", "::g", "::-1", ":: 1", "[::1]", "::1/64", "::1,::2", "::ffff:256.0.2.1", "::ffff:192.0.2", "::ffff:192.0.2.01", "::192.0.2.1:1", "192.0.2.1::", "192.0.2.1:1::",
    "1:2:3:4:5:6:7:192.0.2.1", "1:2:3:4:5:192.0.2.1", "::192.0.2.1:192.0.2.1", "01.2.3.4",
  ])("is never %s, which is no address", (ip) => {
    expect(isIP(ip)).toBe(0);
    expect(from({ "cf-connecting-ip": ip })).toBeNull();
  });

  test("agrees with Node about every short run of address parts", () => {
    const parts = ["1", "abcd", ":", "::", "192.0.2.1"];
    let runs = [""], checked = 0;
    for (let length = 1; length <= 6; length += 1) {
      runs = runs.flatMap((run) => parts.map((part) => run + part));
      for (const ip of runs) {
        checked += 1;
        if ((visitorIp({ headers: { get: () => ip } } as unknown as Request) !== null) !== (isIP(ip) !== 0)) expect.fail(ip);
      }
    }
    expect(checked).toBe(19_530);
  });

  test("is null when absent or malformed, and is never read from another header", () => {
    expect(visitorIp(null)).toBeNull();
    expect(from({})).toBeNull();
    for (const ip of ["not an ip", "1234", "256.1.1.1", "1.2.3", "203.0.113.7, 198.51.100.1", "203.0.113.7:443", "deadbeef", "<script>"]) expect(from({ "cf-connecting-ip": ip }), ip).toBeNull();
    expect(from({ "x-forwarded-for": "203.0.113.7", "x-real-ip": "203.0.113.7", "true-client-ip": "203.0.113.7", forwarded: "for=203.0.113.7" })).toBeNull();
  });
});

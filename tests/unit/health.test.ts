import { beforeEach, expect, test, vi } from "vitest";
import { readHostHealth, type HostHealth } from "../../src/handshake.ts";
import type { HostRuntime } from "../../src/call.ts";
import { fakeStore, options } from "./fake.ts";

vi.mock("emdash", async () => ({ OptionsRepository: (await import("./fake.ts")).FakeOptions }));
vi.mock("../../src/proof-key.ts", () => ({ syncHostProofKey: async () => ({ ready: false, writes: 0 }) }));

const NOW = Date.parse("2026-01-01T00:00:00.000Z");
beforeEach(() => {
  options.reset();
  options.rows.set("dinkuskit:host:last_run", { value: new Date(NOW).toISOString(), revision: "1" });
});
const codes = ({ banners }: HostHealth) => banners.map(({ level, code }) => [level, code]);

/** Commerce as a store has it, with or without the door its news leaves by. */
function withCommerce({ outbox }: { outbox: boolean }): HostRuntime {
  const { runtime } = fakeStore({}), meta = runtime.getPluginRouteMeta;
  const commerce = "r_gshdrqaldna3r7sn";
  return {
    ...runtime, configuredPlugins: [{ id: commerce }],
    getPluginRouteMeta: (id: string, route: string) => (outbox && id === commerce && route === "courier/outbox" ? { public: false, methods: ["POST"] } : meta(id, route)),
  } as unknown as HostRuntime;
}

test("a store without Commerce is told that alone, not that its senders are wrong too", async () => {
  const health = await readHostHealth(fakeStore({}, { mounted: ["payments"] }).runtime, NOW);
  expect(health).toMatchObject({ code: "COMMERCE_MISSING", warnings: [] });
  expect(codes(health)).toEqual([["error", "COMMERCE_MISSING"]]);
});

test("a mounted Commerce that sends no news is still warned about, beside whatever closes checkout", async () => {
  const health = await readHostHealth(withCommerce({ outbox: false }), NOW);
  expect(health).toMatchObject({ code: "ENCRYPTION_KEY_MISSING", warnings: ["senders_invalid"] });
  expect(codes(health)).toEqual([["error", "ENCRYPTION_KEY_MISSING"], ["warning", "SENDERS_INVALID"]]);
  expect((await readHostHealth(withCommerce({ outbox: true }), NOW)).warnings).toEqual([]);
});

test("a stopped timer is explained for Cloudflare and for local development", async () => {
  const { banners } = await readHostHealth(withCommerce({ outbox: true }), NOW + 11 * 60_000);
  const { message } = banners.find(({ code }) => code === "TIMER_STALE")!;
  expect(message).toContain("On Cloudflare, check the Worker's cron trigger");
  expect(message).toContain("In local development");
});

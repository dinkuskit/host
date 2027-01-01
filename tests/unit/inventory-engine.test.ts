import { beforeEach, describe, expect, test, vi } from "vitest";
import { bridgeUsage, callPlugin, withBridgeBudget, type HostRuntime } from "../../src/call.ts";
import {
  cancelCheckout, checkInventoryAvailability, consumeInventoryHold, pinHolds, releaseHolds, startCheckout,
} from "../../src/checkout-start.ts";
import {
  CAPABILITY_ROUTES, PLUGIN_IDS, STORE_ROUTES, type AllowedPlugin,
} from "../../src/contract.ts";
import {
  ensureHostReady, probeCommerceCapabilities, probeUnlockedCapabilities, readHostHealth,
} from "../../src/handshake.ts";
import {
  createStoreHost, SHOPPER_INVENTORY_ERROR_CODE, SHOPPER_INVENTORY_ERROR_MESSAGE,
  type InventoryHoldEngine,
} from "../../src/index.ts";
import { options, type Answers, type Sent } from "./fake.ts";

let mockProviderKeys: { value: string; revision: string } | null = null;
vi.mock("emdash", async () => ({ OptionsRepository: (await import("./fake.ts")).FakeOptions }));
vi.mock("emdash/api/route-utils", () => ({ getPublicOrigin: (_url: URL, config: { siteUrl?: string }) => config.siteUrl ?? "https://none.invalid" }));
vi.mock("../../src/proof-key.ts", () => ({
  secretSetting: (_runtime: unknown, _plugin: string, name: string) => ({
    read: async () => name === "provider_keys"
      ? (mockProviderKeys ?? { value: JSON.stringify({ provider: "authorize_net", mode: "test", merchantId: "anet_demo_001", ready: true }), revision: "rev-1" })
      : null,
  }),
  syncHostProofKey: async () => ({ ready: true, kid: "v1" }),
}));

const SHOP_ORIGIN = "https://shop.example";
const KEY = "cart_key_inv_demo";
const RETURN_URLS = { successUrl: "/checkout/success", cancelUrl: "/checkout" };
const BASE_LOCK = {
  storeId: "store_demo",
  provider: "authorize_net",
  mode: "test",
  merchantAccountId: "anet_demo_001",
  orderId: "order:1",
  lockVersion: 1,
  payment: { attemptId: "att_1" },
};
const DEFAULT_CANCEL_OK = () => ({
  ok: true,
  cancel: { orderId: "order:1", attemptId: "att_1", lockVersion: 1, generation: 2, cartVersion: "v2" },
});

const nameOf = (id: string) => Object.entries(PLUGIN_IDS).find(([, value]) => value === id)?.[0] ?? id;

interface MockStoreOptions {
  mounted?: AllowedPlugin[];
  declared?: Partial<Record<AllowedPlugin, readonly string[]>>;
  inventoryEngine?: InventoryHoldEngine | null;
  requireInventoryEngine?: boolean;
  env?: unknown;
}

function mockStore(answers: Answers = {}, {
  mounted = ["commerce", "payments", "ship", "coupons", "inventory"],
  declared = {},
  inventoryEngine,
  requireInventoryEngine,
  env,
}: MockStoreOptions = {}) {
  const sent: Sent[] = [];
  const runtime = {
    config: { siteUrl: SHOP_ORIGIN },
    ...(inventoryEngine !== undefined ? { inventoryEngine } : {}),
    ...(requireInventoryEngine !== undefined ? { requireInventoryEngine } : {}),
    ...(env !== undefined ? { env } : {}),
    getPluginRouteMeta: (id: string, route: string) => {
      const plugin = nameOf(id) as AllowedPlugin;
      if (!mounted.includes(plugin)) return null;
      const defaultRoutes = [
        ...(Object.hasOwn(STORE_ROUTES, plugin) ? STORE_ROUTES[plugin as keyof typeof STORE_ROUTES] : []),
        ...(Object.hasOwn(CAPABILITY_ROUTES, plugin) ? CAPABILITY_ROUTES[plugin as keyof typeof CAPABILITY_ROUTES] : []),
      ];
      const routes = declared[plugin] ?? defaultRoutes;
      return routes.includes(route) ? { public: false, methods: ["POST"] } : { public: false };
    },
    async handlePluginApiRoute(id: string, method: string, route: string, request: Request, user?: unknown) {
      const plugin = nameOf(id);
      const bytes = new Uint8Array(await request.arrayBuffer());
      const isJson = request.headers.get("content-type") === "application/json";
      const call: Sent = {
        plugin, route, method, user, headers: Object.fromEntries(request.headers),
        body: isJson ? JSON.parse(new TextDecoder().decode(bytes)) : method === "GET" ? new URL(request.url).search : bytes,
      };
      sent.push(call);
      if (plugin === "payments" && route === "settlement/verify") {
        const body = call.body as { attemptId?: string };
        if (body.attemptId === "dinkus-host:handshake") {
          return { success: false, error: { code: "ROUTE_ERROR", message: "UNKNOWN_ATTEMPT" } };
        }
      }
      const answer = answers[`${plugin} ${route}`];
      if (!answer) return { success: false, error: { code: "ROUTE_ERROR", message: "nothing answers here" } };
      return { success: true, data: await answer(call.body as never, call) };
    },
  } as unknown as HostRuntime;
  const run = async <T>(work: (r: HostRuntime) => T | Promise<T>) => work(runtime);
  return { runtime, sent, run };
}

function readyStore(extra: Answers = {}, opts: MockStoreOptions = {}) {
  return mockStore({
    "commerce checkout/host": () => ({ contract: 1, ready: true, kid: "v1" }),
    "commerce checkout/addons/start": () => ({ ok: true, lock: BASE_LOCK }),
    "commerce checkout/session": () => ({ orderId: "order:1", phase: "awaiting_payment", redirectUrl: `${SHOP_ORIGIN}/checkout/pay` }),
    "payments settlement/start": () => ({
      attemptId: "att_1",
      orderId: "order:1",
      lockVersion: 1,
      outcome: "open",
      provider: "stripe",
      session: { sessionId: "sess_1", redirectUrl: "https://checkout.stripe.test/pay/1", createdAt: 1, expiresAt: 1800 },
    }),
    ...extra,
  }, opts);
}

/** Deterministic in-memory double for the Store Worker SQLite Durable Object InventoryHoldEngine. */
function fakeInventoryEngine({
  active = true,
  generation = 3,
  maxBasketLines = 25,
  stock = { "SKU-MUG": 5, "SKU-HAT": 2 },
}: {
  active?: boolean;
  generation?: number;
  maxBasketLines?: number;
  stock?: Record<string, number>;
} = {}) {
  const trace: Array<{ op: string; input: unknown }> = [];
  const pinnedByOp = new Map<string, { holdRef: string; status: string }>();
  const releasedByOp = new Map<string, { status: string }>();
  const consumedByOp = new Map<string, { status: string }>();
  const engine: InventoryHoldEngine = {
    async capabilities(input) {
      trace.push({ op: "capabilities", input });
      return { ok: true, active, generation, maxBasketLines };
    },
    async pin(input) {
      trace.push({ op: "pin", input });
      const existing = pinnedByOp.get(input.operationKey);
      if (existing) return { ok: true, holdRef: existing.holdRef, status: "pinned" };
      const entry = { holdRef: input.holdRef, status: "pinned" };
      pinnedByOp.set(input.operationKey, entry);
      return { ok: true, ...entry };
    },
    async release(input) {
      trace.push({ op: "release", input });
      const existing = releasedByOp.get(input.operationKey);
      if (existing) return { ok: true, status: existing.status };
      const entry = { status: "released" };
      releasedByOp.set(input.operationKey, entry);
      return { ok: true, ...entry };
    },
    async consume(input) {
      trace.push({ op: "consume", input });
      const existing = consumedByOp.get(input.operationKey);
      if (existing) return { ok: true, status: existing.status };
      const entry = { status: "consumed" };
      consumedByOp.set(input.operationKey, entry);
      return { ok: true, ...entry };
    },
    async availability(input) {
      trace.push({ op: "availability", input });
      return {
        ok: true,
        items: input.skus.map((sku) => ({
          sku,
          available: stock[sku] ?? 0,
          ...(input.locationId ? { locationId: input.locationId } : {}),
          tracked: sku in stock,
        })),
      };
    },
  };
  return { engine, trace };
}

beforeEach(() => {
  mockProviderKeys = null;
  options.reset();
  options.rows.set("dinkuskit:host:store_id", { value: "store_demo", revision: "r1" });
  options.rows.set("dinkuskit:host:last_run", { value: new Date().toISOString(), revision: "r2" });
});

describe("Alternative 2: healthy Store Worker InventoryHoldEngine", () => {
  test("handshake attests inventoryHolds=true and pinnedHolds=true even when offline dinkus-inventory lacks holds/* routes or is unmounted", async () => {
    for (const opts of [
      // Offline standalone dinkus-inventory mounted without holds/* routes
      { mounted: ["commerce", "payments", "ship", "coupons", "inventory"] as AllowedPlugin[], declared: { inventory: [] } },
      // Inventory plugin not mounted at all (pure Store Worker DO)
      { mounted: ["commerce", "payments", "ship", "coupons"] as AllowedPlugin[], declared: {} },
    ]) {
      const { engine, trace } = fakeInventoryEngine({ generation: 4, maxBasketLines: 50 });
      const store = readyStore({}, opts);
      const host = createStoreHost({ emdashScheduled: () => {}, withEmDashRuntime: store.run, inventoryEngine: engine });

      const caps = await host.capabilities();
      expect(caps).toEqual({
        active: true,
        commerceCancel: true,
        cancel: true,
        acceptUiSubmit: true,
        couponHolds: true,
        inventoryHolds: true,
        missing: [],
        inventory: {
          status: "ready",
          code: null,
          operatorMessage: null,
          shopperCode: null,
          shopperMessage: null,
          generation: 4,
          maxBasketLines: 50,
        },
      });

      const commerceCaps = await probeCommerceCapabilities({ ...store.runtime, inventoryEngine: engine });
      expect(commerceCaps).toEqual({ paymentsCancel: true, pinnedHolds: true, boundForms: true, acceptUi: true });

      const health = await host.health();
      expect(health.checkoutOpen).toBe(true);
      expect(health.state).toBe("compatible");
      expect(health.code).toBeNull();
      expect(health.inventory).toMatchObject({ status: "ready", generation: 4, maxBasketLines: 50 });

      const hostCall = store.sent.find((s) => s.plugin === "commerce" && s.route === "checkout/host");
      expect(hostCall?.body).toMatchObject({
        contract: 1,
        capabilities: { paymentsCancel: true, pinnedHolds: true, boundForms: true, acceptUi: true },
      });
      expect(trace.every((entry) => entry.op === "capabilities" && (entry.input as { siteId?: string })?.siteId === "store_demo")).toBe(true);
      expect(store.sent.filter((s) => s.plugin === "inventory")).toEqual([]);
    }
  });

  test("pinHolds, releaseHolds, consumeInventoryHold, and checkInventoryAvailability dispatch to inventoryEngine with idempotent retries", async () => {
    const { engine, trace } = fakeInventoryEngine({ maxBasketLines: 2 });
    // Offline standalone dinkus-inventory mounted without holds/* routes
    const store = readyStore({
      "coupons holds/pin": () => ({ ok: true }),
      "coupons holds/release": () => ({ ok: true }),
    }, { declared: { inventory: [] } });
    const host = createStoreHost({ emdashScheduled: () => {}, withEmDashRuntime: store.run, inventoryEngine: engine });

    const hold = {
      orderId: "order:1",
      attemptId: "att_1",
      operationKey: "op_pin_1",
      couponRef: "c_1",
      inventoryRef: "hold_stock_1",
      lines: [{ sku: "SKU-MUG", quantity: 2, locationId: "loc-main" }],
    };

    // Pin + idempotent retry with same operationKey
    expect(await host.pinHolds(hold)).toEqual({ ok: true, coupons: "ok", inventory: "ok", code: null });
    expect(await host.pinHolds(hold)).toEqual({ ok: true, coupons: "ok", inventory: "ok", code: null });

    // Basket line limit enforced before calling engine.pin or pinning coupons
    const overLimit = await host.pinHolds({
      ...hold,
      operationKey: "op_over_limit",
      lines: [
        { sku: "SKU-1", quantity: 1 },
        { sku: "SKU-2", quantity: 1 },
        { sku: "SKU-3", quantity: 1 },
      ],
    });
    expect(overLimit).toMatchObject({
      ok: false,
      coupons: "skipped",
      inventory: "failed",
      code: "MAX_BASKET_LINES_EXCEEDED",
      shopperCode: SHOPPER_INVENTORY_ERROR_CODE,
      shopperMessage: SHOPPER_INVENTORY_ERROR_MESSAGE,
    });

    // Release + idempotent retry
    expect(await host.releaseHolds({
      orderId: "order:1",
      attemptId: "att_1",
      operationKey: "op_rel_1",
      couponRef: "c_1",
      inventoryRef: "hold_stock_1",
    })).toEqual({ ok: true, coupons: "ok", inventory: "ok", code: null });
    expect(await host.releaseHolds({
      orderId: "order:1",
      attemptId: "att_1",
      operationKey: "op_rel_1",
      couponRef: "c_1",
      inventoryRef: "hold_stock_1",
    })).toEqual({ ok: true, coupons: "ok", inventory: "ok", code: null });

    // Consume + idempotent retry
    expect(await host.consumeInventoryHold({
      orderId: "order:1",
      operationKey: "op_consume_1",
      holdRef: "hold_stock_1",
      linkedOperationId: "pi_123",
    })).toEqual({ ok: true, status: "consumed", code: null });
    expect(await host.consumeInventoryHold({
      orderId: "order:1",
      operationKey: "op_consume_1",
      holdRef: "hold_stock_1",
      linkedOperationId: "pi_123",
    })).toEqual({ ok: true, status: "consumed", code: null });

    // Availability query
    expect(await host.checkInventoryAvailability({
      skus: ["SKU-MUG", "SKU-HAT"],
      locationId: "loc-main",
    })).toEqual({
      ok: true,
      code: null,
      items: [
        { sku: "SKU-MUG", available: 5, locationId: "loc-main", tracked: true },
        { sku: "SKU-HAT", available: 2, locationId: "loc-main", tracked: true },
      ],
    });

    // Zero calls ever hit standalone dinkus-inventory plugin routes!
    expect(store.sent.filter((s) => s.plugin === "inventory")).toEqual([]);
    expect(trace.filter((t) => t.op === "pin")).toHaveLength(2);
    expect(trace.filter((t) => t.op === "release")).toHaveLength(2);
    expect(trace.filter((t) => t.op === "consume")).toHaveLength(2);
    expect(trace.find((t) => t.op === "pin")?.input).toEqual({
      orderId: "order:1",
      attemptId: "att_1",
      operationKey: "op_pin_1",
      holdRef: "hold_stock_1",
      lines: [{ sku: "SKU-MUG", quantity: 2, locationId: "loc-main" }],
      siteId: "store_demo",
    });
  });

  test("cancelCheckout strictly interleaves coupon release -> coupon checkpoint -> inventoryEngine.release -> stock checkpoint", async () => {
    const events: string[] = [];
    const { engine } = fakeInventoryEngine();
    const wrappedEngine: InventoryHoldEngine = {
      ...engine,
      async release(input) {
        events.push(`engine:release:${input.holdRef}:${input.operationKey}`);
        return engine.release(input);
      },
    };

    const store = mockStore({
      "commerce checkout/cancel": () => {
        events.push("commerce:checkout/cancel");
        return DEFAULT_CANCEL_OK();
      },
      "payments settlement/cancel": () => {
        events.push("payments:settlement/cancel");
        return {
          attemptId: "att_1",
          orderId: "order:1",
          lockVersion: 1,
          outcome: "expired-unpaid",
          session: { sessionId: "sess_1", createdAt: "2026-12-28T00:00:00Z", expiresAt: "2026-12-28T00:15:00Z" },
        };
      },
      "coupons holds/release": () => {
        events.push("coupons:holds/release");
        return { ok: true };
      },
      "commerce checkout/session": (body: Record<string, unknown>) => {
        const cp = typeof body.checkpoint === "string" ? `:${body.checkpoint}` : "";
        events.push(`commerce:checkout/session:${String(body.outcome)}${cp}`);
        return {
          orderId: "order:1",
          phase: body.outcome === "release-checkpoint" && body.checkpoint === "stock" ? "released" : "releasing",
        };
      },
    }, { declared: { inventory: [] } });

    const host = createStoreHost({ emdashScheduled: () => {}, withEmDashRuntime: store.run, inventoryEngine: wrappedEngine });
    const res = await host.cancelCheckout({
      cartKey: KEY,
      attemptId: "att_1",
      cartVersion: "v2",
      idempotencyKey: "cancel_alt2_1",
      couponRef: "c_1",
      inventoryRef: "hold_stock_1",
    });

    expect(res).toEqual({ status: "released", orderId: "order:1", attemptId: "att_1" });
    expect(events).toEqual([
      "commerce:checkout/cancel",
      "payments:settlement/cancel",
      "commerce:checkout/session:expired-unpaid",
      "coupons:holds/release",
      "commerce:checkout/session:release-checkpoint:coupon",
      "engine:release:hold_stock_1:cancel_alt2_1",
      "commerce:checkout/session:release-checkpoint:stock",
    ]);
    expect(store.sent.filter((s) => s.plugin === "inventory")).toEqual([]);
  });

  test("cancelCheckout halts before stock checkpoint when inventoryEngine.release fails or throws, and uses 1 fewer bridge slot than plugin holds", async () => {
    // 1. Failing engine release halts before stock checkpoint with INVENTORY_ENGINE_UNHEALTHY
    const failingEngine: InventoryHoldEngine = {
      async capabilities() { return { ok: true, active: true, generation: 1 }; },
      async pin() { return { ok: true, holdRef: "i_1", status: "pinned" }; },
      async release() { throw new Error("DO storage I/O timeout at internal-node-42"); },
    };
    const storeFail = mockStore({
      "commerce checkout/cancel": DEFAULT_CANCEL_OK,
      "payments settlement/cancel": () => ({ attemptId: "att_1", orderId: "order:1", lockVersion: 1, outcome: "not-created" }),
      "coupons holds/release": () => ({ ok: true }),
      "commerce checkout/session": () => ({ orderId: "order:1", phase: "releasing" }),
    }, { declared: { inventory: [] }, inventoryEngine: failingEngine });

    const failRes = await cancelCheckout(storeFail.runtime, {
      cartKey: KEY, attemptId: "att_1", cartVersion: "v2", idempotencyKey: "cancel_err", couponRef: "c_1", inventoryRef: "i_1",
    });
    expect(failRes).toMatchObject({
      status: "conflict",
      httpStatus: 503,
      code: "INVENTORY_ENGINE_UNHEALTHY",
      shopperCode: SHOPPER_INVENTORY_ERROR_CODE,
      retryGuidance: SHOPPER_INVENTORY_ERROR_MESSAGE,
    });
    expect(JSON.stringify(failRes)).not.toContain("internal-node-42");
    const stockCheckpoints = storeFail.sent.filter(
      (s) => s.route === "checkout/session" && (s.body as Record<string, unknown>).checkpoint === "stock",
    );
    expect(stockCheckpoints).toEqual([]);

    // 2. Engine hold consumes 6 bridge slots (not 7): admits used=21, refuses used=22
    const { engine } = fakeInventoryEngine();
    for (const used of [21, 22]) {
      const store = mockStore({
        "ship sync": () => ({ ok: true }),
        "commerce checkout/cancel": DEFAULT_CANCEL_OK,
        "payments settlement/cancel": () => ({ attemptId: "att_1", orderId: "order:1", lockVersion: 1, outcome: "not-created" }),
        "coupons holds/release": () => ({ ok: true }),
        "commerce checkout/session": (body: Record<string, unknown>) => ({
          orderId: "order:1",
          phase: body.outcome === "release-checkpoint" && body.checkpoint === "stock" ? "released" : "releasing",
        }),
      }, { declared: { inventory: [] }, inventoryEngine: engine });
      const out = await withBridgeBudget(store.runtime, async () => {
        for (let i = 0; i < used; i += 1) await callPlugin(store.runtime, "ship", "sync", { body: { i } });
        const res = await cancelCheckout(store.runtime, {
          cartKey: KEY, attemptId: "att_1", cartVersion: "v2", idempotencyKey: `budget_${used}`, couponRef: "c_1", inventoryRef: "i_1",
        });
        return { res, finalUsed: bridgeUsage(store.runtime)!.used };
      });
      if (used === 21) {
        expect(out.res).toEqual({ status: "released", orderId: "order:1", attemptId: "att_1" });
        expect(out.finalUsed).toBe(27);
      } else {
        expect(out.res).toMatchObject({ status: "conflict", httpStatus: 503, code: "PROVIDER_UNAVAILABLE" });
      }
    }
  });

  test("resolveInventoryEngine(env) isolates concurrent requests across different envs", async () => {
    const engineA = fakeInventoryEngine({ generation: 11 });
    const engineB = fakeInventoryEngine({ generation: 22 });
    const store = readyStore({}, { declared: { inventory: [] } });
    const host = createStoreHost({
      emdashScheduled: () => {},
      withEmDashRuntime: store.run,
      resolveInventoryEngine: (env) => {
        const name = (env as { store?: string } | undefined)?.store;
        if (name === "a") return engineA.engine;
        if (name === "b") return engineB.engine;
        return null;
      },
    });

    const [capA, capB, capMissing] = await Promise.all([
      host.capabilities({ env: { store: "a" } }),
      host.capabilities({ env: { store: "b" } }),
      host.capabilities({ env: {} }),
    ]);
    expect(capA.inventory).toMatchObject({ status: "ready", generation: 11 });
    expect(capB.inventory).toMatchObject({ status: "ready", generation: 22 });
    expect(capMissing.inventoryHolds).toBe(false);
    expect(capMissing.inventory).toMatchObject({ status: "unbound", code: "INVENTORY_ENGINE_UNBOUND" });
  });
});

describe("Alternative 2 D5: strict fail-closed diagnostics for unbound, inactive, unhealthy, and throwing engines", () => {
  test("unbound engine (requireInventoryEngine, null engine, or resolver returning null/undefined) fails closed everywhere with operator vs shopper separation", async () => {
    const configs = [
      { label: "requireInventoryEngine: true", opts: { requireInventoryEngine: true } },
      { label: "inventoryEngine: null", opts: { inventoryEngine: null } },
      { label: "resolveInventoryEngine -> null", opts: { resolveInventoryEngine: () => null } },
      { label: "resolveInventoryEngine -> undefined", opts: { resolveInventoryEngine: () => undefined } },
    ] as const;

    for (const { label, opts } of configs) {
      const store = readyStore({}, { declared: { inventory: [] } });
      const host = createStoreHost({ emdashScheduled: () => {}, withEmDashRuntime: store.run, ...opts });

      // 1. Health exposes clear operator diagnostics naming binding step
      const health = await host.health();
      expect(health.checkoutOpen, label).toBe(false);
      expect(health.state, label).toBe("missing");
      expect(health.code, label).toBe("INVENTORY_ENGINE_UNBOUND");
      expect(health.inventory, label).toMatchObject({
        status: "unbound",
        code: "INVENTORY_ENGINE_UNBOUND",
        shopperCode: SHOPPER_INVENTORY_ERROR_CODE,
        shopperMessage: SHOPPER_INVENTORY_ERROR_MESSAGE,
      });
      const banner = health.banners.find((b) => b.code === "INVENTORY_ENGINE_UNBOUND");
      expect(banner?.level, label).toBe("error");
      expect(banner?.message, label).toContain("wrangler.jsonc");
      expect(banner?.message, label).toContain("InventoryPool");

      // 2. Capabilities flags INVENTORY_ENGINE_UNBOUND
      const caps = await host.capabilities();
      expect(caps.active, label).toBe(false);
      expect(caps.inventoryHolds, label).toBe(false);
      expect(caps.missing, label).toContain("inventory:INVENTORY_ENGINE_UNBOUND");

      // 3. startCheckout fails closed and returns generic non-sensitive shopperError
      const started = await host.startCheckout({ cartKey: KEY, ...RETURN_URLS });
      expect(started, label).toMatchObject({
        status: "closed",
        readiness: { state: "missing", checkoutOpen: false, code: "INVENTORY_ENGINE_UNBOUND" },
        shopperError: { code: SHOPPER_INVENTORY_ERROR_CODE, message: SHOPPER_INVENTORY_ERROR_MESSAGE },
      });
      if (started.status === "closed") {
        expect(started.shopperError?.message).not.toMatch(/wrangler|InventoryPool|Durable Object|INVENTORY_ENGINE/i);
      }

      // 4. Holds, cancel, consume, and tracked availability all fail closed with INVENTORY_ENGINE_UNBOUND (never unlimited stock)
      expect(await host.pinHolds({ orderId: "o1", attemptId: "a1", operationKey: "k1", inventoryRef: "i1" }), label)
        .toMatchObject({ ok: false, inventory: "failed", code: "INVENTORY_ENGINE_UNBOUND", shopperCode: SHOPPER_INVENTORY_ERROR_CODE });
      expect(await host.releaseHolds({ orderId: "o1", attemptId: "a1", operationKey: "k2", inventoryRef: "i1" }), label)
        .toMatchObject({ ok: false, inventory: "failed", code: "INVENTORY_ENGINE_UNBOUND", shopperCode: SHOPPER_INVENTORY_ERROR_CODE });
      expect(await host.cancelCheckout({ cartKey: KEY, attemptId: "a1", cartVersion: "v1", idempotencyKey: "k3", inventoryRef: "i1" }), label)
        .toMatchObject({ status: "conflict", httpStatus: 503, code: "INVENTORY_ENGINE_UNBOUND", shopperCode: SHOPPER_INVENTORY_ERROR_CODE });
      expect(await host.consumeInventoryHold({ orderId: "o1", operationKey: "k4", holdRef: "i1" }), label)
        .toMatchObject({ ok: false, code: "INVENTORY_ENGINE_UNBOUND", shopperCode: SHOPPER_INVENTORY_ERROR_CODE });
      expect(await host.checkInventoryAvailability({ skus: ["SKU-MUG"] }), label)
        .toMatchObject({ ok: false, code: "INVENTORY_ENGINE_UNBOUND", shopperCode: SHOPPER_INVENTORY_ERROR_CODE });

      // Never fell back to standalone plugin routes or opened payment
      expect(store.sent.filter((s) => s.plugin === "inventory"), label).toEqual([]);
      expect(store.sent.filter((s) => s.plugin === "payments" && s.route === "settlement/start"), label).toEqual([]);
    }
  });

  test("inactive/unmigrated, erroring, malformed, and throwing inventoryEngine fail closed with INVENTORY_ENGINE_UNHEALTHY without leaking internals", async () => {
    const spyPin = vi.fn(async () => ({ ok: true as const, holdRef: "i1", status: "pinned" }));
    const spyRelease = vi.fn(async () => ({ ok: true as const, status: "released" }));
    const spyConsume = vi.fn(async () => ({ ok: true as const, status: "consumed" }));
    const spyAvailability = vi.fn(async () => ({ ok: true as const, items: [{ sku: "SKU-MUG", available: 999 }] }));

    const cases: Array<{ label: string; engine: InventoryHoldEngine; expectedReason: string; expectMigrationHint: boolean }> = [
      {
        label: "unmigrated (active: false, generation: 0)",
        engine: {
          capabilities: async () => ({ ok: true, active: false, generation: 0 }),
          pin: spyPin, release: spyRelease, consume: spyConsume, availability: spyAvailability,
        },
        expectedReason: "unmigrated",
        expectMigrationHint: true,
      },
      {
        label: "inactive (active: false, generation: 2)",
        engine: {
          capabilities: async () => ({ ok: true, active: false, generation: 2 }),
          pin: spyPin, release: spyRelease, consume: spyConsume, availability: spyAvailability,
        },
        expectedReason: "inactive",
        expectMigrationHint: true,
      },
      {
        label: "capabilities returns ok: false with secret message",
        engine: {
          capabilities: async () => ({ ok: false, code: "SQLITE_LOCKED", message: "SECRET_DSN=postgres://internal" }),
          pin: spyPin, release: spyRelease, consume: spyConsume, availability: spyAvailability,
        },
        expectedReason: "SQLITE_LOCKED",
        expectMigrationHint: false,
      },
      {
        label: "capabilities throws secret error",
        engine: {
          capabilities: async () => { throw new Error("SECRET_INTERNAL_TOKEN_999"); },
          pin: spyPin, release: spyRelease, consume: spyConsume, availability: spyAvailability,
        },
        expectedReason: "unreachable",
        expectMigrationHint: false,
      },
      {
        label: "capabilities returns malformed payload",
        engine: {
          capabilities: async () => ({ ok: true, active: "yes", generation: -5 }) as never,
          pin: spyPin, release: spyRelease, consume: spyConsume, availability: spyAvailability,
        },
        expectedReason: "invalid_capabilities",
        expectMigrationHint: false,
      },
    ];

    for (const { label, engine, expectedReason, expectMigrationHint } of cases) {
      spyPin.mockClear();
      spyRelease.mockClear();
      spyConsume.mockClear();
      spyAvailability.mockClear();

      const store = readyStore({}, { declared: { inventory: [] } });
      const host = createStoreHost({ emdashScheduled: () => {}, withEmDashRuntime: store.run, inventoryEngine: engine });

      const health = await host.health();
      expect(health.checkoutOpen, label).toBe(false);
      expect(health.code, label).toBe("INVENTORY_ENGINE_UNHEALTHY");
      expect(health.inventory?.reason, label).toBe(expectedReason);
      const banner = health.banners.find((b) => b.code === "INVENTORY_ENGINE_UNHEALTHY");
      expect(banner?.message, label).toBeTruthy();
      if (expectMigrationHint) {
        expect(banner?.message, label).toMatch(/migration|handoff/i);
      }
      expect(JSON.stringify(health), label).not.toContain("SECRET_");

      const started = await host.startCheckout({ cartKey: KEY, ...RETURN_URLS });
      expect(started, label).toMatchObject({
        status: "closed",
        readiness: { code: "INVENTORY_ENGINE_UNHEALTHY" },
        shopperError: { code: SHOPPER_INVENTORY_ERROR_CODE, message: SHOPPER_INVENTORY_ERROR_MESSAGE },
      });
      expect(JSON.stringify(started), label).not.toContain("SECRET_");

      expect(await host.pinHolds({ orderId: "o1", attemptId: "a1", operationKey: "k1", inventoryRef: "i1" }), label)
        .toMatchObject({ ok: false, inventory: "failed", code: "INVENTORY_ENGINE_UNHEALTHY", shopperCode: SHOPPER_INVENTORY_ERROR_CODE });
      expect(await host.releaseHolds({ orderId: "o1", attemptId: "a1", operationKey: "k2", inventoryRef: "i1" }), label)
        .toMatchObject({ ok: false, inventory: "failed", code: "INVENTORY_ENGINE_UNHEALTHY", shopperCode: SHOPPER_INVENTORY_ERROR_CODE });
      expect(await host.cancelCheckout({ cartKey: KEY, attemptId: "a1", cartVersion: "v1", idempotencyKey: "k3", inventoryRef: "i1" }), label)
        .toMatchObject({ status: "conflict", httpStatus: 503, code: "INVENTORY_ENGINE_UNHEALTHY", shopperCode: SHOPPER_INVENTORY_ERROR_CODE });
      expect(await host.consumeInventoryHold({ orderId: "o1", operationKey: "k4", holdRef: "i1" }), label)
        .toMatchObject({ ok: false, code: "INVENTORY_ENGINE_UNHEALTHY", shopperCode: SHOPPER_INVENTORY_ERROR_CODE });
      expect(await host.checkInventoryAvailability({ skus: ["SKU-MUG"] }), label)
        .toMatchObject({ ok: false, code: "INVENTORY_ENGINE_UNHEALTHY", shopperCode: SHOPPER_INVENTORY_ERROR_CODE });

      // Never dispatched mutations or assumed unlimited stock on an unhealthy engine
      expect(spyPin, label).not.toHaveBeenCalled();
      expect(spyRelease, label).not.toHaveBeenCalled();
      expect(spyConsume, label).not.toHaveBeenCalled();
      expect(spyAvailability, label).not.toHaveBeenCalled();
    }
  });

  test("throwing resolveInventoryEngine fails closed with INVENTORY_ENGINE_UNHEALTHY", async () => {
    const store = readyStore({}, { declared: { inventory: [] } });
    const host = createStoreHost({
      emdashScheduled: () => {},
      withEmDashRuntime: store.run,
      resolveInventoryEngine: () => { throw new Error("SECRET_ENV_CRASH"); },
    });
    const health = await host.health();
    expect(health.code).toBe("INVENTORY_ENGINE_UNHEALTHY");
    expect(health.inventory?.reason).toBe("resolver_failed");
    expect(JSON.stringify(health)).not.toContain("SECRET_ENV_CRASH");
  });

  test("readHostHealth surfaces inventory diagnostic banner even when payments are not yet connected", async () => {
    mockProviderKeys = { value: "", revision: "empty" };
    const store = readyStore({}, { declared: { inventory: [] }, requireInventoryEngine: true });
    const health = await readHostHealth(store.runtime);
    expect(health.code).toBe("PAYMENTS_NOT_CONNECTED");
    expect(health.inventory?.code).toBe("INVENTORY_ENGINE_UNBOUND");
    expect(health.banners.filter((b) => b.level === "error").map((b) => b.code)).toEqual([
      "PAYMENTS_NOT_CONNECTED",
      "INVENTORY_ENGINE_UNBOUND",
    ]);
  });

  test("engine missing optional consume or availability methods fails closed with INVENTORY_ENGINE_UNHEALTHY", async () => {
    const minimalEngine: InventoryHoldEngine = {
      capabilities: async () => ({ ok: true, active: true, generation: 1 }),
      pin: async (i) => ({ ok: true, holdRef: i.holdRef, status: "pinned" }),
      release: async () => ({ ok: true, status: "released" }),
    };
    const store = readyStore({}, { declared: { inventory: [] }, inventoryEngine: minimalEngine });
    expect(await consumeInventoryHold(store.runtime, { orderId: "o1", operationKey: "k1", holdRef: "h1" }))
      .toMatchObject({ ok: false, code: "INVENTORY_ENGINE_UNHEALTHY", shopperCode: SHOPPER_INVENTORY_ERROR_CODE });
    expect(await checkInventoryAvailability(store.runtime, { skus: ["SKU-1"] }))
      .toMatchObject({ ok: false, code: "INVENTORY_ENGINE_UNHEALTHY", shopperCode: SHOPPER_INVENTORY_ERROR_CODE });
  });
});

describe("Unmodified standalone store (no inventoryEngine, offline dinkus-inventory without holds/* routes)", () => {
  test("continues working cleanly for unmanaged products while failing closed if an inventoryRef or tracked availability is presented", async () => {
    // Offline standalone dinkus-inventory mounted without holds/* routes, NO inventoryEngine configured
    const store = readyStore({
      "coupons holds/pin": () => ({ ok: true }),
      "coupons holds/release": () => ({ ok: true }),
      "commerce checkout/cancel": DEFAULT_CANCEL_OK,
      "payments settlement/cancel": () => ({ attemptId: "att_1", orderId: "order:1", lockVersion: 1, outcome: "not-created" }),
      "commerce checkout/session": (body: Record<string, unknown>) => ({
        orderId: "order:1",
        phase: body.outcome === "not-created" ? "released" : "awaiting_payment",
        redirectUrl: `${SHOP_ORIGIN}/checkout/pay`,
      }),
    }, { declared: { inventory: [] } });
    const host = createStoreHost({ emdashScheduled: () => {}, withEmDashRuntime: store.run });

    // 1. Handshake & health stay compatible and open for unmanaged products
    const readiness = await ensureHostReady(store.runtime);
    expect(readiness).toEqual({ state: "compatible", checkoutOpen: true, code: null });
    const health = await host.health();
    expect(health.checkoutOpen).toBe(true);
    expect(health.code).toBeNull();
    expect(health.inventory).toBeUndefined();

    // 2. Unmanaged product checkout opens cleanly
    const unmanaged = await host.startCheckout({ cartKey: KEY, checkout: { contact: { email: "buyer@example.test" } }, ...RETURN_URLS });
    expect(unmanaged).toEqual({ status: "redirect", orderId: "order:1", url: `${SHOP_ORIGIN}/checkout/pay` });

    // 3. Unmanaged hold ops & cancel (no inventoryRef) work cleanly
    expect(await pinHolds(store.runtime, { orderId: "order:1", attemptId: "att_1", operationKey: "op_c1", couponRef: "c_1" }))
      .toEqual({ ok: true, coupons: "ok", inventory: "skipped", code: null });
    expect(await releaseHolds(store.runtime, { orderId: "order:1", attemptId: "att_1", operationKey: "op_c2", couponRef: "c_1" }))
      .toEqual({ ok: true, coupons: "ok", inventory: "skipped", code: null });
    expect(await cancelCheckout(store.runtime, { cartKey: KEY, attemptId: "att_1", cartVersion: "v2", idempotencyKey: "k_unmanaged" }))
      .toEqual({ status: "released", orderId: "order:1", attemptId: "att_1" });

    // 4. Presenting an inventoryRef or tracked stockRef FAILS CLOSED with INVENTORY_ENGINE_UNBOUND
    const beforeCalls = store.sent.length;
    expect(await pinHolds(store.runtime, { orderId: "order:1", attemptId: "att_1", operationKey: "op_i1", couponRef: "c_1", inventoryRef: "stock_hold_1" }))
      .toMatchObject({ ok: false, coupons: "skipped", inventory: "failed", code: "INVENTORY_ENGINE_UNBOUND", shopperCode: SHOPPER_INVENTORY_ERROR_CODE });
    expect(await releaseHolds(store.runtime, { orderId: "order:1", attemptId: "att_1", operationKey: "op_i2", inventoryRef: "stock_hold_1" }))
      .toMatchObject({ ok: false, inventory: "failed", code: "INVENTORY_ENGINE_UNBOUND", shopperCode: SHOPPER_INVENTORY_ERROR_CODE });
    expect(await cancelCheckout(store.runtime, {
      cartKey: KEY, attemptId: "att_1", cartVersion: "v2", idempotencyKey: "k_tracked_cancel", inventoryRef: "stock_hold_1",
    })).toMatchObject({ status: "conflict", httpStatus: 503, code: "INVENTORY_ENGINE_UNBOUND", shopperCode: SHOPPER_INVENTORY_ERROR_CODE });
    expect(await consumeInventoryHold(store.runtime, { orderId: "order:1", operationKey: "op_con", holdRef: "stock_hold_1" }))
      .toMatchObject({ ok: false, code: "INVENTORY_ENGINE_UNBOUND", shopperCode: SHOPPER_INVENTORY_ERROR_CODE });
    expect(await checkInventoryAvailability(store.runtime, { skus: ["SKU-MUG"] }))
      .toMatchObject({ ok: false, code: "INVENTORY_ENGINE_UNBOUND", shopperCode: SHOPPER_INVENTORY_ERROR_CODE });

    // Zero calls were sent to standalone dinkus-inventory plugin routes
    expect(store.sent.slice(beforeCalls)).toEqual([]);

    // 5. startCheckout with a bound stockRef OR Commerce lock carrying inventoryRef fails closed before calling Payments
    const boundReplay = await host.startCheckout({
      cartKey: KEY,
      binding: {
        expectedAttemptId: "att_1",
        expectedCartVersion: "v2",
        idempotencyKey: "k_replay",
        pinnedHolds: { stockRef: "stock_hold_1" },
      },
      ...RETURN_URLS,
    });
    expect(boundReplay).toMatchObject({
      status: "conflict",
      httpStatus: 503,
      code: "INVENTORY_ENGINE_UNBOUND",
      shopperCode: SHOPPER_INVENTORY_ERROR_CODE,
    });

    const lockWithStockStore = readyStore({
      "commerce checkout/addons/start": () => ({
        ok: true,
        lock: { ...BASE_LOCK, pinnedHolds: { stockRef: "stock_hold_9" } },
      }),
    }, { declared: { inventory: [] } });
    const trackedLockRes = await startCheckout(lockWithStockStore.runtime, { cartKey: KEY, ...RETURN_URLS });
    expect(trackedLockRes).toMatchObject({
      status: "conflict",
      httpStatus: 503,
      code: "INVENTORY_ENGINE_UNBOUND",
      shopperCode: SHOPPER_INVENTORY_ERROR_CODE,
    });
    expect(lockWithStockStore.sent.filter((s) => s.plugin === "payments" && s.route === "settlement/start")).toEqual([]);
  });

  test("store with no inventory plugin and no inventoryEngine still fails closed if inventoryRef is presented", async () => {
    const store = readyStore({}, { mounted: ["commerce", "payments", "ship"] });
    expect(await probeUnlockedCapabilities(store.runtime)).toMatchObject({ active: true, inventoryHolds: true });
    expect(await pinHolds(store.runtime, { orderId: "order:1", attemptId: "att_1", operationKey: "op_1", inventoryRef: "stock_1" }))
      .toMatchObject({ ok: false, inventory: "failed", code: "INVENTORY_ENGINE_UNBOUND", shopperCode: SHOPPER_INVENTORY_ERROR_CODE });
  });
});

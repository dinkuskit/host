import { afterAll, beforeAll, expect, test, vi } from "vitest";
import {
  createStoreHost, PLUGIN_IDS, SHOPPER_INVENTORY_ERROR_CODE, SHOPPER_INVENTORY_ERROR_MESSAGE,
  type InventoryHoldEngine,
} from "../../src/index.ts";
import { CONTACT, openStore, outside, pinned } from "./store.mjs";

/*
 * Exercises Alternative 2 Store Worker InventoryHoldEngine and D5 fail-closed diagnostics against the real
 * EmDash 1.8.0 + SQLite + workerd + Commerce + Payments stack, with an offline standalone `dinkus-inventory`
 * plugin mounted (zero `holds/*` routes).
 */

type StripeDouble = {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  count(method: string, path: string): number;
};

let store: Awaited<ReturnType<typeof openStore>>;
let stripe: StripeDouble;
let TEST_KEY: string;
const urls = { successUrl: "/checkout/success", cancelUrl: "/cart" };

function createFakeDoEngine({ active = true, generation = 1 }: { active?: boolean; generation?: number } = {}) {
  const calls: string[] = [];
  const holds = new Map<string, string>();
  const engine: InventoryHoldEngine = {
    async capabilities(input) {
      calls.push(`capabilities:${input?.siteId ?? ""}`);
      return { ok: true, active, generation, maxBasketLines: 20 };
    },
    async pin(input) {
      calls.push(`pin:${input.holdRef}:${input.operationKey}`);
      holds.set(input.holdRef, "pinned");
      return { ok: true, holdRef: input.holdRef, status: "pinned" };
    },
    async release(input) {
      calls.push(`release:${input.holdRef}:${input.operationKey}`);
      holds.set(input.holdRef, "released");
      return { ok: true, status: "released" };
    },
    async consume(input) {
      calls.push(`consume:${input.holdRef}:${input.operationKey}`);
      holds.set(input.holdRef, "consumed");
      return { ok: true, status: "consumed" };
    },
    async availability(input) {
      calls.push(`availability:${input.skus.join(",")}`);
      return {
        ok: true,
        items: input.skus.map((sku) => ({ sku, available: 7, tracked: true })),
      };
    },
  };
  return { engine, calls, holds };
}

vi.setConfig({ testTimeout: 60_000 });
beforeAll(async () => {
  for (const level of ["error", "warn", "log"] as const) vi.spyOn(console, level).mockImplementation(() => {});
  // Offline standalone dinkus-inventory sandboxed Registry plugin (zero network, zero holds/pin or holds/release routes).
  const standaloneInventory = {
    id: PLUGIN_IDS.inventory,
    version: "1.0.0",
    code: "export default { hooks: {}, routes: {} };",
    capabilities: [],
    allowedHosts: [],
    hooks: [],
    routes: [],
  };
  store = await openStore({ mounted: ["commerce", "payments"], extraSandboxed: [standaloneInventory] });
  const doubles = await import(/* @vite-ignore */ `${pinned.payments.dir}/tests/helpers/fake-stripe.ts`) as {
    fakeStripe(): StripeDouble; TEST_KEY: string;
  };
  stripe = doubles.fakeStripe();
  TEST_KEY = doubles.TEST_KEY;
  outside.stripe = stripe as never;
  await store.product("mug");
  await store.shipping();
  await store.savePaymentKeys("save_stripe_key", { stripeKey: TEST_KEY });
}, 300_000);
afterAll(async () => { await store?.close(); });

test("real EmDash store: standalone offline dinkus-inventory keeps unmanaged checkout open while failing closed on inventoryRef", async () => {
  const host = createStoreHost({ emdashScheduled: () => {} });

  const health = await host.health();
  expect(health.checkoutOpen).toBe(true);
  expect(health.code).toBeNull();
  expect(health.inventory).toBeUndefined();

  // Unmanaged product opens Stripe checkout cleanly
  const cartKey = await store.cart("mug");
  const started = await host.startCheckout({ cartKey, checkout: { contact: CONTACT }, ...urls });
  expect(started.status).toBe("redirect");

  // Presenting an inventoryRef or querying tracked availability fails closed with INVENTORY_ENGINE_UNBOUND
  expect(await host.pinHolds({ orderId: "order:1", attemptId: "att_1", operationKey: "op_1", inventoryRef: "hold_1" }))
    .toMatchObject({ ok: false, inventory: "failed", code: "INVENTORY_ENGINE_UNBOUND", shopperCode: SHOPPER_INVENTORY_ERROR_CODE });
  expect(await host.checkInventoryAvailability({ skus: ["mug"] }))
    .toMatchObject({ ok: false, code: "INVENTORY_ENGINE_UNBOUND", shopperCode: SHOPPER_INVENTORY_ERROR_CODE });
});

test("real EmDash store: healthy Store Worker inventoryEngine opens checkout, attests inventoryHolds, and runs pin/consume/release/availability", async () => {
  const healthy = createFakeDoEngine({ active: true, generation: 2 });
  const host = createStoreHost({
    emdashScheduled: () => {},
    resolveInventoryEngine: (env) => (env as { engine?: InventoryHoldEngine } | undefined)?.engine ?? null,
  });

  const env = { engine: healthy.engine };
  const caps = await host.capabilities({ env });
  expect(caps.inventoryHolds).toBe(true);
  expect(caps.inventory).toMatchObject({ status: "ready", generation: 2, maxBasketLines: 20 });

  const health = await host.health({ env });
  expect(health.checkoutOpen).toBe(true);
  expect(health.code).toBeNull();
  expect(health.inventory).toMatchObject({ status: "ready", generation: 2 });

  const cartKey = await store.cart("mug");
  const started = await host.startCheckout({ cartKey, checkout: { contact: CONTACT }, ...urls, env });
  expect(started.status).toBe("redirect");

  expect(await host.pinHolds({
    orderId: "order:do-1",
    attemptId: "att_do_1",
    operationKey: "op_do_pin",
    inventoryRef: "hold_do_1",
    lines: [{ sku: "mug", quantity: 1 }],
    env,
  })).toEqual({ ok: true, coupons: "skipped", inventory: "ok", code: null });
  expect(await host.consumeInventoryHold({
    orderId: "order:do-1",
    operationKey: "op_do_consume",
    holdRef: "hold_do_1",
    linkedOperationId: "pi_do_1",
    env,
  })).toEqual({ ok: true, status: "consumed", code: null });
  expect(await host.releaseHolds({
    orderId: "order:do-1",
    attemptId: "att_do_1",
    operationKey: "op_do_rel",
    inventoryRef: "hold_do_1",
    env,
  })).toEqual({ ok: true, coupons: "skipped", inventory: "ok", code: null });
  expect(await host.checkInventoryAvailability({ skus: ["mug"], env })).toEqual({
    ok: true,
    code: null,
    items: [{ sku: "mug", available: 7, tracked: true }],
  });
});

test("real EmDash store: unbound and unmigrated Store Worker inventoryEngine fail closed with zero Stripe calls", async () => {
  const unmigrated = createFakeDoEngine({ active: false, generation: 0 });
  const host = createStoreHost({
    emdashScheduled: () => {},
    resolveInventoryEngine: (env) => (env as { engine?: InventoryHoldEngine | null } | undefined)?.engine ?? null,
  });

  const beforeSessions = stripe.count("POST", "/v1/checkout/sessions");

  // 1. Missing DO binding in env -> INVENTORY_ENGINE_UNBOUND
  const unboundHealth = await host.health({ env: {} });
  expect(unboundHealth.checkoutOpen).toBe(false);
  expect(unboundHealth.code).toBe("INVENTORY_ENGINE_UNBOUND");
  expect(unboundHealth.banners.find((b) => b.code === "INVENTORY_ENGINE_UNBOUND")?.message).toContain("wrangler.jsonc");

  const unboundCart = await store.cart("mug");
  const unboundStart = await host.startCheckout({ cartKey: unboundCart, checkout: { contact: CONTACT }, ...urls, env: {} });
  expect(unboundStart).toMatchObject({
    status: "closed",
    readiness: { checkoutOpen: false, code: "INVENTORY_ENGINE_UNBOUND" },
    shopperError: { code: SHOPPER_INVENTORY_ERROR_CODE, message: SHOPPER_INVENTORY_ERROR_MESSAGE },
  });

  // 2. Unmigrated/inactive DO -> INVENTORY_ENGINE_UNHEALTHY
  const inactiveEnv = { engine: unmigrated.engine };
  const inactiveHealth = await host.health({ env: inactiveEnv });
  expect(inactiveHealth.checkoutOpen).toBe(false);
  expect(inactiveHealth.code).toBe("INVENTORY_ENGINE_UNHEALTHY");
  expect(inactiveHealth.inventory?.reason).toBe("unmigrated");
  expect(inactiveHealth.banners.find((b) => b.code === "INVENTORY_ENGINE_UNHEALTHY")?.message).toMatch(/migration|handoff/i);

  const inactiveCart = await store.cart("mug");
  const inactiveStart = await host.startCheckout({ cartKey: inactiveCart, checkout: { contact: CONTACT }, ...urls, env: inactiveEnv });
  expect(inactiveStart).toMatchObject({
    status: "closed",
    readiness: { checkoutOpen: false, code: "INVENTORY_ENGINE_UNHEALTHY" },
    shopperError: { code: SHOPPER_INVENTORY_ERROR_CODE, message: SHOPPER_INVENTORY_ERROR_MESSAGE },
  });

  // Zero Stripe checkout sessions created while inventory engine was unbound or unmigrated
  expect(stripe.count("POST", "/v1/checkout/sessions")).toBe(beforeSessions);
  expect(outside.elsewhere).toEqual([]);
});

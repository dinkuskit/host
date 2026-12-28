import { beforeEach, describe, expect, test, vi } from "vitest";
import { bridgeUsage, callPlugin, withBridgeBudget, type HostRuntime } from "../../src/call.ts";
import {
  ACCEPT_UI_DESCRIPTORS, ACCEPT_UI_SCRIPT_URLS, BRIDGE_BUDGET, CAPABILITY_ROUTES,
  CHECKOUT_ERROR_PRECEDENCE, CHECKOUT_ERROR_STATUS, PLUGIN_IDS, pickCheckoutError,
  readCheckoutBinding, STORE_ROUTES, type AllowedPlugin,
} from "../../src/contract.ts";
import { cancelCheckout, pinHolds, releaseHolds, startCheckout, submitPayment } from "../../src/checkout-start.ts";
import { ensureHostReady, readCommerceCapabilities, readPaymentAccount, readUnlockedCapabilities } from "../../src/handshake.ts";
import { createStoreHost } from "../../src/index.ts";
import { event, options, recorded, type Answers, type Sent } from "./fake.ts";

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
const KEY = "cart_key_demo";
const RETURN_URLS = { successUrl: "/checkout/success", cancelUrl: "/checkout" };
const TOTAL = "1500";
const BASE_LOCK = {
  storeId: "store_demo",
  provider: "authorize_net",
  mode: "test",
  merchantAccountId: "anet_demo_001",
  orderId: "order:1",
  lockVersion: 1,
  payment: { attemptId: "att_1" },
};

const nameOf = (id: string) => Object.entries(PLUGIN_IDS).find(([, value]) => value === id)?.[0] ?? id;

interface CapabilityStoreOptions {
  mounted?: AllowedPlugin[];
  declared?: Partial<Record<AllowedPlugin, readonly string[]>>;
  siteUrl?: string;
}

function capabilityStore(answers: Answers, {
  mounted = ["commerce", "payments", "ship", "coupons", "inventory"],
  declared = {},
  siteUrl = SHOP_ORIGIN,
}: CapabilityStoreOptions = {}) {
  const sent: Sent[] = [];
  const runtime = {
    config: { siteUrl },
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
      const answer = answers[`${plugin} ${route}`];
      if (!answer) return { success: false, error: { code: "ROUTE_ERROR", message: "nothing answers here" } };
      return { success: true, data: await answer(call.body as never, call) };
    },
  } as unknown as HostRuntime;
  return { runtime, sent, run: async <T>(work: (r: HostRuntime) => Promise<T>) => work(runtime) };
}

function readyStore(extra: Answers = {}, opts: CapabilityStoreOptions = {}) {
  const store = capabilityStore({
    "commerce checkout/host": () => ({ contract: 1, ready: true, kid: "v1" }),
    "commerce checkout/addons/start": () => ({ ok: true, lock: BASE_LOCK }),
    "commerce checkout/session": () => ({ orderId: "order:1", phase: "awaiting_payment", redirectUrl: `${SHOP_ORIGIN}/checkout/pay` }),
    ...extra,
  }, opts);
  const orig = store.runtime.handlePluginApiRoute.bind(store.runtime);
  store.runtime.handlePluginApiRoute = async (id, method, route, request, user) => {
    const cloned = request.clone();
    const plugin = nameOf(id);
    if (plugin === "payments" && route === "settlement/verify") {
      const body = await cloned.json() as { attemptId?: string };
      if (body.attemptId === "dinkus-host:handshake") {
        store.sent.push({ plugin, route, method, body, headers: Object.fromEntries(request.headers), user });
        return { success: false, error: { code: "ROUTE_ERROR", message: "UNKNOWN_ATTEMPT" } };
      }
    }
    return orig(id, method, route, request, user);
  };
  return store;
}

const defaultCancelOk = () => ({
  ok: true,
  cancel: { orderId: "order:1", attemptId: "att_1", lockVersion: 1, generation: 2, cartVersion: "v2" },
});

beforeEach(() => {
  mockProviderKeys = null;
  options.reset();
  options.rows.set("dinkuskit:host:store_id", { value: "store_demo", revision: "r1" });
});

describe("contract constants and precedence", () => {
  test("CAPABILITY_ROUTES, ACCEPT_UI allowlists, and BRIDGE_BUDGET are frozen and exact", () => {
    expect(PLUGIN_IDS.inventory).toBe("r_vtchg6pu25oczbt6");
    expect(CAPABILITY_ROUTES).toEqual({
      commerce: ["checkout/cancel"],
      payments: ["settlement/cancel", "settlement/submit"],
      coupons: ["holds/pin", "holds/release"],
      inventory: ["holds/pin", "holds/release"],
    });
    expect(ACCEPT_UI_SCRIPT_URLS).toEqual({
      live: "https://js.authorize.net/v3/AcceptUI.js",
      test: "https://jstest.authorize.net/v3/AcceptUI.js",
    });
    expect(ACCEPT_UI_DESCRIPTORS).toEqual(["COMMON.ACCEPT.INAPP.PAYMENT", "COMMON.APPLE.INAPP.PAYMENT"]);
    expect(BRIDGE_BUDGET).toEqual({ work: 27, reserve: 3, total: 30 });
    for (const item of [
      CAPABILITY_ROUTES, CAPABILITY_ROUTES.commerce, CAPABILITY_ROUTES.payments,
      CAPABILITY_ROUTES.coupons, CAPABILITY_ROUTES.inventory,
      ACCEPT_UI_SCRIPT_URLS, ACCEPT_UI_DESCRIPTORS, BRIDGE_BUDGET, CHECKOUT_ERROR_STATUS, CHECKOUT_ERROR_PRECEDENCE,
    ]) expect(Object.isFrozen(item)).toBe(true);
  });

  test("pickCheckoutError follows D12 precedence order", () => {
    expect(pickCheckoutError(["PROVIDER_UNAVAILABLE", "COUPON_WINDOW_TOO_SHORT", "PAYMENT_HELD"])).toBe("PAYMENT_HELD");
    expect(pickCheckoutError(["CHECKOUT_FROZEN", "CANCEL_IN_PROGRESS", "PAYMENT_IN_FLIGHT"])).toBe("PAYMENT_IN_FLIGHT");
    expect(pickCheckoutError(["PAYMENT_IN_FLIGHT", "ATTEMPT_MISMATCH"])).toBe("ATTEMPT_MISMATCH");
    expect(pickCheckoutError(["ATTEMPT_MISMATCH", "ALREADY_PAID"])).toBe("ALREADY_PAID");
    expect(pickCheckoutError([])).toBe("PROVIDER_UNAVAILABLE");
  });

  test("unlisted capability routes fail closed before sending", async () => {
    const { runtime, sent } = capabilityStore({});
    await expect(callPlugin(runtime, "payments", "settlement/void" as never)).rejects.toThrow(/^ROUTE_NOT_ALLOWED/);
    await expect(callPlugin(runtime, "coupons", "holds/delete" as never)).rejects.toThrow(/^ROUTE_NOT_ALLOWED/);
    await expect(callPlugin(runtime, "inventory", "stock/force" as never)).rejects.toThrow(/^ROUTE_NOT_ALLOWED/);
    expect(sent).toEqual([]);
  });

  test("readCheckoutBinding validates flat binding fields strictly", () => {
    expect(readCheckoutBinding({ expectedAttemptId: null, expectedCartVersion: null, idempotencyKey: "k1" })).toEqual({
      expectedAttemptId: null, expectedCartVersion: null, idempotencyKey: "k1",
    });
    expect(readCheckoutBinding({
      expectedAttemptId: "att_1",
      expectedCartVersion: "v2",
      idempotencyKey: "k2",
      displayedTotal: TOTAL,
      instrument: "accept_ui",
      couponDeadlineAt: 1800000000,
      pinnedHolds: { couponRef: "c_1", stockRef: "s_1" },
    })).toEqual({
      expectedAttemptId: "att_1",
      expectedCartVersion: "v2",
      idempotencyKey: "k2",
      displayedTotal: TOTAL,
      instrument: "accept_ui",
      couponDeadlineAt: 1800000000,
      pinnedHolds: { couponRef: "c_1", stockRef: "s_1" },
    });
    expect(readCheckoutBinding({ expectedCartVersion: "v0", idempotencyKey: "k1" })).toBeNull();
    expect(readCheckoutBinding({ expectedAttemptId: null, expectedCartVersion: 2, idempotencyKey: "k1" })).toBeNull();
    expect(readCheckoutBinding({ expectedAttemptId: "att_1", expectedCartVersion: "v1", idempotencyKey: "" })).toBeNull();
    expect(readCheckoutBinding({ expectedAttemptId: "att_1", expectedCartVersion: "v1", idempotencyKey: "k", instrument: "paypal" })).toBeNull();
    expect(readCheckoutBinding({ expectedAttemptId: "att_1", expectedCartVersion: "v1", idempotencyKey: "k" }, { requireDisplayedTotal: true })).toBeNull();
  });
});

describe("host-bridge budget (27 work + 3 reserve = 30 total)", () => {
  test("enforces 27 work calls and reserves calls 28-30 for release/checkpointing", async () => {
    const { runtime, sent } = capabilityStore({
      "ship sync": () => ({ ok: true }),
      "coupons holds/release": () => ({ ok: true }),
    });
    await withBridgeBudget(runtime, async () => {
      for (let i = 0; i < 27; i += 1) {
        const res = await callPlugin(runtime, "ship", "sync", { body: { i } });
        expect(res.ok).toBe(true);
      }
      expect(bridgeUsage(runtime)).toEqual({ used: 27, workLimit: 27, reserveLimit: 3, totalLimit: 30 });
      await expect(callPlugin(runtime, "ship", "sync", { body: { i: 27 } })).rejects.toThrow(/^BRIDGE_BUDGET_WORK_EXCEEDED/);
      for (let i = 0; i < 3; i += 1) {
        const res = await callPlugin(runtime, "coupons", "holds/release", { phase: "reserve", body: { i } });
        expect(res.ok).toBe(true);
      }
      expect(bridgeUsage(runtime)?.used).toBe(30);
      await expect(callPlugin(runtime, "coupons", "holds/release", { phase: "reserve", body: { i: 3 } })).rejects.toThrow(/^BRIDGE_BUDGET_EXCEEDED/);
    });
    expect(bridgeUsage(runtime)).toBeNull();
    expect(sent).toHaveLength(30);
  });

  test("isolates concurrent routes sharing the same EmDash runtime singleton via AsyncLocalStorage", async () => {
    const { runtime } = capabilityStore({
      "ship sync": async () => {
        await new Promise((resolve) => setTimeout(resolve, 2));
        return { ok: true };
      },
    });
    const [a, b] = await Promise.all([
      withBridgeBudget(runtime, async () => {
        for (let i = 0; i < 18; i += 1) await callPlugin(runtime, "ship", "sync", { body: { lane: "a", i } });
        return bridgeUsage(runtime)?.used;
      }),
      withBridgeBudget(runtime, async () => {
        for (let i = 0; i < 18; i += 1) await callPlugin(runtime, "ship", "sync", { body: { lane: "b", i } });
        return bridgeUsage(runtime)?.used;
      }),
    ]);
    expect(a).toBe(18);
    expect(b).toBe(18);
    expect(bridgeUsage(runtime)).toBeNull();
  });

  test("nested withBridgeBudget shares the outer budget counter", async () => {
    const { runtime } = capabilityStore({ "ship sync": () => ({ ok: true }) });
    await withBridgeBudget(runtime, async () => {
      await callPlugin(runtime, "ship", "sync");
      await withBridgeBudget(runtime, async () => {
        await callPlugin(runtime, "ship", "sync");
      });
      expect(bridgeUsage(runtime)?.used).toBe(2);
    });
  });
});

describe("capability attestation and checkout/host handshake (D16)", () => {
  test("reports active when all mounted plugins advertise their doors", () => {
    const { runtime } = capabilityStore({});
    expect(readUnlockedCapabilities(runtime)).toEqual({
      active: true, commerceCancel: true, cancel: true, acceptUiSubmit: true, couponHolds: true, inventoryHolds: true, missing: [],
    });
    expect(readCommerceCapabilities(runtime)).toEqual({
      paymentsCancel: true, pinnedHolds: true, boundForms: true, acceptUi: true,
    });
  });

  test("sends capabilities to Commerce checkout/host when checkout/cancel is declared, with legacy fallback on BAD_HOST_BINDING", async () => {
    const store = readyStore();
    expect((await ensureHostReady(store.runtime)).checkoutOpen).toBe(true);
    const hostCall = store.sent.find((s) => s.plugin === "commerce" && s.route === "checkout/host");
    expect(hostCall?.body).toMatchObject({
      contract: 1,
      capabilities: { paymentsCancel: true, pinnedHolds: true, boundForms: true, acceptUi: true },
    });

    const partial = readyStore({}, { declared: { payments: [...STORE_ROUTES.payments] } });
    expect((await ensureHostReady(partial.runtime)).checkoutOpen).toBe(true);
    const partialCall = partial.sent.find((s) => s.plugin === "commerce" && s.route === "checkout/host");
    expect(partialCall?.body).toMatchObject({
      capabilities: { paymentsCancel: false, pinnedHolds: true, boundForms: false, acceptUi: false },
    });

    let calls = 0;
    const legacy = capabilityStore({
      "commerce checkout/host": (body: Record<string, unknown>) => {
        calls += 1;
        if ("capabilities" in body) throw new Error("ignored");
        return { contract: 1, ready: true, kid: "v1" };
      },
    });
    const orig = legacy.runtime.handlePluginApiRoute.bind(legacy.runtime);
    legacy.runtime.handlePluginApiRoute = async (id, method, route, request, user) => {
      const cloned = request.clone();
      const plugin = nameOf(id);
      if (plugin === "payments" && route === "settlement/verify") {
        return { success: false, error: { code: "ROUTE_ERROR", message: "UNKNOWN_ATTEMPT" } };
      }
      if (plugin === "commerce" && route === "checkout/host") {
        const body = await cloned.json() as Record<string, unknown>;
        legacy.sent.push({ plugin, route, method, body, headers: Object.fromEntries(request.headers), user });
        if ("capabilities" in body) {
          return { success: false, error: { code: "ROUTE_ERROR", message: "BAD_HOST_BINDING" } };
        }
        calls += 1;
        return { success: true, data: { contract: 1, ready: true, kid: "v1" } };
      }
      return orig(id, method, route, request, user);
    };
    expect((await ensureHostReady(legacy.runtime)).checkoutOpen).toBe(true);
    expect(calls).toBe(1);
    expect(legacy.sent.filter((s) => s.route === "checkout/host").map((s) => "capabilities" in (s.body as object))).toEqual([true, false]);
  });

  test("allows optional unmounted coupons/inventory when commerce and payments support unlocked checkout", () => {
    const { runtime } = capabilityStore({}, { mounted: ["commerce", "payments", "ship"] });
    expect(readUnlockedCapabilities(runtime).active).toBe(true);
  });

  test("flags missing commerce, payments, and mounted hold doors precisely", () => {
    const { runtime } = capabilityStore({}, {
      declared: {
        commerce: [...STORE_ROUTES.commerce],
        payments: [...STORE_ROUTES.payments, "settlement/cancel"],
        coupons: ["holds/pin"],
        inventory: [],
      },
    });
    expect(readUnlockedCapabilities(runtime)).toEqual({
      active: false,
      commerceCancel: false,
      cancel: true,
      acceptUiSubmit: false,
      couponHolds: false,
      inventoryHolds: false,
      missing: [
        "commerce:checkout/cancel",
        "payments:settlement/submit",
        "coupons:holds/pin+release",
        "inventory:holds/pin+release",
      ],
    });
  });
});

describe("startCheckout AcceptUI.js, legacy fallback, bindings, and conflicts", () => {
  test("returns accept_ui and forwards flat binding fields to Commerce", async () => {
    const { runtime, sent } = readyStore({
      "payments settlement/start": () => ({
        attemptId: "att_1", orderId: "order:1", lockVersion: 1, outcome: "open", provider: "authorize_net",
        session: { sessionId: "sess_1", createdAt: "2026-12-28T00:00:00Z", expiresAt: "2026-12-28T01:00:00Z" },
        acceptUi: { apiLoginId: "login_demo", clientKey: "client_demo_public", scriptUrl: ACCEPT_UI_SCRIPT_URLS.test },
      }),
    });
    const binding = {
      expectedAttemptId: null,
      expectedCartVersion: "v3",
      idempotencyKey: "idem_1",
      instrument: "accept_ui" as const,
      pinnedHolds: { couponRef: "c_1", stockRef: "s_1" },
    };
    const res = await startCheckout(runtime, { cartKey: KEY, checkout: { reviewToken: "rt_1" }, binding, ...RETURN_URLS });
    expect(res).toEqual({
      status: "accept_ui",
      orderId: "order:1",
      attemptId: "att_1",
      mode: "test",
      acceptUi: { apiLoginId: "login_demo", clientKey: "client_demo_public", scriptUrl: ACCEPT_UI_SCRIPT_URLS.test },
    });
    const lockCall = sent.find((call) => call.plugin === "commerce" && call.route === "checkout/addons/start");
    expect(lockCall?.body).toEqual({ reviewToken: "rt_1", ...binding });
    const startCall = sent.find((call) => call.plugin === "payments" && call.route === "settlement/start");
    expect(startCall?.body).toMatchObject({ flow: "accept_ui" });
    const sessionCall = sent.find((call) => call.plugin === "commerce" && call.route === "checkout/session");
    expect(sessionCall?.body).toMatchObject({ outcome: "open", instrument: "accept_ui" });
  });

  test("readPaymentAccount handles nested { active, draining }, draining-only { active: null }, and legacy flat formats", async () => {
    const { runtime } = capabilityStore({});
    mockProviderKeys = {
      value: JSON.stringify({
        active: { provider: "stripe", mode: "test", accountId: "acct_nested", ready: true },
        draining: [{ provider: "authorize_net", mode: "test", merchantId: "100001", ready: true }],
      }),
      revision: "rev-nested",
    };
    expect(await readPaymentAccount(runtime)).toEqual({
      state: "saved", ready: true, account: { provider: "stripe", mode: "test", merchantAccountId: "acct_nested" }, revision: "rev-nested",
    });

    mockProviderKeys = {
      value: JSON.stringify({ active: null, draining: [{ provider: "stripe", mode: "test", accountId: "acct_old", ready: true }] }),
      revision: "rev-draining",
    };
    expect(await readPaymentAccount(runtime)).toEqual({ state: "none" });

    mockProviderKeys = {
      value: JSON.stringify({ provider: "authorize_net", mode: "test", merchantId: "100001", ready: true }),
      revision: "rev-flat",
    };
    expect(await readPaymentAccount(runtime)).toEqual({
      state: "saved", ready: true, account: { provider: "authorize_net", mode: "test", merchantAccountId: "100001" }, revision: "rev-flat",
    });
  });

  test("falls through to legacy Accept Hosted form when payments returns acceptUi: null", async () => {
    const { runtime } = readyStore({
      "payments settlement/start": () => ({
        attemptId: "att_1", orderId: "order:1", lockVersion: 1, outcome: "open", provider: "authorize_net",
        session: { sessionId: "sess_1", createdAt: "2026-12-28T00:00:00Z", expiresAt: "2026-12-28T01:00:00Z" },
        formToken: "tok_legacy", hostedUrl: "https://test.authorize.net/payment/payment", acceptUi: null,
      }),
    });
    expect(await startCheckout(runtime, { cartKey: KEY, ...RETURN_URLS })).toMatchObject({
      status: "form", orderId: "order:1", hostedUrl: "https://test.authorize.net/payment/payment", formToken: "tok_legacy",
    });
  });

  test("omits flow: accept_ui when payments lacks settlement/submit (D16)", async () => {
    const { runtime, sent } = readyStore({
      "payments settlement/start": () => ({
        attemptId: "att_1", orderId: "order:1", lockVersion: 1, outcome: "open", provider: "authorize_net",
        session: { sessionId: "sess_1", createdAt: "2026-12-28T00:00:00Z", expiresAt: "2026-12-28T01:00:00Z" },
        formToken: "tok_old", hostedUrl: "https://test.authorize.net/payment/payment",
      }),
    }, { declared: { payments: [...STORE_ROUTES.payments] } });
    expect(await startCheckout(runtime, { cartKey: KEY, ...RETURN_URLS })).toMatchObject({
      status: "form", formToken: "tok_old",
    });
    const startCall = sent.find((call) => call.plugin === "payments" && call.route === "settlement/start");
    expect(startCall?.body).not.toHaveProperty("flow");
  });

  test("refuses foreign or mode-mismatched AcceptUI scriptUrl", async () => {
    const { runtime } = readyStore({
      "payments settlement/start": () => ({
        attemptId: "att_1", orderId: "order:1", lockVersion: 1, outcome: "open", provider: "authorize_net",
        session: { sessionId: "sess_1", createdAt: "2026-12-28T00:00:00Z", expiresAt: "2026-12-28T01:00:00Z" },
        acceptUi: { apiLoginId: "login_demo", clientKey: "client_demo_public", scriptUrl: ACCEPT_UI_SCRIPT_URLS.live },
      }),
    });
    expect(await startCheckout(runtime, { cartKey: KEY, ...RETURN_URLS })).toEqual({ status: "pending", orderId: "order:1", code: "NO_FORM" });
  });

  test("fails closed when payments returns acceptUi without settlement/submit capability", async () => {
    const { runtime } = readyStore({
      "payments settlement/start": () => ({
        attemptId: "att_1", orderId: "order:1", lockVersion: 1, outcome: "open", provider: "authorize_net",
        session: { sessionId: "sess_1", createdAt: "2026-12-28T00:00:00Z", expiresAt: "2026-12-28T01:00:00Z" },
        acceptUi: { apiLoginId: "login_demo", clientKey: "client_demo_public", scriptUrl: ACCEPT_UI_SCRIPT_URLS.test },
      }),
    }, { declared: { payments: [...STORE_ROUTES.payments] } });
    expect(await startCheckout(runtime, { cartKey: KEY, ...RETURN_URLS })).toEqual({ status: "pending", orderId: "order:1", code: "UNSUPPORTED_CAPABILITY" });
  });

  test("preserves legacy Accept Hosted form fallback for draining attempts", async () => {
    const { runtime } = readyStore({
      "payments settlement/start": () => ({
        attemptId: "att_1", orderId: "order:1", lockVersion: 1, outcome: "open", provider: "authorize_net",
        session: { sessionId: "sess_1", createdAt: "2026-12-28T00:00:00Z", expiresAt: "2026-12-28T01:00:00Z" },
        formToken: "tok_legacy", hostedUrl: "https://test.authorize.net/payment/payment",
      }),
    });
    expect(await startCheckout(runtime, { cartKey: KEY, ...RETURN_URLS })).toEqual({
      status: "form",
      orderId: "order:1",
      payPage: `${SHOP_ORIGIN}/checkout/pay`,
      hostedUrl: "https://test.authorize.net/payment/payment",
      formToken: "tok_legacy",
    });
  });

  test("rejects malformed binding with 409 ATTEMPT_MISMATCH before any bridge call", async () => {
    const { runtime, sent } = readyStore();
    const res = await startCheckout(runtime, {
      cartKey: KEY,
      binding: { expectedAttemptId: "att_1", expectedCartVersion: "", idempotencyKey: "bad" },
      ...RETURN_URLS,
    });
    expect(res).toMatchObject({ status: "conflict", httpStatus: 409, code: "ATTEMPT_MISMATCH" });
    expect(sent).toEqual([]);
  });

  test("passes through closed 409/503 Commerce conflict responses", async () => {
    const { runtime } = readyStore({
      "commerce checkout/addons/start": () => ({
        ok: false,
        error: { code: "COUPON_WINDOW_TOO_SHORT", attemptId: "att_9", cartVersion: "v4", earliestVerificationAt: "2026-12-28T09:00:00Z" },
      }),
    });
    expect(await startCheckout(runtime, { cartKey: KEY, ...RETURN_URLS })).toMatchObject({
      status: "conflict",
      httpStatus: 409,
      code: "COUPON_WINDOW_TOO_SHORT",
      attemptId: "att_9",
      cartVersion: "v4",
      earliestVerificationAt: "2026-12-28T09:00:00Z",
    });
  });
});

describe("pinHolds, releaseHolds, cancelCheckout, and submitPayment", () => {
  test("pinHolds and releaseHolds call coupons then inventory and report partial failures", async () => {
    const { runtime, sent } = capabilityStore({
      "coupons holds/pin": () => ({ ok: true }),
      "inventory holds/pin": () => ({ ok: true }),
      "coupons holds/release": () => ({ ok: true }),
      "inventory holds/release": () => ({ ok: true }),
    });
    const hold = { orderId: "order:1", attemptId: "att_1", operationKey: "op_1", couponRef: "c_1", inventoryRef: "i_1" };
    expect(await pinHolds(runtime, hold)).toEqual({ ok: true, coupons: "ok", inventory: "ok", code: null });
    expect(await releaseHolds(runtime, hold)).toEqual({ ok: true, coupons: "ok", inventory: "ok", code: null });
    expect(sent.map((s) => `${s.plugin}:${s.route}`)).toEqual([
      "coupons:holds/pin", "inventory:holds/pin", "coupons:holds/release", "inventory:holds/release",
    ]);

    const partial = capabilityStore({
      "coupons holds/pin": () => ({ ok: true }),
    });
    expect(await pinHolds(partial.runtime, hold)).toEqual({ ok: false, coupons: "ok", inventory: "failed", code: "CALL_FAILED" });
  });

  test("cancelCheckout fails closed without capability and before calling payments", async () => {
    const { runtime, sent } = capabilityStore({}, { declared: { payments: [...STORE_ROUTES.payments] } });
    const res = await cancelCheckout(runtime, { cartKey: KEY, attemptId: "att_1", cartVersion: "v1", idempotencyKey: "k_1" });
    expect(res).toMatchObject({ status: "conflict", httpStatus: 409, code: "PAYMENT_HELD" });
    expect(sent).toEqual([]);

    const noHold = capabilityStore({}, { declared: { coupons: ["holds/pin"] } });
    const res2 = await cancelCheckout(noHold.runtime, { cartKey: KEY, attemptId: "att_1", cartVersion: "v1", idempotencyKey: "k_2", couponRef: "c_1" });
    expect(res2).toMatchObject({ status: "conflict", httpStatus: 409, code: "PAYMENT_HELD" });
    expect(noHold.sent).toEqual([]);

    const noCommerceCancel = capabilityStore({}, { declared: { commerce: [...STORE_ROUTES.commerce] } });
    const res3 = await cancelCheckout(noCommerceCancel.runtime, { cartKey: KEY, attemptId: "att_1", cartVersion: "v1", idempotencyKey: "k_3" });
    expect(res3).toMatchObject({ status: "conflict", httpStatus: 409, code: "PAYMENT_HELD" });
    expect(noCommerceCancel.sent).toEqual([]);
  });

  test("cancelCheckout handles Payments released outcome explicitly and rejects unconfirmed releasing state", async () => {
    const releasedOk = capabilityStore({
      "commerce checkout/cancel": defaultCancelOk,
      "payments settlement/cancel": () => ({ attemptId: "att_1", orderId: "order:1", lockVersion: 1, outcome: "released" }),
      "commerce checkout/session": (body: Record<string, unknown>) => {
        expect(body).toEqual({ orderId: "order:1", lockVersion: 1, outcome: "not-created", generation: 2 });
        return { orderId: "order:1", phase: "released" };
      },
    });
    expect(await cancelCheckout(releasedOk.runtime, {
      cartKey: KEY, attemptId: "att_1", cartVersion: "v2", idempotencyKey: "cancel_rel_ok",
    })).toEqual({ status: "released", orderId: "order:1", attemptId: "att_1" });

    const stillReleasing = capabilityStore({
      "commerce checkout/cancel": defaultCancelOk,
      "payments settlement/cancel": () => ({ attemptId: "att_1", orderId: "order:1", lockVersion: 1, outcome: "released" }),
      "commerce checkout/session": () => ({ orderId: "order:1", phase: "releasing" }),
    });
    expect(await cancelCheckout(stillReleasing.runtime, {
      cartKey: KEY, attemptId: "att_1", cartVersion: "v2", idempotencyKey: "cancel_still_rel",
    })).toMatchObject({ status: "conflict", httpStatus: 503, code: "PROVIDER_UNAVAILABLE" });
  });

  test("cancelCheckout refuses to release external holds when remaining budget cannot cover checkpoints", async () => {
    const store = capabilityStore({
      "ship sync": () => ({ ok: true }),
      "commerce checkout/cancel": defaultCancelOk,
      "payments settlement/cancel": () => ({
        attemptId: "att_1", orderId: "order:1", lockVersion: 1, outcome: "expired-unpaid",
        session: { sessionId: "sess_1", createdAt: "2026-12-28T00:00:00Z", expiresAt: "2026-12-28T00:15:00Z" },
      }),
      "commerce checkout/session": () => ({ orderId: "order:1", phase: "releasing" }),
      "coupons holds/release": () => ({ ok: true }),
      "inventory holds/release": () => ({ ok: true }),
    });
    const res = await withBridgeBudget(store.runtime, async () => {
      for (let i = 0; i < 24; i += 1) await callPlugin(store.runtime, "ship", "sync", { body: { i } });
      return cancelCheckout(store.runtime, {
        cartKey: KEY, attemptId: "att_1", cartVersion: "v2", idempotencyKey: "cancel_budget",
        couponRef: "c_1", inventoryRef: "i_1",
      });
    });
    expect(res).toMatchObject({ status: "conflict", httpStatus: 503, code: "PROVIDER_UNAVAILABLE" });
    expect(store.sent.filter((s) => s.route === "holds/release")).toEqual([]);
  });

  test("cancelCheckout CAS-begins in Commerce, records terminal unpaid, releases holds, and checkpoints by generation", async () => {
    const { runtime, sent } = capabilityStore({
      "commerce checkout/cancel": defaultCancelOk,
      "payments settlement/cancel": () => ({
        attemptId: "att_1", orderId: "order:1", lockVersion: 1, outcome: "expired-unpaid",
        session: { sessionId: "sess_1", createdAt: "2026-12-28T00:00:00Z", expiresAt: "2026-12-28T00:15:00Z" },
      }),
      "commerce checkout/session": (body: Record<string, unknown>) => ({
        orderId: "order:1",
        phase: body.outcome === "release-checkpoint" && body.checkpoint === "stock" ? "released" : "releasing",
      }),
      "coupons holds/release": () => ({ ok: true }),
      "inventory holds/release": () => ({ ok: true }),
    });
    const res = await cancelCheckout(runtime, {
      cartKey: KEY, attemptId: "att_1", cartVersion: "v2", idempotencyKey: "cancel_1", couponRef: "c_1", inventoryRef: "i_1",
    });
    expect(res).toEqual({ status: "released", orderId: "order:1", attemptId: "att_1" });
    expect(sent.map((s) => `${s.plugin}:${s.route}`)).toEqual([
      "commerce:checkout/cancel",
      "payments:settlement/cancel",
      "commerce:checkout/session",
      "coupons:holds/release",
      "inventory:holds/release",
      "commerce:checkout/session",
      "commerce:checkout/session",
    ]);
    const checkpoints = sent.slice(-2).map((s) => s.body);
    expect(checkpoints).toEqual([
      { orderId: "order:1", lockVersion: 1, outcome: "release-checkpoint", checkpoint: "coupon", generation: 2 },
      { orderId: "order:1", lockVersion: 1, outcome: "release-checkpoint", checkpoint: "stock", generation: 2 },
    ]);
  });

  test("cancelCheckout returns Commerce conflict before calling Payments", async () => {
    const { runtime, sent } = capabilityStore({
      "commerce checkout/cancel": () => ({
        ok: false,
        error: { code: "PAYMENT_HELD", attemptId: "att_1", cartVersion: "v2", earliestVerificationAt: "2026-12-28T09:00:00Z" },
      }),
    });
    expect(await cancelCheckout(runtime, {
      cartKey: KEY, attemptId: "att_1", cartVersion: "v2", idempotencyKey: "cancel_blocked",
    })).toMatchObject({ status: "conflict", httpStatus: 409, code: "PAYMENT_HELD", earliestVerificationAt: "2026-12-28T09:00:00Z" });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.route).toBe("checkout/cancel");
  });

  test("cancelCheckout returns PROVIDER_UNAVAILABLE if Commerce refuses session release, or ALREADY_PAID if paid", async () => {
    const refused = capabilityStore({
      "commerce checkout/cancel": defaultCancelOk,
      "payments settlement/cancel": () => ({
        attemptId: "att_1", orderId: "order:1", lockVersion: 1, outcome: "not-created",
      }),
    });
    expect(await cancelCheckout(refused.runtime, { cartKey: KEY, attemptId: "att_1", cartVersion: "v2", idempotencyKey: "cancel_r" }))
      .toMatchObject({ status: "conflict", httpStatus: 503, code: "PROVIDER_UNAVAILABLE" });

    const paid = capabilityStore({
      "commerce checkout/cancel": defaultCancelOk,
      "payments settlement/cancel": () => ({
        attemptId: "att_1", orderId: "order:1", lockVersion: 1, outcome: "not-created",
      }),
      "commerce checkout/session": () => ({ orderId: "order:1", phase: "paid" }),
    });
    expect(await cancelCheckout(paid.runtime, { cartKey: KEY, attemptId: "att_1", cartVersion: "v2", idempotencyKey: "cancel_p" }))
      .toMatchObject({ status: "conflict", httpStatus: 409, code: "ALREADY_PAID" });
  });

  test("cancelCheckout reports in_flight and held to Commerce without releasing holds, and delivers paid-observed events", async () => {
    const inFlight = capabilityStore({
      "commerce checkout/cancel": defaultCancelOk,
      "payments settlement/cancel": () => ({ outcome: "in_flight", orderId: "order:1", earliestVerificationAt: "2026-12-28T08:00:00Z" }),
      "commerce checkout/session": () => ({ orderId: "order:1", phase: "in_flight" }),
    });
    expect(await cancelCheckout(inFlight.runtime, {
      cartKey: KEY, attemptId: "att_1", cartVersion: "v2", idempotencyKey: "c1", couponRef: "c_1",
    })).toMatchObject({ status: "conflict", httpStatus: 409, code: "PAYMENT_IN_FLIGHT", earliestVerificationAt: "2026-12-28T08:00:00Z" });
    expect(inFlight.sent.map((s) => `${s.plugin}:${s.route}`)).toEqual([
      "commerce:checkout/cancel", "payments:settlement/cancel", "commerce:checkout/session",
    ]);

    const held = capabilityStore({
      "commerce checkout/cancel": defaultCancelOk,
      "payments settlement/cancel": () => ({ outcome: "held", orderId: "order:1", reason: "fds_review", earliestVerificationAt: "2026-12-28T08:20:00Z" }),
      "commerce checkout/session": () => ({ orderId: "order:1", phase: "paying" }),
    });
    expect(await cancelCheckout(held.runtime, {
      cartKey: KEY, attemptId: "att_1", cartVersion: "v2", idempotencyKey: "c2", inventoryRef: "i_1",
    })).toMatchObject({ status: "conflict", httpStatus: 409, code: "PAYMENT_HELD", earliestVerificationAt: "2026-12-28T08:20:00Z" });
    expect(held.sent[2]?.body).toEqual({
      orderId: "order:1", lockVersion: 1, outcome: "held", earliestVerificationAt: Math.floor(Date.parse("2026-12-28T08:20:00Z") / 1000), reason: "fds_review", generation: 2,
    });

    const paidObserved = capabilityStore({
      "commerce checkout/cancel": defaultCancelOk,
      "payments settlement/cancel": () => ({ outcome: "paid-observed", orderId: "order:1", events: [event(1)] }),
      "commerce checkout/financial-event": (body) => recorded(body as { evidence: { orderId: string } }),
      "payments settlement/ack": () => ({ ok: true }),
    });
    expect(await cancelCheckout(paidObserved.runtime, {
      cartKey: KEY, attemptId: "att_1", cartVersion: "v2", idempotencyKey: "c3", couponRef: "c_1",
    })).toMatchObject({ status: "conflict", httpStatus: 409, code: "ALREADY_PAID" });
    expect(paidObserved.sent.map((s) => `${s.plugin}:${s.route}`)).toEqual([
      "commerce:checkout/cancel", "payments:settlement/cancel", "commerce:checkout/financial-event", "payments:settlement/ack",
    ]);
  });

  test("submitPayment validates descriptors, never echoes dataValue, and handles decline/held/in_flight/paid", async () => {
    const nonce = "opaque_nonce_do_not_echo_12345";
    const bad = capabilityStore({});
    const badRes = await submitPayment(bad.runtime, {
      cartKey: KEY, attemptId: "att_1", submissionId: "sub_1", cartVersion: "v1", idempotencyKey: "k_bad",
      displayedTotal: TOTAL,
      opaqueData: { dataDescriptor: "UNTRUSTED.DESCRIPTOR" as never, dataValue: nonce },
    });
    expect(badRes).toMatchObject({ status: "conflict", httpStatus: 409, code: "ATTEMPT_MISMATCH" });
    expect(JSON.stringify(badRes)).not.toContain(nonce);
    expect(bad.sent).toEqual([]);

    const declined = capabilityStore({
      "commerce checkout/addons/start": () => ({ ok: true, lock: BASE_LOCK }),
      "payments settlement/submit": () => ({ outcome: "declined", orderId: "order:1", message: "CVV mismatch" }),
    });
    const declinedRes = await submitPayment(declined.runtime, {
      cartKey: KEY, attemptId: "att_1", submissionId: "sub_2", cartVersion: "v1", idempotencyKey: "k_dec",
      displayedTotal: TOTAL,
      opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: nonce },
    });
    expect(declinedRes).toEqual({ status: "declined", orderId: "order:1", attemptId: "att_1", code: "CARD_DECLINED", message: "CVV mismatch" });
    expect(JSON.stringify(declinedRes)).not.toContain(nonce);

    const wrongCart = capabilityStore({
      "commerce checkout/addons/start": () => ({ ok: true, lock: { ...BASE_LOCK, payment: { attemptId: "att_other" } } }),
      "payments settlement/submit": () => ({ outcome: "paid", orderId: "order:1" }),
    });
    expect(await submitPayment(wrongCart.runtime, {
      cartKey: KEY, attemptId: "att_1", submissionId: "sub_x", cartVersion: "v1", idempotencyKey: "k_wrong",
      displayedTotal: TOTAL,
      opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: nonce },
    })).toMatchObject({ status: "conflict", httpStatus: 409, code: "ATTEMPT_MISMATCH" });
    expect(wrongCart.sent[0]?.body).toEqual({
      expectedAttemptId: "att_1",
      expectedCartVersion: "v1",
      idempotencyKey: "k_wrong",
      displayedTotal: TOTAL,
    });
    expect(wrongCart.sent.filter((s) => s.plugin === "payments")).toEqual([]);

    const staleVersion = capabilityStore({
      "commerce checkout/addons/start": () => ({ ok: true, lock: { ...BASE_LOCK, cartVersion: "v9" } }),
      "payments settlement/submit": () => ({ outcome: "paid", orderId: "order:1" }),
    });
    expect(await submitPayment(staleVersion.runtime, {
      cartKey: KEY, attemptId: "att_1", submissionId: "sub_stale", cartVersion: "stale-v0", idempotencyKey: "k_stale",
      displayedTotal: TOTAL,
      opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: nonce },
    })).toMatchObject({ status: "conflict", httpStatus: 409, code: "ATTEMPT_MISMATCH", cartVersion: "v9" });
    expect(staleVersion.sent.filter((s) => s.plugin === "payments")).toEqual([]);

    const commerceStale = capabilityStore({
      "commerce checkout/addons/start": () => ({
        ok: false,
        error: { code: "ATTEMPT_MISMATCH", attemptId: "att_1", cartVersion: "v9" },
      }),
      "payments settlement/submit": () => ({ outcome: "paid", orderId: "order:1" }),
    });
    expect(await submitPayment(commerceStale.runtime, {
      cartKey: KEY, attemptId: "att_1", submissionId: "sub_c_stale", cartVersion: "stale-v0", idempotencyKey: "k_c_stale",
      displayedTotal: TOTAL,
      opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: nonce },
    })).toMatchObject({ status: "conflict", httpStatus: 409, code: "ATTEMPT_MISMATCH", cartVersion: "v9" });
    expect(commerceStale.sent.filter((s) => s.plugin === "payments")).toEqual([]);

    const paidCart = capabilityStore({
      "commerce checkout/addons/start": () => ({ ok: true, checkout: { state: "paid", order: { orderId: "order:1" } } }),
    });
    expect(await submitPayment(paidCart.runtime, {
      cartKey: KEY, attemptId: "att_1", submissionId: "sub_p", cartVersion: "v1", idempotencyKey: "k_already",
      displayedTotal: TOTAL,
      opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: nonce },
    })).toMatchObject({ status: "conflict", httpStatus: 409, code: "ALREADY_PAID" });

    const paid = capabilityStore({
      "commerce checkout/addons/start": () => ({ ok: true, checkout: { state: "paid", order: { orderId: "order:1" } } }),
      "payments settlement/submit": () => ({ outcome: "paid", orderId: "order:1", events: [event(1)] }),
      "commerce checkout/financial-event": (body) => recorded(body as { evidence: { orderId: string } }),
      "payments settlement/ack": () => ({ ok: true }),
    });
    let lockReads = 0;
    const origPaid = paid.runtime.handlePluginApiRoute.bind(paid.runtime);
    paid.runtime.handlePluginApiRoute = async (id, method, route, request, user) => {
      if (nameOf(id) === "commerce" && route === "checkout/addons/start") {
        lockReads += 1;
        return {
          success: true,
          data: lockReads === 1 ? { ok: true, lock: BASE_LOCK } : { ok: true, checkout: { state: "paid", order: { orderId: "order:1" } } },
        };
      }
      return origPaid(id, method, route, request, user);
    };
    const paidRes = await submitPayment(paid.runtime, {
      cartKey: KEY, attemptId: "att_1", submissionId: "sub_3", cartVersion: "v1", idempotencyKey: "k_paid",
      displayedTotal: TOTAL,
      opaqueData: { dataDescriptor: "COMMON.APPLE.INAPP.PAYMENT", dataValue: nonce },
    });
    expect(paidRes).toMatchObject({ status: "paid", orderId: "order:1" });
    expect(JSON.stringify(paidRes)).not.toContain(nonce);
  });

  test("submitPayment fails closed without capability and passes through held/in_flight/503", async () => {
    const missing = capabilityStore({}, { declared: { payments: [...STORE_ROUTES.payments] } });
    expect(await submitPayment(missing.runtime, {
      cartKey: KEY, attemptId: "att_1", submissionId: "sub_1", cartVersion: "v1", idempotencyKey: "k_miss",
      displayedTotal: TOTAL,
      opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "nonce_1" },
    })).toMatchObject({ status: "conflict", httpStatus: 409, code: "PAYMENT_HELD" });
    expect(missing.sent).toEqual([]);

    const held = capabilityStore({
      "commerce checkout/addons/start": () => ({ ok: true, lock: BASE_LOCK }),
      "payments settlement/submit": () => ({ outcome: "held", orderId: "order:1" }),
    });
    expect(await submitPayment(held.runtime, {
      cartKey: KEY, attemptId: "att_1", submissionId: "sub_2", cartVersion: "v1", idempotencyKey: "k_h",
      displayedTotal: TOTAL,
      opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "nonce_2" },
    })).toMatchObject({ status: "conflict", httpStatus: 409, code: "PAYMENT_HELD" });

    const inflight = capabilityStore({
      "commerce checkout/addons/start": () => ({ ok: true, lock: BASE_LOCK }),
      "payments settlement/submit": () => ({ outcome: "in_flight", orderId: "order:1" }),
    });
    expect(await submitPayment(inflight.runtime, {
      cartKey: KEY, attemptId: "att_1", submissionId: "sub_3", cartVersion: "v1", idempotencyKey: "k_i",
      displayedTotal: TOTAL,
      opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "nonce_3" },
    })).toMatchObject({ status: "conflict", httpStatus: 409, code: "PAYMENT_IN_FLIGHT" });

    // Payments AttemptResult shapes returned by dinkuskit/payments:
    // cancelOutcome on settlement/cancel and outcome/reason on settlement/submit.
    const cancelHeld = capabilityStore({
      "commerce checkout/cancel": defaultCancelOk,
      "payments settlement/cancel": () => ({
        attemptId: "att_1", orderId: "order:1", lockVersion: 1,
        outcome: "unknown", cancelOutcome: "held", reason: "PAYMENT_HELD", earliestVerificationAt: "2026-12-28T09:00:00Z",
      }),
      "commerce checkout/session": () => ({ orderId: "order:1", phase: "paying" }),
    });
    expect(await cancelCheckout(cancelHeld.runtime, {
      cartKey: KEY, attemptId: "att_1", cartVersion: "v2", idempotencyKey: "c_real_held",
    })).toMatchObject({ status: "conflict", httpStatus: 409, code: "PAYMENT_HELD", earliestVerificationAt: "2026-12-28T09:00:00Z" });
    expect(cancelHeld.sent[2]?.body).toEqual({
      orderId: "order:1", lockVersion: 1, outcome: "held", earliestVerificationAt: Math.floor(Date.parse("2026-12-28T09:00:00Z") / 1000), reason: "PAYMENT_HELD", generation: 2,
    });

    const commerceEpochHeld = capabilityStore({
      "commerce checkout/cancel": () => ({
        ok: false,
        error: { code: "PAYMENT_HELD", attemptId: "att_1", cartVersion: "v2", earliestVerificationAt: 1798448400 },
      }),
    });
    expect(await cancelCheckout(commerceEpochHeld.runtime, {
      cartKey: KEY, attemptId: "att_1", cartVersion: "v2", idempotencyKey: "c_epoch_held",
    })).toMatchObject({ status: "conflict", httpStatus: 409, code: "PAYMENT_HELD", earliestVerificationAt: "2026-12-28T09:00:00.000Z" });

    const submitDeclined = capabilityStore({
      "commerce checkout/addons/start": () => ({ ok: true, lock: BASE_LOCK }),
      "payments settlement/submit": () => ({ outcome: "open", reason: "declined", orderId: "order:1" }),
    });
    expect(await submitPayment(submitDeclined.runtime, {
      cartKey: KEY, attemptId: "att_1", submissionId: "sub_real_dec", cartVersion: "v1", idempotencyKey: "k_rd",
      displayedTotal: TOTAL,
      opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "nonce_rd" },
    })).toMatchObject({ status: "declined", code: "CARD_DECLINED" });

    const submitHeld = capabilityStore({
      "commerce checkout/addons/start": () => ({ ok: true, lock: BASE_LOCK }),
      "payments settlement/submit": () => ({ outcome: "unknown", reason: "held_for_review", orderId: "order:1" }),
    });
    expect(await submitPayment(submitHeld.runtime, {
      cartKey: KEY, attemptId: "att_1", submissionId: "sub_real_held", cartVersion: "v1", idempotencyKey: "k_rh",
      displayedTotal: TOTAL,
      opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "nonce_rh" },
    })).toMatchObject({ status: "conflict", httpStatus: 409, code: "PAYMENT_HELD" });

    const submitUnclear = capabilityStore({
      "commerce checkout/addons/start": () => ({ ok: true, lock: BASE_LOCK }),
      "payments settlement/submit": () => ({ outcome: "unknown", reason: "payment_unclear", orderId: "order:1" }),
    });
    expect(await submitPayment(submitUnclear.runtime, {
      cartKey: KEY, attemptId: "att_1", submissionId: "sub_real_unc", cartVersion: "v1", idempotencyKey: "k_ru",
      displayedTotal: TOTAL,
      opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "nonce_ru" },
    })).toMatchObject({ status: "conflict", httpStatus: 409, code: "PAYMENT_IN_FLIGHT" });

    const broken = capabilityStore({
      "commerce checkout/addons/start": () => ({ ok: true, lock: BASE_LOCK }),
    });
    expect(await submitPayment(broken.runtime, {
      cartKey: KEY, attemptId: "att_1", submissionId: "sub_4", cartVersion: "v1", idempotencyKey: "k_b",
      displayedTotal: TOTAL,
      opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "nonce_4" },
    })).toMatchObject({ status: "conflict", httpStatus: 503, code: "PROVIDER_UNAVAILABLE", retryAfterSeconds: 5 });
  });

  test("createStoreHost exposes unlocked checkout methods and fails closed on runtime errors", async () => {
    const host = createStoreHost({
      emdashScheduled: async () => {},
      withEmDashRuntime: async () => { throw new Error("db down"); },
    });
    expect(await host.capabilities()).toMatchObject({ active: false, missing: ["host:unavailable"] });
    expect(await host.cancelCheckout({ cartKey: KEY, attemptId: "att_1", cartVersion: "v1", idempotencyKey: "k" }))
      .toMatchObject({ status: "conflict", httpStatus: 503, code: "PROVIDER_UNAVAILABLE" });
    expect(await host.submitPayment({
      cartKey: KEY, attemptId: "att_1", submissionId: "s", cartVersion: "v1", idempotencyKey: "k",
      displayedTotal: TOTAL, opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "nonce" },
    })).toMatchObject({ status: "conflict", httpStatus: 503, code: "PROVIDER_UNAVAILABLE" });
    expect(await host.pinHolds({ orderId: "o", attemptId: "a", operationKey: "op" }))
      .toMatchObject({ ok: false, code: "CALL_FAILED" });
    expect(await host.releaseHolds({ orderId: "o", attemptId: "a", operationKey: "op" }))
      .toMatchObject({ ok: false, code: "CALL_FAILED" });
  });
});

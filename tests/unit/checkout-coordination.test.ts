import { beforeEach, describe, expect, test, vi } from "vitest";
import { bridgeUsage, callPlugin, tryLeaseWork, withBridgeBudget, type HostRuntime } from "../../src/call.ts";
import {
  ACCEPT_UI_SCRIPT_URLS, CAPABILITY_ROUTES, PLUGIN_IDS, RESERVED_CHECKOUT_BINDING_KEYS,
  readCheckoutBinding, STORE_ROUTES, type AllowedPlugin,
} from "../../src/contract.ts";
import { cancelCheckout, settleCheckout, startCheckout } from "../../src/checkout-start.ts";
import { event, options, recorded, refuse, type Answers, type Sent } from "./fake.ts";

const readyState = vi.hoisted(() => ({
  delayMs: 0,
  account: { state: "saved", account: { provider: "authorize_net", mode: "test", merchantAccountId: "anet_demo_001" } } as object,
}));

vi.mock("emdash", async () => ({ OptionsRepository: (await import("./fake.ts")).FakeOptions }));
vi.mock("emdash/api/route-utils", () => ({ getPublicOrigin: (_url: URL, config: { siteUrl?: string }) => config.siteUrl ?? "https://none.invalid" }));
vi.mock("../../src/proof-key.ts", () => ({
  secretSetting: (_runtime: unknown, _plugin: string, name: string) => ({
    read: async () => name === "provider_keys"
      ? { value: JSON.stringify({ provider: "authorize_net", mode: "test", merchantId: "anet_demo_001", ready: true }), revision: "rev-1" }
      : null,
  }),
  syncHostProofKey: async () => ({ ready: true, kid: "v1" }),
}));

const SHOP_ORIGIN = "https://shop.example";
const KEY = "cart_key_audit5";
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

function mockStore(answers: Answers = {}, mounted: AllowedPlugin[] = ["commerce", "payments", "ship", "coupons", "inventory"]) {
  const sent: Sent[] = [];
  const runtime = {
    config: { siteUrl: SHOP_ORIGIN },
    getPluginRouteMeta: (id: string, route: string) => {
      const plugin = nameOf(id) as AllowedPlugin;
      if (!mounted.includes(plugin)) return null;
      const routes: readonly string[] = [
        ...(Object.hasOwn(STORE_ROUTES, plugin) ? STORE_ROUTES[plugin as keyof typeof STORE_ROUTES] : []),
        ...(Object.hasOwn(CAPABILITY_ROUTES, plugin) ? CAPABILITY_ROUTES[plugin as keyof typeof CAPABILITY_ROUTES] : []),
      ];
      return routes.includes(route) ? { public: false, methods: ["POST"] } : { public: false };
    },
    async handlePluginApiRoute(id: string, method: string, route: string, request: Request, user?: unknown) {
      if (readyState.delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, readyState.delayMs));
      }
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
      try {
        return { success: true, data: await answer(call.body as never, call) };
      } catch (error) {
        if (error instanceof Error && error.message.includes("Plugin r_demo")) {
          return { success: false, error: { code: "ROUTE_ERROR", message: error.message } };
        }
        throw error;
      }
    },
  } as unknown as HostRuntime;
  return { runtime, sent };
}

function readyMockStore(extra: Answers = {}) {
  return mockStore({
    "commerce checkout/host": () => ({ contract: 1, ready: true, kid: "v1" }),
    "commerce checkout/addons/start": () => ({ ok: true, lock: BASE_LOCK }),
    "commerce checkout/session": () => ({ orderId: "order:1", phase: "paying", redirectUrl: `${SHOP_ORIGIN}/checkout/pay` }),
    ...extra,
  });
}

const acceptUiStart = () => ({
  attemptId: "att_1",
  orderId: "order:1",
  lockVersion: 1,
  outcome: "open",
  provider: "authorize_net",
  session: { sessionId: "sess_1", createdAt: "2026-12-28T00:00:00Z", expiresAt: "2026-12-28T01:00:00Z" },
  acceptUi: { apiLoginId: "login_demo", clientKey: "client_demo_public", scriptUrl: ACCEPT_UI_SCRIPT_URLS.test },
});

const hostedFormStart = () => ({
  attemptId: "att_1",
  orderId: "order:1",
  lockVersion: 1,
  outcome: "open",
  provider: "authorize_net",
  session: { sessionId: "sess_1", createdAt: "2026-12-28T00:00:00Z", expiresAt: "2026-12-28T01:00:00Z" },
  formToken: "tok_legacy",
  hostedUrl: "https://test.authorize.net/payment/payment",
  acceptUi: null,
});

const stripeRedirectStart = () => ({
  attemptId: "att_1",
  orderId: "order:1",
  lockVersion: 1,
  outcome: "open",
  provider: "stripe",
  session: { sessionId: "sess_1", redirectUrl: "https://checkout.stripe.test/pay/1", createdAt: 1, expiresAt: 1800 },
});

const defaultCancelOk = () => ({
  ok: true,
  cancel: { orderId: "order:1", attemptId: "att_1", lockVersion: 1, generation: 2, cartVersion: "v2" },
});

beforeEach(() => {
  readyState.delayMs = 0;
  options.reset();
  options.rows.set("dinkuskit:host:store_id", { value: "store_demo", revision: "r1" });
});

describe("D2-D3: reserved binding keys, mode validation, and defensive snapshotting", () => {
  test("RESERVED_CHECKOUT_BINDING_KEYS is frozen and contains all 7 canonical keys", () => {
    expect(Object.isFrozen(RESERVED_CHECKOUT_BINDING_KEYS)).toBe(true);
    expect(RESERVED_CHECKOUT_BINDING_KEYS).toEqual([
      "expectedAttemptId",
      "expectedCartVersion",
      "idempotencyKey",
      "displayedTotal",
      "instrument",
      "couponDeadlineAt",
      "pinnedHolds",
    ]);
  });

  test("rejects every reserved key as an own property of input.checkout (including undefined, non-enumerable, and with binding) with 0 bridge calls", async () => {
    const validBinding = {
      expectedAttemptId: null,
      expectedCartVersion: "v1",
      idempotencyKey: "idem_1",
      displayedTotal: TOTAL,
      instrument: "accept_ui" as const,
    };

    for (const key of RESERVED_CHECKOUT_BINDING_KEYS) {
      const variants: Array<Record<string, unknown>> = [
        { contact: { email: "a@example.test" }, [key]: "injected" },
        { contact: { email: "a@example.test" }, [key]: undefined },
      ];
      const nonEnum: Record<string, unknown> = { contact: { email: "a@example.test" } };
      Object.defineProperty(nonEnum, key, { value: undefined, enumerable: false });
      variants.push(nonEnum);

      for (const checkout of variants) {
        const withoutBinding = readyMockStore();
        expect(await startCheckout(withoutBinding.runtime, { cartKey: KEY, checkout, ...RETURN_URLS }))
          .toMatchObject({ status: "conflict", httpStatus: 409, code: "ATTEMPT_MISMATCH" });
        expect(withoutBinding.sent).toEqual([]);

        const withBinding = readyMockStore();
        expect(await startCheckout(withBinding.runtime, { cartKey: KEY, checkout, binding: validBinding, ...RETURN_URLS }))
          .toMatchObject({ status: "conflict", httpStatus: 409, code: "ATTEMPT_MISMATCH" });
        expect(withBinding.sent).toEqual([]);
      }
    }
  });

  test("validates binding modes, rejects explicit undefined and local contradictions with 0 bridge calls", async () => {
    const invalidBindings: unknown[] = [
      null,
      "not-an-object",
      [],
      // Undefined expectedAttemptId is never coerced to null
      { expectedCartVersion: "v1", idempotencyKey: "k1" },
      { expectedAttemptId: undefined, expectedCartVersion: "v1", idempotencyKey: "k1" },
      { expectedAttemptId: null, expectedCartVersion: undefined, idempotencyKey: "k1" },
      { expectedAttemptId: null, expectedCartVersion: "v1", idempotencyKey: "   " },
      // Explicit undefined on optional keys
      { expectedAttemptId: null, expectedCartVersion: "v1", idempotencyKey: "k1", displayedTotal: undefined },
      { expectedAttemptId: null, expectedCartVersion: "v1", idempotencyKey: "k1", instrument: undefined },
      { expectedAttemptId: null, expectedCartVersion: "v1", idempotencyKey: "k1", couponDeadlineAt: undefined },
      { expectedAttemptId: null, expectedCartVersion: "v1", idempotencyKey: "k1", pinnedHolds: undefined },
      { expectedAttemptId: "att_1", expectedCartVersion: "v1", idempotencyKey: "k1", pinnedHolds: { couponRef: undefined } },
      { expectedAttemptId: "att_1", expectedCartVersion: "v1", idempotencyKey: "k1", pinnedHolds: { stockRef: undefined } },
      // Local contradictions on initial issuance (`expectedAttemptId: null`)
      { expectedAttemptId: null, expectedCartVersion: "v1", idempotencyKey: "k1", couponDeadlineAt: 1800000000 },
      { expectedAttemptId: null, expectedCartVersion: "v1", idempotencyKey: "k1", pinnedHolds: { couponRef: "c_1" } },
      { expectedAttemptId: null, expectedCartVersion: "v1", idempotencyKey: "k1", pinnedHolds: { stockRef: "s_1" } },
    ];

    for (const bad of invalidBindings) {
      expect(readCheckoutBinding(bad)).toBeNull();
      const { runtime, sent } = readyMockStore();
      const res = await startCheckout(runtime, { cartKey: KEY, binding: bad as never, ...RETURN_URLS });
      expect(res).toMatchObject({ status: "conflict", httpStatus: 409, code: "ATTEMPT_MISMATCH" });
      expect(sent).toEqual([]);
    }

    // Canonically empty `pinnedHolds: {}` is allowed on initial issuance
    expect(readCheckoutBinding({ expectedAttemptId: null, expectedCartVersion: "v1", idempotencyKey: "k1", pinnedHolds: {} }))
      .toEqual({ expectedAttemptId: null, expectedCartVersion: "v1", idempotencyKey: "k1", pinnedHolds: {} });
  });

  test("seeded property sweep across reserved-key subsets, nested mutations, and binding contradictions makes 0 bridge calls", async () => {
    let seed = 0x5f3759df;
    const nextInt = (max: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % max;
    };
    const sampleValues: unknown[] = [undefined, null, "", "val_1", 0, 1700000000, {}, { couponRef: "c_1" }];

    for (let trial = 0; trial < 50; trial += 1) {
      const checkout: Record<string, unknown> = { contact: { email: `s${trial}@example.test` } };
      const pickedKeys = RESERVED_CHECKOUT_BINDING_KEYS.filter(() => nextInt(2) === 1);
      if (pickedKeys.length === 0) pickedKeys.push(RESERVED_CHECKOUT_BINDING_KEYS[trial % RESERVED_CHECKOUT_BINDING_KEYS.length]!);
      for (const k of pickedKeys) {
        checkout[k] = sampleValues[nextInt(sampleValues.length)];
      }
      const { runtime, sent } = readyMockStore();
      const res = await startCheckout(runtime, { cartKey: KEY, checkout, ...RETURN_URLS });
      expect(res).toMatchObject({ status: "conflict", httpStatus: 409, code: "ATTEMPT_MISMATCH" });
      expect(sent).toEqual([]);
    }
  });

  test("defensively snapshots checkout and binding before first await so post-call mutations cannot leak", async () => {
    readyState.delayMs = 5;
    const { runtime, sent } = readyMockStore({ "payments settlement/start": acceptUiStart });
    const checkout: Record<string, unknown> = { contact: { email: "initial@example.test" } };
    const binding = {
      expectedAttemptId: "att_1" as string | null,
      expectedCartVersion: "v1",
      idempotencyKey: "idem_1",
      displayedTotal: TOTAL,
      pinnedHolds: { couponRef: "c_1" },
    };

    const pending = startCheckout(runtime, { cartKey: KEY, checkout, binding, ...RETURN_URLS });
    // Mutate caller-owned objects synchronously right after invocation
    (checkout.contact as { email: string }).email = "mutated@example.test";
    checkout.expectedAttemptId = "att_evil";
    binding.expectedAttemptId = "att_other";
    binding.pinnedHolds.couponRef = "c_evil";

    const res = await pending;
    expect(res).toMatchObject({ status: "accept_ui", orderId: "order:1", attemptId: "att_1" });
    const startCall = sent.find((s) => s.route === "checkout/addons/start");
    expect(startCall?.body).toEqual({
      contact: { email: "initial@example.test" },
      expectedAttemptId: "att_1",
      expectedCartVersion: "v1",
      idempotencyKey: "idem_1",
      displayedTotal: TOTAL,
      pinnedHolds: { couponRef: "c_1" },
    });
  });

  test("replay rejects Commerce lock assertion mismatches before calling Payments", async () => {
    const cases: Array<{ lock: Record<string, unknown>; binding: Record<string, unknown> }> = [
      {
        lock: { ...BASE_LOCK, payment: { attemptId: "att_2" } },
        binding: { expectedAttemptId: "att_1", expectedCartVersion: "v1", idempotencyKey: "k1" },
      },
      {
        lock: { ...BASE_LOCK, cartVersion: "v2" },
        binding: { expectedAttemptId: "att_1", expectedCartVersion: "v1", idempotencyKey: "k1" },
      },
      {
        lock: { ...BASE_LOCK, couponDeadlineAt: 1900000000 },
        binding: { expectedAttemptId: "att_1", expectedCartVersion: "v1", idempotencyKey: "k1", couponDeadlineAt: 1800000000 },
      },
      {
        lock: { ...BASE_LOCK, pinnedHolds: { couponRef: "c_2", stockRef: "s_1" } },
        binding: { expectedAttemptId: "att_1", expectedCartVersion: "v1", idempotencyKey: "k1", pinnedHolds: { couponRef: "c_1", stockRef: "s_1" } },
      },
    ];

    for (const { lock, binding } of cases) {
      const { runtime, sent } = readyMockStore({
        "commerce checkout/addons/start": () => ({ ok: true, lock }),
      });
      const res = await startCheckout(runtime, { cartKey: KEY, binding: binding as never, ...RETURN_URLS });
      expect(res).toMatchObject({ status: "conflict", httpStatus: 409, code: "ATTEMPT_MISMATCH" });
      expect(sent.filter((s) => s.plugin === "payments" && s.route === "settlement/start")).toEqual([]);
    }
  });
});

describe("D4: final instruction fence on payable and ended exits", () => {
  test("payable exits (accept_ui, form, redirect) propagate settled Commerce results and never yield instructions on drift or failure", async () => {
    const payableFactories = [
      ["accept_ui", acceptUiStart, BASE_LOCK],
      ["form", hostedFormStart, BASE_LOCK],
      ["redirect", stripeRedirectStart, { ...BASE_LOCK, provider: "stripe", merchantAccountId: "acct_demo" }],
    ] as const;

    const settledAnswers: Array<[() => unknown, Record<string, unknown>]> = [
      [() => ({ ok: true, checkout: { state: "paid", order: { orderId: "order:1" } } }), { status: "paid", orderId: "order:1" }],
      [() => ({ ok: false, error: { code: "PAYMENT_IN_FLIGHT", attemptId: "att_1", cartVersion: "v1" } }), { status: "conflict", httpStatus: 409, code: "PAYMENT_IN_FLIGHT" }],
      [() => ({ ok: false, error: { code: "INVALID_CART" } }), { status: "ended", orderId: null }],
      [() => ({ ok: false, error: { code: "CART_LOCKED", message: "Cart changed" } }), { status: "refused", code: "CART_LOCKED", message: "Cart changed" }],
      [() => refuse("CALL_FAILED"), { status: "pending", orderId: null, code: "CALL_FAILED" }],
      [() => ({ ok: true, lock: { orderId: "order:1", lockVersion: 1 } }), { status: "pending", orderId: null, code: "UNEXPECTED_ANSWER" }],
    ];

    for (const [label, startResp, lockShape] of payableFactories) {
      for (const [fenceAnswer, expected] of settledAnswers) {
        let calls = 0;
        const { runtime } = readyMockStore({
          "commerce checkout/addons/start": () => (++calls === 1 ? { ok: true, lock: lockShape } : fenceAnswer()),
          "payments settlement/start": startResp,
        });
        const res = await startCheckout(runtime, { cartKey: KEY, ...RETURN_URLS });
        expect(res, `${label} -> ${JSON.stringify(expected)}`).toMatchObject(expected);
        expect(["accept_ui", "form", "redirect"]).not.toContain(res.status);
      }

      // Single-field lock drift on orderId, lockVersion, and payment.attemptId
      for (const drifted of [
        { ...lockShape, orderId: "order:2" },
        { ...lockShape, lockVersion: 2 },
        { ...lockShape, payment: { attemptId: "att_2" } },
      ]) {
        let calls = 0;
        const { runtime } = readyMockStore({
          "commerce checkout/addons/start": () => (++calls === 1 ? { ok: true, lock: lockShape } : { ok: true, lock: drifted }),
          "payments settlement/start": startResp,
        });
        const res = await startCheckout(runtime, { cartKey: KEY, ...RETURN_URLS });
        expect(res, `${label} drift`).toMatchObject({ status: "conflict", httpStatus: 409, code: "ATTEMPT_MISMATCH" });
      }
    }
  });

  test("ended exits supersede with paid or authoritative unresolved settled outcomes and fail safe on check failure/budget exhaustion", async () => {
    const endingStart = () => ({ attemptId: "att_1", orderId: "order:1", lockVersion: 1, outcome: "expired-unpaid", session: { sessionId: "s1", createdAt: 1, expiresAt: 2 } });
    const releasedSession = () => ({ orderId: "order:1", phase: "released", redirectUrl: null });

    // 1. Authoritative PAYMENT_IN_FLIGHT supersedes ended
    let c1 = 0;
    const inFlightStore = readyMockStore({
      "commerce checkout/addons/start": () => (++c1 === 1 ? { ok: true, lock: BASE_LOCK } : { ok: false, error: { code: "PAYMENT_IN_FLIGHT", attemptId: "att_1" } }),
      "payments settlement/start": endingStart,
      "commerce checkout/session": releasedSession,
    });
    expect(await startCheckout(inFlightStore.runtime, { cartKey: KEY, ...RETURN_URLS }))
      .toMatchObject({ status: "conflict", httpStatus: 409, code: "PAYMENT_IN_FLIGHT" });

    // 2. Check failure fails safe (`pending`, not `ended`)
    let c2 = 0;
    const failedFenceStore = readyMockStore({
      "commerce checkout/addons/start": () => (++c2 === 1 ? { ok: true, lock: BASE_LOCK } : refuse("sandbox crashed")),
      "payments settlement/start": endingStart,
      "commerce checkout/session": releasedSession,
    });
    expect(await startCheckout(failedFenceStore.runtime, { cartKey: KEY, ...RETURN_URLS }))
      .toEqual({ status: "pending", orderId: null, code: "CALL_FAILED" });

    // 3. settleCheckout ended path propagates PAYMENT_IN_FLIGHT and fails safe on check error
    let c3 = 0;
    const settleInFlight = readyMockStore({
      "commerce checkout/addons/start": () => (++c3 === 1 ? { ok: true, lock: BASE_LOCK } : { ok: false, error: { code: "PAYMENT_IN_FLIGHT" } }),
      "payments settlement/verify": endingStart,
      "commerce checkout/session": releasedSession,
    });
    expect(await settleCheckout(settleInFlight.runtime, { cartKey: KEY }))
      .toMatchObject({ status: "conflict", httpStatus: 409, code: "PAYMENT_IN_FLIGHT" });

    // 4. Budget exhaustion before startCheckout final fence never emits instructions or ended
    const budgetStore = readyMockStore({
      "ship sync": () => ({ ok: true }),
      "payments settlement/start": acceptUiStart,
    });
    const budgetRes = await withBridgeBudget(budgetStore.runtime, async () => {
      for (let i = 0; i < 24; i += 1) await callPlugin(budgetStore.runtime, "ship", "sync", { body: { i } });
      return startCheckout(budgetStore.runtime, { cartKey: KEY, ...RETURN_URLS });
    });
    expect(budgetRes.status).toBe("pending");
    expect(["accept_ui", "form", "redirect"]).not.toContain(budgetRes.status);
  });
});

describe("D7-D8 & D11-D12: fail-closed cancel identity, interleaved sequencing, and 0..30 budget boundaries", () => {
  test("incomplete cancel identity from Commerce returns PROVIDER_UNAVAILABLE with zero settlement/cancel or holds/release calls", async () => {
    const incompleteCancels = [
      { ok: true },
      { ok: true, cancel: null },
      { ok: true, cancel: { attemptId: "att_1", lockVersion: 1, generation: 2 } }, // missing orderId
      { ok: true, cancel: { orderId: "order:1", attemptId: "att_1", generation: 2 } }, // missing lockVersion
      { ok: true, cancel: { orderId: "order:1", attemptId: "att_1", lockVersion: -1, generation: 2 } }, // negative lockVersion
      { ok: true, cancel: { orderId: "order:1", attemptId: "att_1", lockVersion: 1 } }, // missing generation
      { ok: true, cancel: { orderId: "order:1", attemptId: "att_1", lockVersion: 1, generation: -1 } }, // negative generation
      { ok: true, cancel: { orderId: "order:1", lockVersion: 1, generation: 2 } }, // missing attemptId
    ];

    for (const resp of incompleteCancels) {
      const { runtime, sent } = mockStore({
        "commerce checkout/cancel": () => resp,
      });
      const res = await cancelCheckout(runtime, {
        cartKey: KEY, attemptId: "att_1", cartVersion: "v2", idempotencyKey: "k_inc", couponRef: "c_1", inventoryRef: "i_1",
      });
      expect(res).toMatchObject({ status: "conflict", httpStatus: 503, code: "PROVIDER_UNAVAILABLE" });
      expect(sent.map((s) => `${s.plugin}:${s.route}`)).toEqual(["commerce:checkout/cancel"]);
    }

    // Mismatched attemptId in cancel manifest fails closed with ATTEMPT_MISMATCH
    const mismatch = mockStore({
      "commerce checkout/cancel": () => ({
        ok: true,
        cancel: { orderId: "order:1", attemptId: "att_other", lockVersion: 1, generation: 2 },
      }),
    });
    expect(await cancelCheckout(mismatch.runtime, {
      cartKey: KEY, attemptId: "att_1", cartVersion: "v2", idempotencyKey: "k_mis", couponRef: "c_1",
    })).toMatchObject({ status: "conflict", httpStatus: 409, code: "ATTEMPT_MISMATCH" });
    expect(mismatch.sent.map((s) => `${s.plugin}:${s.route}`)).toEqual(["commerce:checkout/cancel"]);
  });

  test("interleaved release halts before inventory on coupon release failure, coupon checkpoint paid, or coupon checkpoint conflict", async () => {
    const endingPayments = () => ({ attemptId: "att_1", orderId: "order:1", lockVersion: 1, outcome: "not-created" });

    // 1. Coupon checkpoint observes late payment -> ALREADY_PAID, 0 inventory releases
    const paidAtCouponCp = mockStore({
      "commerce checkout/cancel": defaultCancelOk,
      "payments settlement/cancel": endingPayments,
      "coupons holds/release": () => ({ ok: true }),
      "inventory holds/release": () => ({ ok: true }),
      "commerce checkout/session": (body: Record<string, unknown>) => ({
        orderId: "order:1",
        phase: body.outcome === "release-checkpoint" && body.checkpoint === "coupon" ? "paid" : "releasing",
      }),
    });
    expect(await cancelCheckout(paidAtCouponCp.runtime, {
      cartKey: KEY, attemptId: "att_1", cartVersion: "v2", idempotencyKey: "k_paid_cp", couponRef: "c_1", inventoryRef: "i_1",
    })).toMatchObject({ status: "conflict", httpStatus: 409, code: "ALREADY_PAID" });
    expect(paidAtCouponCp.sent.map((s) => `${s.plugin}:${s.route}`)).toEqual([
      "commerce:checkout/cancel",
      "payments:settlement/cancel",
      "commerce:checkout/session",
      "coupons:holds/release",
      "commerce:checkout/session",
    ]);

    // 2. Coupon checkpoint conflict -> halts, 0 inventory releases
    const conflictAtCouponCp = mockStore({
      "commerce checkout/cancel": defaultCancelOk,
      "payments settlement/cancel": endingPayments,
      "coupons holds/release": () => ({ ok: true }),
      "inventory holds/release": () => ({ ok: true }),
      "commerce checkout/session": (body: Record<string, unknown>) => {
        if (body.outcome === "release-checkpoint" && body.checkpoint === "coupon") {
          return { ok: false, error: { code: "PAYMENT_IN_FLIGHT" } };
        }
        return { orderId: "order:1", phase: "releasing" };
      },
    });
    expect(await cancelCheckout(conflictAtCouponCp.runtime, {
      cartKey: KEY, attemptId: "att_1", cartVersion: "v2", idempotencyKey: "k_cp_conf", couponRef: "c_1", inventoryRef: "i_1",
    })).toMatchObject({ status: "conflict", httpStatus: 409, code: "PAYMENT_IN_FLIGHT" });
    expect(conflictAtCouponCp.sent.filter((s) => s.plugin === "inventory")).toEqual([]);

    // 3. Coupon release failure -> halts, 0 checkpoints for coupon and 0 inventory releases
    const couponReleaseFails = mockStore({
      "commerce checkout/cancel": defaultCancelOk,
      "payments settlement/cancel": endingPayments,
      "commerce checkout/session": () => ({ orderId: "order:1", phase: "releasing" }),
      "coupons holds/release": () => ({ ok: false }),
      "inventory holds/release": () => ({ ok: true }),
    });
    expect(await cancelCheckout(couponReleaseFails.runtime, {
      cartKey: KEY, attemptId: "att_1", cartVersion: "v2", idempotencyKey: "k_rel_fail", couponRef: "c_1", inventoryRef: "i_1",
    })).toMatchObject({ status: "conflict", httpStatus: 503, code: "PROVIDER_UNAVAILABLE" });
    expect(couponReleaseFails.sent.map((s) => `${s.plugin}:${s.route}`)).toEqual([
      "commerce:checkout/cancel",
      "payments:settlement/cancel",
      "commerce:checkout/session",
      "coupons:holds/release",
    ]);

    // 4. Coupon checkpoint returning early `released` while inventory hold remains is a protocol error -> halts before inventory
    const earlyReleasedAtCouponCp = mockStore({
      "commerce checkout/cancel": defaultCancelOk,
      "payments settlement/cancel": endingPayments,
      "coupons holds/release": () => ({ ok: true }),
      "inventory holds/release": () => ({ ok: true }),
      "commerce checkout/session": (body: Record<string, unknown>) => ({
        orderId: "order:1",
        phase: body.outcome === "release-checkpoint" && body.checkpoint === "coupon" ? "released" : "releasing",
      }),
    });
    expect(await cancelCheckout(earlyReleasedAtCouponCp.runtime, {
      cartKey: KEY, attemptId: "att_1", cartVersion: "v2", idempotencyKey: "k_early_rel", couponRef: "c_1", inventoryRef: "i_1",
    })).toMatchObject({ status: "conflict", httpStatus: 503, code: "PROVIDER_UNAVAILABLE" });
    expect(earlyReleasedAtCouponCp.sent.filter((s) => s.plugin === "inventory")).toEqual([]);
  });

  test("exhaustive 0..30 budget boundaries for fresh cancel (2-hold, 1-hold, 0-hold) and recover mode", async () => {
    const cancelAnswers: Answers = {
      "ship sync": () => ({ ok: true }),
      "commerce checkout/cancel": defaultCancelOk,
      "payments settlement/cancel": () => ({ attemptId: "att_1", orderId: "order:1", lockVersion: 1, outcome: "not-created" }),
      "commerce checkout/session": (body: Record<string, unknown>) => ({
        orderId: "order:1",
        phase: body.outcome === "release-checkpoint" && body.checkpoint === "stock" ? "released" : "releasing",
      }),
      "coupons holds/release": () => ({ ok: true }),
      "inventory holds/release": () => ({ ok: true }),
    };

    // Fresh 2-hold cancel requires 7 work slots: admits 0..20, refuses 21..30 with 0 mutations
    for (let used = 0; used <= 30; used += 1) {
      const store = mockStore(cancelAnswers);
      const outcome = await withBridgeBudget(store.runtime, async () => {
        for (let i = 0; i < used; i += 1) {
          await callPlugin(store.runtime, "ship", "sync", { phase: i < 27 ? "work" : "reserve", body: { i } });
        }
        const before = store.sent.length;
        const res = await cancelCheckout(store.runtime, {
          cartKey: KEY, attemptId: "att_1", cartVersion: "v2", idempotencyKey: `k_2_${used}`,
          couponRef: "c_1", inventoryRef: "i_1",
        });
        return { res, delta: store.sent.slice(before), finalUsed: bridgeUsage(store.runtime)!.used };
      });
      if (used <= 20) {
        expect(outcome.res, `2-hold fresh used=${used}`).toEqual({ status: "released", orderId: "order:1", attemptId: "att_1" });
        expect(outcome.finalUsed).toBe(used + 7);
        expect(outcome.finalUsed).toBeLessThanOrEqual(27);
      } else {
        expect(outcome.res, `2-hold fresh used=${used}`).toMatchObject({ status: "conflict", httpStatus: 503, code: "PROVIDER_UNAVAILABLE" });
        expect(outcome.delta).toEqual([]);
      }
    }

    // Fresh 1-hold cancel requires 5 work slots: admits 0..22, refuses 23..30 with 0 mutations
    const oneHoldAnswers: Answers = {
      ...cancelAnswers,
      "commerce checkout/session": (body: Record<string, unknown>) => ({
        orderId: "order:1",
        phase: body.outcome === "release-checkpoint" && body.checkpoint === "coupon" ? "released" : "releasing",
      }),
    };
    for (let used = 0; used <= 30; used += 1) {
      const store = mockStore(oneHoldAnswers);
      const outcome = await withBridgeBudget(store.runtime, async () => {
        for (let i = 0; i < used; i += 1) {
          await callPlugin(store.runtime, "ship", "sync", { phase: i < 27 ? "work" : "reserve", body: { i } });
        }
        const before = store.sent.length;
        const res = await cancelCheckout(store.runtime, {
          cartKey: KEY, attemptId: "att_1", cartVersion: "v2", idempotencyKey: `k_1_${used}`,
          couponRef: "c_1",
        });
        return { res, delta: store.sent.slice(before) };
      });
      if (used <= 22) {
        expect(outcome.res, `1-hold fresh used=${used}`).toEqual({ status: "released", orderId: "order:1", attemptId: "att_1" });
      } else {
        expect(outcome.res, `1-hold fresh used=${used}`).toMatchObject({ status: "conflict", httpStatus: 503, code: "PROVIDER_UNAVAILABLE" });
        expect(outcome.delta).toEqual([]);
      }
    }

    // Fresh 0-hold cancel requires 3 work slots: admits 0..24, refuses 25..30 with 0 mutations
    const zeroHoldAnswers: Answers = {
      ...cancelAnswers,
      "commerce checkout/session": () => ({ orderId: "order:1", phase: "released" }),
    };
    for (let used = 0; used <= 30; used += 1) {
      const store = mockStore(zeroHoldAnswers);
      const outcome = await withBridgeBudget(store.runtime, async () => {
        for (let i = 0; i < used; i += 1) {
          await callPlugin(store.runtime, "ship", "sync", { phase: i < 27 ? "work" : "reserve", body: { i } });
        }
        const before = store.sent.length;
        const res = await cancelCheckout(store.runtime, {
          cartKey: KEY, attemptId: "att_1", cartVersion: "v2", idempotencyKey: `k_0_${used}`,
        });
        return { res, delta: store.sent.slice(before) };
      });
      if (used <= 24) {
        expect(outcome.res, `0-hold fresh used=${used}`).toEqual({ status: "released", orderId: "order:1", attemptId: "att_1" });
      } else {
        expect(outcome.res, `0-hold fresh used=${used}`).toMatchObject({ status: "conflict", httpStatus: 503, code: "PROVIDER_UNAVAILABLE" });
        expect(outcome.delta).toEqual([]);
      }
    }

    // Recover 2-hold cancel at used=21..22 completes coupon pair without releasing inventory without checkpoint budget
    for (const used of [21, 22]) {
      const store = mockStore(cancelAnswers);
      const outcome = await withBridgeBudget(store.runtime, async () => {
        for (let i = 0; i < used; i += 1) await callPlugin(store.runtime, "ship", "sync", { body: { i } });
        const before = store.sent.length;
        const res = await cancelCheckout(store.runtime, {
          cartKey: KEY, attemptId: "att_1", cartVersion: "v2", idempotencyKey: `k_rec_${used}`,
          op: "recover", couponRef: "c_1", inventoryRef: "i_1",
        });
        return { res, delta: store.sent.slice(before), finalUsed: bridgeUsage(store.runtime)!.used };
      });
      expect(outcome.res).toMatchObject({ status: "conflict", httpStatus: 503, code: "PROVIDER_UNAVAILABLE" });
      expect(outcome.delta.map((s) => `${s.plugin}:${s.route}`)).toEqual([
        "commerce:checkout/cancel",
        "payments:settlement/cancel",
        "commerce:checkout/session",
        "coupons:holds/release",
        "commerce:checkout/session",
      ]);
      expect(outcome.finalUsed).toBeLessThanOrEqual(27);
    }
  });

  test("verifier regressions: Proxy fail-closed, afterPayment tight work budget, paid-observed event delivery at used=20, and reserve vs work lease isolation", async () => {
    // 1. Hostile Proxy traps on checkout or binding fail closed with ATTEMPT_MISMATCH and 0 bridge calls
    const throwingProxy = new Proxy({}, {
      has() { throw new Error("trap has"); },
      get() { throw new Error("trap get"); },
      getOwnPropertyDescriptor() { throw new Error("trap desc"); },
    });
    const proxyCheckoutStore = readyMockStore();
    expect(await startCheckout(proxyCheckoutStore.runtime, {
      cartKey: KEY, checkout: throwingProxy as Record<string, unknown>, ...RETURN_URLS,
    })).toMatchObject({ status: "conflict", httpStatus: 409, code: "ATTEMPT_MISMATCH" });
    expect(proxyCheckoutStore.sent).toEqual([]);

    const proxyBindingStore = readyMockStore();
    expect(await startCheckout(proxyBindingStore.runtime, {
      cartKey: KEY, binding: throwingProxy as never, ...RETURN_URLS,
    })).toMatchObject({ status: "conflict", httpStatus: 409, code: "ATTEMPT_MISMATCH" });
    expect(proxyBindingStore.sent).toEqual([]);

    // 2. afterPayment inside startCheckout keeps fenceLease until settled, draws for final read-back, and catches budget exhaustion cleanly
    // First warm askPayments handshake cache on a separate call, then run at used=21 (6 work slots left:
    // checkout/host + addons/start + settlement/start(paid) + settlement/verify + financial-event/ack? -> let's test review without events = 5 calls -> 21+5=26 <= 27, AND with 1 more call hitting budget)
    const afterPayOk = readyMockStore({
      "ship sync": () => ({ ok: true }),
      "payments settlement/start": () => ({ attemptId: "att_1", orderId: "order:1", lockVersion: 1, outcome: "review", session: null }),
      "payments settlement/verify": () => ({ attemptId: "att_1", orderId: "order:1", lockVersion: 1, outcome: "review", session: null, more: false, events: [] }),
    });
    const tightOk = await withBridgeBudget(afterPayOk.runtime, async () => {
      // Call 1: handshake verify; calls 2..22: ship sync -> 22 work calls used (5 remaining: host, addons/start, settlement/start, settlement/verify, final lockCheckout)
      await callPlugin(afterPayOk.runtime, "payments", "settlement/verify", { body: { attemptId: "dinkus-host:handshake" } });
      for (let i = 0; i < 21; i += 1) await callPlugin(afterPayOk.runtime, "ship", "sync", { body: { i } });
      return startCheckout(afterPayOk.runtime, { cartKey: KEY, ...RETURN_URLS });
    });
    expect(tightOk).toEqual({ status: "pending", orderId: "order:1", code: "PAYMENT_REVIEW" });

    // At 23 work calls used (4 remaining), afterPayment's settleAttempt exhausts work budget and startCheckout catches cleanly (never rejects)
    const afterPayExhaust = readyMockStore({
      "ship sync": () => ({ ok: true }),
      "payments settlement/start": () => ({ attemptId: "att_1", orderId: "order:1", lockVersion: 1, outcome: "review", session: null }),
      "payments settlement/verify": () => ({ attemptId: "att_1", orderId: "order:1", lockVersion: 1, outcome: "review", session: null, more: false, events: [] }),
    });
    const tightExhaust = await withBridgeBudget(afterPayExhaust.runtime, async () => {
      for (let i = 0; i < 23; i += 1) await callPlugin(afterPayExhaust.runtime, "ship", "sync", { body: { i } });
      return startCheckout(afterPayExhaust.runtime, { cartKey: KEY, ...RETURN_URLS });
    });
    expect(tightExhaust).toEqual({ status: "pending", orderId: "order:1", code: "BRIDGE_BUDGET_WORK_EXCEEDED" });

    // 3. paid-observed at used=20 releases remaining cancelLease slots before deliverEvents so financial-event + settlement/ack succeed
    const paidObservedStore = mockStore({
      "ship sync": () => ({ ok: true }),
      "commerce checkout/cancel": defaultCancelOk,
      "payments settlement/cancel": () => ({ outcome: "paid-observed", orderId: "order:1", events: [event(1)] }),
      "commerce checkout/financial-event": (body) => recorded(body as { evidence: { orderId: string } }),
      "payments settlement/ack": () => ({ ok: true }),
    });
    const paidObsRes = await withBridgeBudget(paidObservedStore.runtime, async () => {
      for (let i = 0; i < 20; i += 1) await callPlugin(paidObservedStore.runtime, "ship", "sync", { body: { i } });
      const before = paidObservedStore.sent.length;
      const res = await cancelCheckout(paidObservedStore.runtime, {
        cartKey: KEY, attemptId: "att_1", cartVersion: "v2", idempotencyKey: "k_paid_20",
        couponRef: "c_1", inventoryRef: "i_1",
      });
      return { res, delta: paidObservedStore.sent.slice(before) };
    });
    expect(paidObsRes.res).toMatchObject({ status: "conflict", httpStatus: 409, code: "ALREADY_PAID" });
    expect(paidObsRes.delta.map((s) => `${s.plugin}:${s.route}`)).toEqual([
      "commerce:checkout/cancel",
      "payments:settlement/cancel",
      "commerce:checkout/financial-event",
      "payments:settlement/ack",
    ]);

    // 4. Reserve calls cannot steal active work lease slots (workUsed=25, leasedWork=2)
    const reserveIsoStore = mockStore({
      "ship sync": () => ({ ok: true }),
      "coupons holds/release": () => ({ ok: true }),
    });
    await withBridgeBudget(reserveIsoStore.runtime, async () => {
      for (let i = 0; i < 25; i += 1) await callPlugin(reserveIsoStore.runtime, "ship", "sync", { body: { i } });
      const lease = tryLeaseWork(reserveIsoStore.runtime, 2);
      expect(lease).not.toBeNull();
      // Unleased work call is blocked while 2 slots are leased
      await expect(callPlugin(reserveIsoStore.runtime, "ship", "sync", { body: { unleased: true } }))
        .rejects.toThrow(/^BRIDGE_BUDGET_WORK_EXCEEDED/);
      // Up to 3 reserve calls succeed without stealing the 2 leased work slots
      for (let r = 0; r < 3; r += 1) {
        expect(await callPlugin(reserveIsoStore.runtime, "coupons", "holds/release", { phase: "reserve", body: { r } }))
          .toEqual({ ok: true, data: { ok: true } });
      }
      await expect(callPlugin(reserveIsoStore.runtime, "coupons", "holds/release", { phase: "reserve", body: { r: 3 } }))
        .rejects.toThrow(/^BRIDGE_BUDGET_EXCEEDED/);
      // Both leased work calls still succeed (workUsed reaches 27, total reaches 30)
      lease!.draw(1);
      expect(await callPlugin(reserveIsoStore.runtime, "ship", "sync", { body: { leased: 1 } }))
        .toEqual({ ok: true, data: { ok: true } });
      lease!.draw(1);
      expect(await callPlugin(reserveIsoStore.runtime, "ship", "sync", { body: { leased: 2 } }))
        .toEqual({ ok: true, data: { ok: true } });
      expect(bridgeUsage(reserveIsoStore.runtime)).toEqual({ used: 30, workLimit: 27, reserveLimit: 3, totalLimit: 30 });
    });
  });
});

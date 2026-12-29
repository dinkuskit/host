import { courierScheduled } from "@dinkuskit/courier/store";
import { emdashRuntime, withBridgeBudget, type RunWithRuntime } from "./call.ts";
import {
  cancelCheckout, pinHolds, releaseHolds, settleCheckout, startCheckout, submitPayment,
  type CancelCheckoutInput, type CancelCheckoutResult, type HoldOperationInput, type HoldOperationResult,
  type SettleCheckoutResult, type StartCheckoutInput, type StartCheckoutResult,
  type SubmitPaymentInput, type SubmitPaymentResult,
} from "./checkout-start.ts";
import { healthUnknown, readCommerceCapabilities, readHostHealth, readUnlockedCapabilities, type HostHealth, type UnlockedCapabilities } from "./handshake.ts";
import { createMinute, type EmDashScheduled, type Minute, type Scheduled } from "./reconcile.ts";
import { handleWebhook } from "./webhook.ts";

export {
  ACCEPT_UI_DESCRIPTORS, ACCEPT_UI_SCRIPT_URLS, BRIDGE_BUDGET, CAPABILITY_ROUTES,
  CHECKOUT_ERROR_PRECEDENCE, CHECKOUT_ERROR_STATUS, PAY_PAGE_PATH, PLUGIN_IDS,
  RESERVED_CHECKOUT_BINDING_KEYS, isCheckoutErrorCode, isMoneyAmount, pickCheckoutError, readCheckoutBinding,
} from "./contract.ts";
export { bridgeUsage, tryLeaseWork, withBridgeBudget } from "./call.ts";
export { readTrustedReturnOrigin, visitorIp } from "./request.ts";
export { createStoreServices } from "./services.ts";
export type {
  AcceptUiConfig, CancelCheckoutInput, CancelCheckoutResult, CheckoutConflict,
  HoldOperationInput, HoldOperationResult, SettleCheckoutResult, StartCheckoutInput, StartCheckoutResult,
  SubmitPaymentInput, SubmitPaymentResult,
} from "./checkout-start.ts";
export { readCommerceCapabilities };
export type {
  AcceptUiDescriptor, AllowedPlugin, AllowedRoute, CapabilityPlugin, CapabilityRoute,
  CheckoutBindingInput, CheckoutErrorCode, CheckoutInstrument, MoneyAmount, PinnedHoldRefs,
  ReservedCheckoutBindingKey,
} from "./contract.ts";
export type { BudgetPhase, BridgeBudgetLimits, BridgeBudgetUsage, WorkLease } from "./call.ts";
export type { CommerceCapabilities, HostBanner, HostCode, HostHealth, HostReadiness, HostState, HostWarning, UnlockedCapabilities } from "./handshake.ts";
export type { StoreServiceResolver, StoreServices } from "./services.ts";

export interface StoreHostOptions {
  /** `createScheduledHandler()` from `@emdash-cms/cloudflare/worker`. */
  emdashScheduled: EmDashScheduled;
  /** For tests: stands in for `withEmDashRuntime` from `emdash/middleware`. */
  withEmDashRuntime?: RunWithRuntime;
}

export interface StoreHost {
  /** The Worker's `scheduled()`: EmDash's own work, then payments, Ship and the courier. */
  scheduled: Scheduled<Promise<void>>;
  /** Answers a payment provider's notice, or null when the request is for the site. */
  webhook(request: Request, env?: unknown, ctx?: Minute): Promise<Response> | null;
  /** Takes the shopper's cart to its payment page. Also run it on every visit to `PAY_PAGE_PATH`. */
  startCheckout(input: StartCheckoutInput): Promise<StartCheckoutResult>;
  /** Records the payment of a shopper who came back. */
  settleCheckout(input: Pick<StartCheckoutInput, "cartKey">): Promise<SettleCheckoutResult>;
  /** Cancels an open unpaid attempt and releases pinned holds once Payments confirms terminal unpaid. */
  cancelCheckout(input: CancelCheckoutInput): Promise<CancelCheckoutResult>;
  /** Submits an Authorize.net AcceptUI.js `opaqueData` nonce for an open attempt. */
  submitPayment(input: SubmitPaymentInput): Promise<SubmitPaymentResult>;
  /** Pins exact coupon and inventory holds before payment issuance. */
  pinHolds(input: HoldOperationInput): Promise<HoldOperationResult>;
  /** Releases pinned coupon and inventory holds idempotently by stable operation key. */
  releaseHolds(input: HoldOperationInput): Promise<HoldOperationResult>;
  /** Probes optional capability doors across payments, coupons, and inventory. */
  capabilities(): Promise<UnlockedCapabilities>;
  /** Whether checkout is open and what the owner should fix. */
  health(): Promise<HostHealth>;
}

const unavailable = { status: "pending", orderId: null, code: "STORE_UNAVAILABLE" } as const;
const providerUnavailable = {
  status: "conflict",
  httpStatus: 503,
  code: "PROVIDER_UNAVAILABLE",
  attemptId: null,
  cartVersion: null,
  retryAfterSeconds: 5,
  retryGuidance: "The payment provider could not be reached. Wait a moment and check status before retrying.",
} as const;

/** The store Worker's own code between Commerce, Payments, Ship and Courier. */
export function createStoreHost({ emdashScheduled, withEmDashRuntime: run = emdashRuntime }: StoreHostOptions): StoreHost {
  return {
    scheduled: createMinute({ run, emdashScheduled, courierScheduled }),
    webhook: (request, _env, ctx) => handleWebhook(run, request, ctx),
    startCheckout: (input) => run((runtime) => startCheckout(runtime, input)).catch((error: unknown) => {
      // That one is the store's own mistake. Anything else is a moment without a database.
      if (error instanceof Error && error.message.startsWith("BAD_RETURN_URL")) throw error;
      return unavailable;
    }),
    settleCheckout: (input) => run((runtime) => settleCheckout(runtime, input)).catch(() => unavailable),
    cancelCheckout: (input) => run((runtime) => cancelCheckout(runtime, input)).catch(() => providerUnavailable),
    submitPayment: (input) => run((runtime) => submitPayment(runtime, input)).catch(() => providerUnavailable),
    pinHolds: (input) => run((runtime) => withBridgeBudget(runtime, () => pinHolds(runtime, input)))
      .catch(() => ({ ok: false, coupons: "failed", inventory: "failed", code: "CALL_FAILED" })),
    releaseHolds: (input) => run((runtime) => withBridgeBudget(runtime, () => releaseHolds(runtime, input)))
      .catch(() => ({ ok: false, coupons: "failed", inventory: "failed", code: "CALL_FAILED" })),
    capabilities: () => run((runtime) => Promise.resolve(readUnlockedCapabilities(runtime))).catch(() => ({
      active: false,
      commerceCancel: false,
      cancel: false,
      acceptUiSubmit: false,
      couponHolds: false,
      inventoryHolds: false,
      missing: ["host:unavailable"],
    })),
    health: () => run((runtime) => readHostHealth(runtime)).catch(() => healthUnknown()),
  };
}

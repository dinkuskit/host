import { courierScheduled } from "@dinkuskit/courier/store";
import { emdashRuntime, withBridgeBudget, type RunWithRuntime } from "./call.ts";
import {
  cancelCheckout, checkInventoryAvailability, consumeInventoryHold, pinHolds, releaseHolds,
  settleCheckout, startCheckout, submitPayment,
  type CancelCheckoutInput, type CancelCheckoutResult,
  type CheckInventoryAvailabilityInput, type CheckInventoryAvailabilityResult,
  type ConsumeInventoryHoldInput, type ConsumeInventoryHoldResult,
  type HoldOperationInput, type HoldOperationResult,
  type SettleCheckoutResult, type StartCheckoutInput, type StartCheckoutResult,
  type SubmitPaymentInput, type SubmitPaymentResult,
} from "./checkout-start.ts";
import {
  healthUnknown, probeCommerceCapabilities, probeUnlockedCapabilities,
  readCommerceCapabilities, readHostHealth,
  type HostHealth, type UnlockedCapabilities,
} from "./handshake.ts";
import {
  SHOPPER_INVENTORY_ERROR_CODE, SHOPPER_INVENTORY_ERROR_MESSAGE, withInventoryContext,
  type InventoryEngineResolver, type InventoryHoldEngine,
} from "./inventory-engine.ts";
import { createMinute, type EmDashScheduled, type Minute, type Scheduled } from "./reconcile.ts";
import { handleWebhook } from "./webhook.ts";

export {
  ACCEPT_UI_DESCRIPTORS, ACCEPT_UI_SCRIPT_URLS, BRIDGE_BUDGET, CAPABILITY_ROUTES,
  CHECKOUT_ERROR_PRECEDENCE, CHECKOUT_ERROR_STATUS, PAY_PAGE_PATH, PLUGIN_IDS,
  RESERVED_CHECKOUT_BINDING_KEYS, isCheckoutErrorCode, isMoneyAmount, pickCheckoutError, readCheckoutBinding,
} from "./contract.ts";
export { bridgeUsage, tryLeaseWork, withBridgeBudget } from "./call.ts";
export {
  probeInventoryEngine, SHOPPER_INVENTORY_ERROR_CODE, SHOPPER_INVENTORY_ERROR_MESSAGE,
} from "./inventory-engine.ts";
export { readTrustedReturnOrigin, visitorIp } from "./request.ts";
export { createStoreServices } from "./services.ts";
export { checkInventoryAvailability, consumeInventoryHold };
export type {
  AcceptUiConfig, CancelCheckoutInput, CancelCheckoutResult, CheckInventoryAvailabilityInput,
  CheckInventoryAvailabilityResult, CheckoutConflict, ConsumeInventoryHoldInput, ConsumeInventoryHoldResult,
  HoldOperationInput, HoldOperationResult, SettleCheckoutResult, StartCheckoutInput, StartCheckoutResult,
  SubmitPaymentInput, SubmitPaymentResult,
} from "./checkout-start.ts";
export { probeCommerceCapabilities, probeUnlockedCapabilities, readCommerceCapabilities };
export type {
  AcceptUiDescriptor, AllowedPlugin, AllowedRoute, CapabilityPlugin, CapabilityRoute,
  CheckoutBindingInput, CheckoutErrorCode, CheckoutInstrument, MoneyAmount, PinnedHoldRefs,
  ReservedCheckoutBindingKey,
} from "./contract.ts";
export type { BudgetPhase, BridgeBudgetLimits, BridgeBudgetUsage, HostRuntime, WorkLease } from "./call.ts";
export type { CommerceCapabilities, HostBanner, HostCode, HostHealth, HostReadiness, HostState, HostWarning, UnlockedCapabilities } from "./handshake.ts";
export type {
  InventoryAvailabilityInput, InventoryAvailabilityItem, InventoryAvailabilityResult,
  InventoryCapabilitiesInput, InventoryCapabilitiesResult, InventoryConsumeInput, InventoryConsumeResult,
  InventoryContext, InventoryEngineDiagnostic, InventoryEngineErrorCode, InventoryEngineProbe,
  InventoryEngineResolver, InventoryEngineStatus, InventoryHoldEngine, InventoryHoldLine,
  InventoryPinInput, InventoryPinResult, InventoryReleaseInput, InventoryReleaseResult,
  ShopperInventoryError,
} from "./inventory-engine.ts";
export type { StoreServiceResolver, StoreServices } from "./services.ts";

export interface StoreHostOptions {
  /** `createScheduledHandler()` from `@emdash-cms/cloudflare/worker`. */
  emdashScheduled: EmDashScheduled;
  /** For tests: stands in for `withEmDashRuntime` from `emdash/middleware`. */
  withEmDashRuntime?: RunWithRuntime;
  /** Optional Store Worker inventory hold engine (Alternative 2 SQLite Durable Object adapter). */
  inventoryEngine?: InventoryHoldEngine | null;
  /** Optional per-request/per-env resolver for the Store Worker inventory hold engine. */
  resolveInventoryEngine?: InventoryEngineResolver;
  /**
   * When true, missing, unbound, inactive, or unhealthy `inventoryEngine` fails closed even without an `inventoryRef`.
   * Defaults to true when `resolveInventoryEngine` is provided unless explicitly set to false.
   */
  requireInventoryEngine?: boolean;
}

export interface StoreHost {
  /** The Worker's `scheduled()`: EmDash's own work, then payments, Ship and the courier. */
  scheduled: Scheduled<Promise<void>>;
  /** Answers a payment provider's notice, or null when the request is for the site. */
  webhook(request: Request, env?: unknown, ctx?: Minute): Promise<Response> | null;
  /** Takes the shopper's cart to its payment page. Also run it on every visit to `PAY_PAGE_PATH`. */
  startCheckout(input: StartCheckoutInput): Promise<StartCheckoutResult>;
  /** Records the payment of a shopper who came back. */
  settleCheckout(input: Pick<StartCheckoutInput, "cartKey" | "env">): Promise<SettleCheckoutResult>;
  /** Cancels an open unpaid attempt and releases pinned holds once Payments confirms terminal unpaid. */
  cancelCheckout(input: CancelCheckoutInput): Promise<CancelCheckoutResult>;
  /** Submits an Authorize.net AcceptUI.js `opaqueData` nonce for an open attempt. */
  submitPayment(input: SubmitPaymentInput): Promise<SubmitPaymentResult>;
  /** Pins exact coupon and inventory holds before payment issuance. */
  pinHolds(input: HoldOperationInput): Promise<HoldOperationResult>;
  /** Releases pinned coupon and inventory holds idempotently by stable operation key. */
  releaseHolds(input: HoldOperationInput): Promise<HoldOperationResult>;
  /** Consumes a pinned inventory hold via the Store Worker inventory engine after payment confirmation. */
  consumeInventoryHold(input: ConsumeInventoryHoldInput): Promise<ConsumeInventoryHoldResult>;
  /** Queries tracked SKU availability via the Store Worker inventory engine (fails closed when unbound/unhealthy). */
  checkInventoryAvailability(input: CheckInventoryAvailabilityInput): Promise<CheckInventoryAvailabilityResult>;
  /** Probes optional capability doors across payments, coupons, and inventory (including Store Worker inventory engine). */
  capabilities(options?: { env?: unknown }): Promise<UnlockedCapabilities>;
  /** Whether checkout is open and what the owner should fix. */
  health(options?: { env?: unknown }): Promise<HostHealth>;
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
const inventoryUnavailable = {
  ok: false,
  code: "INVENTORY_ENGINE_UNHEALTHY",
  shopperCode: SHOPPER_INVENTORY_ERROR_CODE,
  shopperMessage: SHOPPER_INVENTORY_ERROR_MESSAGE,
} as const;

/** The store Worker's own code between Commerce, Payments, Ship and Courier. */
export function createStoreHost({
  emdashScheduled,
  withEmDashRuntime: run = emdashRuntime,
  inventoryEngine,
  resolveInventoryEngine,
  requireInventoryEngine,
}: StoreHostOptions): StoreHost {
  const hasInventoryConfig =
    inventoryEngine !== undefined || resolveInventoryEngine !== undefined || requireInventoryEngine !== undefined;
  const withInventory = (env?: unknown): RunWithRuntime => (work) => {
    if (!hasInventoryConfig && env === undefined) return run(work);
    return withInventoryContext(
      { inventoryEngine, resolveInventoryEngine, requireInventoryEngine, env },
      () => run(work),
    );
  };
  const minute = createMinute({ run, emdashScheduled, courierScheduled });
  return {
    scheduled: (controller, env, ctx) => (
      hasInventoryConfig || env !== undefined
        ? withInventoryContext(
            { inventoryEngine, resolveInventoryEngine, requireInventoryEngine, env },
            () => minute(controller, env, ctx),
          )
        : minute(controller, env, ctx)
    ),
    webhook: (request, env, ctx) => handleWebhook(withInventory(env), request, ctx),
    startCheckout: (input) => withInventory(input?.env)((runtime) => startCheckout(runtime, input)).catch((error: unknown) => {
      // That one is the store's own mistake. Anything else is a moment without a database.
      if (error instanceof Error && error.message.startsWith("BAD_RETURN_URL")) throw error;
      return unavailable;
    }),
    settleCheckout: (input) => withInventory(input?.env)((runtime) => settleCheckout(runtime, input)).catch(() => unavailable),
    cancelCheckout: (input) => withInventory(input?.env)((runtime) => cancelCheckout(runtime, input)).catch(() => providerUnavailable),
    submitPayment: (input) => withInventory(input?.env)((runtime) => submitPayment(runtime, input)).catch(() => providerUnavailable),
    pinHolds: (input) => withInventory(input?.env)((runtime) => withBridgeBudget(runtime, () => pinHolds(runtime, input)))
      .catch(() => ({ ok: false, coupons: "failed", inventory: "failed", code: "CALL_FAILED" })),
    releaseHolds: (input) => withInventory(input?.env)((runtime) => withBridgeBudget(runtime, () => releaseHolds(runtime, input)))
      .catch(() => ({ ok: false, coupons: "failed", inventory: "failed", code: "CALL_FAILED" })),
    consumeInventoryHold: (input) => withInventory(input?.env)((runtime) => consumeInventoryHold(runtime, input))
      .catch(() => inventoryUnavailable),
    checkInventoryAvailability: (input) => withInventory(input?.env)((runtime) => checkInventoryAvailability(runtime, input))
      .catch(() => inventoryUnavailable),
    capabilities: (options) => withInventory(options?.env)((runtime) => probeUnlockedCapabilities(runtime)).catch(() => ({
      active: false,
      commerceCancel: false,
      cancel: false,
      acceptUiSubmit: false,
      couponHolds: false,
      inventoryHolds: false,
      missing: ["host:unavailable"],
    })),
    health: (options) => withInventory(options?.env)((runtime) => readHostHealth(runtime)).catch(() => healthUnknown()),
  };
}

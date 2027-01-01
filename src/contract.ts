/**
 * What the store's own code may say to its plugins, and to nobody else. Every
 * plugin id and route the host uses is written here; a request can never name one.
 */

/** The version of the messages between the host, Commerce and Payments (Commerce's docs/contracts/host-seam.md). */
export const HOST_CONTRACT = 1;

/**
 * `r_` and the first 16 base32 characters of SHA-256(publisher DID, newline, slug): the id EmDash gives a Registry plugin.
 * A beta store installs Commerce, Payments and Ship from their `-beta` listings, so they run under other ids there.
 */
const STABLE_PLUGIN_IDS = Object.freeze({
  commerce: "r_gshdrqaldna3r7sn", // dinkus-commerce
  payments: "r_3brsc2on3bu673rn", // dinkus-payments
  email: "r_u4r5iuhb2q7onxac",
  ship: "r_ehdlg5cxkb3ffqvr", // dinkus-ship
  tax: "r_mzfpqg3qrtx5yhul",
  coupons: "r_7cua2iofljiwi4na",
  inventory: "r_vtchg6pu25oczbt6", // dinkus-inventory
} as const);
export type HostPlugin = keyof typeof STABLE_PLUGIN_IDS;
export type PluginIds = Readonly<Record<HostPlugin, string>>;

/** The reviewed ids of each operator build profile (`DINKUS_COMMERCE_PROFILE`). No request can pick one. */
export const PLUGIN_ID_PROFILES = Object.freeze({
  stable: STABLE_PLUGIN_IDS,
  beta: Object.freeze({
    ...STABLE_PLUGIN_IDS,
    commerce: "r_fjzjvld3ssb4j63o", // dinkus-commerce-beta
    payments: "r_sffx6l4z6mpqliki", // dinkus-payments-beta
    ship: "r_nhb4yqdnowdmkxyu", // dinkus-ship-beta
  } as const),
}) satisfies Readonly<Record<string, PluginIds>>;
export type CommerceProfile = keyof typeof PLUGIN_ID_PROFILES;

/** Vite's `define` in the store's server and Worker bundles (the starter's commerceProfileDefine). */
declare const __DINKUS_COMMERCE_PROFILE__: string | undefined;

/**
 * The store's build profile: the one Vite defines into the bundle, or, where nothing is bundled (Node scripts and
 * tests), the operator's `DINKUS_COMMERCE_PROFILE`. Unset is stable; anything but stable or beta fails closed.
 */
export function selectedCommerceProfile(): CommerceProfile {
  const name = typeof __DINKUS_COMMERCE_PROFILE__ === "undefined"
    ? (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.DINKUS_COMMERCE_PROFILE
    : __DINKUS_COMMERCE_PROFILE__;
  if (name === undefined) return "stable";
  if (name !== "stable" && name !== "beta") throw new Error("Invalid DINKUS_COMMERCE_PROFILE; expected stable or beta");
  return name;
}

/**
 * The ids this store calls its plugins by, for its build profile. Each one is looked up when read, so a Node config that
 * sets the profile after importing this still gets its own; a bundle's profile never changes.
 */
export const PLUGIN_IDS: PluginIds = Object.freeze(Object.defineProperties({} as PluginIds, Object.fromEntries(
  (Object.keys(STABLE_PLUGIN_IDS) as HostPlugin[]).map((plugin) => [plugin, {
    enumerable: true,
    get: () => PLUGIN_ID_PROFILES[selectedCommerceProfile()][plugin],
  }]),
)));

/** The private doors the host calls with nobody signed in. All take POST and refuse a call that carries a person. */
export const STORE_ROUTES = Object.freeze({
  commerce: Object.freeze(["checkout/host", "checkout/addons/start", "checkout/session", "checkout/financial-event", "fulfillment"] as const),
  payments: Object.freeze([
    "settlement/start", "settlement/verify", "settlement/webhook", "settlement/reverse", "settlement/reconcile", "settlement/ack",
  ] as const),
  ship: Object.freeze(["sync"] as const),
});
export type StorePlugin = keyof typeof STORE_ROUTES;
export type StoreRoute<P extends StorePlugin = StorePlugin> = (typeof STORE_ROUTES)[P][number];

/**
 * Optional capability doors used by unlocked checkout, AcceptUI.js submission, and pinned holds.
 * Checked via capability attestation rather than `STORE_ROUTES` so pre-upgrade plugin releases stay compatible.
 */
export const CAPABILITY_ROUTES = Object.freeze({
  commerce: Object.freeze(["checkout/cancel"] as const),
  payments: Object.freeze(["settlement/cancel", "settlement/submit"] as const),
  coupons: Object.freeze(["holds/pin", "holds/release"] as const),
  inventory: Object.freeze(["holds/pin", "holds/release"] as const),
});
export type CapabilityPlugin = keyof typeof CAPABILITY_ROUTES;
export type CapabilityRoute<P extends CapabilityPlugin = CapabilityPlugin> = (typeof CAPABILITY_ROUTES)[P][number];
export type AllowedPlugin = StorePlugin | CapabilityPlugin;
export type AllowedRoute<P extends AllowedPlugin = AllowedPlugin> =
  | (P extends StorePlugin ? StoreRoute<P> : never)
  | (P extends CapabilityPlugin ? CapabilityRoute<P> : never);

/** Allowlisted Authorize.net AcceptUI.js SAQ-A lightbox script URLs by account mode. */
export const ACCEPT_UI_SCRIPT_URLS = Object.freeze({
  live: "https://js.authorize.net/v3/AcceptUI.js",
  test: "https://jstest.authorize.net/v3/AcceptUI.js",
} as const);

/** Allowlisted Authorize.net opaqueData descriptors accepted by `settlement/submit`. */
export const ACCEPT_UI_DESCRIPTORS = Object.freeze([
  "COMMON.ACCEPT.INAPP.PAYMENT",
  "COMMON.APPLE.INAPP.PAYMENT",
] as const);
export type AcceptUiDescriptor = (typeof ACCEPT_UI_DESCRIPTORS)[number];

/** Per-route host-bridge call budget: 27 calls for work + 3 reserved for checkpointing/release/response. */
export const BRIDGE_BUDGET = Object.freeze({ work: 27, reserve: 3, total: 30 } as const);

/** Closed checkout conflict/error HTTP status table (no 202/410/422 tier). */
export const CHECKOUT_ERROR_STATUS = Object.freeze({
  ALREADY_PAID: 409,
  ATTEMPT_MISMATCH: 409,
  PAYMENT_IN_FLIGHT: 409,
  CANCEL_IN_PROGRESS: 409,
  CHECKOUT_FROZEN: 409,
  PAYMENT_HELD: 409,
  COUPON_WINDOW_TOO_SHORT: 409,
  INVENTORY_ENGINE_UNBOUND: 503,
  INVENTORY_ENGINE_UNHEALTHY: 503,
  PROVIDER_UNAVAILABLE: 503,
} as const);
export type CheckoutErrorCode = keyof typeof CHECKOUT_ERROR_STATUS;

/** Overlapping conflict precedence order, highest first. */
export const CHECKOUT_ERROR_PRECEDENCE = Object.freeze([
  "ALREADY_PAID",
  "ATTEMPT_MISMATCH",
  "PAYMENT_IN_FLIGHT",
  "CANCEL_IN_PROGRESS",
  "CHECKOUT_FROZEN",
  "PAYMENT_HELD",
  "COUPON_WINDOW_TOO_SHORT",
  "INVENTORY_ENGINE_UNBOUND",
  "INVENTORY_ENGINE_UNHEALTHY",
  "PROVIDER_UNAVAILABLE",
] as const satisfies readonly CheckoutErrorCode[]);

export function isCheckoutErrorCode(value: unknown): value is CheckoutErrorCode {
  return typeof value === "string" && Object.hasOwn(CHECKOUT_ERROR_STATUS, value);
}

/** Returns the highest-precedence error code from a list of checkout error codes. */
export function pickCheckoutError(codes: readonly CheckoutErrorCode[]): CheckoutErrorCode {
  for (const candidate of CHECKOUT_ERROR_PRECEDENCE) {
    if (codes.includes(candidate)) return candidate;
  }
  return "PROVIDER_UNAVAILABLE";
}

/** Bound POST parameters required on start, continue, and cancel under unlocked checkout. */
export type CheckoutInstrument = "stripe" | "accept_ui" | "accept_hosted";
export interface PinnedHoldRefs {
  couponRef?: string;
  stockRef?: string;
}
export interface MoneyAmount {
  currency: string;
  minor: string;
}
export interface CheckoutBindingInput {
  expectedAttemptId: string | null;
  expectedCartVersion: string | null;
  idempotencyKey: string;
  displayedTotal?: string;
  instrument?: CheckoutInstrument;
  couponDeadlineAt?: number;
  pinnedHolds?: PinnedHoldRefs;
}

export function isMoneyAmount(value: unknown): value is MoneyAmount {
  return isRecord(value) && isText(value.currency, 8) && /^[A-Z]{3}$/.test(value.currency) &&
    isText(value.minor, 18) && /^\d{1,18}$/.test(value.minor);
}

/** Canonical 7 keys reserved exclusively for `input.binding` (D2); forbidden as own properties on `input.checkout`. */
export const RESERVED_CHECKOUT_BINDING_KEYS = Object.freeze([
  "expectedAttemptId",
  "expectedCartVersion",
  "idempotencyKey",
  "displayedTotal",
  "instrument",
  "couponDeadlineAt",
  "pinnedHolds",
] as const);
export type ReservedCheckoutBindingKey = (typeof RESERVED_CHECKOUT_BINDING_KEYS)[number];

const INSTRUMENTS = new Set<unknown>(["stripe", "accept_ui", "accept_hosted"] satisfies CheckoutInstrument[]);

/** Validates a bound checkout POST payload strictly; returns null on any missing, explicit undefined, or contradictory field. */
export function readCheckoutBinding(value: unknown, { requireDisplayedTotal = false } = {}): CheckoutBindingInput | null {
  if (!isRecord(value)) return null;
  try {
    const expectedAttemptId = value.expectedAttemptId;
    const expectedCartVersion = value.expectedCartVersion;
    const idempotencyKey = value.idempotencyKey;
    const displayedTotal = value.displayedTotal;
    const instrument = value.instrument;
    const couponDeadlineAt = value.couponDeadlineAt;
    const pinnedHolds = value.pinnedHolds;

    const readFields: Record<ReservedCheckoutBindingKey, unknown> = {
      expectedAttemptId,
      expectedCartVersion,
      idempotencyKey,
      displayedTotal,
      instrument,
      couponDeadlineAt,
      pinnedHolds,
    };
    for (const key of RESERVED_CHECKOUT_BINDING_KEYS) {
      if (Object.hasOwn(value, key) && readFields[key] === undefined) return null;
    }

    if (expectedAttemptId !== null && (!isText(expectedAttemptId, 200) || expectedAttemptId.trim().length === 0)) return null;
    if (expectedCartVersion !== null && (!isText(expectedCartVersion, 200) || expectedCartVersion.trim().length === 0)) return null;
    if (!isText(idempotencyKey, 200) || idempotencyKey.trim().length === 0) return null;
    if (displayedTotal !== undefined) {
      if (!isText(displayedTotal, 64) || displayedTotal.trim().length === 0) return null;
    } else if (requireDisplayedTotal) {
      return null;
    }
    if (instrument !== undefined && !INSTRUMENTS.has(instrument)) return null;
    if (couponDeadlineAt !== undefined && (typeof couponDeadlineAt !== "number" || !Number.isSafeInteger(couponDeadlineAt) || couponDeadlineAt < 0)) {
      return null;
    }
    let normalizedHolds: PinnedHoldRefs | undefined;
    if (pinnedHolds !== undefined) {
      if (!isRecord(pinnedHolds)) return null;
      const couponRef = pinnedHolds.couponRef;
      const stockRef = pinnedHolds.stockRef;
      if (Object.hasOwn(pinnedHolds, "couponRef") && couponRef === undefined) return null;
      if (Object.hasOwn(pinnedHolds, "stockRef") && stockRef === undefined) return null;
      if (couponRef !== undefined && (!isText(couponRef, 200) || couponRef.trim().length === 0)) return null;
      if (stockRef !== undefined && (!isText(stockRef, 200) || stockRef.trim().length === 0)) return null;
      normalizedHolds = {
        ...(couponRef !== undefined ? { couponRef } : {}),
        ...(stockRef !== undefined ? { stockRef } : {}),
      };
    }
    // Initial issuance (`expectedAttemptId: null`) cannot carry frozen attempt references (D3).
    if (expectedAttemptId === null) {
      if (couponDeadlineAt !== undefined) return null;
      if (normalizedHolds !== undefined && (normalizedHolds.couponRef !== undefined || normalizedHolds.stockRef !== undefined)) {
        return null;
      }
    }
    return {
      expectedAttemptId,
      expectedCartVersion,
      idempotencyKey,
      ...(displayedTotal !== undefined ? { displayedTotal } : {}),
      ...(instrument !== undefined ? { instrument: instrument as CheckoutInstrument } : {}),
      ...(couponDeadlineAt !== undefined ? { couponDeadlineAt } : {}),
      ...(normalizedHolds !== undefined ? { pinnedHolds: normalizedHolds } : {}),
    };
  } catch {
    return null;
  }
}

/** Commerce's reads behind the MCP tools. `orders` also takes writes, so call.ts writes its whole body itself. */
export const READ_ROUTES = Object.freeze({
  catalogList: "catalog/public",
  catalogShow: "catalog/public/item",
  orders: "orders",
} as const);

/** Both plugins hold the same key ring in this encrypted setting (D10). */
export const HOST_PROOF_KEY_SETTING = "host_proof_key";
/** Payments' encrypted setting with the provider keys. No Payments route names the account, so the host reads it here. */
export const PROVIDER_KEYS_SETTING = "provider_keys";

/** The addresses Payments registers with each provider, and the only signature headers passed on. */
export const WEBHOOK_PATHS = Object.freeze({
  "/webhooks/payments/stripe": Object.freeze(["stripe-signature"] as const),
  "/webhooks/payments/authorize-net": Object.freeze(["x-anet-signature", "x-anet-notification-id"] as const),
});
export const WEBHOOK_MAX_BYTES = 256 * 1024;

/**
 * Where the store posts Authorize.net's form token from. Payments answers no address for it, and Commerce refuses a
 * session whose address changes, so the checkout and the schedule both have to name exactly this page.
 */
export const PAY_PAGE_PATH = "/checkout/pay";

/** The most ledger ids one `settlement/ack` takes. */
export const MAX_ACKS = 8;
/** The most orders or label ids one Ship `sync` takes. */
export const MAX_SYNC = 8;

/** The account a store takes payments with. */
export interface PaymentAccount {
  provider: "stripe" | "authorize_net";
  mode: "test" | "live";
  merchantAccountId: string;
}
export interface HostBinding extends PaymentAccount {
  storeId: string;
}

/** Commerce's frozen payment request. Payments reads all of it; the host only needs to know which attempt it is. */
export interface CheckoutLock extends HostBinding {
  orderId: string;
  lockVersion: number;
  payment: { attemptId: string } & Record<string, unknown>;
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const isText = (value: unknown, max = 1024): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;

export function readLock(value: unknown): CheckoutLock | null {
  if (!isRecord(value) || !isText(value.orderId) || !Number.isSafeInteger(value.lockVersion) || !isText(value.provider) ||
      !isRecord(value.payment) || !isText(value.payment.attemptId)) return null;
  return value as unknown as CheckoutLock;
}

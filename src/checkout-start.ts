import { callPlugin, hasDoors, isMounted, refusalCode, tryLeaseWork, withBridgeBudget, type HostRuntime, type WorkLease } from "./call.ts";
import {
  ACCEPT_UI_DESCRIPTORS, ACCEPT_UI_SCRIPT_URLS, CAPABILITY_ROUTES, CHECKOUT_ERROR_STATUS, isCheckoutErrorCode,
  isRecord, isText, readCheckoutBinding, readLock, RESERVED_CHECKOUT_BINDING_KEYS,
  type AcceptUiDescriptor, type CheckoutBindingInput, type CheckoutErrorCode, type CheckoutLock,
} from "./contract.ts";
import {
  ensureHostReady, readOptionalSiteId, readPaymentAccount,
  readUnlockedCapabilities, siteOrigin, type HostReadiness,
} from "./handshake.ts";
import {
  probeInventoryEngine, sanitizeEngineCode, SHOPPER_INVENTORY_ERROR_CODE, SHOPPER_INVENTORY_ERROR_MESSAGE,
  shopperInventoryError, validateAvailabilityItems, validateHoldLines,
  type InventoryAvailabilityItem, type InventoryEngineErrorCode,
  type InventoryHoldEngine, type InventoryHoldLine, type ShopperInventoryError,
} from "./inventory-engine.ts";
import { syncHostProofKey } from "./proof-key.ts";
import { deliverEvents, isEnding, isReleased, readAttempt, reportSession, settleAttempt, type Outcome } from "./settle.ts";

/** The header Commerce reads the shopper's cart key from. */
const CART_KEY_HEADER = "x-commerce-guest-capability";

export interface StartCheckoutInput {
  /** The shopper's cart key, from the store's HttpOnly cookie. */
  cartKey: string;
  /**
   * What Commerce's add-ons door takes: `contact`, `addons`, `news`, `reviewToken`. Left out, it takes up the checkout
   * already under way: after a lost answer, and on every visit to Authorize.net's pay page.
   */
  checkout?: Readonly<Record<string, unknown>>;
  /** Pages of this store the provider sends the shopper back to, without a `#` part. */
  successUrl: string;
  cancelUrl: string;
  /** Optional bound POST parameters (attemptId, cartVersion, idempotencyKey, displayedTotal). */
  binding?: CheckoutBindingInput;
  /** When set (for example on a proof/demo storefront), refuse live payment accounts and live locks before provider I/O. */
  requiredMode?: "test";
  /** Optional Worker env forwarded to `resolveInventoryEngine(env)` when configured on `createStoreHost`. */
  env?: unknown;
}

export interface AcceptUiConfig {
  apiLoginId: string;
  clientKey: string;
  scriptUrl: string;
}

export interface CheckoutConflict {
  status: "conflict";
  httpStatus: 409 | 503;
  code: CheckoutErrorCode;
  attemptId: string | null;
  cartVersion: string | null;
  earliestVerificationAt?: string;
  retryAfterSeconds?: number;
  /** Generic non-sensitive error code for shoppers when checkout fails closed due to inventory unavailability. */
  shopperCode?: typeof SHOPPER_INVENTORY_ERROR_CODE;
  retryGuidance: string;
}

export type StartCheckoutResult =
  /** Send the shopper to Stripe's page. */
  | { status: "redirect"; orderId: string; url: string }
  /**
   * Authorize.net AcceptUI.js SAQ-A lightbox. Render the allowlisted `acceptUi.scriptUrl` and submit opaqueData
   * through `submitPayment`.
   */
  | { status: "accept_ui"; orderId: string; attemptId: string; mode: "test" | "live"; acceptUi: AcceptUiConfig }
  /**
   * Legacy Authorize.net Accept Hosted form (draining pre-upgrade attempts): from the store's own pay page (`payPage`),
   * post `formToken` as the form field `token` to `hostedUrl`. A full page, never a frame.
   */
  | { status: "form"; orderId: string; payPage: string; hostedUrl: string; formToken: string }
  /** Closed 409/503 conflict response with deterministic retry guidance. */
  | CheckoutConflict
  /** Nothing is left to pay: the order was free or is paid. `checkout` is Commerce's projection, when it gave one. */
  | { status: "paid"; orderId: string | null; checkout: unknown }
  /** The checkout ended unpaid and the cart is free again. Show the checkout form; nothing is started for the shopper unasked. */
  | { status: "ended"; orderId: string | null }
  /** Coming back only: not paid, and the payment page can still be used. Start again, without `checkout`, to go on to it. */
  | { status: "unpaid"; orderId: string }
  /** Not known yet, and nothing was lost: the schedule goes on with it. Show "try again in a minute"; starting again is safe. */
  | { status: "pending"; orderId: string | null; code: string }
  /** Commerce refused; `message` is worded for the shopper. */
  | { status: "refused"; code: string; message: string }
  /** The store can't take payments now. `readiness.code` says why, for the owner. */
  | { status: "closed"; readiness: HostReadiness; shopperError?: ShopperInventoryError };

type Settled = Exclude<StartCheckoutResult, { status: "redirect" | "form" | "accept_ui" | "closed" }>;
type Locked = { lock: CheckoutLock } | { result: Settled };

const RETRY_GUIDANCE: Record<CheckoutErrorCode, string> = {
  ALREADY_PAID: "Payment was already received. Open the order status page; do not pay again.",
  ATTEMPT_MISMATCH: "Checkout state changed. Reload the cart and review the current total.",
  PAYMENT_IN_FLIGHT: "Payment is being checked. Wait and check status; do not pay again.",
  CANCEL_IN_PROGRESS: "Cancellation is already running. Reload in a moment.",
  CHECKOUT_FROZEN: "Cart editing is paused while a payment attempt is open. Cancel the open payment first.",
  PAYMENT_HELD: "This payment attempt cannot be cancelled yet. Check status again after the verification time.",
  COUPON_WINDOW_TOO_SHORT: "The coupon hold window is too short to start payment. Review the cart without the code.",
  INVENTORY_ENGINE_UNBOUND: SHOPPER_INVENTORY_ERROR_MESSAGE,
  INVENTORY_ENGINE_UNHEALTHY: SHOPPER_INVENTORY_ERROR_MESSAGE,
  PROVIDER_UNAVAILABLE: "The payment provider could not be reached. Wait a moment and check status before retrying.",
};

function conflict(
  code: CheckoutErrorCode,
  { attemptId = null, cartVersion = null, earliestVerificationAt, retryAfterSeconds }: {
    attemptId?: string | null;
    cartVersion?: string | null;
    earliestVerificationAt?: string;
    retryAfterSeconds?: number;
  } = {},
): CheckoutConflict {
  const isInventoryError = code === "INVENTORY_ENGINE_UNBOUND" || code === "INVENTORY_ENGINE_UNHEALTHY";
  return {
    status: "conflict",
    httpStatus: CHECKOUT_ERROR_STATUS[code],
    code,
    attemptId,
    cartVersion,
    ...(earliestVerificationAt !== undefined ? { earliestVerificationAt } : {}),
    ...(code === "PROVIDER_UNAVAILABLE" || code === "INVENTORY_ENGINE_UNHEALTHY"
      ? { retryAfterSeconds: retryAfterSeconds ?? 5 }
      : {}),
    ...(isInventoryError ? { shopperCode: SHOPPER_INVENTORY_ERROR_CODE } : {}),
    retryGuidance: RETRY_GUIDANCE[code],
  };
}

type InventoryHoldTarget =
  | { kind: "engine"; engine: InventoryHoldEngine; maxBasketLines?: number; siteId?: string }
  | { kind: "plugin" }
  | { kind: "error"; code: InventoryEngineErrorCode };

async function resolveInventoryHoldTarget(runtime: HostRuntime): Promise<InventoryHoldTarget> {
  const siteId = await readOptionalSiteId(runtime);
  const { diagnostic, engine } = await probeInventoryEngine(runtime, siteId ? { siteId } : undefined);
  if (diagnostic.status === "ready" && engine) {
    return {
      kind: "engine",
      engine,
      ...(diagnostic.maxBasketLines !== undefined ? { maxBasketLines: diagnostic.maxBasketLines } : {}),
      ...(siteId ? { siteId } : {}),
    };
  }
  if (diagnostic.status === "unbound") return { kind: "error", code: "INVENTORY_ENGINE_UNBOUND" };
  if (diagnostic.status === "unhealthy") return { kind: "error", code: "INVENTORY_ENGINE_UNHEALTHY" };
  // Backward compatibility: mounted legacy plugin exposing `holds/pin` + `holds/release`.
  if (isMounted(runtime, "inventory") && hasDoors(runtime, "inventory", CAPABILITY_ROUTES.inventory)) {
    return { kind: "plugin" };
  }
  // Strict D5 fail-closed: never silently skip or fall back to standalone plugin storage.
  return { kind: "error", code: "INVENTORY_ENGINE_UNBOUND" };
}

function hasInventoryHoldSupport(runtime: HostRuntime, readiness: HostReadiness): boolean {
  if (readiness.inventory) return readiness.inventory.status === "ready";
  return isMounted(runtime, "inventory") && hasDoors(runtime, "inventory", CAPABILITY_ROUTES.inventory);
}

function lockHasInventoryRef(lock: CheckoutLock): boolean {
  const raw = lock as unknown as Record<string, unknown>;
  if (isText(raw.inventoryRef, 200) && raw.inventoryRef.trim().length > 0) return true;
  if (isRecord(raw.pinnedHolds) && isText(raw.pinnedHolds.stockRef, 200) && raw.pinnedHolds.stockRef.trim().length > 0) {
    return true;
  }
  return false;
}

function readIsoTime(value: unknown): string | undefined {
  if (isText(value, 64)) return value;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value;
    return new Date(ms).toISOString();
  }
  return undefined;
}

function toEpochSeconds(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
}

function readAcceptUi(data: Record<string, unknown>, mode: "test" | "live"): AcceptUiConfig | null {
  const raw = data.acceptUi;
  if (!isRecord(raw) || !isText(raw.apiLoginId, 200) || !isText(raw.clientKey, 512) || !isText(raw.scriptUrl, 256)) return null;
  if (raw.scriptUrl !== ACCEPT_UI_SCRIPT_URLS[mode]) return null;
  return { apiLoginId: raw.apiLoginId, clientKey: raw.clientKey, scriptUrl: raw.scriptUrl };
}

/** Locks the cart, or gives back the lock it has. */
async function lockCheckout(runtime: HostRuntime, origin: string, cartKey: string, checkout: Readonly<Record<string, unknown>>): Promise<Locked> {
  const answer = await callPlugin(runtime, "commerce", "checkout/addons/start", {
    origin, body: checkout, headers: { origin, "sec-fetch-site": "same-origin", [CART_KEY_HEADER]: cartKey },
  });
  if (!answer.ok) return { result: { status: "pending", orderId: null, code: answer.code } };
  const { ok, error, checkout: projection, lock } = isRecord(answer.data) ? answer.data : {};
  if (ok !== true) {
    // Asked for the checkout under way, Commerce answers this when there is none: it ended, or none was started.
    if (Object.keys(checkout).length === 0 && isRecord(error) && error.code === "INVALID_CART") return { result: { status: "ended", orderId: null } };
    if (isRecord(error) && isCheckoutErrorCode(error.code)) {
      return {
        result: conflict(error.code, {
          attemptId: isText(error.attemptId, 200) ? error.attemptId : null,
          cartVersion: isText(error.cartVersion, 200) ? error.cartVersion : null,
          earliestVerificationAt: readIsoTime(error.earliestVerificationAt),
        }),
      };
    }
    return isRecord(error) && isText(error.code) && isText(error.message)
      ? { result: { status: "refused", code: error.code, message: error.message } }
      : { result: { status: "pending", orderId: null, code: "UNEXPECTED_ANSWER" } };
  }
  if (lock !== undefined) {
    const read = readLock(lock);
    return read ? { lock: read } : { result: { status: "pending", orderId: null, code: "UNEXPECTED_ANSWER" } };
  }
  // No lock: there was nothing to pay, or it is paid, or it has ended.
  const { state, order } = isRecord(projection) ? projection : {};
  if (state === "paid") return { result: { status: "paid", orderId: isRecord(order) && isText(order.orderId) ? order.orderId : null, checkout: projection } };
  // One opened by a Commerce from before the lock, through the old relay, is `NO_LOCK` as well: its page may still take
  // money, but Commerce makes no order of that, so nobody is sent there.
  return { result: state === "released-retry" ? { status: "ended", orderId: null } : { status: "pending", orderId: null, code: "NO_LOCK" } };
}

/** Whether Payments now has another account than the one a checkout was locked to. */
async function otherAccount(runtime: HostRuntime, lock: CheckoutLock): Promise<boolean> {
  const saved = await readPaymentAccount(runtime);
  return saved.state === "saved" && (["provider", "mode", "merchantAccountId"] as const).some((part) => saved.account[part] !== lock[part]);
}

const unsettled = (outcome: Outcome | undefined) => (outcome === "review" ? "PAYMENT_REVIEW" : "PAYMENT_UNKNOWN");

/** Checked before Commerce locks the cart: anywhere else would lose a paying shopper, and Payments refuses the rest. */
function storeUrl(path: string, origin: string): string {
  const url = new URL(path, origin);
  if (url.origin !== origin || url.username || url.password || url.href.includes("#") || url.href.length > 2000) {
    throw new Error("BAD_RETURN_URL: the shopper has to come back to a page of this store, without a # part.");
  }
  return url.href;
}

/**
 * Validates and defensively snapshots `input.checkout` synchronously before any `await`.
 * Rejects any reserved binding key appearing as an own property (even when `undefined`),
 * and guards against post-call or Proxy-based mutations.
 */
function snapshotCheckout(raw: unknown): Record<string, unknown> | null {
  if (raw === undefined) return {};
  if (!isRecord(raw)) return null;
  try {
    for (const key of RESERVED_CHECKOUT_BINDING_KEYS) {
      if (Object.hasOwn(raw, key)) return null;
    }
    const cloned: unknown = structuredClone(raw);
    if (!isRecord(cloned)) return null;
    for (const key of RESERVED_CHECKOUT_BINDING_KEYS) {
      if (Object.hasOwn(cloned, key)) return null;
    }
    return cloned;
  } catch {
    return null;
  }
}

/** Verifies Commerce's returned lock matches bound assertions on replay/issuance before payment mutation. */
function matchesBindingWithLock(binding: CheckoutBindingInput, lock: CheckoutLock): CheckoutConflict | null {
  const lockRaw = lock as unknown as Record<string, unknown>;
  const lockCartVersion = isText(lockRaw.cartVersion, 200) ? lockRaw.cartVersion : null;
  const fallbackVersion = lockCartVersion ?? binding.expectedCartVersion;
  if (binding.expectedCartVersion !== null && lockCartVersion !== null && lockCartVersion !== binding.expectedCartVersion) {
    return conflict("ATTEMPT_MISMATCH", { attemptId: lock.payment.attemptId, cartVersion: lockCartVersion });
  }
  if (binding.expectedAttemptId === null) return null;
  if (lock.payment.attemptId !== binding.expectedAttemptId) {
    return conflict("ATTEMPT_MISMATCH", { attemptId: lock.payment.attemptId, cartVersion: fallbackVersion });
  }
  if (binding.instrument !== undefined && isText(lockRaw.instrument, 64) && lockRaw.instrument !== binding.instrument) {
    return conflict("ATTEMPT_MISMATCH", { attemptId: lock.payment.attemptId, cartVersion: fallbackVersion });
  }
  if (binding.displayedTotal !== undefined && isText(lockRaw.displayedTotal, 64) && lockRaw.displayedTotal !== binding.displayedTotal) {
    return conflict("ATTEMPT_MISMATCH", { attemptId: lock.payment.attemptId, cartVersion: fallbackVersion });
  }
  if (typeof lockRaw.couponDeadlineAt === "number" && Number.isSafeInteger(lockRaw.couponDeadlineAt) &&
      binding.couponDeadlineAt !== lockRaw.couponDeadlineAt) {
    return conflict("ATTEMPT_MISMATCH", { attemptId: lock.payment.attemptId, cartVersion: fallbackVersion });
  }
  if (isRecord(lockRaw.pinnedHolds)) {
    const lockCoupon = isText(lockRaw.pinnedHolds.couponRef, 200) ? lockRaw.pinnedHolds.couponRef : null;
    const lockStock = isText(lockRaw.pinnedHolds.stockRef, 200) ? lockRaw.pinnedHolds.stockRef : null;
    const bindCoupon = binding.pinnedHolds?.couponRef ?? null;
    const bindStock = binding.pinnedHolds?.stockRef ?? null;
    if (lockCoupon !== bindCoupon || lockStock !== bindStock) {
      return conflict("ATTEMPT_MISMATCH", { attemptId: lock.payment.attemptId, cartVersion: fallbackVersion });
    }
  }
  return null;
}

/**
 * Records what Payments knows of a checkout, then reads the cart back. Only Commerce says that an order is paid: a
 * payment it put in review stays `pending` here, whatever the provider says.
 */
async function afterPayment(
  runtime: HostRuntime,
  origin: string,
  cartKey: string,
  lock: CheckoutLock,
  fenceLease?: WorkLease,
): Promise<Settled> {
  const { orderId, payment: { attemptId } } = lock;
  const { attempt, code, refused } = await settleAttempt(runtime, attemptId);
  // Payments never heard of it, and the account it was locked to is gone: starting again could only be refused.
  if (code === "UNKNOWN_ATTEMPT" && await otherAccount(runtime, lock)) return { status: "pending", orderId, code: "ACCOUNT_MISMATCH" };
  if (attempt && isEnding(attempt)) {
    const told = await reportSession(runtime, attempt, origin);
    if ("refused" in told) return { status: "pending", orderId, code: "ENDING_NOT_RECORDED" };
    if (isReleased(told)) return await unlessPaid(runtime, origin, cartKey, lock, { status: "ended", orderId }, fenceLease);
    // Someone paid at the last moment, and Commerce heard of that first.
  }
  fenceLease?.draw(1);
  const after = await lockCheckout(runtime, origin, cartKey, {});
  // Locked but never opened, after a crash in between, is as unpaid as an open page.
  // When Payments could not read everything, the payment may be in what it didn't see.
  if ("lock" in after && (attempt?.outcome === "open" && attempt.reason !== "lookup_incomplete" || code === "UNKNOWN_ATTEMPT")) return { status: "unpaid", orderId };
  return "result" in after ? after.result : { status: "pending", orderId, code: code ?? refused[0] ?? unsettled(attempt?.outcome) };
}

/**
 * Final read-only instruction fence before returning payable instructions (`accept_ui`, `form`, `redirect`) or `ended`.
 * Propagates any settled Commerce result (`paid`, `conflict`, `ended`, `pending`, `refused`), requires an exact
 * `(orderId, lockVersion, payment.attemptId)` lock match to emit instructions, and fails safe on check failure or
 * budget exhaustion.
 */
async function unlessPaid<R extends StartCheckoutResult>(
  runtime: HostRuntime,
  origin: string,
  cartKey: string,
  expectedLock: CheckoutLock,
  result: R,
  fenceLease?: WorkLease,
): Promise<R | Settled> {
  fenceLease?.draw(1);
  let now: Locked;
  try {
    now = await lockCheckout(runtime, origin, cartKey, {});
  } catch (error) {
    return { status: "pending", orderId: expectedLock.orderId, code: refusalCode(error) };
  }
  if ("result" in now) {
    if (now.result.status === "ended") {
      return result.status === "ended" ? result : now.result;
    }
    return now.result;
  }
  const { lock: active } = now;
  if (
    active.orderId !== expectedLock.orderId ||
    active.lockVersion !== expectedLock.lockVersion ||
    active.payment.attemptId !== expectedLock.payment.attemptId
  ) {
    const lockCartVersion = (active as unknown as Record<string, unknown>).cartVersion;
    return conflict("ATTEMPT_MISMATCH", {
      attemptId: active.payment.attemptId,
      cartVersion: isText(lockCartVersion, 200) ? lockCartVersion : null,
    });
  }
  return result;
}

/**
 * Takes one cart to its payment page: Commerce locks what is bought, Payments opens one page for exactly that, and
 * Commerce hears of it.
 *
 * Payments is asked to open a page once per call. When its answer is lost or unclear, nothing is reported and nothing
 * is tried again here: Payments saved the attempt first, so the next call, or the schedule, finds the same page and
 * never a second one. When Commerce doesn't take the page, the payment can still be settled, because the order id and
 * lock version travel with it.
 */
export async function startCheckout(runtime: HostRuntime, input: StartCheckoutInput): Promise<StartCheckoutResult> {
  return withBridgeBudget(runtime, async () => {
    let cartKey: string;
    let requiredMode: "test" | undefined;
    let rawSuccessUrl: string;
    let rawCancelUrl: string;
    let sanitizedCheckout: Record<string, unknown> | null;
    let sanitizedBinding: CheckoutBindingInput | null = null;
    try {
      if (!isRecord(input) || !isText(input.cartKey, 1024)) {
        return conflict("ATTEMPT_MISMATCH");
      }
      cartKey = input.cartKey;
      requiredMode = input.requiredMode;
      rawSuccessUrl = input.successUrl;
      rawCancelUrl = input.cancelUrl;
      sanitizedCheckout = snapshotCheckout(input.checkout);
      if (!sanitizedCheckout) {
        return conflict("ATTEMPT_MISMATCH");
      }
      const rawBinding = input.binding;
      if (rawBinding !== undefined) {
        sanitizedBinding = readCheckoutBinding(rawBinding);
        if (!sanitizedBinding) {
          return conflict("ATTEMPT_MISMATCH");
        }
      }
    } catch {
      return conflict("ATTEMPT_MISMATCH");
    }

    const fenceLease = tryLeaseWork(runtime, 1);
    if (!fenceLease) {
      return { status: "pending", orderId: null, code: "BRIDGE_BUDGET_WORK_EXCEEDED" };
    }
    let currentOrderId: string | null = null;
    try {
      const readiness = await ensureHostReady(runtime, requiredMode ? { requiredMode } : undefined);
      const origin = readiness.checkoutOpen ? await siteOrigin(runtime) : null;
      if (!origin) {
        return readiness.code === "INVENTORY_ENGINE_UNBOUND" || readiness.code === "INVENTORY_ENGINE_UNHEALTHY"
          ? { status: "closed", readiness, shopperError: shopperInventoryError() }
          : { status: "closed", readiness };
      }
      const successUrl = storeUrl(rawSuccessUrl, origin), cancelUrl = storeUrl(rawCancelUrl, origin);

      if (sanitizedBinding?.pinnedHolds?.stockRef && !hasInventoryHoldSupport(runtime, readiness)) {
        return conflict("INVENTORY_ENGINE_UNBOUND", {
          attemptId: sanitizedBinding.expectedAttemptId,
          cartVersion: sanitizedBinding.expectedCartVersion,
        });
      }

      const payload = sanitizedBinding ? { ...sanitizedCheckout, ...sanitizedBinding } : sanitizedCheckout;
      const locked = await lockCheckout(runtime, origin, cartKey, payload);
      if ("result" in locked) return locked.result;
      const { lock } = locked, { orderId } = lock;
      currentOrderId = orderId;
      if (sanitizedBinding) {
        const mismatch = matchesBindingWithLock(sanitizedBinding, lock);
        if (mismatch) return mismatch;
      }
      if (lockHasInventoryRef(lock) && !hasInventoryHoldSupport(runtime, readiness)) {
        const lockCartVersion = (lock as unknown as Record<string, unknown>).cartVersion;
        return conflict("INVENTORY_ENGINE_UNBOUND", {
          attemptId: lock.payment.attemptId,
          cartVersion: isText(lockCartVersion, 200) ? lockCartVersion : null,
        });
      }
      if (requiredMode && lock.mode !== requiredMode) {
        return { status: "closed", readiness: { state: "incompatible", checkoutOpen: false, code: "LIVE_PAYMENTS_DISALLOWED" } };
      }
      const pending = (code: string): StartCheckoutResult => ({ status: "pending", orderId, code });

      const startBody = lock.provider === "authorize_net" && readUnlockedCapabilities(runtime).acceptUiSubmit
        ? { lock, successUrl, cancelUrl, flow: "accept_ui" }
        : { lock, successUrl, cancelUrl };
      const answer = await callPlugin(runtime, "payments", "settlement/start", { body: startBody });
      if (!answer.ok) return pending(answer.code);
      const attempt = readAttempt(answer.data);
      if (!attempt || attempt.orderId !== orderId || attempt.lockVersion !== lock.lockVersion) return pending("UNEXPECTED_ANSWER");

      if (attempt.outcome === "open") {
        const data = answer.data as Record<string, unknown>;
        const { provider, formToken, hostedUrl } = data;
        const isAcceptUi = provider === "authorize_net" && data.acceptUi !== undefined && data.acceptUi !== null;
        const acceptUi = isAcceptUi ? readAcceptUi(data, lock.mode) : null;
        const instrument = isAcceptUi && acceptUi && readUnlockedCapabilities(runtime).commerceCancel ? "accept_ui" : undefined;
        const told = await reportSession(runtime, attempt, origin, instrument), url = "phase" in told ? told.redirectUrl : null;
        if (!url) return pending("SESSION_NOT_ATTACHED");
        if (provider === "authorize_net") {
          // Option B: AcceptUI.js SAQ-A lightbox when payments returns an allowlisted acceptUi descriptor.
          // Legacy Accept Hosted draining rows explicitly send `acceptUi: null` and fall through to the form branch.
          if (isAcceptUi) {
            if (!readUnlockedCapabilities(runtime).acceptUiSubmit) return pending("UNSUPPORTED_CAPABILITY");
            if (!acceptUi) return pending("NO_FORM");
            return await unlessPaid(runtime, origin, cartKey, lock, {
              status: "accept_ui",
              orderId,
              attemptId: attempt.attemptId,
              mode: lock.mode,
              acceptUi,
            }, fenceLease);
          }
          // Legacy Accept Hosted form fallback for draining pre-upgrade attempts.
          if (!(isText(formToken, 65_536) && isText(hostedUrl))) return pending("NO_FORM");
          return await unlessPaid(runtime, origin, cartKey, lock, {
            status: "form",
            orderId,
            payPage: url,
            hostedUrl: String(hostedUrl),
            formToken: String(formToken),
          }, fenceLease);
        }
        return await unlessPaid(runtime, origin, cartKey, lock, { status: "redirect", orderId, url }, fenceLease);
      }
      // Payments hands out no proofs here, so money that was taken, in review or not, is fetched and recorded now.
      if (attempt.outcome === "paid" || attempt.outcome === "review") return await afterPayment(runtime, origin, cartKey, lock, fenceLease);
      if (isEnding(attempt)) {
        const told = await reportSession(runtime, attempt, origin);
        return "refused" in told
          ? pending("ENDING_NOT_RECORDED")
          : isReleased(told)
            ? await unlessPaid(runtime, origin, cartKey, lock, { status: "ended", orderId }, fenceLease)
            : await afterPayment(runtime, origin, cartKey, lock, fenceLease);
      }
      return pending(unsettled(attempt.outcome));
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("BAD_RETURN_URL")) throw error;
      const code = refusalCode(error);
      if (code === "BRIDGE_BUDGET_WORK_EXCEEDED" || code === "BRIDGE_BUDGET_EXCEEDED") {
        return { status: "pending", orderId: currentOrderId, code };
      }
      throw error;
    } finally {
      fenceLease.release();
    }
  });
}

/** Never a redirect: someone who came back is asked before they leave again. */
export type SettleCheckoutResult = Settled;

/**
 * For the page a shopper comes back to: finds the cart's checkout, asks Payments what happened and records it. It opens
 * nothing and works while new checkouts are closed. `pending` means show "we're confirming your payment".
 */
export async function settleCheckout(runtime: HostRuntime, { cartKey }: Pick<StartCheckoutInput, "cartKey">): Promise<SettleCheckoutResult> {
  return withBridgeBudget(runtime, async () => {
    const origin = await siteOrigin(runtime);
    if (!origin) return { status: "pending", orderId: null, code: "SITE_URL_MISSING" };
    await syncHostProofKey(runtime).catch(() => null);
    const locked = await lockCheckout(runtime, origin, cartKey, {});
    return "lock" in locked ? afterPayment(runtime, origin, cartKey, locked.lock) : locked.result;
  });
}

export interface HoldOperationInput {
  orderId: string;
  attemptId: string;
  operationKey: string;
  couponRef?: string;
  inventoryRef?: string;
  /** Optional SKU lines forwarded to the Store Worker `InventoryHoldEngine.pin(...)`. */
  lines?: readonly InventoryHoldLine[];
  /** Optional Worker env forwarded to `resolveInventoryEngine(env)`. */
  env?: unknown;
}
export interface HoldOperationResult {
  ok: boolean;
  coupons: "skipped" | "ok" | "failed";
  inventory: "skipped" | "ok" | "failed";
  code: string | null;
  retryable?: boolean;
  /** Generic non-sensitive error code for shoppers when inventory fails closed. */
  shopperCode?: typeof SHOPPER_INVENTORY_ERROR_CODE;
  /** Generic non-sensitive message for shoppers when inventory fails closed. */
  shopperMessage?: string;
}

const holdInventoryFailure = (
  result: HoldOperationResult,
  code: string,
  retryable?: boolean,
): HoldOperationResult => ({
  ...result,
  ok: false,
  inventory: "failed",
  code,
  ...(retryable !== undefined ? { retryable } : {}),
  shopperCode: SHOPPER_INVENTORY_ERROR_CODE,
  shopperMessage: SHOPPER_INVENTORY_ERROR_MESSAGE,
});

const inventoryOpFailure = (code: string, retryable?: boolean) => ({
  ok: false as const,
  code,
  ...(retryable !== undefined ? { retryable } : {}),
  shopperCode: SHOPPER_INVENTORY_ERROR_CODE,
  shopperMessage: SHOPPER_INVENTORY_ERROR_MESSAGE,
});

const isNonBlankText = (value: unknown, max = 200): value is string => isText(value, max) && value.trim().length > 0;

/** Pins exact coupon and inventory holds before payment issuance (idempotent by `operationKey`). */
export async function pinHolds(runtime: HostRuntime, input: HoldOperationInput): Promise<HoldOperationResult> {
  const result: HoldOperationResult = { ok: true, coupons: "skipped", inventory: "skipped", code: null };
  if (input.inventoryRef !== undefined && !isNonBlankText(input.inventoryRef)) {
    return holdInventoryFailure(result, "BAD_REQUEST");
  }
  let validatedLines: readonly InventoryHoldLine[] | undefined;
  if (input.lines !== undefined) {
    const parsed = validateHoldLines(input.lines);
    if (!parsed) return holdInventoryFailure(result, "BAD_REQUEST");
    validatedLines = parsed;
  }

  let inventoryTarget: InventoryHoldTarget | null = null;
  if (input.inventoryRef) {
    inventoryTarget = await resolveInventoryHoldTarget(runtime);
    if (inventoryTarget.kind === "error") return holdInventoryFailure(result, inventoryTarget.code);
    if (
      inventoryTarget.kind === "engine" &&
      validatedLines !== undefined &&
      inventoryTarget.maxBasketLines !== undefined &&
      validatedLines.length > inventoryTarget.maxBasketLines
    ) {
      return holdInventoryFailure(result, "MAX_BASKET_LINES_EXCEEDED");
    }
  }

  const caps = readUnlockedCapabilities(runtime);
  if (input.couponRef && isMounted(runtime, "coupons")) {
    if (!caps.couponHolds) return { ...result, ok: false, coupons: "failed", code: "UNSUPPORTED_CAPABILITY" };
    const answer = await callPlugin(runtime, "coupons", "holds/pin", {
      body: { orderId: input.orderId, attemptId: input.attemptId, operationKey: input.operationKey, holdRef: input.couponRef },
    });
    if (!answer.ok) return { ...result, ok: false, coupons: "failed", code: answer.code };
    result.coupons = "ok";
  }

  if (input.inventoryRef && inventoryTarget) {
    if (inventoryTarget.kind === "engine") {
      try {
        const pinned = await inventoryTarget.engine.pin({
          orderId: input.orderId,
          attemptId: input.attemptId,
          operationKey: input.operationKey,
          holdRef: input.inventoryRef,
          ...(validatedLines !== undefined ? { lines: validatedLines } : {}),
          ...(inventoryTarget.siteId ? { siteId: inventoryTarget.siteId } : {}),
        });
        if (!isRecord(pinned) || typeof pinned.ok !== "boolean") return holdInventoryFailure(result, "INVENTORY_ENGINE_UNHEALTHY");
        if (!pinned.ok) {
          return holdInventoryFailure(
            result,
            sanitizeEngineCode(pinned.code, "INVENTORY_ENGINE_UNHEALTHY"),
            typeof pinned.retryable === "boolean" ? pinned.retryable : undefined,
          );
        }
        if (!isText(pinned.holdRef, 200) || pinned.holdRef !== input.inventoryRef || !isText(pinned.status, 64)) {
          return holdInventoryFailure(result, "INVENTORY_ENGINE_UNHEALTHY");
        }
        result.inventory = "ok";
      } catch {
        return holdInventoryFailure(result, "INVENTORY_ENGINE_UNHEALTHY", true);
      }
    } else if (inventoryTarget.kind === "plugin") {
      const answer = await callPlugin(runtime, "inventory", "holds/pin", {
        body: { orderId: input.orderId, attemptId: input.attemptId, operationKey: input.operationKey, holdRef: input.inventoryRef },
      });
      if (!answer.ok) return { ...result, ok: false, inventory: "failed", code: answer.code };
      result.inventory = "ok";
    }
  }
  return result;
}

/**
 * Releases pinned holds idempotently in deterministic order (coupon then inventory), spending from the reserved
 * budget phase for plugin holds so release checkpoints remain reachable after work calls finish.
 */
export async function releaseHolds(runtime: HostRuntime, input: HoldOperationInput): Promise<HoldOperationResult> {
  const result: HoldOperationResult = { ok: true, coupons: "skipped", inventory: "skipped", code: null };
  if (input.inventoryRef !== undefined && !isNonBlankText(input.inventoryRef)) {
    return holdInventoryFailure(result, "BAD_REQUEST");
  }
  const caps = readUnlockedCapabilities(runtime);
  if (input.couponRef && isMounted(runtime, "coupons")) {
    if (!caps.couponHolds) return { ...result, ok: false, coupons: "failed", code: "UNSUPPORTED_CAPABILITY" };
    const answer = await callPlugin(runtime, "coupons", "holds/release", {
      phase: "reserve",
      body: { orderId: input.orderId, attemptId: input.attemptId, operationKey: input.operationKey, holdRef: input.couponRef },
    });
    if (!answer.ok) return { ...result, ok: false, coupons: "failed", code: answer.code };
    result.coupons = "ok";
  }
  if (input.inventoryRef) {
    const inventoryTarget = await resolveInventoryHoldTarget(runtime);
    if (inventoryTarget.kind === "error") return holdInventoryFailure(result, inventoryTarget.code);
    if (inventoryTarget.kind === "engine") {
      try {
        const released = await inventoryTarget.engine.release({
          orderId: input.orderId,
          attemptId: input.attemptId,
          operationKey: input.operationKey,
          holdRef: input.inventoryRef,
          ...(inventoryTarget.siteId ? { siteId: inventoryTarget.siteId } : {}),
        });
        if (!isRecord(released) || typeof released.ok !== "boolean") return holdInventoryFailure(result, "INVENTORY_ENGINE_UNHEALTHY");
        if (!released.ok) {
          return holdInventoryFailure(
            result,
            sanitizeEngineCode(released.code, "INVENTORY_ENGINE_UNHEALTHY"),
            typeof released.retryable === "boolean" ? released.retryable : undefined,
          );
        }
        if (!isText(released.status, 64)) return holdInventoryFailure(result, "INVENTORY_ENGINE_UNHEALTHY");
        result.inventory = "ok";
      } catch {
        return holdInventoryFailure(result, "INVENTORY_ENGINE_UNHEALTHY", true);
      }
    } else {
      const answer = await callPlugin(runtime, "inventory", "holds/release", {
        phase: "reserve",
        body: { orderId: input.orderId, attemptId: input.attemptId, operationKey: input.operationKey, holdRef: input.inventoryRef },
      });
      if (!answer.ok) return { ...result, ok: false, inventory: "failed", code: answer.code };
      result.inventory = "ok";
    }
  }
  return result;
}

export interface ConsumeInventoryHoldInput {
  orderId: string;
  operationKey: string;
  holdRef: string;
  linkedOperationId?: string;
  env?: unknown;
}
export type ConsumeInventoryHoldResult =
  | { ok: true; status: string; code: null }
  | {
      ok: false;
      code: string;
      retryable?: boolean;
      shopperCode: typeof SHOPPER_INVENTORY_ERROR_CODE;
      shopperMessage: string;
    };

/** Consumes a pinned inventory hold after payment confirmation via the Store Worker `InventoryHoldEngine`. */
export async function consumeInventoryHold(
  runtime: HostRuntime,
  input: ConsumeInventoryHoldInput,
): Promise<ConsumeInventoryHoldResult> {
  if (
    !isRecord(input) ||
    !isNonBlankText(input.orderId) ||
    !isNonBlankText(input.operationKey) ||
    !isNonBlankText(input.holdRef) ||
    (input.linkedOperationId !== undefined && !isNonBlankText(input.linkedOperationId))
  ) {
    return inventoryOpFailure("BAD_REQUEST");
  }
  const siteId = await readOptionalSiteId(runtime);
  const { diagnostic, engine } = await probeInventoryEngine(runtime, siteId ? { siteId } : undefined);
  if (diagnostic.status === "unconfigured" || diagnostic.status === "unbound") return inventoryOpFailure("INVENTORY_ENGINE_UNBOUND");
  if (diagnostic.status !== "ready" || !engine || typeof engine.consume !== "function") return inventoryOpFailure("INVENTORY_ENGINE_UNHEALTHY");
  try {
    const consumed = await engine.consume({
      orderId: input.orderId,
      operationKey: input.operationKey,
      holdRef: input.holdRef,
      ...(input.linkedOperationId !== undefined ? { linkedOperationId: input.linkedOperationId } : {}),
      ...(siteId ? { siteId } : {}),
    });
    if (!isRecord(consumed) || typeof consumed.ok !== "boolean") return inventoryOpFailure("INVENTORY_ENGINE_UNHEALTHY");
    if (!consumed.ok) {
      return inventoryOpFailure(
        sanitizeEngineCode(consumed.code, "INVENTORY_ENGINE_UNHEALTHY"),
        typeof consumed.retryable === "boolean" ? consumed.retryable : undefined,
      );
    }
    if (!isText(consumed.status, 64)) return inventoryOpFailure("INVENTORY_ENGINE_UNHEALTHY");
    return { ok: true, status: consumed.status, code: null };
  } catch {
    return inventoryOpFailure("INVENTORY_ENGINE_UNHEALTHY", true);
  }
}

export interface CheckInventoryAvailabilityInput {
  skus: readonly string[];
  locationId?: string;
  env?: unknown;
}
export type CheckInventoryAvailabilityResult =
  | { ok: true; items: readonly InventoryAvailabilityItem[]; code: null }
  | {
      ok: false;
      code: string;
      retryable?: boolean;
      shopperCode: typeof SHOPPER_INVENTORY_ERROR_CODE;
      shopperMessage: string;
    };

/** Queries tracked SKU availability via the Store Worker `InventoryHoldEngine`, failing closed when unbound or unhealthy. */
export async function checkInventoryAvailability(
  runtime: HostRuntime,
  input: CheckInventoryAvailabilityInput,
): Promise<CheckInventoryAvailabilityResult> {
  if (
    !isRecord(input) ||
    !Array.isArray(input.skus) ||
    input.skus.length === 0 ||
    !input.skus.every((sku): sku is string => isNonBlankText(sku)) ||
    (input.locationId !== undefined && !isNonBlankText(input.locationId))
  ) {
    return inventoryOpFailure("BAD_REQUEST");
  }
  const siteId = await readOptionalSiteId(runtime);
  const { diagnostic, engine } = await probeInventoryEngine(runtime, siteId ? { siteId } : undefined);
  if (diagnostic.status === "unconfigured" || diagnostic.status === "unbound") return inventoryOpFailure("INVENTORY_ENGINE_UNBOUND");
  if (diagnostic.status !== "ready" || !engine || typeof engine.availability !== "function") return inventoryOpFailure("INVENTORY_ENGINE_UNHEALTHY");
  try {
    const avail = await engine.availability({
      skus: [...input.skus],
      ...(input.locationId !== undefined ? { locationId: input.locationId } : {}),
      ...(siteId ? { siteId } : {}),
    });
    if (!isRecord(avail) || typeof avail.ok !== "boolean") return inventoryOpFailure("INVENTORY_ENGINE_UNHEALTHY");
    if (!avail.ok) {
      return inventoryOpFailure(
        sanitizeEngineCode(avail.code, "INVENTORY_ENGINE_UNHEALTHY"),
        typeof avail.retryable === "boolean" ? avail.retryable : undefined,
      );
    }
    const items = validateAvailabilityItems(avail.items);
    if (!items) return inventoryOpFailure("INVENTORY_ENGINE_UNHEALTHY");
    return { ok: true, items, code: null };
  } catch {
    return inventoryOpFailure("INVENTORY_ENGINE_UNHEALTHY", true);
  }
}

export interface CancelCheckoutInput {
  cartKey: string;
  attemptId: string;
  cartVersion: string | null;
  idempotencyKey: string;
  op?: "begin" | "recover";
  couponRef?: string;
  inventoryRef?: string;
  env?: unknown;
}
export type CancelCheckoutResult =
  | { status: "released"; orderId: string | null; attemptId: string }
  | CheckoutConflict;

interface CommerceCancelState {
  orderId: string;
  attemptId: string;
  lockVersion: number;
  generation: number;
  cartVersion: string | null;
}

async function reportLifecycleSession(
  runtime: HostRuntime,
  body: Record<string, unknown>,
  phase: "work" | "reserve" = "work",
): Promise<{ ok: true; phase: string } | { ok: false; code: string }> {
  const answer = await callPlugin(runtime, "commerce", "checkout/session", { body, phase });
  if (!answer.ok) return { ok: false, code: answer.code };
  if (!isRecord(answer.data)) return { ok: false, code: "UNEXPECTED_ANSWER" };
  if (answer.data.ok === false && isRecord(answer.data.error) && isCheckoutErrorCode(answer.data.error.code)) {
    return { ok: false, code: answer.data.error.code };
  }
  if (answer.data.orderId !== undefined && answer.data.orderId !== body.orderId) {
    return { ok: false, code: "UNEXPECTED_ANSWER" };
  }
  if (!isText(answer.data.phase)) return { ok: false, code: "UNEXPECTED_ANSWER" };
  return { ok: true, phase: answer.data.phase };
}

/**
 * Cancels an open unpaid attempt under strict binding, identity, budget, and capability attestation.
 * CAS-transitions `open -> cancelling` in Commerce before calling Payments, requires full cancel identity
 * (`orderId`, `lockVersion`, `generation`, `attemptId`), and strictly interleaves hold releases with
 * Commerce checkpoints (`coupon release -> coupon checkpoint -> inventory release -> inventory checkpoint`),
 * halting immediately on `paid`, conflict, or failure.
 */
export async function cancelCheckout(runtime: HostRuntime, input: CancelCheckoutInput): Promise<CancelCheckoutResult> {
  return withBridgeBudget(runtime, async () => {
    if (!isRecord(input) || !isText(input.cartKey, 1024)) {
      return conflict("ATTEMPT_MISMATCH");
    }
    const cartKey = input.cartKey;
    const op = input.op ?? "begin";
    if (op !== "begin" && op !== "recover") {
      return conflict("ATTEMPT_MISMATCH");
    }
    if (input.couponRef !== undefined && (!isText(input.couponRef, 200) || input.couponRef.trim().length === 0)) {
      return conflict("ATTEMPT_MISMATCH");
    }
    if (input.inventoryRef !== undefined && (!isText(input.inventoryRef, 200) || input.inventoryRef.trim().length === 0)) {
      return conflict("ATTEMPT_MISMATCH");
    }
    const couponRef = input.couponRef;
    const inventoryRef = input.inventoryRef;
    const binding = readCheckoutBinding({
      expectedAttemptId: input.attemptId,
      expectedCartVersion: input.cartVersion,
      idempotencyKey: input.idempotencyKey,
    });
    if (!binding || binding.expectedAttemptId === null) return conflict("ATTEMPT_MISMATCH");
    const attemptId = binding.expectedAttemptId;
    const cartVersion = binding.expectedCartVersion;
    const idempotencyKey = binding.idempotencyKey;

    const caps = readUnlockedCapabilities(runtime);
    const releaseCoupon = Boolean(couponRef && isMounted(runtime, "coupons"));
    let inventoryTarget: InventoryHoldTarget | null = null;
    if (inventoryRef) {
      inventoryTarget = await resolveInventoryHoldTarget(runtime);
      if (inventoryTarget.kind === "error") {
        return conflict(inventoryTarget.code, { attemptId, cartVersion });
      }
    }
    if (!caps.commerceCancel || !caps.cancel || (releaseCoupon && !caps.couponHolds)) {
      return conflict("PAYMENT_HELD", { attemptId, cartVersion });
    }

    type CancelHoldStep =
      | { kind: "plugin"; plugin: "coupons" | "inventory"; checkpoint: "coupon" | "stock"; holdRef: string; bridgeSlots: 2 }
      | { kind: "engine"; engine: InventoryHoldEngine; siteId?: string; checkpoint: "stock"; holdRef: string; bridgeSlots: 1 };

    const holds: CancelHoldStep[] = [];
    if (releaseCoupon && couponRef) {
      holds.push({ kind: "plugin", plugin: "coupons", checkpoint: "coupon", holdRef: couponRef, bridgeSlots: 2 });
    }
    if (inventoryRef && inventoryTarget) {
      if (inventoryTarget.kind === "engine") {
        holds.push({
          kind: "engine",
          engine: inventoryTarget.engine,
          ...(inventoryTarget.siteId ? { siteId: inventoryTarget.siteId } : {}),
          checkpoint: "stock",
          holdRef: inventoryRef,
          bridgeSlots: 1,
        });
      } else if (inventoryTarget.kind === "plugin") {
        holds.push({ kind: "plugin", plugin: "inventory", checkpoint: "stock", holdRef: inventoryRef, bridgeSlots: 2 });
      }
    }

    const requiredInitialSlots = op === "recover"
      ? 3 + (holds.length > 0 ? holds[0]!.bridgeSlots : 0)
      : 3 + holds.reduce((sum, step) => sum + step.bridgeSlots, 0);
    const cancelLease = tryLeaseWork(runtime, requiredInitialSlots);
    if (!cancelLease) {
      return conflict("PROVIDER_UNAVAILABLE", { attemptId, cartVersion });
    }

    let cancelState: CommerceCancelState | null = null;
    try {
      const origin = await siteOrigin(runtime);
      if (!origin) return conflict("PROVIDER_UNAVAILABLE", { attemptId, cartVersion });

      cancelLease.draw(1);
      const began = await callPlugin(runtime, "commerce", "checkout/cancel", {
        origin,
        headers: { origin, "sec-fetch-site": "same-origin", [CART_KEY_HEADER]: cartKey },
        body: {
          expectedAttemptId: attemptId,
          expectedCartVersion: cartVersion,
          idempotencyKey,
          op,
        },
      });
      if (!began.ok) {
        if (isCheckoutErrorCode(began.code)) {
          return conflict(began.code, { attemptId, cartVersion });
        }
        return conflict("PROVIDER_UNAVAILABLE", { attemptId, cartVersion });
      }
      if (!isRecord(began.data)) {
        return conflict("PROVIDER_UNAVAILABLE", { attemptId, cartVersion });
      }
      if (began.data.ok !== true) {
        const err = isRecord(began.data.error) ? began.data.error : {};
        const code = isCheckoutErrorCode(err.code) ? err.code : "PROVIDER_UNAVAILABLE";
        return conflict(code, {
          attemptId: isText(err.attemptId, 200) ? err.attemptId : attemptId,
          cartVersion: isText(err.cartVersion, 200) ? err.cartVersion : cartVersion,
          earliestVerificationAt: readIsoTime(err.earliestVerificationAt),
        });
      }
      const c = isRecord(began.data.cancel) ? began.data.cancel : null;
      if (!c) {
        return conflict("PROVIDER_UNAVAILABLE", { attemptId, cartVersion });
      }
      if (c.cartVersion !== undefined && c.cartVersion !== null && !isText(c.cartVersion, 200)) {
        return conflict("PROVIDER_UNAVAILABLE", { attemptId, cartVersion });
      }
      if (!isText(c.orderId, 200) || c.orderId.trim().length === 0 ||
          typeof c.lockVersion !== "number" || !Number.isSafeInteger(c.lockVersion) || c.lockVersion < 0 ||
          typeof c.generation !== "number" || !Number.isSafeInteger(c.generation) || c.generation < 0 ||
          !isText(c.attemptId, 200) || c.attemptId.trim().length === 0) {
        return conflict("PROVIDER_UNAVAILABLE", { attemptId, cartVersion });
      }
      const resolvedCartVersion = isText(c.cartVersion, 200) ? c.cartVersion : cartVersion;
      if (c.attemptId !== attemptId) {
        return conflict("ATTEMPT_MISMATCH", { attemptId: c.attemptId, cartVersion: resolvedCartVersion });
      }
      cancelState = {
        orderId: c.orderId,
        attemptId: c.attemptId,
        lockVersion: c.lockVersion,
        generation: c.generation,
        cartVersion: resolvedCartVersion,
      };

      cancelLease.draw(1);
      const answer = await callPlugin(runtime, "payments", "settlement/cancel", {
        body: { attemptId: cancelState.attemptId, idempotencyKey },
      });
      if (!answer.ok) {
        if (isCheckoutErrorCode(answer.code)) {
          return conflict(answer.code, { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
        }
        return conflict("PROVIDER_UNAVAILABLE", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
      }
      if (!isRecord(answer.data)) {
        return conflict("PROVIDER_UNAVAILABLE", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
      }
      const {
        earliestVerificationAt,
        reason,
        events,
        orderId: rawOrderId,
        attemptId: rawAttemptId,
        lockVersion: rawLockVersion,
      } = answer.data;
      if ((rawOrderId !== undefined && rawOrderId !== cancelState.orderId) ||
          (rawAttemptId !== undefined && rawAttemptId !== cancelState.attemptId) ||
          (rawLockVersion !== undefined && rawLockVersion !== cancelState.lockVersion)) {
        return conflict("PROVIDER_UNAVAILABLE", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
      }
      const outcome = isText(answer.data.cancelOutcome, 64) ? answer.data.cancelOutcome : answer.data.outcome;
      const verifyAt = readIsoTime(earliestVerificationAt);

      if (outcome === "paid-observed" || outcome === "paid") {
        cancelLease.release();
        if (events !== undefined) {
          try { await deliverEvents(runtime, events); } catch { /* ALREADY_PAID still holds */ }
        }
        return conflict("ALREADY_PAID", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
      }
      if (outcome === "in_flight") {
        cancelLease.draw(1);
        const reported = await reportLifecycleSession(runtime, {
          orderId: cancelState.orderId,
          lockVersion: cancelState.lockVersion,
          outcome: "in_flight",
          generation: cancelState.generation,
        });
        if (reported.ok && reported.phase === "paid") {
          return conflict("ALREADY_PAID", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
        }
        return conflict("PAYMENT_IN_FLIGHT", {
          attemptId: cancelState.attemptId,
          cartVersion: cancelState.cartVersion,
          earliestVerificationAt: verifyAt,
        });
      }
      if (outcome === "held") {
        cancelLease.draw(1);
        const verifySec = toEpochSeconds(verifyAt);
        const reported = await reportLifecycleSession(runtime, {
          orderId: cancelState.orderId,
          lockVersion: cancelState.lockVersion,
          outcome: "held",
          ...(verifySec !== undefined ? { earliestVerificationAt: verifySec } : {}),
          ...(isText(reason, 200) ? { reason } : {}),
          generation: cancelState.generation,
        });
        if (reported.ok && reported.phase === "paid") {
          return conflict("ALREADY_PAID", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
        }
        return conflict("PAYMENT_HELD", {
          attemptId: cancelState.attemptId,
          cartVersion: cancelState.cartVersion,
          earliestVerificationAt: verifyAt,
        });
      }
      if (outcome !== "expired-unpaid" && outcome !== "not-created" && outcome !== "released") {
        return conflict("PROVIDER_UNAVAILABLE", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
      }

      // Record terminal unpaid evidence in Commerce first (moves cancelling -> releasing, or released when no holds remain).
      let commercePhase: string | null = null;
      const attempt = readAttempt(answer.data);
      cancelLease.draw(1);
      if (attempt && isEnding(attempt)) {
        const told = await reportSession(runtime, attempt, origin);
        if ("refused" in told) {
          return conflict("PROVIDER_UNAVAILABLE", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
        }
        if (told.phase === "paid") {
          return conflict("ALREADY_PAID", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
        }
        commercePhase = told.phase;
      } else if (outcome === "released") {
        // `readAttempt` excludes Payments' `released` outcome; report the terminal ending explicitly to Commerce.
        const body: Record<string, unknown> = isRecord(answer.data.session)
          ? { orderId: cancelState.orderId, lockVersion: cancelState.lockVersion, outcome: "expired-unpaid", session: answer.data.session, generation: cancelState.generation }
          : { orderId: cancelState.orderId, lockVersion: cancelState.lockVersion, outcome: "not-created", generation: cancelState.generation };
        const told = await reportLifecycleSession(runtime, body);
        if (!told.ok) {
          const code = isCheckoutErrorCode(told.code) ? told.code : "PROVIDER_UNAVAILABLE";
          return conflict(code, { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
        }
        if (told.phase === "paid") {
          return conflict("ALREADY_PAID", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
        }
        commercePhase = told.phase;
      } else {
        return conflict("PROVIDER_UNAVAILABLE", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
      }

      // Terminal unpaid confirmed: strictly interleave `release -> checkpoint` per hold (coupon then inventory).
      if (holds.length > 0) {
        for (let i = 0; i < holds.length; i += 1) {
          if (commercePhase !== "releasing") {
            return conflict("PROVIDER_UNAVAILABLE", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
          }
          const hold = holds[i]!;
          const pairLease: WorkLease | null = i === 0 || op !== "recover" ? cancelLease : tryLeaseWork(runtime, hold.bridgeSlots);
          if (!pairLease) {
            return conflict("PROVIDER_UNAVAILABLE", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
          }
          try {
            if (hold.kind === "plugin") {
              pairLease.draw(1);
              const rel = await callPlugin(runtime, hold.plugin, "holds/release", {
                phase: "work",
                body: {
                  orderId: cancelState.orderId,
                  attemptId: cancelState.attemptId,
                  operationKey: idempotencyKey,
                  holdRef: hold.holdRef,
                },
              });
              if (!rel.ok) {
                const code = isCheckoutErrorCode(rel.code) ? rel.code : "PROVIDER_UNAVAILABLE";
                return conflict(code, { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
              }
              if (!isRecord(rel.data) || rel.data.ok !== true) {
                const errCode = isRecord(rel.data) && isCheckoutErrorCode(rel.data.code) ? rel.data.code : "PROVIDER_UNAVAILABLE";
                return conflict(errCode, { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
              }
            } else {
              let rel: unknown;
              try {
                rel = await hold.engine.release({
                  orderId: cancelState.orderId,
                  attemptId: cancelState.attemptId,
                  operationKey: idempotencyKey,
                  holdRef: hold.holdRef,
                  ...(hold.siteId ? { siteId: hold.siteId } : {}),
                });
              } catch {
                return conflict("INVENTORY_ENGINE_UNHEALTHY", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
              }
              if (!isRecord(rel) || rel.ok !== true || !isText(rel.status, 64)) {
                const errCode = isRecord(rel) && isCheckoutErrorCode(rel.code) ? rel.code : "INVENTORY_ENGINE_UNHEALTHY";
                return conflict(errCode, { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
              }
            }

            pairLease.draw(1);
            const cp = await reportLifecycleSession(runtime, {
              orderId: cancelState.orderId,
              lockVersion: cancelState.lockVersion,
              outcome: "release-checkpoint",
              checkpoint: hold.checkpoint,
              generation: cancelState.generation,
            }, "work");
            if (!cp.ok) {
              const code = isCheckoutErrorCode(cp.code) ? cp.code : "PROVIDER_UNAVAILABLE";
              return conflict(code, { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
            }
            if (cp.phase === "paid") {
              return conflict("ALREADY_PAID", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
            }
            commercePhase = cp.phase;
          } finally {
            if (pairLease !== cancelLease) pairLease.release();
          }
        }
      }

      if (commercePhase !== "released") {
        return conflict("PROVIDER_UNAVAILABLE", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
      }
      return { status: "released", orderId: cancelState.orderId, attemptId: cancelState.attemptId };
    } catch (error) {
      const code = refusalCode(error);
      if (code === "BRIDGE_BUDGET_WORK_EXCEEDED" || code === "BRIDGE_BUDGET_EXCEEDED") {
        return conflict("PROVIDER_UNAVAILABLE", {
          attemptId: cancelState?.attemptId ?? attemptId,
          cartVersion: cancelState?.cartVersion ?? cartVersion,
        });
      }
      throw error;
    } finally {
      cancelLease.release();
    }
  });
}

export interface SubmitPaymentInput {
  cartKey: string;
  attemptId: string;
  submissionId: string;
  cartVersion: string | null;
  idempotencyKey: string;
  displayedTotal: string;
  opaqueData: { dataDescriptor: AcceptUiDescriptor; dataValue: string };
  env?: unknown;
}
export type SubmitPaymentResult =
  | { status: "declined"; orderId: string | null; attemptId: string; code: "CARD_DECLINED"; message: string }
  | Exclude<StartCheckoutResult, { status: "redirect" | "form" | "accept_ui" | "closed" }>;

/**
 * Submits an Authorize.net AcceptUI.js `opaqueData` nonce for an open attempt.
 * Never logs or echoes `opaqueData.dataValue`, and never blindly retries charges on unclear responses.
 */
export async function submitPayment(runtime: HostRuntime, input: SubmitPaymentInput): Promise<SubmitPaymentResult> {
  return withBridgeBudget(runtime, async () => {
    const binding = readCheckoutBinding({
      expectedAttemptId: input.attemptId,
      expectedCartVersion: input.cartVersion,
      idempotencyKey: input.idempotencyKey,
      displayedTotal: input.displayedTotal,
    }, { requireDisplayedTotal: true });
    if (!binding || binding.expectedAttemptId === null || !isText(input.submissionId, 200)) {
      return conflict("ATTEMPT_MISMATCH");
    }
    if (!isRecord(input.opaqueData) ||
        !(ACCEPT_UI_DESCRIPTORS as readonly string[]).includes(input.opaqueData.dataDescriptor) ||
        !isText(input.opaqueData.dataValue, 8192)) {
      return conflict("ATTEMPT_MISMATCH", { attemptId: input.attemptId, cartVersion: input.cartVersion });
    }

    const caps = readUnlockedCapabilities(runtime);
    if (!caps.acceptUiSubmit) {
      return conflict("PAYMENT_HELD", { attemptId: input.attemptId, cartVersion: input.cartVersion });
    }

    // Authorize the shopper's cart key and full binding (attempt, cartVersion, displayedTotal) through Commerce
    // before dispatching to Payments.
    const origin = await siteOrigin(runtime);
    if (!origin) return conflict("PROVIDER_UNAVAILABLE", { attemptId: input.attemptId, cartVersion: input.cartVersion });
    const owned = await lockCheckout(runtime, origin, input.cartKey, {
      expectedAttemptId: input.attemptId,
      expectedCartVersion: input.cartVersion,
      idempotencyKey: input.idempotencyKey,
      displayedTotal: input.displayedTotal,
    });
    if ("result" in owned) {
      if (owned.result.status === "conflict") return owned.result;
      if (owned.result.status === "paid") return conflict("ALREADY_PAID", { attemptId: input.attemptId, cartVersion: input.cartVersion });
      if (owned.result.status === "ended") return conflict("ATTEMPT_MISMATCH", { attemptId: input.attemptId, cartVersion: input.cartVersion });
      return conflict("PROVIDER_UNAVAILABLE", { attemptId: input.attemptId, cartVersion: input.cartVersion });
    }
    const lockVersionField = (owned.lock as unknown as Record<string, unknown>).cartVersion;
    if (owned.lock.payment.attemptId !== input.attemptId ||
        (input.cartVersion !== null && isText(lockVersionField, 200) && lockVersionField !== input.cartVersion)) {
      return conflict("ATTEMPT_MISMATCH", { attemptId: owned.lock.payment.attemptId, cartVersion: isText(lockVersionField, 200) ? lockVersionField : input.cartVersion });
    }

    const answer = await callPlugin(runtime, "payments", "settlement/submit", {
      body: {
        attemptId: owned.lock.payment.attemptId,
        submissionId: input.submissionId,
        idempotencyKey: input.idempotencyKey,
        displayedTotal: input.displayedTotal,
        opaqueData: {
          dataDescriptor: input.opaqueData.dataDescriptor,
          dataValue: input.opaqueData.dataValue,
        },
      },
    });
    if (!answer.ok) {
      if (isCheckoutErrorCode(answer.code)) {
        return conflict(answer.code, { attemptId: input.attemptId, cartVersion: input.cartVersion });
      }
      return conflict("PROVIDER_UNAVAILABLE", { attemptId: input.attemptId, cartVersion: input.cartVersion });
    }
    if (!isRecord(answer.data)) {
      return conflict("PROVIDER_UNAVAILABLE", { attemptId: input.attemptId, cartVersion: input.cartVersion });
    }
    const { outcome, reason, orderId: rawOrderId, message, events } = answer.data;
    const orderId = isText(rawOrderId, 200) ? rawOrderId : null;

    if (outcome === "declined" || (outcome === "open" && reason === "declined")) {
      return {
        status: "declined",
        orderId,
        attemptId: input.attemptId,
        code: "CARD_DECLINED",
        message: isText(message, 400) ? message : "The card was declined. Check your details and try again.",
      };
    }
    if (outcome === "held" || (outcome === "unknown" && reason === "held_for_review")) {
      return conflict("PAYMENT_HELD", { attemptId: input.attemptId, cartVersion: input.cartVersion });
    }
    if (outcome === "in_flight" || (outcome === "unknown" && (reason === "payment_unclear" || reason === "payment_in_flight" || reason === "busy"))) {
      return conflict("PAYMENT_IN_FLIGHT", { attemptId: input.attemptId, cartVersion: input.cartVersion });
    }
    if (outcome === "paid" || outcome === "review") {
      if (events !== undefined) await deliverEvents(runtime, events);
      const origin = await siteOrigin(runtime);
      if (!origin) return { status: "pending", orderId, code: "SITE_URL_MISSING" };
      const locked = await lockCheckout(runtime, origin, input.cartKey, {});
      return "lock" in locked ? afterPayment(runtime, origin, input.cartKey, locked.lock) : locked.result;
    }
    return conflict("PROVIDER_UNAVAILABLE", { attemptId: input.attemptId, cartVersion: input.cartVersion });
  });
}

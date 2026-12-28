import { bridgeUsage, callPlugin, isMounted, withBridgeBudget, type HostRuntime } from "./call.ts";
import {
  ACCEPT_UI_DESCRIPTORS, ACCEPT_UI_SCRIPT_URLS, CHECKOUT_ERROR_STATUS, isCheckoutErrorCode,
  isRecord, isText, readCheckoutBinding, readLock,
  type AcceptUiDescriptor, type CheckoutBindingInput, type CheckoutErrorCode, type CheckoutLock,
} from "./contract.ts";
import { ensureHostReady, readPaymentAccount, readUnlockedCapabilities, siteOrigin, type HostReadiness } from "./handshake.ts";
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
  | { status: "closed"; readiness: HostReadiness };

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
  return {
    status: "conflict",
    httpStatus: CHECKOUT_ERROR_STATUS[code],
    code,
    attemptId,
    cartVersion,
    ...(earliestVerificationAt !== undefined ? { earliestVerificationAt } : {}),
    ...(code === "PROVIDER_UNAVAILABLE" ? { retryAfterSeconds: retryAfterSeconds ?? 5 } : {}),
    retryGuidance: RETRY_GUIDANCE[code],
  };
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
 * Records what Payments knows of a checkout, then reads the cart back. Only Commerce says that an order is paid: a
 * payment it put in review stays `pending` here, whatever the provider says.
 */
async function afterPayment(runtime: HostRuntime, origin: string, cartKey: string, lock: CheckoutLock): Promise<Settled> {
  const { orderId, payment: { attemptId } } = lock;
  const { attempt, code, refused } = await settleAttempt(runtime, attemptId);
  // Payments never heard of it, and the account it was locked to is gone: starting again could only be refused.
  if (code === "UNKNOWN_ATTEMPT" && await otherAccount(runtime, lock)) return { status: "pending", orderId, code: "ACCOUNT_MISMATCH" };
  if (attempt && isEnding(attempt)) {
    const told = await reportSession(runtime, attempt, origin);
    if ("refused" in told) return { status: "pending", orderId, code: "ENDING_NOT_RECORDED" };
    if (isReleased(told)) return unlessPaid(runtime, origin, cartKey, { status: "ended", orderId });
    // Someone paid at the last moment, and Commerce heard of that first.
  }
  const after = await lockCheckout(runtime, origin, cartKey, {});
  // Locked but never opened, after a crash in between, is as unpaid as an open page.
  // When Payments could not read everything, the payment may be in what it didn't see.
  if ("lock" in after && (attempt?.outcome === "open" && attempt.reason !== "lookup_incomplete" || code === "UNKNOWN_ATTEMPT")) return { status: "unpaid", orderId };
  return "result" in after ? after.result : { status: "pending", orderId, code: code ?? refused[0] ?? unsettled(attempt?.outcome) };
}

/**
 * The last look before the shopper hears that a page is open or that a checkout is over. The cart may have had an earlier
 * checkout whose payment came in late, and then the order is made and nobody should be asked to pay again.
 */
async function unlessPaid<R extends StartCheckoutResult>(runtime: HostRuntime, origin: string, cartKey: string, result: R): Promise<R | Settled> {
  const now = await lockCheckout(runtime, origin, cartKey, {});
  return "result" in now && now.result.status === "paid" ? now.result : result;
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
    const { cartKey, checkout = {}, requiredMode, binding } = input;
    if (binding !== undefined && !readCheckoutBinding(binding)) {
      return conflict("ATTEMPT_MISMATCH");
    }
    const readiness = await ensureHostReady(runtime, requiredMode ? { requiredMode } : undefined);
    const origin = readiness.checkoutOpen ? await siteOrigin(runtime) : null;
    if (!origin) return { status: "closed", readiness };
    const successUrl = storeUrl(input.successUrl, origin), cancelUrl = storeUrl(input.cancelUrl, origin);

    const payload = binding ? { ...checkout, ...binding } : checkout;
    const locked = await lockCheckout(runtime, origin, cartKey, payload);
    if ("result" in locked) return locked.result;
    const { lock } = locked, { orderId } = lock;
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
          return unlessPaid(runtime, origin, cartKey, {
            status: "accept_ui",
            orderId,
            attemptId: attempt.attemptId,
            mode: lock.mode,
            acceptUi,
          });
        }
        // Legacy Accept Hosted form fallback for draining pre-upgrade attempts.
        if (!(isText(formToken, 65_536) && isText(hostedUrl))) return pending("NO_FORM");
        return unlessPaid(runtime, origin, cartKey, {
          status: "form",
          orderId,
          payPage: url,
          hostedUrl: String(hostedUrl),
          formToken: String(formToken),
        });
      }
      return unlessPaid(runtime, origin, cartKey, { status: "redirect", orderId, url });
    }
    // Payments hands out no proofs here, so money that was taken, in review or not, is fetched and recorded now.
    if (attempt.outcome === "paid" || attempt.outcome === "review") return afterPayment(runtime, origin, cartKey, lock);
    if (isEnding(attempt)) {
      const told = await reportSession(runtime, attempt, origin);
      return "refused" in told ? pending("ENDING_NOT_RECORDED") : isReleased(told) ? unlessPaid(runtime, origin, cartKey, { status: "ended", orderId }) : afterPayment(runtime, origin, cartKey, lock);
    }
    return pending(unsettled(attempt.outcome));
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
}
export interface HoldOperationResult {
  ok: boolean;
  coupons: "skipped" | "ok" | "failed";
  inventory: "skipped" | "ok" | "failed";
  code: string | null;
}

/** Pins exact coupon and inventory holds before payment issuance (idempotent by `operationKey`). */
export async function pinHolds(runtime: HostRuntime, input: HoldOperationInput): Promise<HoldOperationResult> {
  const result: HoldOperationResult = { ok: true, coupons: "skipped", inventory: "skipped", code: null };
  const caps = readUnlockedCapabilities(runtime);
  if (input.couponRef && isMounted(runtime, "coupons")) {
    if (!caps.couponHolds) return { ...result, ok: false, coupons: "failed", code: "UNSUPPORTED_CAPABILITY" };
    const answer = await callPlugin(runtime, "coupons", "holds/pin", {
      body: { orderId: input.orderId, attemptId: input.attemptId, operationKey: input.operationKey, holdRef: input.couponRef },
    });
    if (!answer.ok) return { ...result, ok: false, coupons: "failed", code: answer.code };
    result.coupons = "ok";
  }
  if (input.inventoryRef && isMounted(runtime, "inventory")) {
    if (!caps.inventoryHolds) return { ...result, ok: false, inventory: "failed", code: "UNSUPPORTED_CAPABILITY" };
    const answer = await callPlugin(runtime, "inventory", "holds/pin", {
      body: { orderId: input.orderId, attemptId: input.attemptId, operationKey: input.operationKey, holdRef: input.inventoryRef },
    });
    if (!answer.ok) return { ...result, ok: false, inventory: "failed", code: answer.code };
    result.inventory = "ok";
  }
  return result;
}

/**
 * Releases pinned holds idempotently in deterministic order (coupon then inventory), spending from the reserved
 * budget phase so release checkpoints remain reachable after work calls finish.
 */
export async function releaseHolds(runtime: HostRuntime, input: HoldOperationInput): Promise<HoldOperationResult> {
  const result: HoldOperationResult = { ok: true, coupons: "skipped", inventory: "skipped", code: null };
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
  if (input.inventoryRef && isMounted(runtime, "inventory")) {
    if (!caps.inventoryHolds) return { ...result, ok: false, inventory: "failed", code: "UNSUPPORTED_CAPABILITY" };
    const answer = await callPlugin(runtime, "inventory", "holds/release", {
      phase: "reserve",
      body: { orderId: input.orderId, attemptId: input.attemptId, operationKey: input.operationKey, holdRef: input.inventoryRef },
    });
    if (!answer.ok) return { ...result, ok: false, inventory: "failed", code: answer.code };
    result.inventory = "ok";
  }
  return result;
}

export interface CancelCheckoutInput {
  cartKey: string;
  attemptId: string;
  cartVersion: string | null;
  idempotencyKey: string;
  op?: "begin" | "recover";
  couponRef?: string;
  inventoryRef?: string;
}
export type CancelCheckoutResult =
  | { status: "released"; orderId: string | null; attemptId: string }
  | CheckoutConflict;

interface CommerceCancelState {
  orderId: string | null;
  attemptId: string;
  lockVersion: number | null;
  generation: number | undefined;
  cartVersion: string | null;
}

async function reportLifecycleSession(
  runtime: HostRuntime,
  body: Record<string, unknown>,
  phase: "work" | "reserve" = "work",
): Promise<{ ok: true; phase: string } | { ok: false; code: string }> {
  const answer = await callPlugin(runtime, "commerce", "checkout/session", { body, phase });
  if (!answer.ok) return { ok: false, code: answer.code };
  if (!isRecord(answer.data) || !isText(answer.data.phase)) return { ok: false, code: "UNEXPECTED_ANSWER" };
  return { ok: true, phase: answer.data.phase };
}

/**
 * Cancels an open unpaid attempt under strict binding and capability attestation.
 * When Commerce advertises `checkout/cancel`, CAS-transitions `open -> cancelling` before calling Payments,
 * checkpoints hold releases (`coupon` then `stock`) with `generation`, and never releases holds until
 * Payments confirms terminal unpaid evidence.
 */
export async function cancelCheckout(runtime: HostRuntime, input: CancelCheckoutInput): Promise<CancelCheckoutResult> {
  return withBridgeBudget(runtime, async () => {
    const binding = readCheckoutBinding({
      expectedAttemptId: input.attemptId,
      expectedCartVersion: input.cartVersion,
      idempotencyKey: input.idempotencyKey,
    });
    if (!binding || binding.expectedAttemptId === null) return conflict("ATTEMPT_MISMATCH");

    const caps = readUnlockedCapabilities(runtime);
    if (!caps.commerceCancel || !caps.cancel ||
        (input.couponRef && isMounted(runtime, "coupons") && !caps.couponHolds) ||
        (input.inventoryRef && isMounted(runtime, "inventory") && !caps.inventoryHolds)) {
      return conflict("PAYMENT_HELD", { attemptId: input.attemptId, cartVersion: input.cartVersion });
    }

    const origin = await siteOrigin(runtime);
    if (!origin) return conflict("PROVIDER_UNAVAILABLE", { attemptId: input.attemptId, cartVersion: input.cartVersion });
    const began = await callPlugin(runtime, "commerce", "checkout/cancel", {
      origin,
      headers: { origin, "sec-fetch-site": "same-origin", [CART_KEY_HEADER]: input.cartKey },
      body: {
        expectedAttemptId: input.attemptId,
        expectedCartVersion: input.cartVersion,
        idempotencyKey: input.idempotencyKey,
        op: input.op ?? "begin",
      },
    });
    if (!began.ok) {
      if (isCheckoutErrorCode(began.code)) {
        return conflict(began.code, { attemptId: input.attemptId, cartVersion: input.cartVersion });
      }
      return conflict("PROVIDER_UNAVAILABLE", { attemptId: input.attemptId, cartVersion: input.cartVersion });
    }
    if (!isRecord(began.data)) {
      return conflict("PROVIDER_UNAVAILABLE", { attemptId: input.attemptId, cartVersion: input.cartVersion });
    }
    if (began.data.ok !== true) {
      const err = isRecord(began.data.error) ? began.data.error : {};
      const code = isCheckoutErrorCode(err.code) ? err.code : "PROVIDER_UNAVAILABLE";
      return conflict(code, {
        attemptId: isText(err.attemptId, 200) ? err.attemptId : input.attemptId,
        cartVersion: isText(err.cartVersion, 200) ? err.cartVersion : input.cartVersion,
        earliestVerificationAt: readIsoTime(err.earliestVerificationAt),
      });
    }
    const c = isRecord(began.data.cancel) ? began.data.cancel : {};
    const cancelState: CommerceCancelState = {
      orderId: isText(c.orderId, 200) ? c.orderId : null,
      attemptId: isText(c.attemptId, 200) ? c.attemptId : input.attemptId,
      lockVersion: typeof c.lockVersion === "number" && Number.isSafeInteger(c.lockVersion) ? c.lockVersion : null,
      generation: typeof c.generation === "number" && Number.isSafeInteger(c.generation) ? c.generation : undefined,
      cartVersion: isText(c.cartVersion, 200) ? c.cartVersion : input.cartVersion,
    };

    const answer = await callPlugin(runtime, "payments", "settlement/cancel", {
      body: { attemptId: cancelState.attemptId, idempotencyKey: input.idempotencyKey },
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
    const { earliestVerificationAt, reason, events, orderId: rawOrderId } = answer.data;
    const outcome = isText(answer.data.cancelOutcome, 64) ? answer.data.cancelOutcome : answer.data.outcome;
    const orderId = isText(rawOrderId, 200) ? rawOrderId : cancelState.orderId;
    const lockVersion = typeof answer.data.lockVersion === "number" && Number.isSafeInteger(answer.data.lockVersion)
      ? answer.data.lockVersion
      : cancelState.lockVersion;
    const verifyAt = readIsoTime(earliestVerificationAt);

    if (outcome === "paid-observed" || outcome === "paid") {
      if (events !== undefined) await deliverEvents(runtime, events);
      return conflict("ALREADY_PAID", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
    }
    if (outcome === "in_flight") {
      if (caps.commerceCancel && orderId && lockVersion !== null) {
        await reportLifecycleSession(runtime, {
          orderId, lockVersion, outcome: "in_flight",
          ...(cancelState.generation !== undefined ? { generation: cancelState.generation } : {}),
        });
      }
      return conflict("PAYMENT_IN_FLIGHT", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion, earliestVerificationAt: verifyAt });
    }
    if (outcome === "held") {
      if (caps.commerceCancel && orderId && lockVersion !== null) {
        const verifySec = toEpochSeconds(verifyAt);
        await reportLifecycleSession(runtime, {
          orderId, lockVersion, outcome: "held",
          ...(verifySec !== undefined ? { earliestVerificationAt: verifySec } : {}),
          ...(isText(reason, 200) ? { reason } : {}),
          ...(cancelState.generation !== undefined ? { generation: cancelState.generation } : {}),
        });
      }
      return conflict("PAYMENT_HELD", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion, earliestVerificationAt: verifyAt });
    }
    if (outcome !== "expired-unpaid" && outcome !== "not-created" && outcome !== "released") {
      return conflict("PROVIDER_UNAVAILABLE", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
    }

    // Record terminal unpaid evidence in Commerce first (moves cancelling -> releasing, or released when no holds remain).
    let commercePhase: string | null = null;
    const attempt = readAttempt(answer.data);
    if (attempt && isEnding(attempt)) {
      const told = await reportSession(runtime, attempt, origin);
      if ("refused" in told) {
        return conflict("PROVIDER_UNAVAILABLE", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
      }
      if (told.phase === "paid") {
        return conflict("ALREADY_PAID", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
      }
      commercePhase = told.phase;
    } else if (outcome === "released" && orderId && lockVersion !== null) {
      // `readAttempt` excludes Payments' `released` outcome; report the terminal ending explicitly to Commerce.
      const body: Record<string, unknown> = isRecord(answer.data.session)
        ? { orderId, lockVersion, outcome: "expired-unpaid", session: answer.data.session }
        : { orderId, lockVersion, outcome: "not-created" };
      if (cancelState.generation !== undefined) body.generation = cancelState.generation;
      const told = await reportLifecycleSession(runtime, body);
      if (!told.ok) {
        return conflict("PROVIDER_UNAVAILABLE", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
      }
      if (told.phase === "paid") {
        return conflict("ALREADY_PAID", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
      }
      commercePhase = told.phase;
    } else {
      return conflict("PROVIDER_UNAVAILABLE", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
    }

    // Terminal unpaid confirmed: release exact holds and checkpoint each release as one bounded sequence.
    const releaseCoupon = Boolean(input.couponRef && isMounted(runtime, "coupons"));
    const releaseInventory = Boolean(input.inventoryRef && isMounted(runtime, "inventory"));
    const holdsNeeded = (releaseCoupon ? 1 : 0) + (releaseInventory ? 1 : 0);
    if (holdsNeeded > 0) {
      const canCheckpoint = Boolean(orderId && lockVersion !== null && cancelState.generation !== undefined);
      const checkpointsNeeded = canCheckpoint ? holdsNeeded : 0;
      const usage = bridgeUsage(runtime);
      if (usage) {
        const limit = checkpointsNeeded > 0 ? usage.workLimit : usage.totalLimit;
        if (usage.used + holdsNeeded + checkpointsNeeded > limit) {
          return conflict("PROVIDER_UNAVAILABLE", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
        }
      }
      const released = await releaseHolds(runtime, {
        orderId: orderId ?? cancelState.attemptId,
        attemptId: cancelState.attemptId,
        operationKey: input.idempotencyKey,
        couponRef: input.couponRef,
        inventoryRef: input.inventoryRef,
      });
      if (!released.ok) {
        return conflict("PROVIDER_UNAVAILABLE", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
      }
      if (canCheckpoint && orderId && lockVersion !== null && cancelState.generation !== undefined) {
        if (released.coupons === "ok") {
          const cp = await reportLifecycleSession(runtime, {
            orderId, lockVersion, outcome: "release-checkpoint", checkpoint: "coupon", generation: cancelState.generation,
          });
          if (!cp.ok) return conflict("PROVIDER_UNAVAILABLE", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
          if (cp.phase === "paid") return conflict("ALREADY_PAID", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
          commercePhase = cp.phase;
        }
        if (released.inventory === "ok") {
          const cp = await reportLifecycleSession(runtime, {
            orderId, lockVersion, outcome: "release-checkpoint", checkpoint: "stock", generation: cancelState.generation,
          });
          if (!cp.ok) return conflict("PROVIDER_UNAVAILABLE", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
          if (cp.phase === "paid") return conflict("ALREADY_PAID", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
          commercePhase = cp.phase;
        }
      }
    }

    if (commercePhase !== "released") {
      return conflict("PROVIDER_UNAVAILABLE", { attemptId: cancelState.attemptId, cartVersion: cancelState.cartVersion });
    }
    return { status: "released", orderId, attemptId: cancelState.attemptId };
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

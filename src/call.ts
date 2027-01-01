import { AsyncLocalStorage } from "node:async_hooks";
import type { withEmDashRuntime } from "emdash/middleware";
import {
  BRIDGE_BUDGET, CAPABILITY_ROUTES, isRecord, PLUGIN_IDS, READ_ROUTES, STORE_ROUTES,
  type AllowedPlugin, type AllowedRoute, type CapabilityPlugin, type StorePlugin,
} from "./contract.ts";
import type { InventoryContext } from "./inventory-engine.ts";

type EmDashRuntime = Parameters<Parameters<typeof withEmDashRuntime>[0]>[0];
/** The part of EmDash's runtime the host uses, with optional Store Worker inventory hold engine wiring. */
export type HostRuntime = Pick<
  EmDashRuntime,
  "db" | "config" | "getPluginRouteMeta" | "handlePluginApiRoute" | "configuredPlugins" | "sandboxedPlugins" | "sandboxedPluginEntries"
> & InventoryContext;
export type RunWithRuntime = <T>(run: (runtime: HostRuntime) => T | Promise<T>) => Promise<T>;

/** A plugin's answer, or the code of its refusal. A plugin's own words are dropped: they can quote what it was sent. */
export type CallResult = { ok: true; data: unknown } | { ok: false; code: string };

/** Every refusal the plugins document. Anything else is `CALL_FAILED`: nothing is known, so send it again. */
const KNOWN_CODES = new Set([
  "STORE_ONLY", "METHOD_NOT_ALLOWED",
  // Commerce
  "BAD_HOST_BINDING", "BAD_SESSION", "SESSION_REFUSED", "LOCK_NOT_FOUND", "BAD_PROOF", "BUSY", "BAD_FULFILLMENT",
  // Payments
  "NOT_CONNECTED", "KEYS_UNREADABLE", "HOST_KEY_MISSING", "ACCOUNT_MISMATCH", "MODE_MISMATCH", "ACCOUNT_NOT_READY", "REQUEST_CHANGED",
  "BAD_SIGNATURE", "WEBHOOK_NOT_SET_UP", "UNKNOWN_ATTEMPT", "NOT_PAID", "BAD_REQUEST", "BAD_RETURN_URL",
  "STRIPE_UNAVAILABLE", "AUTHORIZE_NET_UNAVAILABLE", "SETTLEMENT_UNAVAILABLE",
  // Ship
  "BAD_SYNC_REQUEST",
  // Unlocked checkout, AcceptUI.js, and pinned holds
  "ATTEMPT_MISMATCH", "CHECKOUT_FROZEN", "CANCEL_IN_PROGRESS", "PAYMENT_IN_FLIGHT", "PAYMENT_HELD",
  "ALREADY_PAID", "COUPON_WINDOW_TOO_SHORT", "PROVIDER_UNAVAILABLE",
  "HOLD_PIN_FAILED", "HOLD_RELEASE_FAILED", "SUBMIT_IN_FLIGHT", "SUBMIT_HELD", "CARD_DECLINED",
  "INVENTORY_ENGINE_UNBOUND", "INVENTORY_ENGINE_UNHEALTHY",
  "UNSUPPORTED_CAPABILITY", "BRIDGE_BUDGET_EXCEEDED", "BRIDGE_BUDGET_WORK_EXCEEDED",
  // EmDash, before the plugin runs
  "NOT_FOUND", "STORAGE_INDEXES_NOT_READY", "INVALID_PLUGIN_REQUEST",
]);
export const CALL_FAILED = "CALL_FAILED";

/**
 * EmDash passes on only the message of a sandboxed plugin's error, as `ROUTE_ERROR`, and its Node sandbox puts words
 * in front of it. So the plugin's code is looked for anywhere in the message; the first one is the plugin's.
 */
export function refusalCode(error: unknown): string {
  const { code, message } = isRecord(error) || error instanceof Error ? error as { code?: unknown; message?: unknown } : {};
  const named = typeof message === "string" ? message.match(/\b[A-Z][A-Z0-9_]+\b/g)?.find((word) => KNOWN_CODES.has(word)) : undefined;
  return named ?? (typeof code === "string" && KNOWN_CODES.has(code) ? code : CALL_FAILED);
}

export type BudgetPhase = "work" | "reserve";
export interface BridgeBudgetLimits { work: number; reserve: number; total: number }
export interface BridgeBudgetUsage { used: number; workLimit: number; reserveLimit: number; totalLimit: number }
export interface WorkLease { draw(slots?: number): void; release(): void }

interface BudgetState {
  workUsed: number;
  reserveUsed: number;
  leasedWork: number;
  workLimit: number;
  reserveLimit: number;
  totalLimit: number;
}

const budgetStore = new AsyncLocalStorage<BudgetState>();

/**
 * Runs `work` with a hard per-route host-bridge call budget (default 27 work + 3 reserve = 30 total).
 * Scoped via AsyncLocalStorage so concurrent routes sharing EmDash's per-isolate runtime singleton stay isolated.
 */
export async function withBridgeBudget<T>(
  _runtime: HostRuntime,
  work: () => Promise<T>,
  limits: BridgeBudgetLimits = BRIDGE_BUDGET,
): Promise<T> {
  if (budgetStore.getStore()) return work();
  const state: BudgetState = {
    workUsed: 0,
    reserveUsed: 0,
    leasedWork: 0,
    workLimit: limits.work,
    reserveLimit: limits.reserve,
    totalLimit: limits.total,
  };
  return budgetStore.run(state, work);
}

/** Current call-budget usage for this async route context, or null when running outside `withBridgeBudget`. */
export function bridgeUsage(_runtime?: HostRuntime): BridgeBudgetUsage | null {
  const state = budgetStore.getStore();
  if (!state) return null;
  return {
    used: state.workUsed + state.reserveUsed,
    workLimit: state.workLimit,
    reserveLimit: state.reserveLimit,
    totalLimit: state.totalLimit,
  };
}

/**
 * Synchronously leases `slots` calls from the route's remaining work budget (`27` limit).
 * Unleased work calls and `"reserve"` calls cannot steal leased slots; `draw` releases slots immediately before
 * executing leased calls, and `release` returns any unused slots on early exit.
 */
export function tryLeaseWork(_runtime: HostRuntime, slots: number): WorkLease | null {
  if (!Number.isSafeInteger(slots) || slots < 0) return null;
  const state = budgetStore.getStore();
  if (!state || slots === 0) return { draw() {}, release() {} };
  if (state.workUsed + state.leasedWork + slots > state.workLimit ||
      state.workUsed + state.reserveUsed + state.leasedWork + slots > state.totalLimit) {
    return null;
  }
  state.leasedWork += slots;
  let remaining = slots;
  return {
    draw(count = 1) {
      if (!Number.isSafeInteger(count) || count <= 0 || remaining <= 0) return;
      const take = Math.min(count, remaining);
      state.leasedWork -= take;
      remaining -= take;
    },
    release() {
      if (remaining > 0) {
        state.leasedWork -= remaining;
        remaining = 0;
      }
    },
  };
}

function consumeBudget(_runtime: HostRuntime, phase: BudgetPhase): void {
  const state = budgetStore.getStore();
  if (!state) return;
  if (phase === "work") {
    if (state.workUsed + state.leasedWork >= state.workLimit ||
        state.workUsed + state.reserveUsed + state.leasedWork >= state.totalLimit) {
      throw new Error("BRIDGE_BUDGET_WORK_EXCEEDED: work budget exhausted; reserve calls remain for checkpointing.");
    }
    state.workUsed += 1;
    return;
  }
  if (state.workUsed + state.reserveUsed + state.leasedWork >= state.totalLimit) {
    throw new Error("BRIDGE_BUDGET_EXCEEDED: host bridge call budget exhausted.");
  }
  state.reserveUsed += 1;
}

function isAllowedRoute(plugin: string, route: string): boolean {
  const required = Object.hasOwn(STORE_ROUTES, plugin) ? STORE_ROUTES[plugin as StorePlugin] : undefined;
  if ((required as readonly string[] | undefined)?.includes(route)) return true;
  const optional = Object.hasOwn(CAPABILITY_ROUTES, plugin) ? CAPABILITY_ROUTES[plugin as CapabilityPlugin] : undefined;
  return (optional as readonly string[] | undefined)?.includes(route) === true;
}

/** A plugin call needs some address; no plugin reads one that isn't given on purpose. */
const NO_ORIGIN = "https://store.invalid";

async function send(
  runtime: HostRuntime, pluginId: string, route: string, init: { method: "GET" | "POST"; headers?: Record<string, string>; body?: BodyInit; search?: string },
  origin = NO_ORIGIN, person?: Parameters<HostRuntime["handlePluginApiRoute"]>[4], phase: BudgetPhase = "work",
): Promise<CallResult> {
  consumeBudget(runtime, phase);
  const { search = "", ...rest } = init;
  try {
    const request = new Request(new URL(`/_emdash/api/plugins/${pluginId}/${route}${search}`, origin), rest);
    const answer = await runtime.handlePluginApiRoute(pluginId, init.method, route, request, person);
    if (answer.success) return { ok: true, data: "data" in answer ? answer.data : undefined };
    return { ok: false, code: refusalCode("error" in answer ? answer.error : undefined) };
  } catch (error) {
    return { ok: false, code: refusalCode(error) };
  }
}

export interface StoreCall {
  /** Sent as JSON, unless `bytes` is given. */
  body?: unknown;
  bytes?: Uint8Array<ArrayBuffer>;
  headers?: Record<string, string>;
  /** The store's own address, for the one door that checks it (`checkout/addons/start`). */
  origin?: string;
  /** `reserve` spends from the final 3 reserved calls for checkpointing, release, or final response. */
  phase?: BudgetPhase;
}

/**
 * The only way the host calls a plugin: one route of its frozen allowlist, with nobody signed in. A route outside the
 * list is a defect in the store's code and is refused before anything is sent.
 */
export async function callPlugin<P extends AllowedPlugin>(
  runtime: HostRuntime, plugin: P, route: AllowedRoute<P>, { body = {}, bytes, headers, origin, phase = "work" }: StoreCall = {},
): Promise<CallResult> {
  if (!isAllowedRoute(plugin, route)) throw new Error("ROUTE_NOT_ALLOWED: the host does not call that plugin route.");
  return send(runtime, PLUGIN_IDS[plugin], route, {
    method: "POST",
    headers: bytes ? { ...headers } : { "content-type": "application/json", ...headers },
    body: bytes ?? JSON.stringify(body),
  }, origin, undefined, phase);
}

/** Whether the store has the plugin and it is on. */
export function isMounted(runtime: Pick<HostRuntime, "getPluginRouteMeta">, plugin: AllowedPlugin): boolean {
  const probe = Object.hasOwn(STORE_ROUTES, plugin)
    ? STORE_ROUTES[plugin as StorePlugin][0]
    : CAPABILITY_ROUTES[plugin as CapabilityPlugin][0];
  return runtime.getPluginRouteMeta(PLUGIN_IDS[plugin], probe) !== null;
}

/**
 * Whether the store's version of a plugin has these doors. For one a sandboxed plugin doesn't declare, EmDash still
 * answers "private", but it can't say which methods it takes.
 */
export function hasDoors<P extends AllowedPlugin>(runtime: Pick<HostRuntime, "getPluginRouteMeta">, plugin: P, routes: readonly AllowedRoute<P>[]): boolean {
  return routes.every((route) => {
    const door = runtime.getPluginRouteMeta(PLUGIN_IDS[plugin], route);
    return door?.public === false && door.methods?.includes("POST") === true;
  });
}

/** Commerce's public catalog, one page or one item. These routes only read. */
export function readCatalog(runtime: HostRuntime, ask: { cursor?: string | undefined } | { itemId: string }): Promise<CallResult> {
  const [route, query] = "itemId" in ask ? [READ_ROUTES.catalogShow, new URLSearchParams({ itemId: ask.itemId })]
    : [READ_ROUTES.catalogList, new URLSearchParams(ask.cursor ? { cursor: ask.cursor } : {})];
  return send(runtime, PLUGIN_IDS.commerce, route, { method: "GET", search: query.size > 0 ? `?${query}` : "" });
}

/** The person an MCP token belongs to, as far as Commerce needs to know them. */
export interface Principal { id: string; role: number }

/**
 * Commerce's orders, one page or one order. Its `orders` door also changes orders, so the body is made here and can
 * only read. It is the one call that names a person, because Commerce checks their role itself; their name and email
 * stay behind.
 */
export function readOrders(runtime: HostRuntime, { id, role }: Principal, ask: { cursor?: string | undefined } | { orderId: string }): Promise<CallResult> {
  const body = "orderId" in ask ? { action: "show", orderId: ask.orderId }
    : { action: "list", order: "newest", ...(ask.cursor ? { cursor: ask.cursor } : {}) };
  return send(runtime, PLUGIN_IDS.commerce, READ_ROUTES.orders,
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, undefined,
    { id, role, email: "", name: null, createdAt: new Date(0) });
}

/**
 * EmDash's own entry point for the store's code. Loaded when first used: the module exists only inside an EmDash site.
 * A warm isolate doesn't hear of a plugin turned off or on in another one, so it looks first and fails if it can't, as
 * EmDash does before a plugin route over HTTP.
 */
export const emdashRuntime: RunWithRuntime = async (run) => (await import("emdash/middleware")).withEmDashRuntime(async (runtime) => {
  await runtime.refreshPluginState();
  return run(runtime);
});

/** `work`, or `late` once `ms` have passed. What was started goes on by itself; every step of it is safe to repeat. */
export async function within<T, L>(ms: number, work: Promise<T>, late: L): Promise<T | L> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  work.catch(() => {});
  try {
    return await Promise.race([work, new Promise<L>((resolve) => { timer = setTimeout(() => resolve(late), Math.max(0, ms)); })]);
  } finally {
    clearTimeout(timer);
  }
}

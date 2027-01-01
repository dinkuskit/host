import { AsyncLocalStorage } from "node:async_hooks";
import { isRecord, isText } from "./contract.ts";

/**
 * Transport-independent Store Worker inventory hold port (Alternative 2).
 *
 * Automated checkout holds live in the store Worker's own SQLite Durable Object
 * (`InventoryPool` / `LocalSingleStoreInventory`), keeping `@dinkuskit/host` decoupled from
 * `@dinkuskit/inventory` while enforcing fail-closed diagnostics (`D5`).
 */

export const SHOPPER_INVENTORY_ERROR_CODE = "inventory_unavailable" as const;
export const SHOPPER_INVENTORY_ERROR_MESSAGE = "Inventory is currently unavailable. Please try again shortly." as const;

export type InventoryEngineErrorCode = "INVENTORY_ENGINE_UNBOUND" | "INVENTORY_ENGINE_UNHEALTHY";
export type InventoryEngineStatus = "unconfigured" | "ready" | "unbound" | "unhealthy";

export interface ShopperInventoryError {
  code: typeof SHOPPER_INVENTORY_ERROR_CODE;
  message: string;
}

export interface InventoryCapabilitiesInput {
  siteId?: string;
}

export type InventoryCapabilitiesResult =
  | { ok: true; active: boolean; generation: number; maxBasketLines?: number }
  | { ok: false; code: string; message?: string };

export interface InventoryHoldLine {
  sku: string;
  quantity: number;
  locationId?: string;
}

export interface InventoryPinInput {
  orderId: string;
  attemptId: string;
  operationKey: string;
  holdRef: string;
  lines?: readonly InventoryHoldLine[];
  siteId?: string;
}

export type InventoryPinResult =
  | { ok: true; holdRef: string; status: string }
  | { ok: false; code: string; retryable?: boolean };

export interface InventoryReleaseInput {
  orderId: string;
  attemptId: string;
  operationKey: string;
  holdRef: string;
  siteId?: string;
}

export type InventoryReleaseResult =
  | { ok: true; status: string }
  | { ok: false; code: string; retryable?: boolean };

export interface InventoryConsumeInput {
  orderId: string;
  operationKey: string;
  holdRef: string;
  linkedOperationId?: string;
  siteId?: string;
}

export type InventoryConsumeResult =
  | { ok: true; status: string }
  | { ok: false; code: string; retryable?: boolean };

export interface InventoryAvailabilityInput {
  skus: readonly string[];
  locationId?: string;
  siteId?: string;
}

export interface InventoryAvailabilityItem {
  sku: string;
  available: number;
  locationId?: string;
  tracked?: boolean;
}

export type InventoryAvailabilityResult =
  | { ok: true; items: readonly InventoryAvailabilityItem[] }
  | { ok: false; code: string; retryable?: boolean };

export interface InventoryHoldEngine {
  capabilities(input?: InventoryCapabilitiesInput): Promise<InventoryCapabilitiesResult>;
  pin(input: InventoryPinInput): Promise<InventoryPinResult>;
  release(input: InventoryReleaseInput): Promise<InventoryReleaseResult>;
  consume?(input: InventoryConsumeInput): Promise<InventoryConsumeResult>;
  availability?(input: InventoryAvailabilityInput): Promise<InventoryAvailabilityResult>;
}

export type InventoryEngineResolver = (env: unknown) => InventoryHoldEngine | null | undefined;

export interface InventoryEngineDiagnostic {
  status: InventoryEngineStatus;
  /** Typed fail-closed error code when `"unbound"` or `"unhealthy"`; null otherwise. */
  code: InventoryEngineErrorCode | null;
  /** Operator-only explanation naming the missing binding or migration/activation step. Never expose to shoppers. */
  operatorMessage: string | null;
  /** Generic non-sensitive error code safe to return to shoppers when unavailable. */
  shopperCode: typeof SHOPPER_INVENTORY_ERROR_CODE | null;
  /** Generic non-sensitive error message safe to return to shoppers when unavailable. */
  shopperMessage: string | null;
  /** Active Durable Object inventory generation when status is `"ready"`. */
  generation?: number;
  /** Optional per-basket line limit advertised by the engine when status is `"ready"`. */
  maxBasketLines?: number;
  /** Sanitized internal status token for admin diagnostics when unavailable. */
  reason?: string;
}

export interface InventoryContext {
  inventoryEngine?: InventoryHoldEngine | null;
  resolveInventoryEngine?: InventoryEngineResolver;
  requireInventoryEngine?: boolean;
  env?: unknown;
}

export interface InventoryEngineProbe {
  diagnostic: InventoryEngineDiagnostic;
  engine: InventoryHoldEngine | null;
}

export const OPERATOR_INVENTORY_UNBOUND_MESSAGE =
  "Checkout is closed: the Store Worker inventory Durable Object is not bound. Add the InventoryPool binding in wrangler.jsonc and pass inventoryEngine (or resolveInventoryEngine) to createStoreHost, then redeploy.";

export const OPERATOR_INVENTORY_INACTIVE_MESSAGE =
  "Checkout is closed: the Store Worker inventory Durable Object is not active or has not completed migration/handoff. Run the SQLite Durable Object migrations and complete handoff activation, then check health again.";

export const OPERATOR_INVENTORY_UNHEALTHY_MESSAGE =
  "Checkout is closed: the Store Worker inventory Durable Object is unhealthy or unreachable. Check the InventoryPool binding, SQLite Durable Object migrations, and Worker runtime logs.";

const ENGINE_CODE_PATTERN = /^[A-Za-z0-9_:-]{1,64}$/;

const inventoryContextStore = new AsyncLocalStorage<InventoryContext>();

export function withInventoryContext<T>(context: InventoryContext, work: () => T): T {
  return inventoryContextStore.run(context, work);
}

export function shopperInventoryError(): ShopperInventoryError {
  return { code: SHOPPER_INVENTORY_ERROR_CODE, message: SHOPPER_INVENTORY_ERROR_MESSAGE };
}

export function sanitizeEngineCode(value: unknown, fallback: string): string {
  return typeof value === "string" && ENGINE_CODE_PATTERN.test(value) ? value : fallback;
}

function isEngineObject(value: unknown): value is InventoryHoldEngine {
  return (
    isRecord(value) &&
    typeof value.capabilities === "function" &&
    typeof value.pin === "function" &&
    typeof value.release === "function"
  );
}

interface ResolvedBinding {
  configured: boolean;
  engine: InventoryHoldEngine | null;
  resolveFailed: boolean;
}

export function resolveInventoryBinding(runtime?: InventoryContext): ResolvedBinding {
  const als = inventoryContextStore.getStore();
  const directEngine = runtime?.inventoryEngine !== undefined ? runtime.inventoryEngine : als?.inventoryEngine;
  const resolver = runtime?.resolveInventoryEngine ?? als?.resolveInventoryEngine;
  const explicitRequire = runtime?.requireInventoryEngine !== undefined ? runtime.requireInventoryEngine : als?.requireInventoryEngine;
  const env = als?.env !== undefined ? als.env : runtime?.env;

  if (directEngine !== undefined) {
    if (directEngine === null) {
      return { configured: true, engine: null, resolveFailed: false };
    }
    if (isEngineObject(directEngine)) {
      return { configured: true, engine: directEngine, resolveFailed: false };
    }
    return { configured: true, engine: null, resolveFailed: true };
  }

  if (resolver !== undefined) {
    let resolved: unknown;
    try {
      resolved = resolver(env);
    } catch {
      return { configured: true, engine: null, resolveFailed: true };
    }
    if (resolved === null) {
      return { configured: true, engine: null, resolveFailed: false };
    }
    if (resolved === undefined) {
      return { configured: explicitRequire !== false, engine: null, resolveFailed: false };
    }
    if (isEngineObject(resolved)) {
      return { configured: true, engine: resolved, resolveFailed: false };
    }
    return { configured: true, engine: null, resolveFailed: true };
  }

  if (explicitRequire === true) {
    return { configured: true, engine: null, resolveFailed: false };
  }

  return { configured: false, engine: null, resolveFailed: false };
}

export function isInventoryEngineConfigured(runtime?: InventoryContext): boolean {
  return resolveInventoryBinding(runtime).configured;
}

function makeUnboundDiagnostic(reason = "unbound"): InventoryEngineDiagnostic {
  return Object.freeze({
    status: "unbound",
    code: "INVENTORY_ENGINE_UNBOUND",
    operatorMessage: OPERATOR_INVENTORY_UNBOUND_MESSAGE,
    shopperCode: SHOPPER_INVENTORY_ERROR_CODE,
    shopperMessage: SHOPPER_INVENTORY_ERROR_MESSAGE,
    reason,
  });
}

function makeUnhealthyDiagnostic(reason: string, operatorMessage = OPERATOR_INVENTORY_UNHEALTHY_MESSAGE): InventoryEngineDiagnostic {
  return Object.freeze({
    status: "unhealthy",
    code: "INVENTORY_ENGINE_UNHEALTHY",
    operatorMessage,
    shopperCode: SHOPPER_INVENTORY_ERROR_CODE,
    shopperMessage: SHOPPER_INVENTORY_ERROR_MESSAGE,
    reason,
  });
}

/**
 * Probes the configured Store Worker `InventoryHoldEngine` (if any) and returns a fail-closed diagnostic.
 * Never throws and never echoes arbitrary upstream error text into operator or shopper messages.
 */
export async function probeInventoryEngine(
  runtime?: InventoryContext,
  input?: InventoryCapabilitiesInput,
): Promise<InventoryEngineProbe> {
  const binding = resolveInventoryBinding(runtime);
  if (!binding.configured) {
    return {
      diagnostic: Object.freeze({
        status: "unconfigured",
        code: null,
        operatorMessage: null,
        shopperCode: null,
        shopperMessage: null,
      }),
      engine: null,
    };
  }
  if (binding.resolveFailed) {
    return { diagnostic: makeUnhealthyDiagnostic("resolver_failed"), engine: null };
  }
  if (!binding.engine) {
    return { diagnostic: makeUnboundDiagnostic("unbound"), engine: null };
  }

  let caps: unknown;
  try {
    const arg = input?.siteId && isText(input.siteId, 200) ? { siteId: input.siteId } : undefined;
    caps = await binding.engine.capabilities(arg);
  } catch {
    return { diagnostic: makeUnhealthyDiagnostic("unreachable"), engine: null };
  }

  if (!isRecord(caps) || typeof caps.ok !== "boolean") {
    return { diagnostic: makeUnhealthyDiagnostic("invalid_capabilities"), engine: null };
  }
  if (caps.ok === false) {
    return {
      diagnostic: makeUnhealthyDiagnostic(sanitizeEngineCode(caps.code, "error")),
      engine: null,
    };
  }

  if (
    typeof caps.active !== "boolean" ||
    typeof caps.generation !== "number" ||
    !Number.isSafeInteger(caps.generation) ||
    caps.generation < 0
  ) {
    return { diagnostic: makeUnhealthyDiagnostic("invalid_capabilities"), engine: null };
  }
  if (
    caps.maxBasketLines !== undefined &&
    (typeof caps.maxBasketLines !== "number" || !Number.isSafeInteger(caps.maxBasketLines) || caps.maxBasketLines <= 0)
  ) {
    return { diagnostic: makeUnhealthyDiagnostic("invalid_capabilities"), engine: null };
  }

  if (!caps.active) {
    const reason = caps.generation === 0 ? "unmigrated" : "inactive";
    return {
      diagnostic: makeUnhealthyDiagnostic(reason, OPERATOR_INVENTORY_INACTIVE_MESSAGE),
      engine: null,
    };
  }

  return {
    diagnostic: Object.freeze({
      status: "ready",
      code: null,
      operatorMessage: null,
      shopperCode: null,
      shopperMessage: null,
      generation: caps.generation,
      ...(caps.maxBasketLines !== undefined ? { maxBasketLines: caps.maxBasketLines } : {}),
    }),
    engine: binding.engine,
  };
}

export function validateHoldLines(lines: unknown): readonly InventoryHoldLine[] | null {
  if (!Array.isArray(lines)) return null;
  const validated: InventoryHoldLine[] = [];
  for (const item of lines) {
    if (
      !isRecord(item) ||
      !isText(item.sku, 200) ||
      item.sku.trim().length === 0 ||
      typeof item.quantity !== "number" ||
      !Number.isSafeInteger(item.quantity) ||
      item.quantity <= 0
    ) {
      return null;
    }
    if (item.locationId !== undefined && (!isText(item.locationId, 200) || item.locationId.trim().length === 0)) {
      return null;
    }
    validated.push({
      sku: item.sku,
      quantity: item.quantity,
      ...(item.locationId !== undefined ? { locationId: item.locationId } : {}),
    });
  }
  return validated;
}

export function validateAvailabilityItems(items: unknown): readonly InventoryAvailabilityItem[] | null {
  if (!Array.isArray(items)) return null;
  const validated: InventoryAvailabilityItem[] = [];
  for (const item of items) {
    if (
      !isRecord(item) ||
      !isText(item.sku, 200) ||
      item.sku.trim().length === 0 ||
      typeof item.available !== "number" ||
      !Number.isFinite(item.available)
    ) {
      return null;
    }
    if (item.locationId !== undefined && (!isText(item.locationId, 200) || item.locationId.trim().length === 0)) {
      return null;
    }
    if (item.tracked !== undefined && typeof item.tracked !== "boolean") {
      return null;
    }
    validated.push({
      sku: item.sku,
      available: item.available,
      ...(item.locationId !== undefined ? { locationId: item.locationId } : {}),
      ...(item.tracked !== undefined ? { tracked: item.tracked } : {}),
    });
  }
  return validated;
}

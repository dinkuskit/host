# Changelog

## 0.2.0 — 2027-01-01

- **Inventory holds (Alternative 2).** Added the decoupled `InventoryHoldEngine` port, optional `inventoryEngine` /
  `resolveInventoryEngine` / `requireInventoryEngine` options on `createStoreHost` and `HostRuntime`, direct
  `pinHolds` / `releaseHolds` / `cancelCheckout` / `consumeInventoryHold` / `checkInventoryAvailability` dispatch, and
  fail-closed `INVENTORY_ENGINE_UNBOUND` / `INVENTORY_ENGINE_UNHEALTHY` operator diagnostics with non-sensitive
  `inventory_unavailable` shopper errors.
- **Checkout.** Added unlocked checkout flow, Authorize.net AcceptUI.js wiring, inventory hold coordination, and
  `AsyncLocalStorage`-isolated bridge budget metering; hardened final instruction fencing, cart/submit binding
  validation, and interleaved cancel sequencing.
- **Health.** A store without Commerce is told `COMMERCE_MISSING` alone, without `senders_invalid` beside it, and the
  courier no longer logs `SENDER_NOT_MOUNTED` for it every minute. A mounted Commerce that sends no news is still
  reported. The `TIMER_STALE` message covers local development too.
- **Types.** The published declarations import `./*.js`, not `./*.ts` files the package doesn't hold.
- **Addresses.** `visitorIp` answers null for malformed IPv6 such as `::::` and for IPv4 with leading zeros, and accepts
  IPv6 that ends in an IPv4 address, such as `::ffff:192.0.2.1`.
- **Package.** The README has install steps and the Registry ids plugins must be mounted under; `SECURITY.md` ships with
  the package.

## 0.1.0 — 2026-12-25

The first version.

- **Checkout.** `createStoreHost` starts, continues and settles checkout between Commerce and Payments with the store's own
  Stripe or Authorize.net keys, answers the providers' webhooks, and runs late payments, Ship and the courier each minute.
- **Build profile.** Commerce, Payments and Ship are called under the ids of the store's build profile
  (`DINKUS_COMMERCE_PROFILE`, baked in by Vite): their stable listings, or under `beta` their `-beta` ones. Any other
  value keeps checkout closed. No request can name a plugin.
- **Services.** `createStoreServices` keeps what a storefront runs on, request by request. Every request gets the
  merchant's own database, settings and checkout unless the store's own middleware gave that one request others.
- **Addresses.** `readTrustedReturnOrigin` reads the store's own origin from its settings alone, and `visitorIp` the
  visitor's address from Cloudflare.
- **Agents.** `@dinkuskit/host/mcp` adds four read-only tools to EmDash's MCP endpoint, off until an Administrator turns
  them on.

Works with EmDash `>=1.7.1 <2` (tested on 1.8.0), Astro 7 and Node 24.

# AGENTS.md — `@dinkuskit/host`

Public TypeScript runtime (`@dinkuskit/host`, MIT) bridging sandboxed DinkusKit plugins (Commerce, Payments, Ship, Courier) inside any merchant's EmDash Cloudflare Worker (`pnpm@11.9.0`, Node `24.22.0` per `.nvmrc`). Org rules and vision live in [dinkuskit/.github](https://github.com/dinkuskit/.github).

## Boundary

- **Owns:** Worker-side checkout start & settlement (`src/checkout-start.ts`, `src/settle.ts`), HKDF `host_proof_key` derivation & sync (`src/proof-key.ts`, `src/handshake.ts`), payment webhook intake (`src/webhook.ts`), minute cron coordinator (`src/reconcile.ts`, `src/senders.ts`), read-only store MCP adapters (`src/mcp.ts`, `src/mcp-plugins.ts`), and request/service wiring (`src/index.ts`, `src/request.ts`, `src/services.ts`, `src/contract.ts`, `src/call.ts`).
- **Non-goals:** zero storefront UI, CSS, themes, or CMS schemas; zero store data storage; never reference company domains inside the package (`tests/unit/contract.test.ts` enforces this); never loosen settlement authority (only Commerce marks an order paid).

## Verify before pushing

```sh
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm test                    # all unit + real workerd/SQLite Commerce/Payments/Ship integration tests
pnpm run verify:consumer     # packs with pnpm, verifies ./dist/* exports, installs outside repo & smoke-tests
node --test tests/workflows/*.test.mjs
```

## Packaging & Release

- **Always pack with `pnpm`** (`prepack` refuses `npm pack` because only pnpm rewrites `publishConfig.exports` from `./src/*.ts` to `./dist/*.js`).
- Releases publish to npm via `.github/workflows/release.yml` (2-job OIDC Trusted Publishing, zero static `NPM_TOKEN`) from version tags (`vX.Y.Z` → `--tag latest`, `vX.Y.Z-beta.N` → `--tag beta`).

## Gates

Automated review is evidence, not merge authority. Never publish to npm, push release tags, change rulesets/security settings, or merge without explicit owner approval.

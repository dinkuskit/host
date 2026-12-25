# Security Policy

See [dinkuskit/.github/SECURITY.md](https://github.com/dinkuskit/.github/blob/main/SECURITY.md) for vulnerability reporting and disclosure timelines.

## `@dinkuskit/host` Security Model

1. **Point-to-point private route allowlist (`src/contract.ts`):**
   - `@dinkuskit/host` only calls explicitly enumerated plugin IDs (`Commerce`, `Payments`, `Ship`) and route names. Arbitrary plugin IDs or unlisted routes are refused.
   - Private plugin routes called by `@dinkuskit/host` must refuse any request carrying a signed-in user or API token.
2. **`host_proof_key` derivation (`src/proof-key.ts`):**
   - Derived deterministically via HKDF from the Worker's `EMDASH_ENCRYPTION_KEY` secret and written encrypted into Commerce and Payments plugin settings only when missing or rotated.
   - Never returned in HTTP responses, MCP tool outputs, or logs.
3. **Settlement authority (`src/settle.ts`, `src/reconcile.ts`):**
   - Only Commerce may mark an order paid, after independently verifying the signed payment proof from Payments.
   - Events refused by Commerce are never acknowledged, so Payments re-offers them on the next reconciliation tick.
   - Account switches or proof-key mismatches close new checkouts fail-closed while preserving settlement for already-captured payments.
4. **Read-only MCP boundary (`src/mcp.ts`, `src/mcp-plugins.ts`):**
   - Optional (`dinkus-host-catalog`, `dinkus-host-orders`), off by default, read-only, zero shopper PII or payment secrets.
5. **Zero static npm tokens:**
   - Releases publish strictly via GitHub Actions OIDC Trusted Publishing with Sigstore provenance (`.github/workflows/release.yml`).

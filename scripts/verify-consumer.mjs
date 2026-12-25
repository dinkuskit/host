#!/usr/bin/env node

/**
 * Clean consumer smoke check (D8 release gate):
 * 1. Packs @dinkuskit/host once with `pnpm pack` into an outside temp directory.
 * 2. Audits the packed tarball: every main/types/exports target starts with ./dist/ and exists,
 *    and dependencies contain no workspace:/file:/link:/github: specifiers.
 * 3. Installs the tarball into an isolated temp consumer outside this repo with Astro + EmDash peers.
 * 4. Imports `@dinkuskit/host`, `@dinkuskit/host/mcp`, and `@dinkuskit/host/mcp-plugin` and runs a
 *    lightweight createStoreHost + dinkusMcp smoke assertion.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const work = mkdtempSync(join(tmpdir(), "dinkuskit-host-consumer-"));
const packDir = join(work, "pack");
const consumerDir = join(work, "consumer");

try {
  execFileSync("pnpm", ["pack", "--pack-destination", packDir], { cwd: root, stdio: "inherit" });
  const tarballs = readdirSync(packDir).filter((file) => file.endsWith(".tgz"));
  if (tarballs.length !== 1) throw new Error(`Expected 1 tarball in ${packDir}, got ${JSON.stringify(tarballs)}`);
  const tarballPath = join(packDir, tarballs[0]);

  const entries = new Set(
    execFileSync("tar", ["-tzf", tarballPath], { encoding: "utf8" })
      .split("\n")
      .map((line) => line.trim().replace(/^\.\//, ""))
      .filter(Boolean),
  );
  if (!entries.has("package/package.json")) throw new Error("Packed tarball is missing package/package.json");
  const pkg = JSON.parse(execFileSync("tar", ["-xOzf", tarballPath, "package/package.json"], { encoding: "utf8" }));
  if (pkg.name !== "@dinkuskit/host") throw new Error(`Unexpected package name: ${String(pkg.name)}`);

  for (const [dep, spec] of Object.entries(pkg.dependencies ?? {})) {
    if (/^(?:workspace:|file:|link:|github:|git\+)/u.test(String(spec))) {
      throw new Error(`Packed dependency ${dep} has non-registry specifier "${spec}"`);
    }
  }

  const targets = [];
  const checkTarget = (val) => {
    if (typeof val !== "string" || val.includes("*")) return;
    if (!val.startsWith("./dist/")) throw new Error(`Packed entrypoint must point into ./dist/, got "${val}"`);
    targets.push(val.slice(2));
  };
  const walkExports = (node) => {
    if (typeof node === "string") checkTarget(node);
    else if (Array.isArray(node)) node.forEach(walkExports);
    else if (node && typeof node === "object") Object.values(node).forEach(walkExports);
  };
  checkTarget(pkg.main);
  checkTarget(pkg.types);
  walkExports(pkg.exports);
  if (targets.length === 0) throw new Error("Packed package declares no entrypoints");
  const missing = targets.filter((rel) => !entries.has(`package/${rel}`));
  if (missing.length > 0) throw new Error(`Packed tarball missing entrypoints: ${missing.join(", ")}`);

  const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const astroVer = rootPkg.devDependencies.astro;
  const emdashVer = rootPkg.devDependencies.emdash;

  execFileSync("mkdir", ["-p", consumerDir]);
  writeFileSync(join(consumerDir, "package.json"), `${JSON.stringify({ name: "host-consumer-smoke", private: true, type: "module" }, null, 2)}\n`);
  writeFileSync(
    join(consumerDir, "pnpm-workspace.yaml"),
    "allowBuilds:\n  esbuild: true\n  workerd: true\nminimumReleaseAgeExclude:\n  - '@dinkuskit/*'\n",
  );
  const storeArgs = process.env.PNPM_STORE_DIR ? ["--store-dir", process.env.PNPM_STORE_DIR] : [];
  execFileSync("pnpm", ["add", tarballPath, `astro@${astroVer}`, `emdash@${emdashVer}`, ...storeArgs], {
    cwd: consumerDir,
    stdio: "inherit",
  });

  const smoke = `
    import assert from "node:assert/strict";
    import * as root from "@dinkuskit/host";
    import * as mcp from "@dinkuskit/host/mcp";
    import * as mcpPlugin from "@dinkuskit/host/mcp-plugin";

    assert.equal(typeof root.createStoreHost, "function");
    assert.equal(typeof root.createStoreServices, "function");
    assert.equal(root.PAY_PAGE_PATH, "/checkout/pay");
    const host = root.createStoreHost({ emdashScheduled: async () => {} });
    assert.equal(typeof host.webhook, "function");
    assert.equal(typeof host.scheduled, "function");
    assert.equal(host.webhook(new Request("https://shop.example/products/mug"), {}, { waitUntil() {} }), null);

    assert.equal(typeof mcp.dinkusMcp, "function");
    const plugins = mcp.dinkusMcp();
    assert.deepEqual(plugins.map((p) => p.id), ["dinkus-host-catalog", "dinkus-host-orders"]);
    assert.equal(typeof mcpPlugin.createPlugin, "function");
    console.log("verify-consumer: ok", { version: ${JSON.stringify(pkg.version)}, entrypoints: ${targets.length} });
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", smoke], { cwd: consumerDir, stdio: "inherit" });
} finally {
  if (existsSync(work)) rmSync(work, { recursive: true, force: true });
}

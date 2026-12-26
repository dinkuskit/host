#!/usr/bin/env node

/**
 * TypeScript's rewriteRelativeImportExtensions rewrites the emitted .js but leaves "./call.ts" in the .d.ts files, and
 * dist holds no .ts sources. This gives the declarations the same "./call.js" specifiers.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const dist = resolve(import.meta.dirname, "../dist");
for (const name of readdirSync(dist, { recursive: true, encoding: "utf8" })) {
  if (!name.endsWith(".d.ts")) continue;
  const file = join(dist, name);
  const source = readFileSync(file, "utf8");
  writeFileSync(file, source.replace(/(\bfrom\s*|\bimport\s*\(?\s*)(["'])(\.{1,2}\/[^"']+)(?<!\.d)\.ts\2/gu, "$1$2$3.js$2"));
}

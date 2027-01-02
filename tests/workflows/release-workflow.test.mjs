import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const workflow = readFileSync(new URL("../../.github/workflows/release.yml", import.meta.url), "utf8");
const ciWorkflow = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");

const BANNED_LOCAL_SCRIPTS = [
  ".github/scripts/prepare-emdash-release.mjs",
  ".github/scripts/verify-registry-release.mjs",
  "scripts/registry-release-media.mjs",
  "plugin/scripts/bundle-and-verify.mjs",
  "plugin/scripts/verify-pds-release.mjs",
];

function jobBody(content, job) {
  const body = content.split(`\n  ${job}:\n`)[1]?.split(/\n  [a-z][a-z-]+:\n/u)[0];
  assert.ok(body, `missing job ${job}`);
  return body;
}

test("release workflow uses canonical thin OIDC delegation with pnpm and consumer verification", () => {
  const active = workflow.replace(/^\s*#.*$/gmu, "");
  assert.match(active, /^permissions: \{\}$/mu);
  assert.doesNotMatch(active, /NPM_TOKEN|NODE_AUTH_TOKEN|secrets\./u);

  const releaseTag = jobBody(workflow, "release-tag");
  const publishNpm = jobBody(workflow, "publish-npm");

  assert.match(releaseTag, /contents: read/u);
  assert.doesNotMatch(releaseTag, /id-token:/u);
  assert.match(releaseTag, /ALLOW_BETA: "true"/u);

  assert.match(publishNpm, /needs: \[release-tag\]/u);
  assert.match(publishNpm, /id-token: write/u);
  assert.match(publishNpm, /uses: dinkuskit\/\.github\/\.github\/workflows\/npm-publish\.yml@[0-9a-f]{40}/u);
  assert.match(publishNpm, /package_manager: pnpm/u);
  assert.match(publishNpm, /build_script: build/u);
  assert.match(publishNpm, /verify_script: verify:consumer/u);
  assert.match(publishNpm, /node_version_file: \.nvmrc/u);
  assert.match(publishNpm, /working_directory: \./u);
});

test("CI wires release-drift-check pinned to the same dinkuskit/.github SHA as release.yml", () => {
  const releasePins = new Set(
    [...workflow.matchAll(/uses:\s*dinkuskit\/\.github\/[^\s@]+@([0-9a-f]{40})/gu)].map((match) => match[1]),
  );
  assert.equal(releasePins.size, 1, `expected one pinned dinkuskit/.github SHA in release.yml, got ${[...releasePins]}`);
  const [toolkitSha] = releasePins;

  const driftJob = jobBody(ciWorkflow, "release-drift");
  assert.match(
    driftJob,
    new RegExp(`uses:\\s*dinkuskit/\\.github/\\.github/actions/release-drift-check@${toolkitSha}\\b`, "u"),
  );
  assert.match(driftJob, new RegExp(`toolkit-sha:\\s*${toolkitSha}\\b`, "u"));

  for (const rel of BANNED_LOCAL_SCRIPTS) {
    assert.equal(existsSync(new URL(`../../${rel}`, import.meta.url)), false, `banned local script exists: ${rel}`);
  }
});

test("unified changeset config targets dinkuskit/host on main", () => {
  const config = JSON.parse(readFileSync(new URL("../../.changeset/config.json", import.meta.url), "utf8"));
  assert.equal(config.access, "public");
  assert.equal(config.baseBranch, "main");
  assert.equal(config.commit, false);
  assert.deepEqual(config.changelog, ["@changesets/changelog-github", { repo: "dinkuskit/host" }]);
});

test("every workflow pins GitHub Actions and reusable workflows to 40-char commit SHAs", () => {
  for (const name of ["ci.yml", "release.yml", "clawsweeper-dispatch.yml"]) {
    const content = readFileSync(new URL(`../../.github/workflows/${name}`, import.meta.url), "utf8");
    const uses = [...content.matchAll(/uses:\s+([^\s#]+)/gu)].map((match) => match[1]);
    assert.ok(uses.length >= 1, `expected pinned actions in ${name}`);
    for (const ref of uses) {
      assert.match(ref, /@[0-9a-f]{40}$/u, `${name}: action must be SHA-pinned: ${ref}`);
    }
  }
});

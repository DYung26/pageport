import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));

function isIgnored(path) {
  const result = spawnSync("git", ["check-ignore", "--quiet", "--no-index", "--", path], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });

  assert.equal(result.error, undefined, result.error?.message);
  assert.ok(result.status === 0 || result.status === 1, result.stderr);
  return result.status === 0;
}

test("ignores pnpm lockfiles and dependency directories without ignoring source files", () => {
  for (const path of [
    "node_modules/example/index.js",
    "nested/node_modules/example/index.js",
    "pnpm-lock.yaml",
    "packages/example/pnpm-lock.yaml",
  ]) {
    assert.equal(isIgnored(path), true, `${path} should be ignored`);
  }

  for (const path of ["package.json", "src/background.js"]) {
    assert.equal(isIgnored(path), false, `${path} should remain trackable`);
  }
});

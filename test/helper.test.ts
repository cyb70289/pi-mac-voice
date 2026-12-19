import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { helperSourcePath, isSupportedPlatform } from "../src/helper.ts";

test("helper source ships with the package", () => {
  assert.ok(fs.existsSync(helperSourcePath()), `missing ${helperSourcePath()}`);
});

test("platform check reports macOS 26+ support on this machine", () => {
  const result = isSupportedPlatform();
  assert.equal(result.ok, true, `expected supported platform, got: ${result.reason}`);
});

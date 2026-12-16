import test from "node:test";
import assert from "node:assert/strict";
import { hasValidBearerToken } from "../src/runtime-auth.js";

test("accepts only the configured bearer token", () => {
  assert.equal(hasValidBearerToken("Bearer correct-secret", "correct-secret"), true);
  assert.equal(hasValidBearerToken("bearer correct-secret", "correct-secret"), true);
});

test("rejects missing, malformed, empty, or mismatched credentials", () => {
  for (const header of [undefined, null, "", "Basic correct-secret", "Bearer", "Bearer wrong", "Bearer correct-secret extra"]) {
    assert.equal(hasValidBearerToken(header, "correct-secret"), false, String(header));
  }
  assert.equal(hasValidBearerToken("Bearer correct-secret", ""), false);
  assert.equal(hasValidBearerToken("Bearer correct-secret", undefined), false);
});

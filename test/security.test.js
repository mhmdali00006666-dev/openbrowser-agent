import test from "node:test";
import assert from "node:assert/strict";
import { assertSafeHttpUrl, isPrivateAddress, isSensitiveAction, safeFileName } from "../src/security.js";

test("private IPv4 and IPv6 ranges are detected", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "192.168.1.2", "172.20.0.1", "169.254.169.254", "::1", "fd00::1", "fe80::1"]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  assert.equal(isPrivateAddress("8.8.8.8"), false);
  assert.equal(isPrivateAddress("2606:4700:4700::1111"), false);
});

test("only public HTTP and HTTPS URLs are accepted by default", async () => {
  await assert.rejects(() => assertSafeHttpUrl("file:///etc/passwd", { resolveDns: false }));
  await assert.rejects(() => assertSafeHttpUrl("http://127.0.0.1:8080", { resolveDns: false }));
  await assert.rejects(() => assertSafeHttpUrl("http://localhost", { resolveDns: false }));
  await assert.rejects(() => assertSafeHttpUrl("http://192.168.1.5", { resolveDns: false }));
  const result = await assertSafeHttpUrl("https://example.com", { resolveDns: false });
  assert.equal(result.hostname, "example.com");
});

test("private browsing can only be enabled explicitly", async () => {
  const result = await assertSafeHttpUrl("http://127.0.0.1:3000", { allowPrivate: true, resolveDns: false });
  assert.equal(result.hostname, "127.0.0.1");
});

test("sensitive actions are detected", () => {
  assert.equal(isSensitiveAction({ text: "Delete account" }), true);
  assert.equal(isSensitiveAction({ type: "submit" }), true);
  assert.equal(isSensitiveAction({ text: "Open details" }), false);
});

test("file names cannot escape the upload folder", () => {
  assert.equal(safeFileName("../../my file.pdf"), "my_file.pdf");
  assert.throws(() => safeFileName(".."));
});

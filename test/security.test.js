import test from "node:test";
import assert from "node:assert/strict";
import {
  assertSafeHttpUrl,
  isPrivateAddress,
  isSensitiveAction,
  requiresSensitiveKeyConfirmation,
  safeFileName
} from "../src/security.js";

test("private, shared, link-local and reserved IPv4 and IPv6 ranges are blocked", () => {
  for (const ip of [
    "127.0.0.1", "10.1.2.3", "192.168.1.2", "172.20.0.1",
    "169.254.169.254", "100.64.0.1", "192.0.0.8", "192.0.2.1",
    "198.18.0.1", "198.51.100.1", "203.0.113.1", "224.0.0.1",
    "::", "::1", "fd00::1", "fe80::1", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "0:0:0:0:0:ffff:7f00:1",
    "64:ff9b::192.168.1.1", "2001:db8::1", "2002:7f00:1::1", "3fff::1"
  ]) {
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
  await assert.rejects(() => assertSafeHttpUrl("https://user:pass@example.com", { resolveDns: false }));
  const result = await assertSafeHttpUrl("https://example.com", { resolveDns: false });
  assert.equal(result.hostname, "example.com");
});

test("DNS results are checked and any non-public answer blocks the hostname", async () => {
  const calls = [];
  const lookupPublic = async (hostname, options) => {
    calls.push({ hostname, options });
    return [{ address: "8.8.8.8", family: 4 }];
  };
  const result = await assertSafeHttpUrl("https://public.example", { lookup: lookupPublic });
  assert.equal(result.hostname, "public.example");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.all, true);

  await assert.rejects(
    () => assertSafeHttpUrl("https://mixed.example", {
      lookup: async () => [{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.1", family: 4 }]
    }),
    /non-public address/
  );
  await assert.rejects(
    () => assertSafeHttpUrl("https://unresolved.example", { lookup: async () => { throw new Error("DNS down"); } }),
    /could not be resolved/
  );
  await assert.rejects(
    () => assertSafeHttpUrl("https://empty.example", { lookup: async () => [] }),
    /did not return any addresses/
  );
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

test("Enter in a form and activation of sensitive controls require explicit confirmation", () => {
  assert.equal(requiresSensitiveKeyConfirmation("Enter", { inForm: true }), true);
  assert.equal(requiresSensitiveKeyConfirmation("Space", { text: "Delete account" }), true);
  assert.equal(requiresSensitiveKeyConfirmation("Enter", { text: "Search", inForm: false }), false);
  assert.equal(requiresSensitiveKeyConfirmation("Tab", { inForm: true }), false);
});

test("file names cannot escape the upload folder", () => {
  assert.equal(safeFileName("../../my file.pdf"), "my_file.pdf");
  assert.throws(() => safeFileName(".."));
});

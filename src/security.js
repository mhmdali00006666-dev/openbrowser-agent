import dns from "node:dns/promises";
import net from "node:net";
import path from "node:path";

function privateIPv4(value) {
  const parts = value.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = parts;
  return a === 10 || a === 127 || a === 0 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a >= 224);
}

export function isPrivateAddress(address) {
  const version = net.isIP(address);
  if (version === 4) return privateIPv4(address);
  if (version !== 6) return false;
  const value = address.toLowerCase().split("%")[0];
  if (value === "::" || value === "::1" || value.startsWith("fc") || value.startsWith("fd") ||
      /^fe[89ab]/.test(value) || value.startsWith("ff")) return true;
  if (value.startsWith("::ffff:")) return privateIPv4(value.slice(7));
  return false;
}

export async function assertSafeHttpUrl(value, options = {}) {
  const allowPrivate = options.allowPrivate ?? process.env.ALLOW_PRIVATE_NETWORK === "true";
  const resolveDns = options.resolveDns ?? true;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("A valid absolute URL is required.");
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("Only HTTP and HTTPS destinations are allowed.");
  }
  if (url.username || url.password) {
    throw new Error("Credentials embedded in URLs are not allowed.");
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!allowPrivate) {
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") ||
        host === "metadata.google.internal" || isPrivateAddress(host)) {
      throw new Error("Private-network destinations are blocked by default.");
    }
    if (resolveDns && net.isIP(host) === 0) {
      let records;
      try {
        records = await dns.lookup(host, { all: true, verbatim: true });
      } catch {
        throw new Error("The destination hostname could not be resolved.");
      }
      if (records.some((record) => isPrivateAddress(record.address))) {
        throw new Error("The destination resolves to a private-network address and was blocked.");
      }
    }
  }
  return url;
}

const SENSITIVE_PATTERN = /\b(pay(?:ment)?|purchase|buy|checkout|delete|remove|submit|send|publish|post|transfer|withdraw|cancel|confirm|place order|book now)\b/i;

export function isSensitiveAction(meta = {}) {
  const text = [meta.text, meta.label, meta.title, meta.name, meta.type, meta.value, meta.href]
    .filter(Boolean).join(" ");
  return SENSITIVE_PATTERN.test(text) || String(meta.type || "").toLowerCase() === "submit";
}

export function safeFileName(value) {
  const raw = path.basename(String(value || ""));
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "");
  if (!cleaned || cleaned.length > 120) throw new Error("Invalid file name.");
  return cleaned;
}

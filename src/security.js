import dns from "node:dns/promises";
import net from "node:net";
import path from "node:path";

function privateIPv4(value) {
  const parts = value.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b, c] = parts;

  // Non-public, private, link-local, shared, documentation, benchmarking, multicast and reserved ranges.
  return a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224;
}

function parseIPv6Groups(address) {
  let value = String(address).toLowerCase().split("%")[0];

  // Convert an embedded IPv4 tail into the final two 16-bit groups.
  if (value.includes(".")) {
    const separator = value.lastIndexOf(":");
    if (separator < 0) return null;
    const octets = value.slice(separator + 1).split(".").map(Number);
    if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    value = value.slice(0, separator + 1) + high + ":" + low;
  }

  const halves = value.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const parse = (group) => /^[0-9a-f]{1,4}$/.test(group) ? Number.parseInt(group, 16) : NaN;
  const groups = left.map(parse);

  if (halves.length === 2) {
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups.push(...Array(missing).fill(0), ...right.map(parse));
  } else {
    groups.push(...right.map(parse));
    if (groups.length !== 8) return null;
  }

  return groups.length === 8 && groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff)
    ? groups
    : null;
}

export function isPrivateAddress(address) {
  const value = String(address).toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  const version = net.isIP(value);
  if (version === 4) return privateIPv4(value);
  if (version !== 6) return false;

  const groups = parseIPv6Groups(value);
  if (!groups) return true;

  // IPv4-mapped IPv6 addresses inherit the embedded IPv4 address policy.
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    const embeddedIPv4 = [
      groups[6] >> 8, groups[6] & 0xff,
      groups[7] >> 8, groups[7] & 0xff
    ].join(".");
    return privateIPv4(embeddedIPv4);
  }

  const allZero = groups.every((group) => group === 0);
  const loopback = groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1;
  if (allZero || loopback) return true;

  const first = groups[0];
  if ((first & 0xfe00) === 0xfc00) return true; // Unique-local fc00::/7.
  if ((first & 0xffc0) === 0xfe80) return true; // Link-local fe80::/10.
  if ((first & 0xff00) === 0xff00) return true; // Multicast ff00::/8.

  // Allow only global-unicast 2000::/3, then exclude special-purpose ranges.
  if ((first & 0xe000) !== 0x2000) return true;
  if (first === 0x2001 && (groups[1] <= 0x01ff || groups[1] === 0x0db8)) return true;
  if (first === 0x2002) return true; // 6to4 can embed non-public IPv4 destinations.
  if (first === 0x3fff && (groups[1] & 0xfff0) === 0) return true; // Documentation 3fff::/20.
  return false;
}

export async function assertSafeHttpUrl(value, options = {}) {
  const allowPrivate = options.allowPrivate ?? process.env.ALLOW_PRIVATE_NETWORK === "true";
  const resolveDns = options.resolveDns ?? true;
  const lookup = options.lookup ?? dns.lookup;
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
        records = await lookup(host, { all: true, verbatim: true });
      } catch {
        throw new Error("The destination hostname could not be resolved.");
      }
      if (!Array.isArray(records) || records.length === 0) {
        throw new Error("The destination hostname did not return any addresses.");
      }
      if (records.some((record) => isPrivateAddress(record.address))) {
        throw new Error("The destination resolves to a non-public address and was blocked.");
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

export function requiresSensitiveKeyConfirmation(key, meta = {}) {
  const normalized = String(key).trim().toLowerCase();
  const activationKey = normalized === "enter" || normalized === "space" || normalized === " ";
  if (!activationKey) return false;
  if (normalized === "enter" && meta.inForm) return true;
  return isSensitiveAction(meta);
}

export function safeFileName(value) {
  const raw = path.basename(String(value || ""));
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "");
  if (!cleaned || cleaned.length > 120) throw new Error("Invalid file name.");
  return cleaned;
}

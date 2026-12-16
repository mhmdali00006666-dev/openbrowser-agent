import { timingSafeEqual } from "node:crypto";

export function hasValidBearerToken(authorizationHeader, expectedToken) {
  if (typeof authorizationHeader !== "string" || typeof expectedToken !== "string") return false;
  if (!expectedToken || expectedToken.length > 4096) return false;

  const match = /^Bearer\\s+([^\\s]+)$/i.exec(authorizationHeader);
  if (!match) return false;

  const supplied = Buffer.from(match[1], "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (supplied.length !== expected.length) return false;
  return timingSafeEqual(supplied, expected);
}

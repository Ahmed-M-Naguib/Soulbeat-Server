import { createPublicKey, verify } from "node:crypto";

let cachedKeys = null;
let cachedAt = 0;

function decodePart(part) {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}

async function appleKeys() {
  if (cachedKeys && Date.now() - cachedAt < 60 * 60 * 1000) return cachedKeys;
  const response = await fetch("https://appleid.apple.com/auth/keys");
  if (!response.ok) throw new Error("Apple keys unavailable");
  const body = await response.json();
  cachedKeys = body.keys || [];
  cachedAt = Date.now();
  return cachedKeys;
}

export async function verifyAppleIdentityToken(identityToken, audiences) {
  const parts = String(identityToken || "").split(".");
  if (parts.length !== 3) throw new Error("Identity token is malformed.");
  const header = decodePart(parts[0]);
  const payload = decodePart(parts[1]);
  const keys = await appleKeys();
  const jwk = keys.find((key) => key.kid === header.kid);
  if (!jwk) throw new Error("Identity token key is unknown.");
  const key = createPublicKey({ key: jwk, format: "jwk" });
  const ok = verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], "base64url"));
  if (!ok) throw new Error("Identity token signature is invalid.");
  if (payload.iss !== "https://appleid.apple.com") throw new Error("Identity token issuer is invalid.");
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.some((value) => audiences.includes(value))) throw new Error("Identity token audience is invalid.");
  if (!payload.sub) throw new Error("Identity token subject is missing.");
  if (payload.exp * 1000 < Date.now()) throw new Error("Identity token has expired.");
  return payload;
}

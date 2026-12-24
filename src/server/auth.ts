const SESSION_COOKIE_NAME = "sf_session";
const TOKEN_PREFIX = "sf1";
const DEFAULT_SESSION_TTL_SEC = 60 * 60 * 24;
const CLOCK_SKEW_SEC = 60;

export interface SessionPayload {
  sub: string;
  iat: number;
  exp: number;
  jti?: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

async function signBytes(secret: string, data: string): Promise<Uint8Array> {
  const key = await importHmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(data));
  return new Uint8Array(sig);
}

export function getAuthSecret(): string | null {
  const secret = process.env.SCRIPTFORGE_AUTH_SECRET?.trim();
  return secret && secret.length > 0 ? secret : null;
}

export function getSessionTtlSeconds(): number {
  const raw = Number(process.env.SCRIPTFORGE_SESSION_TTL_SEC);
  if (Number.isFinite(raw) && raw >= 60) {
    return Math.floor(raw);
  }
  return DEFAULT_SESSION_TTL_SEC;
}

export async function verifyRawSecret(candidate: string, secret: string): Promise<boolean> {
  const [candidateHash, secretHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(candidate)),
    crypto.subtle.digest("SHA-256", encoder.encode(secret)),
  ]);
  return constantTimeEqual(new Uint8Array(candidateHash), new Uint8Array(secretHash));
}

function toHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

async function computeSessionId(payload: SessionPayload, rawToken: string): Promise<string> {
  const input = payload.jti ? `jti:${payload.sub}\0${payload.jti}` : `tok:${rawToken}`;
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return toHex(new Uint8Array(digest)).slice(0, 32);
}

export async function createSignedToken(
  secret: string,
  options: { sub?: string; jti?: string; ttlSeconds?: number; nowMs?: number } = {},
): Promise<string> {
  const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
  const ttl = options.ttlSeconds ?? getSessionTtlSeconds();
  const jti = options.jti?.trim() || crypto.randomUUID();
  const payload: SessionPayload = {
    sub: options.sub ?? "studio",
    jti,
    iat: nowSec,
    exp: nowSec + ttl,
  };
  const encodedPayload = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const signingInput = `${TOKEN_PREFIX}.${encodedPayload}`;
  const signature = await signBytes(secret, signingInput);
  return `${signingInput}.${toBase64Url(signature)}`;
}

export async function verifySignedToken(
  token: string,
  secret: string,
  nowMs = Date.now(),
): Promise<SessionPayload | null> {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) return null;

  const [, encodedPayload, encodedSig] = parts;
  const providedSig = fromBase64Url(encodedSig);
  const payloadBytes = fromBase64Url(encodedPayload);
  if (!providedSig || !payloadBytes) return null;

  const expectedSig = await signBytes(secret, `${TOKEN_PREFIX}.${encodedPayload}`);
  if (!constantTimeEqual(providedSig, expectedSig)) return null;

  try {
    const parsed = JSON.parse(decoder.decode(payloadBytes)) as Partial<SessionPayload>;
    if (
      typeof parsed.sub !== "string" ||
      !parsed.sub ||
      typeof parsed.iat !== "number" ||
      typeof parsed.exp !== "number" ||
      !Number.isFinite(parsed.iat) ||
      !Number.isFinite(parsed.exp)
    ) {
      return null;
    }
    if (
      parsed.jti !== undefined &&
      (typeof parsed.jti !== "string" || parsed.jti.trim().length === 0 || parsed.jti.length > 128)
    ) {
      return null;
    }
    const nowSec = Math.floor(nowMs / 1000);
    if (parsed.exp <= nowSec || parsed.iat > nowSec + CLOCK_SKEW_SEC) {
      return null;
    }
    const result: SessionPayload = { sub: parsed.sub, iat: parsed.iat, exp: parsed.exp };
    if (parsed.jti !== undefined) {
      result.jti = parsed.jti;
    }
    return result;
  } catch {
    return null;
  }
}

export function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  return token && token.length > 0 ? token : null;
}

export function extractSessionCookie(request: Request): string | null {
  const cookieHeader = request.headers.get("cookie");
  if (!cookieHeader) return null;
  const cookies = cookieHeader.split(";");
  for (const part of cookies) {
    const eqIndex = part.indexOf("=");
    if (eqIndex === -1) continue;
    const name = part.slice(0, eqIndex).trim();
    if (name !== SESSION_COOKIE_NAME) continue;
    const value = part.slice(eqIndex + 1).trim();
    if (!value) return null;
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return null;
}

export async function authenticateRequest(
  request: Request,
  secret: string,
  nowMs = Date.now(),
): Promise<{ payload: SessionPayload; method: "bearer" | "cookie"; sessionId: string } | null> {
  const bearer = extractBearerToken(request);
  if (bearer) {
    const payload = await verifySignedToken(bearer, secret, nowMs);
    if (payload) {
      const sessionId = await computeSessionId(payload, bearer);
      return { payload, method: "bearer", sessionId };
    }
  }

  const cookie = extractSessionCookie(request);
  if (cookie) {
    const payload = await verifySignedToken(cookie, secret, nowMs);
    if (payload) {
      const sessionId = await computeSessionId(payload, cookie);
      return { payload, method: "cookie", sessionId };
    }
  }

  return null;
}

export function isTrustedProxyEnabled(): boolean {
  const value = process.env.SCRIPTFORGE_TRUST_PROXY?.trim().toLowerCase();
  if (value === "false" || value === "0") return false;
  if (value === "true" || value === "1") return true;
  const mode = process.env.SCRIPTFORGE_TRUSTED_PROXY?.trim().toLowerCase();
  return mode === "cloudflare" || mode === "xff";
}

export function getRightmostHeaderValue(headerValue: string | null): string | null {
  if (!headerValue) return null;
  const parts = headerValue
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return parts.length > 0 ? parts[parts.length - 1] : null;
}

function isSecureCookieContext(request: Request): boolean {
  let isLocalhost = false;
  try {
    const url = new URL(request.url);
    if (url.protocol === "https:") return true;
    isLocalhost =
      url.hostname === "localhost" ||
      url.hostname === "127.0.0.1" ||
      url.hostname === "::1" ||
      url.hostname === "[::1]";
  } catch {
    return process.env.NODE_ENV === "production";
  }

  if (process.env.NODE_ENV === "production" && !isLocalhost) {
    return true;
  }

  if (isTrustedProxyEnabled()) {
    const forwardedProto = getRightmostHeaderValue(
      request.headers.get("x-forwarded-proto"),
    )?.toLowerCase();
    if (forwardedProto === "https") return true;
    if (forwardedProto === "http") return false;
  }

  return false;
}

export function buildSessionCookieHeader(
  token: string,
  request: Request,
  ttlSeconds = getSessionTtlSeconds(),
): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${Math.max(0, Math.floor(ttlSeconds))}`,
  ];
  if (isSecureCookieContext(request)) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function buildClearSessionCookieHeader(request: Request): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    "Max-Age=0",
  ];
  if (isSecureCookieContext(request)) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export { SESSION_COOKIE_NAME };

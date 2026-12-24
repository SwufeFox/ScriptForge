import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import {
  authenticateRequest,
  getAuthSecret,
  getRightmostHeaderValue,
  isTrustedProxyEnabled,
  type SessionPayload,
} from "./auth";

const DEFAULT_RATE_LIMIT_MAX = 20;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_MAX_CONCURRENT_STREAMS = 2;
const DEFAULT_GLOBAL_LIMIT_MULTIPLIER = 2;
const GLOBAL_GENERATE_BUCKET_KEY = "gen-global";
const DEFAULT_AUTH_RATE_LIMIT_MAX = 15;
const DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_TRUSTED_PROXY_HOPS = 1;
const MAX_CLIENT_ID_LENGTH = 64;
export const MAX_TRACKED_CLIENTS = 2_000;
const PRUNE_INTERVAL_MS = 5_000;

export type TrustedProxyMode = "none" | "cloudflare" | "xff";

interface RateLimitWindowEntry {
  timestamps: number[];
  windowMs: number;
}

interface RateLimitState {
  windows: Map<string, RateLimitWindowEntry>;
  generateWindows: Map<string, RateLimitWindowEntry>;
  activeStreams: Map<string, number>;
  lastPruneAt: number;
  lastGeneratePruneAt: number;
}

const RATE_LIMIT_GLOBAL_KEY = "__scriptforgeRateLimitState";

function getRateLimitState(): RateLimitState {
  const g = globalThis as Record<string, unknown>;
  if (!g[RATE_LIMIT_GLOBAL_KEY]) {
    g[RATE_LIMIT_GLOBAL_KEY] = {
      windows: new Map<string, RateLimitWindowEntry>(),
      generateWindows: new Map<string, RateLimitWindowEntry>(),
      activeStreams: new Map<string, number>(),
      lastPruneAt: 0,
      lastGeneratePruneAt: 0,
    } satisfies RateLimitState;
  }
  const state = g[RATE_LIMIT_GLOBAL_KEY] as RateLimitState;
  if (!state.generateWindows) {
    state.generateWindows = new Map<string, RateLimitWindowEntry>();
  }
  if (typeof state.lastPruneAt !== "number") {
    state.lastPruneAt = 0;
  }
  if (typeof state.lastGeneratePruneAt !== "number") {
    state.lastGeneratePruneAt = 0;
  }
  return state;
}

export function resetRateLimitStateForTests(): void {
  const state = getRateLimitState();
  state.windows.clear();
  state.generateWindows.clear();
  state.activeStreams.clear();
  state.lastPruneAt = 0;
  state.lastGeneratePruneAt = 0;
}

export function getTrackedWindowCountForTests(): number {
  return getRateLimitState().windows.size;
}

function readPositiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  if (Number.isFinite(parsed) && parsed >= 1) {
    return Math.floor(parsed);
  }
  return fallback;
}

function normalizeOrigin(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin.toLowerCase();
  } catch {
    return null;
  }
}

function getAllowedOrigins(request: Request): { origins: Set<string>; explicit: boolean } {
  const configured = process.env.SCRIPTFORGE_ALLOWED_ORIGINS?.trim();
  if (configured) {
    const origins = new Set<string>();
    for (const item of configured.split(",")) {
      const normalized = normalizeOrigin(item);
      if (normalized) origins.add(normalized);
    }
    return { origins, explicit: true };
  }

  const origins = new Set<string>();
  try {
    const reqUrl = new URL(request.url);
    const reqOrigin = normalizeOrigin(reqUrl.origin);
    if (reqOrigin) origins.add(reqOrigin);

    const reqProto = reqUrl.protocol.replace(":", "");
    const host = request.headers.get("host")?.trim();
    if (host) {
      const derived = normalizeOrigin(`${reqProto}://${host}`);
      if (derived) origins.add(derived);
    }

    if (isTrustedProxyEnabled()) {
      const forwardedHost = getRightmostHeaderValue(request.headers.get("x-forwarded-host"));
      const forwardedProto = getRightmostHeaderValue(
        request.headers.get("x-forwarded-proto"),
      )?.toLowerCase();
      const effectiveHost = forwardedHost || host;
      const effectiveProto =
        forwardedProto === "https" || forwardedProto === "http" ? forwardedProto : reqProto;
      if (effectiveHost) {
        const forwardedOrigin = normalizeOrigin(`${effectiveProto}://${effectiveHost}`);
        if (forwardedOrigin) origins.add(forwardedOrigin);
      }
    }
  } catch {
    // ignore malformed request.url
  }
  return { origins, explicit: false };
}

export function checkOriginAndFetchSite(request: Request): NextResponse | null {
  const secFetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  const originHeader = request.headers.get("origin")?.trim();
  const { origins: allowedOrigins, explicit } = getAllowedOrigins(request);

  if (secFetchSite) {
    if (secFetchSite === "cross-site") {
      return NextResponse.json(
        { error: "拒绝跨站请求，请从允许的站点来源访问。" },
        { status: 403 },
      );
    }
    if (secFetchSite !== "same-origin" && secFetchSite !== "none") {
      const normalizedOrigin = originHeader ? normalizeOrigin(originHeader) : null;
      if (!explicit || !normalizedOrigin || !allowedOrigins.has(normalizedOrigin)) {
        return NextResponse.json(
          { error: "拒绝跨站请求，请从允许的站点来源访问。" },
          { status: 403 },
        );
      }
    }
  }

  if (originHeader) {
    const normalizedOrigin = normalizeOrigin(originHeader);
    if (!normalizedOrigin || !allowedOrigins.has(normalizedOrigin)) {
      return NextResponse.json(
        { error: "请求来源未获授权，请从允许的站点来源访问。" },
        { status: 403 },
      );
    }
  }

  return null;
}

export function checkJsonContentType(request: Request): NextResponse | null {
  const contentType = request.headers.get("content-type");
  const mediaType = contentType?.split(";")[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") {
    return NextResponse.json(
      { error: "仅支持 application/json 请求格式。" },
      { status: 415 },
    );
  }
  return null;
}

export function getTrustedProxyMode(): TrustedProxyMode {
  const raw = process.env.SCRIPTFORGE_TRUSTED_PROXY?.trim().toLowerCase();
  if (raw === "cloudflare" || raw === "xff" || raw === "none") {
    return raw;
  }
  return "none";
}

export function getTrustedProxyHops(): number {
  return readPositiveInt(process.env.SCRIPTFORGE_TRUSTED_PROXY_HOPS, DEFAULT_TRUSTED_PROXY_HOPS);
}

function normalizeIdentifierPart(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[\s\x00-\x1f\x7f]+/g, "");
  if (cleaned.length === 0) return null;
  if (cleaned.length <= MAX_CLIENT_ID_LENGTH) {
    return cleaned;
  }
  const digest = createHash("sha256").update(cleaned).digest("hex");
  return `sha256:${digest}`;
}

export function getClientIdentifier(request: Request, suffix = ""): string {
  const mode = getTrustedProxyMode();
  let ip: string | null = null;

  if (mode === "cloudflare") {
    ip = normalizeIdentifierPart(request.headers.get("cf-connecting-ip"));
  } else if (mode === "xff") {
    const rawXff = request.headers.get("x-forwarded-for");
    if (rawXff) {
      const entries = rawXff
        .split(",")
        .map((entry) => normalizeIdentifierPart(entry))
        .filter((entry): entry is string => entry !== null);
      const hops = getTrustedProxyHops();
      if (entries.length >= hops) {
        ip = entries[entries.length - hops] ?? null;
      }
    }
  }

  const resolvedIp = ip || "local";
  const normalizedSuffix = normalizeIdentifierPart(suffix);
  return normalizedSuffix ? `${resolvedIp}:${normalizedSuffix}` : resolvedIp;
}

function pruneWindowMap(
  windows: Map<string, RateLimitWindowEntry>,
  lastPruneAt: number,
  now: number,
): number {
  if (windows.size < MAX_TRACKED_CLIENTS) return lastPruneAt;
  if (lastPruneAt !== 0 && now >= lastPruneAt && now - lastPruneAt < PRUNE_INTERVAL_MS) {
    return lastPruneAt;
  }
  for (const [key, entry] of windows) {
    const cutoff = now - entry.windowMs;
    const active = entry.timestamps.filter((ts) => ts > cutoff);
    if (active.length === 0) {
      windows.delete(key);
    } else if (active.length !== entry.timestamps.length) {
      windows.set(key, { timestamps: active, windowMs: entry.windowMs });
    }
  }
  return now;
}

function setWindowEntry(
  windows: Map<string, RateLimitWindowEntry>,
  key: string,
  timestamps: number[],
  windowMs: number,
  protectedKey?: string,
): void {
  if (windows.has(key)) {
    windows.delete(key);
  }
  while (windows.size >= MAX_TRACKED_CLIENTS) {
    let evictKey: string | undefined;
    for (const candidate of windows.keys()) {
      if (candidate !== protectedKey) {
        evictKey = candidate;
        break;
      }
    }
    if (evictKey === undefined) break;
    windows.delete(evictKey);
  }
  windows.set(key, { timestamps, windowMs });
}

export function checkSlidingWindowLimit(
  bucketKey: string,
  maxRequests: number,
  windowMs: number,
  now = Date.now(),
): { allowed: true; remaining: number; resetAtSec: number } | { allowed: false; retryAfterSec: number; resetAtSec: number } {
  const state = getRateLimitState();
  state.lastPruneAt = pruneWindowMap(state.windows, state.lastPruneAt, now);

  const cutoff = now - windowMs;
  const existing = state.windows.get(bucketKey)?.timestamps ?? [];
  const active = existing.filter((ts) => ts > cutoff);

  if (active.length >= maxRequests) {
    const oldest = active[0] ?? now;
    const retryAfterMs = Math.max(1_000, oldest + windowMs - now);
    const retryAfterSec = Math.ceil(retryAfterMs / 1_000);
    const resetAtSec = Math.ceil((oldest + windowMs) / 1_000);
    setWindowEntry(state.windows, bucketKey, active, windowMs);
    return { allowed: false, retryAfterSec, resetAtSec };
  }

  active.push(now);
  setWindowEntry(state.windows, bucketKey, active, windowMs);
  const remaining = Math.max(0, maxRequests - active.length);
  const resetAtSec = Math.ceil(((active[0] ?? now) + windowMs) / 1_000);
  return { allowed: true, remaining, resetAtSec };
}

function checkSlidingWindowLimits(
  buckets: ReadonlyArray<{ key: string; maxRequests: number }>,
  windowMs: number,
  now = Date.now(),
):
  | { allowed: true }
  | { allowed: false; limit: number; retryAfterSec: number; resetAtSec: number } {
  const state = getRateLimitState();
  state.lastGeneratePruneAt = pruneWindowMap(
    state.generateWindows,
    state.lastGeneratePruneAt,
    now,
  );

  const cutoff = now - windowMs;
  const evaluated = buckets.map((bucket) => {
    const existing = state.generateWindows.get(bucket.key)?.timestamps ?? [];
    const active = existing.filter((ts) => ts > cutoff);
    return { ...bucket, active };
  });

  let blocking: { limit: number; retryAfterSec: number; resetAtSec: number } | null = null;
  for (const item of evaluated) {
    if (item.active.length >= item.maxRequests) {
      const oldest = item.active[0] ?? now;
      const retryAfterMs = Math.max(1_000, oldest + windowMs - now);
      const retryAfterSec = Math.ceil(retryAfterMs / 1_000);
      const resetAtSec = Math.ceil((oldest + windowMs) / 1_000);
      setWindowEntry(
        state.generateWindows,
        item.key,
        item.active,
        windowMs,
        GLOBAL_GENERATE_BUCKET_KEY,
      );
      if (!blocking || retryAfterSec > blocking.retryAfterSec) {
        blocking = { limit: item.maxRequests, retryAfterSec, resetAtSec };
      }
    }
  }

  if (blocking) {
    return { allowed: false, ...blocking };
  }

  for (const item of evaluated) {
    item.active.push(now);
    setWindowEntry(
      state.generateWindows,
      item.key,
      item.active,
      windowMs,
      GLOBAL_GENERATE_BUCKET_KEY,
    );
  }
  return { allowed: true };
}

export function checkAuthRateLimit(request: Request, now = Date.now()): NextResponse | null {
  const clientKey = `auth:${getClientIdentifier(request)}`;
  const result = checkSlidingWindowLimit(
    clientKey,
    DEFAULT_AUTH_RATE_LIMIT_MAX,
    DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS,
    now,
  );
  if (!result.allowed) {
    return NextResponse.json(
      { error: "验证尝试过于频繁，请稍后再试。" },
      {
        status: 429,
        headers: {
          "Retry-After": String(result.retryAfterSec),
          "X-RateLimit-Limit": String(DEFAULT_AUTH_RATE_LIMIT_MAX),
          "X-RateLimit-Remaining": "0",
          "X-RateLimit-Reset": String(result.resetAtSec),
        },
      },
    );
  }
  return null;
}

export type GenerateGuardResult =
  | { ok: false; response: NextResponse }
  | {
      ok: true;
      session: SessionPayload;
      clientKey: string;
      release: () => void;
    };

export async function guardGenerateRequest(
  request: Request,
  now = Date.now(),
): Promise<GenerateGuardResult> {
  const originError = checkOriginAndFetchSite(request);
  if (originError) {
    return { ok: false, response: originError };
  }

  const contentTypeError = checkJsonContentType(request);
  if (contentTypeError) {
    return { ok: false, response: contentTypeError };
  }

  const secret = getAuthSecret();
  if (!secret) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "服务端尚未配置访问密钥（SCRIPTFORGE_AUTH_SECRET），无法处理请求。" },
        { status: 500 },
      ),
    };
  }

  const auth = await authenticateRequest(request, secret, now);
  if (!auth) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "身份验证失败或会话已过期，请先输入访问口令登录。" },
        {
          status: 401,
          headers: {
            "WWW-Authenticate": 'Bearer realm="ScriptForge"',
          },
        },
      ),
    };
  }

  const maxRequests = readPositiveInt(process.env.SCRIPTFORGE_RATE_LIMIT_MAX, DEFAULT_RATE_LIMIT_MAX);
  const windowMs = readPositiveInt(process.env.SCRIPTFORGE_RATE_LIMIT_WINDOW_MS, DEFAULT_RATE_LIMIT_WINDOW_MS);
  const maxConcurrent = readPositiveInt(
    process.env.SCRIPTFORGE_MAX_CONCURRENT_STREAMS,
    DEFAULT_MAX_CONCURRENT_STREAMS,
  );
  const globalMaxRequests = readPositiveInt(
    process.env.SCRIPTFORGE_GLOBAL_RATE_LIMIT_MAX,
    maxRequests * DEFAULT_GLOBAL_LIMIT_MULTIPLIER,
  );
  const globalMaxConcurrent = readPositiveInt(
    process.env.SCRIPTFORGE_GLOBAL_MAX_CONCURRENT_STREAMS,
    maxConcurrent * DEFAULT_GLOBAL_LIMIT_MULTIPLIER,
  );

  const subject = normalizeIdentifierPart(auth.payload.sub) ?? "studio";
  const clientKey = `gen:${subject}:${auth.sessionId}`;
  const ipKey =
    getTrustedProxyMode() !== "none" ? `gen-ip:${getClientIdentifier(request)}` : null;
  const state = getRateLimitState();

  const concurrencyBuckets: Array<{ key: string; max: number }> = [
    { key: clientKey, max: maxConcurrent },
    { key: GLOBAL_GENERATE_BUCKET_KEY, max: globalMaxConcurrent },
  ];
  const rateLimitBuckets: Array<{ key: string; maxRequests: number }> = [
    { key: clientKey, maxRequests },
    { key: GLOBAL_GENERATE_BUCKET_KEY, maxRequests: globalMaxRequests },
  ];
  if (ipKey) {
    concurrencyBuckets.push({ key: ipKey, max: maxConcurrent });
    rateLimitBuckets.push({ key: ipKey, maxRequests });
  }

  for (const bucket of concurrencyBuckets) {
    const currentConcurrent = state.activeStreams.get(bucket.key) ?? 0;
    if (currentConcurrent >= bucket.max) {
      return {
        ok: false,
        response: NextResponse.json(
          { error: "当前同时进行的生成任务过多，请等待现有任务完成后再试。" },
          {
            status: 429,
            headers: {
              "Retry-After": "5",
            },
          },
        ),
      };
    }
  }

  const rateResult = checkSlidingWindowLimits(rateLimitBuckets, windowMs, now);
  if (!rateResult.allowed) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "请求过于频繁，请稍后再试。" },
        {
          status: 429,
          headers: {
            "Retry-After": String(rateResult.retryAfterSec),
            "X-RateLimit-Limit": String(rateResult.limit),
            "X-RateLimit-Remaining": "0",
            "X-RateLimit-Reset": String(rateResult.resetAtSec),
          },
        },
      ),
    };
  }

  for (const bucket of concurrencyBuckets) {
    const currentConcurrent = state.activeStreams.get(bucket.key) ?? 0;
    state.activeStreams.set(bucket.key, currentConcurrent + 1);
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    for (const bucket of concurrencyBuckets) {
      const count = state.activeStreams.get(bucket.key) ?? 0;
      if (count <= 1) {
        state.activeStreams.delete(bucket.key);
      } else {
        state.activeStreams.set(bucket.key, count - 1);
      }
    }
  };

  return {
    ok: true,
    session: auth.payload,
    clientKey,
    release,
  };
}

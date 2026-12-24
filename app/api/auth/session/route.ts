import { NextResponse } from "next/server";
import {
  authenticateRequest,
  buildClearSessionCookieHeader,
  buildSessionCookieHeader,
  createSignedToken,
  extractSessionCookie,
  getAuthSecret,
  getSessionTtlSeconds,
  verifyRawSecret,
} from "@/server/auth";
import { GenerationError, RequestValidationError } from "@/server/errors";
import { formatByteLimit } from "@/server/limits";
import {
  checkAuthRateLimit,
  checkJsonContentType,
  checkOriginAndFetchSite,
} from "@/server/request-guard";
import { readJsonBodyWithLimit } from "@/server/request-validation";

export const runtime = "nodejs";

const MAX_AUTH_BODY_BYTES = 4096;
const MAX_AUTH_TOKEN_CHARS = 1024;
const SESSION_RENEW_THRESHOLD_SEC = 60;

export async function GET(request: Request) {
  const secret = getAuthSecret();
  if (!secret) {
    return NextResponse.json(
      { authenticated: false, configured: false },
      { headers: { "Cache-Control": "no-store" } },
    );
  }
  const auth = await authenticateRequest(request, secret);
  return NextResponse.json(
    { authenticated: Boolean(auth), configured: true },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export async function POST(request: Request) {
  const originError = checkOriginAndFetchSite(request);
  if (originError) return originError;

  const contentTypeError = checkJsonContentType(request);
  if (contentTypeError) return contentTypeError;

  const rateLimitError = checkAuthRateLimit(request);
  if (rateLimitError) return rateLimitError;

  const secret = getAuthSecret();
  if (!secret) {
    return NextResponse.json(
      { error: "服务端尚未配置访问密钥（SCRIPTFORGE_AUTH_SECRET）。" },
      { status: 500 },
    );
  }

  let candidate = "";
  try {
    const body = (await readJsonBodyWithLimit(
      request,
      MAX_AUTH_BODY_BYTES,
      `请求体过大，单次请求不能超过 ${formatByteLimit(MAX_AUTH_BODY_BYTES)}。`,
    )) as { token?: unknown } | null;
    if (body && typeof body === "object" && !Array.isArray(body) && typeof body.token === "string") {
      candidate = body.token.trim();
    }
  } catch (error) {
    if (error instanceof GenerationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof RequestValidationError) {
      return NextResponse.json({ error: "请求体格式无效。" }, { status: error.status });
    }
    return NextResponse.json({ error: "请求体格式无效。" }, { status: 400 });
  }

  if (
    !candidate ||
    candidate.length > MAX_AUTH_TOKEN_CHARS ||
    !(await verifyRawSecret(candidate, secret))
  ) {
    return NextResponse.json(
      { error: "访问口令无效，请核对后重新输入。" },
      { status: 401 },
    );
  }

  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const sessionTtlSec = getSessionTtlSeconds();
  const renewThresholdSec = Math.min(SESSION_RENEW_THRESHOLD_SEC, Math.floor(sessionTtlSec / 2));
  const existingCookie = extractSessionCookie(request);
  const existingAuth = existingCookie ? await authenticateRequest(request, secret, nowMs) : null;
  const remainingSec =
    existingAuth && existingAuth.method === "cookie" ? existingAuth.payload.exp - nowSec : 0;
  const shouldReuseSession = Boolean(existingCookie && remainingSec > renewThresholdSec);

  const signedToken = shouldReuseSession
    ? (existingCookie as string)
    : await createSignedToken(secret, { nowMs });
  const cookieTtlSec = shouldReuseSession ? remainingSec : sessionTtlSec;
  const response = NextResponse.json(
    { authenticated: true },
    { headers: { "Cache-Control": "no-store" } },
  );
  response.headers.set("Set-Cookie", buildSessionCookieHeader(signedToken, request, cookieTtlSec));
  return response;
}

export async function DELETE(request: Request) {
  const originError = checkOriginAndFetchSite(request);
  if (originError) return originError;

  const response = NextResponse.json(
    { authenticated: false },
    { headers: { "Cache-Control": "no-store" } },
  );
  response.headers.set("Set-Cookie", buildClearSessionCookieHeader(request));
  return response;
}

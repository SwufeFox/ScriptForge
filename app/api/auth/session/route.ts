import { NextResponse } from "next/server";
import {
  authenticateRequest,
  buildClearSessionCookieHeader,
  buildSessionCookieHeader,
  createSignedToken,
  getAuthSecret,
  verifyRawSecret,
} from "@/server/auth";
import {
  checkAuthRateLimit,
  checkJsonContentType,
  checkOriginAndFetchSite,
} from "@/server/request-guard";

export const runtime = "nodejs";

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
    const body = (await request.json()) as { token?: unknown };
    if (typeof body?.token === "string") {
      candidate = body.token.trim();
    }
  } catch {
    return NextResponse.json({ error: "请求体格式无效。" }, { status: 400 });
  }

  if (!candidate || !(await verifyRawSecret(candidate, secret))) {
    return NextResponse.json(
      { error: "访问口令无效，请核对后重新输入。" },
      { status: 401 },
    );
  }

  const signedToken = await createSignedToken(secret);
  const response = NextResponse.json(
    { authenticated: true },
    { headers: { "Cache-Control": "no-store" } },
  );
  response.headers.set("Set-Cookie", buildSessionCookieHeader(signedToken, request));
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

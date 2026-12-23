import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { DELETE as deleteSession, GET as getSession, POST as postSession } from "../app/api/auth/session/route";
import { POST as postGenerate } from "../app/api/generate/route";
import { createSignedToken, verifySignedToken } from "../src/server/auth";
import { resetRateLimitStateForTests } from "../src/server/request-guard";

const TEST_SECRET = "test-super-secret-passphrase-123456";
const TEST_BASE_URL = "https://mock-llm.internal/v1";

const VALID_ASK_PAYLOAD = {
  mode: "ask",
  instruction: "这段文本讲了什么？",
  source: {
    title: "测试小说",
    raw_text: "第一章 雾港\n\n雾色笼罩着港口，林深站在码头边缘看着远方的灯塔。",
    chapters: [],
  },
  adaptation: {
    style: "标准剧本",
    audience: "",
    notes: [],
  },
};

function makeMockResponsesJson(answerText: string): Response {
  return new Response(
    JSON.stringify({
      id: "resp_mock_1",
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: answerText }],
        },
      ],
      usage: { input_tokens: 10, output_tokens: 12, total_tokens: 22 },
    }),
    {
      status: 200,
      headers: { "Content-Type": "application/json" },
    },
  );
}

function createGenerateRequest(
  options: {
    url?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  } = {},
): Request {
  return new Request(options.url ?? "https://studio.example.com/api/generate", {
    method: "POST",
    headers: options.headers ?? {},
    body: options.body ?? JSON.stringify(VALID_ASK_PAYLOAD),
    signal: options.signal,
  });
}

describe("POST /api/generate security guard & /api/auth/session", () => {
  const originalFetch = globalThis.fetch;
  const savedEnv: Record<string, string | undefined> = {};
  let outboundCalls = 0;

  beforeEach(() => {
    outboundCalls = 0;
    resetRateLimitStateForTests();
    for (const key of [
      "NODE_ENV",
      "SCRIPTFORGE_AUTH_SECRET",
      "SCRIPTFORGE_ALLOWED_ORIGINS",
      "SCRIPTFORGE_TRUST_PROXY",
      "SCRIPTFORGE_RATE_LIMIT_MAX",
      "SCRIPTFORGE_RATE_LIMIT_WINDOW_MS",
      "SCRIPTFORGE_MAX_CONCURRENT_STREAMS",
      "OPENAI_BASE_URL",
      "OPENAI_MODEL",
      "OPENAI_API_KEY",
    ]) {
      savedEnv[key] = process.env[key];
    }

    process.env.SCRIPTFORGE_AUTH_SECRET = TEST_SECRET;
    process.env.SCRIPTFORGE_ALLOWED_ORIGINS = "https://studio.example.com";
    delete process.env.SCRIPTFORGE_TRUST_PROXY;
    process.env.SCRIPTFORGE_RATE_LIMIT_MAX = "20";
    process.env.SCRIPTFORGE_RATE_LIMIT_WINDOW_MS = "60000";
    process.env.SCRIPTFORGE_MAX_CONCURRENT_STREAMS = "2";
    process.env.OPENAI_BASE_URL = TEST_BASE_URL;
    process.env.OPENAI_MODEL = "mock-model";
    process.env.OPENAI_API_KEY = "sk-test-never-leak";

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(`${TEST_BASE_URL}/responses`)) {
        outboundCalls++;
        return makeMockResponsesJson("雾港码头上，林深在雾色中凝望远方灯塔。");
      }
      throw new Error(`Unexpected outbound fetch to ${url}`);
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    resetRateLimitStateForTests();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("rejects unauthenticated requests with HTTP 401 and zero outbound LLM calls", async () => {
    const req = createGenerateRequest({
      headers: {
        "Content-Type": "application/json",
        Origin: "https://studio.example.com",
        "Sec-Fetch-Site": "same-origin",
      },
    });
    const res = await postGenerate(req);
    assert.equal(res.status, 401);
    assert.equal(outboundCalls, 0);
    assert.ok(res.headers.get("www-authenticate")?.includes("Bearer"));
  });

  it("rejects tampered or expired bearer tokens with HTTP 401 and zero outbound LLM calls", async () => {
    const expiredToken = await createSignedToken(TEST_SECRET, {
      nowMs: Date.now() - 120_000,
      ttlSeconds: 10,
    });
    assert.equal(await verifySignedToken(expiredToken, TEST_SECRET), null);

    const expiredRes = await postGenerate(
      createGenerateRequest({
        headers: {
          "Content-Type": "application/json",
          Origin: "https://studio.example.com",
          Authorization: `Bearer ${expiredToken}`,
        },
      }),
    );
    assert.equal(expiredRes.status, 401);
    assert.equal(outboundCalls, 0);

    const validToken = await createSignedToken(TEST_SECRET);
    const tamperedToken = `${validToken.slice(0, -4)}AAAA`;
    const tamperedRes = await postGenerate(
      createGenerateRequest({
        headers: {
          "Content-Type": "application/json",
          Origin: "https://studio.example.com",
          Authorization: `Bearer ${tamperedToken}`,
        },
      }),
    );
    assert.equal(tamperedRes.status, 401);
    assert.equal(outboundCalls, 0);
  });

  it("rejects cross-origin Origin and cross-site Sec-Fetch-Site headers with HTTP 403", async () => {
    const token = await createSignedToken(TEST_SECRET);

    const badOriginRes = await postGenerate(
      createGenerateRequest({
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.attacker.example",
          Authorization: `Bearer ${token}`,
        },
      }),
    );
    assert.equal(badOriginRes.status, 403);
    assert.equal(outboundCalls, 0);

    const crossSiteRes = await postGenerate(
      createGenerateRequest({
        headers: {
          "Content-Type": "application/json",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "cross-site",
          Authorization: `Bearer ${token}`,
        },
      }),
    );
    assert.equal(crossSiteRes.status, 403);
    assert.equal(outboundCalls, 0);
  });

  it("rejects non-JSON Content-Type (such as text/plain) with HTTP 415", async () => {
    const token = await createSignedToken(TEST_SECRET);
    const res = await postGenerate(
      createGenerateRequest({
        headers: {
          "Content-Type": "text/plain",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
          Authorization: `Bearer ${token}`,
        },
      }),
    );
    assert.equal(res.status, 415);
    assert.equal(outboundCalls, 0);
  });

  it("enforces burst rate limit with HTTP 429 and Retry-After header", async () => {
    process.env.SCRIPTFORGE_RATE_LIMIT_MAX = "2";
    process.env.SCRIPTFORGE_RATE_LIMIT_WINDOW_MS = "60000";
    const token = await createSignedToken(TEST_SECRET);

    const headers = {
      "Content-Type": "application/json",
      Origin: "https://studio.example.com",
      "Sec-Fetch-Site": "same-origin",
      Authorization: `Bearer ${token}`,
      "x-forwarded-for": "203.0.113.10",
    };

    const res1 = await postGenerate(createGenerateRequest({ headers }));
    assert.equal(res1.status, 200);
    const res2 = await postGenerate(createGenerateRequest({ headers }));
    assert.equal(res2.status, 200);
    assert.equal(outboundCalls, 2);

    const res3 = await postGenerate(createGenerateRequest({ headers }));
    assert.equal(res3.status, 429);
    const retryAfter = Number(res3.headers.get("retry-after"));
    assert.ok(Number.isInteger(retryAfter) && retryAfter > 0);
    assert.equal(outboundCalls, 2);
  });

  it("enforces concurrent stream cap with HTTP 429 and releases slot after completion", async () => {
    process.env.SCRIPTFORGE_MAX_CONCURRENT_STREAMS = "1";
    const token = await createSignedToken(TEST_SECRET);

    let releaseUpstream!: () => void;
    const upstreamGate = new Promise<void>((resolve) => {
      releaseUpstream = resolve;
    });

    globalThis.fetch = (async () => {
      outboundCalls++;
      await upstreamGate;
      return makeMockResponsesJson("并发控制测试回复。");
    }) as typeof fetch;

    const headers = {
      "Content-Type": "application/json",
      Origin: "https://studio.example.com",
      "Sec-Fetch-Site": "same-origin",
      Authorization: `Bearer ${token}`,
      "x-forwarded-for": "203.0.113.20",
    };

    const inFlight = postGenerate(createGenerateRequest({ headers }));
    // Yield microtasks so the first request enters guard & fetch
    await new Promise((r) => setTimeout(r, 15));

    const blocked = await postGenerate(createGenerateRequest({ headers }));
    assert.equal(blocked.status, 429);
    assert.ok(blocked.headers.get("retry-after"));
    assert.equal(outboundCalls, 1);

    releaseUpstream();
    const first = await inFlight;
    assert.equal(first.status, 200);

    // After first completes, next request is allowed again
    const afterRelease = await postGenerate(createGenerateRequest({ headers }));
    assert.equal(afterRelease.status, 200);
    assert.equal(outboundCalls, 2);
  });

  it("allows authorized JSON flow with signed bearer token", async () => {
    const token = await createSignedToken(TEST_SECRET);
    const res = await postGenerate(
      createGenerateRequest({
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
          Authorization: `Bearer ${token}`,
        },
      }),
    );

    assert.equal(res.status, 200);
    assert.equal(outboundCalls, 1);
    const body = (await res.json()) as { readOnly?: boolean; agent?: { summary?: string } };
    assert.equal(body.readOnly, true);
    assert.ok(body.agent?.summary?.includes("林深"));
  });

  it("issues HttpOnly SameSite=Lax Secure session cookie and authorizes SSE flow", async () => {
    // Reject wrong token
    const badLogin = await postSession(
      new Request("https://studio.example.com/api/auth/session", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({ token: "wrong-secret" }),
      }),
    );
    assert.equal(badLogin.status, 401);

    // Succeed with valid secret
    const loginRes = await postSession(
      new Request("https://studio.example.com/api/auth/session", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({ token: TEST_SECRET }),
      }),
    );
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get("set-cookie") ?? "";
    assert.ok(setCookie.includes("sf_session="));
    assert.ok(setCookie.includes("HttpOnly"));
    assert.ok(setCookie.includes("SameSite=Lax"));
    assert.ok(setCookie.includes("Secure"));

    const cookiePair = setCookie.split(";")[0];

    // GET /api/auth/session confirms authenticated
    const statusRes = await getSession(
      new Request("https://studio.example.com/api/auth/session", {
        method: "GET",
        headers: { Cookie: cookiePair },
      }),
    );
    assert.equal(statusRes.status, 200);
    assert.deepEqual(await statusRes.json(), { authenticated: true, configured: true });

    // Authorized SSE request using session cookie
    const sseRes = await postGenerate(
      createGenerateRequest({
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
          Cookie: cookiePair,
        },
      }),
    );
    assert.equal(sseRes.status, 200);
    assert.ok(sseRes.headers.get("content-type")?.includes("text/event-stream"));
    const sseText = await sseRes.text();
    assert.ok(sseText.includes('"type":"done"'));
    assert.ok(sseText.includes("林深"));
    assert.equal(outboundCalls, 1);

    // DELETE /api/auth/session clears cookie
    const logoutRes = await deleteSession(
      new Request("https://studio.example.com/api/auth/session", {
        method: "DELETE",
        headers: {
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
          Cookie: cookiePair,
        },
      }),
    );
    assert.equal(logoutRes.status, 200);
    assert.ok((logoutRes.headers.get("set-cookie") ?? "").includes("Max-Age=0"));
  });

  it("keeps Secure flag on https:// session cookies even when X-Forwarded-Proto includes http", async () => {
    for (const trustProxy of [undefined, "true"]) {
      if (trustProxy === undefined) delete process.env.SCRIPTFORGE_TRUST_PROXY;
      else process.env.SCRIPTFORGE_TRUST_PROXY = trustProxy;

      for (const forwardedProto of ["http", "http, https"]) {
        const loginRes = await postSession(
          new Request("https://studio.example.com/api/auth/session", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: "https://studio.example.com",
              "Sec-Fetch-Site": "same-origin",
              "X-Forwarded-Proto": forwardedProto,
            },
            body: JSON.stringify({ token: TEST_SECRET }),
          }),
        );
        assert.equal(loginRes.status, 200);
        const loginCookie = loginRes.headers.get("set-cookie") ?? "";
        assert.ok(loginCookie.includes("; Secure"), `Expected Secure on POST cookie (${forwardedProto})`);

        const logoutRes = await deleteSession(
          new Request("https://studio.example.com/api/auth/session", {
            method: "DELETE",
            headers: {
              Origin: "https://studio.example.com",
              "Sec-Fetch-Site": "same-origin",
              "X-Forwarded-Proto": forwardedProto,
            },
          }),
        );
        assert.equal(logoutRes.status, 200);
        const logoutCookie = logoutRes.headers.get("set-cookie") ?? "";
        assert.ok(logoutCookie.includes("; Secure"), `Expected Secure on DELETE cookie (${forwardedProto})`);
      }
    }
  });

  it("rejects forged Origin with X-Forwarded-Host/Proto when SCRIPTFORGE_ALLOWED_ORIGINS is unset", async () => {
    delete process.env.SCRIPTFORGE_ALLOWED_ORIGINS;
    delete process.env.SCRIPTFORGE_TRUST_PROXY;
    const token = await createSignedToken(TEST_SECRET);

    const forgedHeaders = {
      "Content-Type": "application/json",
      Origin: "https://untrusted.example",
      "X-Forwarded-Host": "untrusted.example",
      "X-Forwarded-Proto": "https",
    };

    const loginRes = await postSession(
      new Request("http://127.0.0.1:3000/api/auth/session", {
        method: "POST",
        headers: forgedHeaders,
        body: JSON.stringify({ token: TEST_SECRET }),
      }),
    );
    assert.equal(loginRes.status, 403);

    const logoutRes = await deleteSession(
      new Request("http://127.0.0.1:3000/api/auth/session", {
        method: "DELETE",
        headers: {
          Origin: "https://untrusted.example",
          "X-Forwarded-Host": "untrusted.example",
          "X-Forwarded-Proto": "https",
        },
      }),
    );
    assert.equal(logoutRes.status, 403);

    const generateRes = await postGenerate(
      createGenerateRequest({
        url: "http://127.0.0.1:3000/api/generate",
        headers: {
          ...forgedHeaders,
          Authorization: `Bearer ${token}`,
        },
      }),
    );
    assert.equal(generateRes.status, 403);
    assert.equal(outboundCalls, 0);
  });

  it("uses rightmost forwarded headers only when SCRIPTFORGE_TRUST_PROXY=true", async () => {
    delete process.env.SCRIPTFORGE_ALLOWED_ORIGINS;
    process.env.SCRIPTFORGE_TRUST_PROXY = "true";

    // Spoofed leftmost hop is rejected
    const spoofedRes = await postSession(
      new Request("http://127.0.0.1:3000/api/auth/session", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example",
          "X-Forwarded-Host": "evil.example, proxy.example.com",
          "X-Forwarded-Proto": "http, https",
        },
        body: JSON.stringify({ token: TEST_SECRET }),
      }),
    );
    assert.equal(spoofedRes.status, 403);

    // Rightmost proxy-appended hop is trusted for origin and Secure cookie
    const trustedRes = await postSession(
      new Request("http://127.0.0.1:3000/api/auth/session", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://proxy.example.com",
          "X-Forwarded-Host": "evil.example, proxy.example.com",
          "X-Forwarded-Proto": "http, https",
        },
        body: JSON.stringify({ token: TEST_SECRET }),
      }),
    );
    assert.equal(trustedRes.status, 200);
    const setCookie = trustedRes.headers.get("set-cookie") ?? "";
    assert.ok(setCookie.includes("; Secure"));
  });

  it("keeps Secure flag on non-localhost production hosts even when X-Forwarded-Proto is http", async () => {
    delete process.env.SCRIPTFORGE_ALLOWED_ORIGINS;
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";

    for (const trustProxy of [undefined, "true"]) {
      if (trustProxy === undefined) delete process.env.SCRIPTFORGE_TRUST_PROXY;
      else process.env.SCRIPTFORGE_TRUST_PROXY = trustProxy;

      const res = await postSession(
        new Request("http://studio.example.com/api/auth/session", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "http://studio.example.com",
            "Sec-Fetch-Site": "same-origin",
            "X-Forwarded-Proto": "http",
          },
          body: JSON.stringify({ token: TEST_SECRET }),
        }),
      );
      assert.equal(res.status, 200);
      const setCookie = res.headers.get("set-cookie") ?? "";
      assert.ok(setCookie.includes("; Secure"), `Expected Secure in production (trustProxy=${trustProxy})`);
    }
  });

  it("preserves non-Secure cookies on local HTTP dev hosts when trusted proxy is disabled", async () => {
    delete process.env.SCRIPTFORGE_ALLOWED_ORIGINS;
    delete process.env.SCRIPTFORGE_TRUST_PROXY;
    (process.env as Record<string, string | undefined>).NODE_ENV = "development";

    for (const origin of ["http://localhost:3000", "http://127.0.0.1:3000", "http://[::1]:3000"]) {
      const res = await postSession(
        new Request(`${origin}/api/auth/session`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: origin,
            "Sec-Fetch-Site": "same-origin",
            "X-Forwarded-Proto": "https",
          },
          body: JSON.stringify({ token: TEST_SECRET }),
        }),
      );
      assert.equal(res.status, 200);
      const setCookie = res.headers.get("set-cookie") ?? "";
      assert.ok(!setCookie.includes("; Secure"), `Did not expect Secure cookie on ${origin}`);
    }
  });

  it("rejects oversized POST /api/auth/session bodies via Content-Length and streamed chunks with HTTP 413", async () => {
    const authHeaders = {
      "Content-Type": "application/json",
      Origin: "https://studio.example.com",
      "Sec-Fetch-Site": "same-origin",
    };

    // Oversized body with Content-Length (intentionally invalid JSON to prove 413 precedes JSON.parse)
    const invalidOversized = "{not-valid-json-" + "a".repeat(5000);
    const contentLengthRes = await postSession(
      new Request("https://studio.example.com/api/auth/session", {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Length": String(Buffer.byteLength(invalidOversized)),
        },
        body: invalidOversized,
      }),
    );
    assert.equal(contentLengthRes.status, 413);
    const contentLengthJson = (await contentLengthRes.json()) as { error: string };
    assert.match(contentLengthJson.error, /请求体过大/);
    assert.ok(!contentLengthJson.error.includes("分批改编"));

    // Oversized streamed body without Content-Length (> 4 KiB)
    const encoder = new TextEncoder();
    const oversizedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"token":"'));
        controller.enqueue(encoder.encode("a".repeat(5000)));
        controller.enqueue(encoder.encode('"}'));
        controller.close();
      },
    });
    const streamedRes = await postSession(
      new Request("https://studio.example.com/api/auth/session", {
        method: "POST",
        headers: authHeaders,
        body: oversizedStream,
        // @ts-expect-error Node fetch RequestInit supports duplex
        duplex: "half",
      }),
    );
    assert.equal(streamedRes.status, 413);
    const streamedJson = (await streamedRes.json()) as { error: string };
    assert.match(streamedJson.error, /请求体过大/);
    assert.ok(!streamedJson.error.includes("分批改编"));

    // Malformed and empty JSON bodies return HTTP 400
    const malformedRes = await postSession(
      new Request("https://studio.example.com/api/auth/session", {
        method: "POST",
        headers: authHeaders,
        body: "{bad-json",
      }),
    );
    assert.equal(malformedRes.status, 400);

    const emptyRes = await postSession(
      new Request("https://studio.example.com/api/auth/session", {
        method: "POST",
        headers: authHeaders,
        body: "",
      }),
    );
    assert.equal(emptyRes.status, 400);

    // Token exceeding 1024 chars within 4 KiB body limit returns HTTP 401
    const overlongTokenRes = await postSession(
      new Request("https://studio.example.com/api/auth/session", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ token: "a".repeat(1025) }),
      }),
    );
    assert.equal(overlongTokenRes.status, 401);

    // Valid normal-sized login still succeeds with HTTP 200 and sets sf_session cookie
    const validRes = await postSession(
      new Request("https://studio.example.com/api/auth/session", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ token: TEST_SECRET }),
      }),
    );
    assert.equal(validRes.status, 200);
    assert.ok((validRes.headers.get("set-cookie") ?? "").includes("sf_session="));
  });
});

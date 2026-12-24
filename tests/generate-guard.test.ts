import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { DELETE as deleteSession, GET as getSession, POST as postSession } from "../app/api/auth/session/route";
import { POST as postGenerate } from "../app/api/generate/route";
import { createSignedToken, verifySignedToken } from "../src/server/auth";
import {
  checkSlidingWindowLimit,
  getClientIdentifier,
  getTrackedWindowCountForTests,
  guardGenerateRequest,
  MAX_TRACKED_CLIENTS,
  resetRateLimitStateForTests,
} from "../src/server/request-guard";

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

interface GlobalRateLimitState {
  windows: Map<string, { timestamps: number[]; windowMs: number }>;
  activeStreams: Map<string, number>;
  lastPruneAt: number;
}

function getGlobalRateLimitState(): GlobalRateLimitState {
  return (globalThis as Record<string, unknown>).__scriptforgeRateLimitState as GlobalRateLimitState;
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
      "SCRIPTFORGE_GLOBAL_RATE_LIMIT_MAX",
      "SCRIPTFORGE_GLOBAL_MAX_CONCURRENT_STREAMS",
      "SCRIPTFORGE_TRUSTED_PROXY",
      "SCRIPTFORGE_TRUSTED_PROXY_HOPS",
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
    delete process.env.SCRIPTFORGE_GLOBAL_RATE_LIMIT_MAX;
    delete process.env.SCRIPTFORGE_GLOBAL_MAX_CONCURRENT_STREAMS;
    delete process.env.SCRIPTFORGE_TRUSTED_PROXY;
    delete process.env.SCRIPTFORGE_TRUSTED_PROXY_HOPS;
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

  it("caps rate-limit store at MAX_TRACKED_CLIENTS under high-cardinality POST /api/auth/session flood", async () => {
    process.env.SCRIPTFORGE_TRUSTED_PROXY = "cloudflare";
    const totalClients = 3_500;
    for (let i = 0; i < totalClients; i++) {
      const res = await postSession(
        new Request("https://studio.example.com/api/auth/session", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://studio.example.com",
            "Sec-Fetch-Site": "same-origin",
            "CF-Connecting-IP": `probe-${i}`,
          },
          body: JSON.stringify({ token: "inert-probe-token" }),
        }),
      );
      assert.equal(res.status, 401);
    }

    const state = getGlobalRateLimitState();
    assert.ok(state, "expected global rate-limit state to exist");
    assert.ok(
      state.windows.size <= MAX_TRACKED_CLIENTS,
      `expected windows.size (${state.windows.size}) <= ${MAX_TRACKED_CLIENTS}`,
    );
    assert.equal(state.windows.size, MAX_TRACKED_CLIENTS);
    // Oldest entries were evicted while newest entries remain tracked
    assert.equal(state.windows.has("auth:probe-0"), false);
    assert.equal(state.windows.has(`auth:probe-${totalClients - 1}`), true);
  });

  it("bounds oversized IP headers with SHA-256 hashing while preserving normal IPv4, IPv6, and trusted proxy rules", async () => {
    process.env.SCRIPTFORGE_TRUSTED_PROXY = "cloudflare";
    const oversizedIpA = "a".repeat(4096);
    const oversizedIpB = "b".repeat(4096);

    const res = await postSession(
      new Request("https://studio.example.com/api/auth/session", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
          "CF-Connecting-IP": oversizedIpA,
        },
        body: JSON.stringify({ token: "inert-probe-token" }),
      }),
    );
    assert.equal(res.status, 401);

    const state = getGlobalRateLimitState();
    const keys = Array.from(state.windows.keys());
    assert.equal(keys.length, 1);
    assert.ok(keys[0].length <= 128, `expected stored key length (${keys[0].length}) <= 128`);
    assert.ok(keys[0].startsWith("auth:sha256:"));

    // Distinct oversized headers map to distinct bounded identifiers
    const idA = getClientIdentifier(
      new Request("https://studio.example.com/api/auth/session", {
        headers: { "CF-Connecting-IP": oversizedIpA },
      }),
    );
    const idB = getClientIdentifier(
      new Request("https://studio.example.com/api/auth/session", {
        headers: { "CF-Connecting-IP": oversizedIpB },
      }),
    );
    assert.notEqual(idA, idB);
    assert.ok(idA.length <= 128);
    assert.ok(idB.length <= 128);

    // Normal IPv4, IPv6, and fallback under configured proxy modes
    assert.equal(
      getClientIdentifier(
        new Request("https://studio.example.com/api/auth/session", {
          headers: {
            "CF-Connecting-IP": "198.51.100.7",
            "X-Forwarded-For": "203.0.113.1, 10.0.0.1",
            "X-Real-IP": "192.0.2.9",
          },
        }),
      ),
      "198.51.100.7",
    );

    process.env.SCRIPTFORGE_TRUSTED_PROXY = "xff";
    process.env.SCRIPTFORGE_TRUSTED_PROXY_HOPS = "2";
    assert.equal(
      getClientIdentifier(
        new Request("https://studio.example.com/api/auth/session", {
          headers: {
            "X-Forwarded-For": "2001:db8:85a3::8a2e:370:7334, 10.0.0.1",
            "X-Real-IP": "192.0.2.9",
          },
        }),
      ),
      "2001:db8:85a3::8a2e:370:7334",
    );
    assert.equal(
      getClientIdentifier(new Request("https://studio.example.com/api/auth/session")),
      "local",
    );
  });

  it("refreshes LRU recency on updates, enforces per-client 429 on /api/auth/session, and sweeps expired keys after prune interval", async () => {
    const baseNow = 1_700_000_000_000;
    const windowMs = 60_000;

    // Seed hot-key first, then fill up to capacity - 1, then touch hot-key so it becomes MRU
    assert.equal(checkSlidingWindowLimit("auth:hot", 3, windowMs, baseNow).allowed, true);
    for (let i = 0; i < MAX_TRACKED_CLIENTS - 1; i++) {
      checkSlidingWindowLimit(`auth:cold-${i}`, 3, windowMs, baseNow);
    }
    // Touching auth:hot refreshes its position so adding another key evicts auth:cold-0 instead of auth:hot
    assert.equal(checkSlidingWindowLimit("auth:hot", 3, windowMs, baseNow + 100).allowed, true);
    checkSlidingWindowLimit("auth:newcomer", 3, windowMs, baseNow + 200);

    const state = getGlobalRateLimitState();
    assert.equal(state.windows.size, MAX_TRACKED_CLIENTS);
    assert.equal(state.windows.has("auth:hot"), true);
    assert.equal(state.windows.has("auth:cold-0"), false);

    // auth:hot still hits rate limit on its 4th request
    assert.equal(checkSlidingWindowLimit("auth:hot", 3, windowMs, baseNow + 300).allowed, true);
    const limited = checkSlidingWindowLimit("auth:hot", 3, windowMs, baseNow + 400);
    assert.equal(limited.allowed, false);

    // After window expires and prune interval has passed, stale entries are pruned
    const afterExpiry = baseNow + windowMs + 10_000;
    assert.equal(checkSlidingWindowLimit("auth:post-expiry", 3, windowMs, afterExpiry).allowed, true);
    assert.equal(state.windows.size, 1);
    assert.equal(state.windows.has("auth:post-expiry"), true);

    // Normal per-client 429 enforcement on POST /api/auth/session
    resetRateLimitStateForTests();
    process.env.SCRIPTFORGE_TRUSTED_PROXY = "cloudflare";
    assert.equal(state.lastPruneAt, 0);
    for (let i = 0; i < 15; i++) {
      const res = await postSession(
        new Request("https://studio.example.com/api/auth/session", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://studio.example.com",
            "Sec-Fetch-Site": "same-origin",
            "CF-Connecting-IP": "198.51.100.42",
          },
          body: JSON.stringify({ token: "wrong-token" }),
        }),
      );
      assert.equal(res.status, 401);
    }
    const blocked = await postSession(
      new Request("https://studio.example.com/api/auth/session", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
          "CF-Connecting-IP": "198.51.100.42",
        },
        body: JSON.stringify({ token: "wrong-token" }),
      }),
    );
    assert.equal(blocked.status, 429);
    const retryAfter = Number(blocked.headers.get("retry-after"));
    assert.ok(Number.isInteger(retryAfter) && retryAfter > 0);
    assert.equal(blocked.headers.get("x-ratelimit-limit"), "15");
    assert.equal(blocked.headers.get("x-ratelimit-remaining"), "0");
  });

  it("fails closed in default (none) proxy mode and blocks rotating proxy headers on /api/auth/session", async () => {
    const spoofedReq = new Request("https://studio.example.com/api/auth/session", {
      method: "POST",
      headers: {
        "CF-Connecting-IP": "198.51.100.1",
        "X-Forwarded-For": "203.0.113.1, 10.0.0.1",
        "X-Real-IP": "192.0.2.1",
      },
    });
    assert.equal(getClientIdentifier(spoofedReq), "local");

    process.env.SCRIPTFORGE_TRUSTED_PROXY = "invalid-mode";
    assert.equal(getClientIdentifier(spoofedReq), "local");
    delete process.env.SCRIPTFORGE_TRUSTED_PROXY;

    for (let i = 1; i <= 15; i++) {
      const res = await postSession(
        new Request("https://studio.example.com/api/auth/session", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://studio.example.com",
            "Sec-Fetch-Site": "same-origin",
            "CF-Connecting-IP": `198.51.100.${10 + i}`,
            "X-Forwarded-For": `203.0.113.${10 + i}, 10.0.0.1`,
            "X-Real-IP": `192.0.2.${10 + i}`,
          },
          body: JSON.stringify({ token: "wrong-secret" }),
        }),
      );
      assert.equal(res.status, 401);
    }

    const blocked = await postSession(
      new Request("https://studio.example.com/api/auth/session", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
          "CF-Connecting-IP": "198.51.100.99",
        },
        body: JSON.stringify({ token: "wrong-secret" }),
      }),
    );
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get("retry-after")) > 0);
  });

  it("trusts only CF-Connecting-IP in cloudflare proxy mode and normalizes plus bounds values", async () => {
    process.env.SCRIPTFORGE_TRUSTED_PROXY = "cloudflare";

    const cfReq = new Request("https://studio.example.com/api/auth/session", {
      headers: {
        "CF-Connecting-IP": "  2001:DB8::1  ",
        "X-Forwarded-For": "203.0.113.5",
        "X-Real-IP": "192.0.2.5",
      },
    });
    assert.equal(getClientIdentifier(cfReq), "2001:db8::1");

    // Ignores XFF and X-Real-IP when CF-Connecting-IP is absent
    const noCfReq = new Request("https://studio.example.com/api/auth/session", {
      headers: {
        "X-Forwarded-For": "203.0.113.5",
        "X-Real-IP": "192.0.2.5",
      },
    });
    assert.equal(getClientIdentifier(noCfReq), "local");

    // Bounds overly long header values via SHA-256 hashing
    const longReq = new Request("https://studio.example.com/api/auth/session", {
      headers: {
        "CF-Connecting-IP": "a".repeat(200),
      },
    });
    const boundedLongId = getClientIdentifier(longReq);
    assert.ok(boundedLongId.startsWith("sha256:"));
    assert.ok(boundedLongId.length <= 128);

    // Distinct CF-Connecting-IP clients get isolated login rate-limit buckets
    for (let i = 0; i < 15; i++) {
      const res = await postSession(
        new Request("https://studio.example.com/api/auth/session", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://studio.example.com",
            "Sec-Fetch-Site": "same-origin",
            "CF-Connecting-IP": "198.51.100.1",
          },
          body: JSON.stringify({ token: "wrong" }),
        }),
      );
      assert.equal(res.status, 401);
    }

    const blockedFirstClient = await postSession(
      new Request("https://studio.example.com/api/auth/session", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
          "CF-Connecting-IP": "198.51.100.1",
        },
        body: JSON.stringify({ token: "wrong" }),
      }),
    );
    assert.equal(blockedFirstClient.status, 429);

    const secondClient = await postSession(
      new Request("https://studio.example.com/api/auth/session", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
          "CF-Connecting-IP": "198.51.100.2",
        },
        body: JSON.stringify({ token: "wrong" }),
      }),
    );
    assert.equal(secondClient.status, 401);
  });

  it("extracts rightmost untrusted hop in xff mode according to SCRIPTFORGE_TRUSTED_PROXY_HOPS", () => {
    process.env.SCRIPTFORGE_TRUSTED_PROXY = "xff";

    // Default hop count = 1 reads rightmost entry and ignores spoofed leftmost entries
    const hop1Req = new Request("https://studio.example.com/api/auth/session", {
      headers: {
        "CF-Connecting-IP": "198.51.100.99",
        "X-Real-IP": "192.0.2.99",
        "X-Forwarded-For": "203.0.113.10, 198.51.100.5",
      },
    });
    assert.equal(getClientIdentifier(hop1Req), "198.51.100.5");

    // Hop count = 2 reads second entry from the right
    process.env.SCRIPTFORGE_TRUSTED_PROXY_HOPS = "2";
    const hop2Req = new Request("https://studio.example.com/api/auth/session", {
      headers: {
        "X-Forwarded-For": "1.2.3.4, 198.51.100.5, 10.0.0.1",
      },
    });
    assert.equal(getClientIdentifier(hop2Req), "198.51.100.5");

    // Fewer hops than configured falls back to "local"
    const shortXffReq = new Request("https://studio.example.com/api/auth/session", {
      headers: {
        "X-Forwarded-For": "10.0.0.1",
      },
    });
    assert.equal(getClientIdentifier(shortXffReq), "local");

    // Ignores CF-Connecting-IP and X-Real-IP when XFF is missing
    const noXffReq = new Request("https://studio.example.com/api/auth/session", {
      headers: {
        "CF-Connecting-IP": "198.51.100.5",
        "X-Real-IP": "192.0.2.5",
      },
    });
    assert.equal(getClientIdentifier(noXffReq), "local");
  });

  it("keys /api/generate rate limit and concurrency by verified session, ignoring rotating proxy headers", async () => {
    process.env.SCRIPTFORGE_RATE_LIMIT_MAX = "2";
    process.env.SCRIPTFORGE_TRUSTED_PROXY = "xff";
    process.env.SCRIPTFORGE_TRUSTED_PROXY_HOPS = "1";

    const sessionToken1 = await createSignedToken(TEST_SECRET);
    const sessionToken2 = await createSignedToken(TEST_SECRET);

    const payload1 = await verifySignedToken(sessionToken1, TEST_SECRET);
    const payload2 = await verifySignedToken(sessionToken2, TEST_SECRET);
    assert.ok(payload1?.jti && payload2?.jti && payload1.jti !== payload2.jti);

    // Guard clientKey must not leak raw token or secret
    const guardCheck = await guardGenerateRequest(
      createGenerateRequest({
        headers: {
          "Content-Type": "application/json",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
          Authorization: `Bearer ${sessionToken1}`,
          "X-Forwarded-For": "203.0.113.11, 10.0.0.1",
        },
      }),
    );
    assert.equal(guardCheck.ok, true);
    if (guardCheck.ok) {
      assert.ok(!guardCheck.clientKey.includes(sessionToken1));
      assert.ok(!guardCheck.clientKey.includes(TEST_SECRET));
      guardCheck.release();
    }

    // Second request with rotated proxy headers still hits the same session bucket
    const res2 = await postGenerate(
      createGenerateRequest({
        headers: {
          "Content-Type": "application/json",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
          Authorization: `Bearer ${sessionToken1}`,
          "CF-Connecting-IP": "198.51.100.55",
          "X-Forwarded-For": "203.0.113.12, 10.0.0.2",
          "X-Real-IP": "192.0.2.55",
        },
      }),
    );
    assert.equal(res2.status, 200);

    // Third request on same session is rate limited despite rotated proxy headers
    const res3 = await postGenerate(
      createGenerateRequest({
        headers: {
          "Content-Type": "application/json",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
          Authorization: `Bearer ${sessionToken1}`,
          "CF-Connecting-IP": "198.51.100.77",
          "X-Forwarded-For": "203.0.113.13, 10.0.0.3",
          "X-Real-IP": "192.0.2.77",
        },
      }),
    );
    assert.equal(res3.status, 429);

    // A separate verified session has its own independent rate-limit bucket
    const otherSessionRes = await postGenerate(
      createGenerateRequest({
        headers: {
          "Content-Type": "application/json",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
          Authorization: `Bearer ${sessionToken2}`,
          "X-Forwarded-For": "203.0.113.13, 10.0.0.3",
        },
      }),
    );
    assert.equal(otherSessionRes.status, 200);
  });

  it("evicts oldest entries in pruneWindows when active keys exceed MAX_TRACKED_CLIENTS", () => {
    const now = 1_700_000_000_000;
    const totalKeys = MAX_TRACKED_CLIENTS + 50;

    for (let i = 0; i < totalKeys; i++) {
      const result = checkSlidingWindowLimit(`client:${i}`, 5, 60_000, now);
      assert.equal(result.allowed, true);
    }

    assert.equal(getTrackedWindowCountForTests(), MAX_TRACKED_CLIENTS);

    // Oldest key was evicted, so its remaining quota resets to max - 1
    const evictedKeyResult = checkSlidingWindowLimit("client:0", 5, 60_000, now);
    assert.equal(evictedKeyResult.allowed, true);
    if (evictedKeyResult.allowed) {
      assert.equal(evictedKeyResult.remaining, 4);
    }

    // Most recent key is still tracked, so its remaining quota reflects the earlier request
    const recentKeyResult = checkSlidingWindowLimit(`client:${totalKeys - 1}`, 5, 60_000, now);
    assert.equal(recentKeyResult.allowed, true);
    if (recentKeyResult.allowed) {
      assert.equal(recentKeyResult.remaining, 3);
    }

    assert.equal(getTrackedWindowCountForTests(), MAX_TRACKED_CLIENTS);
  });

  it("preserves active auth lockouts when /api/generate triggers pruneWindows with SCRIPTFORGE_RATE_LIMIT_WINDOW_MS < 60_000", async () => {
    process.env.SCRIPTFORGE_TRUSTED_PROXY = "cloudflare";
    process.env.SCRIPTFORGE_RATE_LIMIT_WINDOW_MS = "2000";
    const token = await createSignedToken(TEST_SECRET);

    const makeAuthReq = (ip: string) =>
      new Request("https://studio.example.com/api/auth/session", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
          "CF-Connecting-IP": ip,
        },
        body: JSON.stringify({ token: "wrong-token" }),
      });

    // 1. Exhaust 15 auth attempts for 198.51.100.1
    for (let i = 0; i < 15; i++) {
      const res = await postSession(makeAuthReq("198.51.100.1"));
      assert.equal(res.status, 401);
    }

    // Fill to MAX_TRACKED_CLIENTS - 1 (1,999) keys
    for (let i = 0; i < MAX_TRACKED_CLIENTS - 2; i++) {
      const res = await postSession(makeAuthReq(`198.51.200.${i}`));
      assert.equal(res.status, 401);
    }
    assert.equal(getTrackedWindowCountForTests(), MAX_TRACKED_CLIENTS - 1);

    // Confirm 429 for 198.51.100.1 (refreshes its MRU position)
    const lockedRes = await postSession(makeAuthReq("198.51.100.1"));
    assert.equal(lockedRes.status, 429);

    // Add 1 more key to reach MAX_TRACKED_CLIENTS (2,000) without triggering prune yet
    const fillRes = await postSession(makeAuthReq("198.51.200.last"));
    assert.equal(fillRes.status, 401);
    assert.equal(getTrackedWindowCountForTests(), MAX_TRACKED_CLIENTS);

    // 2. Advance past the 2,000ms generate window (still well within the 60,000ms auth window)
    // and trigger guardGenerateRequest -> pruneWindows at capacity
    const state = getGlobalRateLimitState();
    const authEntryBefore = state.windows.get("auth:198.51.100.1");
    assert.ok(authEntryBefore);
    assert.equal(authEntryBefore.windowMs, 60_000);
    const laterNow = (authEntryBefore.timestamps[authEntryBefore.timestamps.length - 1] ?? Date.now()) + 2_600;

    const genGuard = await guardGenerateRequest(
      createGenerateRequest({
        headers: {
          "Content-Type": "application/json",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
          Authorization: `Bearer ${token}`,
        },
        body: "{}",
      }),
      laterNow,
    );
    assert.equal(genGuard.ok, true);
    if (genGuard.ok) {
      genGuard.release();
    }

    // 3. Retry POST /api/auth/session from 198.51.100.1: must still return 429 (not 401)
    assert.equal(state.windows.has("auth:198.51.100.1"), true);
    const retryRes = await postSession(makeAuthReq("198.51.100.1"));
    assert.equal(retryRes.status, 429);
    const retryAfter = Number(retryRes.headers.get("retry-after"));
    assert.ok(Number.isInteger(retryAfter) && retryAfter > 0);
    assert.equal(retryRes.headers.get("x-ratelimit-limit"), "15");
    assert.equal(retryRes.headers.get("x-ratelimit-remaining"), "0");
  });

  it("prunes each bucket against its own window when SCRIPTFORGE_RATE_LIMIT_WINDOW_MS > 60_000 at MAX_TRACKED_CLIENTS", () => {
    const baseNow = 1_700_000_000_000;
    const authWindowMs = 60_000;
    const genWindowMs = 300_000;

    // Exhaust a long-window gen bucket (max=2, window=300s)
    assert.equal(checkSlidingWindowLimit("gen:studio:session-long", 2, genWindowMs, baseNow).allowed, true);
    assert.equal(checkSlidingWindowLimit("gen:studio:session-long", 2, genWindowMs, baseNow + 10).allowed, true);
    assert.equal(checkSlidingWindowLimit("gen:studio:session-long", 2, genWindowMs, baseNow + 20).allowed, false);

    // Fill remaining capacity with short-window auth buckets (60s)
    for (let i = 0; i < MAX_TRACKED_CLIENTS - 2; i++) {
      assert.equal(checkSlidingWindowLimit(`auth:filler-${i}`, 15, authWindowMs, baseNow).allowed, true);
    }
    // Refresh gen:studio:session-long to MRU, then add one more auth bucket to reach capacity (2,000)
    assert.equal(checkSlidingWindowLimit("gen:studio:session-long", 2, genWindowMs, baseNow + 30).allowed, false);
    assert.equal(checkSlidingWindowLimit("auth:filler-last", 15, authWindowMs, baseNow).allowed, true);
    assert.equal(getTrackedWindowCountForTests(), MAX_TRACKED_CLIENTS);

    // After 70s (> 60s auth window, < 300s gen window), an auth request triggers pruneWindows:
    // expired auth:* buckets must be pruned, while the active gen:* lockout must survive.
    const afterAuthExpiry = baseNow + 70_000;
    assert.equal(checkSlidingWindowLimit("auth:trigger", 15, authWindowMs, afterAuthExpiry).allowed, true);

    const state = getGlobalRateLimitState();
    assert.equal(state.windows.has("gen:studio:session-long"), true);
    assert.equal(state.windows.get("gen:studio:session-long")?.windowMs, genWindowMs);
    assert.equal(state.windows.has("auth:filler-0"), false);
    assert.equal(state.windows.has("auth:filler-last"), false);
    assert.equal(state.windows.size, 2);
    assert.equal(checkSlidingWindowLimit("gen:studio:session-long", 2, genWindowMs, afterAuthExpiry + 10).allowed, false);

    // Reverse trigger: when a long-window gen request triggers pruneWindows at capacity,
    // expired short-window auth buckets must still be pruned using their own 60s window.
    resetRateLimitStateForTests();
    for (let i = 0; i < MAX_TRACKED_CLIENTS - 1; i++) {
      assert.equal(checkSlidingWindowLimit(`auth:short-${i}`, 15, authWindowMs, baseNow).allowed, true);
    }
    assert.equal(checkSlidingWindowLimit("gen:studio:active", 2, genWindowMs, baseNow).allowed, true);
    assert.equal(getTrackedWindowCountForTests(), MAX_TRACKED_CLIENTS);

    assert.equal(checkSlidingWindowLimit("gen:studio:trigger", 2, genWindowMs, afterAuthExpiry).allowed, true);
    assert.equal(state.windows.has("gen:studio:active"), true);
    assert.equal(state.windows.has("gen:studio:trigger"), true);
    assert.equal(state.windows.has("auth:short-0"), false);
    assert.equal(state.windows.size, 2);
  });

  it("updates stored windowMs and filters existing timestamps against caller windowMs when window changes at runtime", () => {
    const baseNow = 1_700_000_000_000;
    const state = getGlobalRateLimitState();

    // Seed bucket with 60s window
    assert.equal(checkSlidingWindowLimit("gen:studio:dynamic", 2, 60_000, baseNow).allowed, true);
    assert.equal(checkSlidingWindowLimit("gen:studio:dynamic", 2, 60_000, baseNow + 1_000).allowed, true);
    assert.equal(state.windows.get("gen:studio:dynamic")?.windowMs, 60_000);

    // At baseNow + 5_000, caller switches to a 2_000ms window: older timestamps are filtered out and stored windowMs updates
    const res = checkSlidingWindowLimit("gen:studio:dynamic", 2, 2_000, baseNow + 5_000);
    assert.equal(res.allowed, true);
    if (res.allowed) {
      assert.equal(res.remaining, 1);
    }
    const updatedEntry = state.windows.get("gen:studio:dynamic");
    assert.ok(updatedEntry);
    assert.equal(updatedEntry.windowMs, 2_000);
    assert.deepEqual(updatedEntry.timestamps, [baseNow + 5_000]);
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

  it("enforces aggregate concurrency limit across minted sessions and releases all counters atomically", async () => {
    process.env.SCRIPTFORGE_MAX_CONCURRENT_STREAMS = "1";
    process.env.SCRIPTFORGE_GLOBAL_MAX_CONCURRENT_STREAMS = "2";
    process.env.SCRIPTFORGE_RATE_LIMIT_MAX = "10";
    process.env.SCRIPTFORGE_GLOBAL_RATE_LIMIT_MAX = "20";

    const mintCookie = async () => {
      const res = await postSession(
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
      assert.equal(res.status, 200);
      const setCookie = res.headers.get("set-cookie") ?? "";
      const cookiePair = setCookie.split(";")[0];
      assert.ok(cookiePair.startsWith("sf_session="));
      return cookiePair;
    };

    const cookie1 = await mintCookie();
    const cookie2 = await mintCookie();
    const cookie3 = await mintCookie();

    const makeAuthedReq = (cookie: string) =>
      createGenerateRequest({
        headers: {
          "Content-Type": "application/json",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
          Cookie: cookie,
        },
      });

    // Two distinct sessions can run concurrently up to the aggregate ceiling (2)
    const g1 = await guardGenerateRequest(makeAuthedReq(cookie1));
    const g2 = await guardGenerateRequest(makeAuthedReq(cookie2));
    assert.equal(g1.ok, true);
    assert.equal(g2.ok, true);

    // Third newly minted session is blocked by the global concurrency ceiling
    const g3 = await guardGenerateRequest(makeAuthedReq(cookie3));
    assert.equal(g3.ok, false);
    if (!g3.ok) {
      assert.equal(g3.response.status, 429);
      assert.equal(g3.response.headers.get("retry-after"), "5");
    }

    // Releasing g1 twice must decrement aggregate count only once (still 1 active)
    if (g1.ok) {
      g1.release();
      g1.release();
    }
    const state = getGlobalRateLimitState();
    assert.equal(state.activeStreams.get("gen-global"), 1);

    // Now session 3 can acquire the freed aggregate slot
    const g3Retry = await guardGenerateRequest(makeAuthedReq(cookie3));
    assert.equal(g3Retry.ok, true);

    if (g2.ok) g2.release();
    if (g3Retry.ok) g3Retry.release();
    assert.equal(state.activeStreams.size, 0);

    // Validation failure in POST /api/generate also releases both per-session and global counters
    process.env.SCRIPTFORGE_GLOBAL_MAX_CONCURRENT_STREAMS = "1";
    const badRes = await postGenerate(
      createGenerateRequest({
        headers: {
          "Content-Type": "application/json",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
          Cookie: cookie1,
        },
        body: JSON.stringify({ mode: "invalid-mode" }),
      }),
    );
    assert.equal(badRes.status, 400);
    assert.equal(state.activeStreams.size, 0);

    // Subsequent request on another session succeeds because the slot was released
    const okAfterValidationErr = await postGenerate(makeAuthedReq(cookie2));
    assert.equal(okAfterValidationErr.status, 200);
    assert.equal(state.activeStreams.size, 0);
  });

  it("enforces aggregate sliding-window rate limit across minted sessions without consuming per-session slots on 429", async () => {
    process.env.SCRIPTFORGE_RATE_LIMIT_MAX = "2";
    process.env.SCRIPTFORGE_GLOBAL_RATE_LIMIT_MAX = "2";
    process.env.SCRIPTFORGE_MAX_CONCURRENT_STREAMS = "2";
    process.env.SCRIPTFORGE_GLOBAL_MAX_CONCURRENT_STREAMS = "4";

    const baseNow = 1_700_000_000_000;
    const token1 = await createSignedToken(TEST_SECRET, { nowMs: baseNow });
    const token2 = await createSignedToken(TEST_SECRET, { nowMs: baseNow });
    const token3 = await createSignedToken(TEST_SECRET, { nowMs: baseNow });

    const makeReq = (token: string) =>
      createGenerateRequest({
        headers: {
          "Content-Type": "application/json",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
          Authorization: `Bearer ${token}`,
        },
      });

    // Session 1 uses 1 slot, Session 2 uses 1 slot -> global ceiling (2) reached
    const g1 = await guardGenerateRequest(makeReq(token1), baseNow);
    assert.equal(g1.ok, true);
    if (g1.ok) g1.release();

    const g2 = await guardGenerateRequest(makeReq(token2), baseNow + 100);
    assert.equal(g2.ok, true);
    if (g2.ok) g2.release();

    // Session 3 is rejected by the aggregate ceiling with HTTP 429
    const g3 = await guardGenerateRequest(makeReq(token3), baseNow + 200);
    assert.equal(g3.ok, false);
    if (!g3.ok) {
      assert.equal(g3.response.status, 429);
      assert.equal(g3.response.headers.get("x-ratelimit-limit"), "2");
      assert.equal(g3.response.headers.get("x-ratelimit-remaining"), "0");
      assert.ok(Number(g3.response.headers.get("retry-after")) > 0);
    }

    // Rejected request must NOT have recorded a timestamp in session 3's per-session bucket
    const state = getGlobalRateLimitState();
    const session3BucketKeys = Array.from(state.windows.keys()).filter(
      (k) => k.startsWith("gen:") && k !== (g1.ok ? g1.clientKey : "") && k !== (g2.ok ? g2.clientKey : ""),
    );
    assert.equal(session3BucketKeys.length, 0);
  });

  it("enforces per-IP ceiling under trusted proxy mode so one client cannot exhaust another user's aggregate budget", async () => {
    process.env.SCRIPTFORGE_TRUSTED_PROXY = "cloudflare";
    process.env.SCRIPTFORGE_RATE_LIMIT_MAX = "1";
    process.env.SCRIPTFORGE_GLOBAL_RATE_LIMIT_MAX = "3";
    process.env.SCRIPTFORGE_MAX_CONCURRENT_STREAMS = "1";
    process.env.SCRIPTFORGE_GLOBAL_MAX_CONCURRENT_STREAMS = "2";

    const clientASession1 = await createSignedToken(TEST_SECRET);
    const clientASession2 = await createSignedToken(TEST_SECRET);
    const clientBSession1 = await createSignedToken(TEST_SECRET);

    const makeProxyReq = (token: string, ip: string) =>
      createGenerateRequest({
        headers: {
          "Content-Type": "application/json",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
          Authorization: `Bearer ${token}`,
          "CF-Connecting-IP": ip,
        },
      });

    // Client A's first session acquires concurrency & rate slot
    const a1 = await guardGenerateRequest(makeProxyReq(clientASession1, "198.51.100.10"));
    assert.equal(a1.ok, true);

    // Client A's second minted session from the same IP is blocked by per-IP concurrency limit (1)
    const a2Concurrent = await guardGenerateRequest(makeProxyReq(clientASession2, "198.51.100.10"));
    assert.equal(a2Concurrent.ok, false);
    if (!a2Concurrent.ok) {
      assert.equal(a2Concurrent.response.status, 429);
    }

    // Client B from a different IP can still run concurrently within the global ceiling (2)
    const b1 = await guardGenerateRequest(makeProxyReq(clientBSession1, "198.51.100.20"));
    assert.equal(b1.ok, true);

    if (a1.ok) a1.release();
    if (b1.ok) b1.release();

    // Even after releasing concurrency, Client A's second session is blocked by per-IP rate limit (1)
    const a2Rate = await guardGenerateRequest(makeProxyReq(clientASession2, "198.51.100.10"));
    assert.equal(a2Rate.ok, false);
    if (!a2Rate.ok) {
      assert.equal(a2Rate.response.status, 429);
    }
  });

  it("reuses existing valid non-expiring sf_session cookie on POST /api/auth/session instead of minting a fresh jti", async () => {
    const authHeaders = {
      "Content-Type": "application/json",
      Origin: "https://studio.example.com",
      "Sec-Fetch-Site": "same-origin",
    };

    const firstLogin = await postSession(
      new Request("https://studio.example.com/api/auth/session", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ token: TEST_SECRET }),
      }),
    );
    assert.equal(firstLogin.status, 200);
    const firstCookiePair = (firstLogin.headers.get("set-cookie") ?? "").split(";")[0];
    const firstToken = decodeURIComponent(firstCookiePair.slice("sf_session=".length));
    const firstPayload = await verifySignedToken(firstToken, TEST_SECRET);
    assert.ok(firstPayload?.jti);

    // Repeated login carrying the valid cookie reuses the exact same token/jti
    const secondLogin = await postSession(
      new Request("https://studio.example.com/api/auth/session", {
        method: "POST",
        headers: {
          ...authHeaders,
          Cookie: firstCookiePair,
        },
        body: JSON.stringify({ token: TEST_SECRET }),
      }),
    );
    assert.equal(secondLogin.status, 200);
    const secondCookiePair = (secondLogin.headers.get("set-cookie") ?? "").split(";")[0];
    const secondToken = decodeURIComponent(secondCookiePair.slice("sf_session=".length));
    assert.equal(secondToken, firstToken);

    // Near-expiry cookie (<= 60s left) is rotated to a fresh jti
    const nearExpiryToken = await createSignedToken(TEST_SECRET, {
      ttlSeconds: 30,
      nowMs: Date.now(),
    });
    const nearExpiryPayload = await verifySignedToken(nearExpiryToken, TEST_SECRET);
    assert.ok(nearExpiryPayload?.jti);

    const renewedLogin = await postSession(
      new Request("https://studio.example.com/api/auth/session", {
        method: "POST",
        headers: {
          ...authHeaders,
          Cookie: `sf_session=${encodeURIComponent(nearExpiryToken)}`,
        },
        body: JSON.stringify({ token: TEST_SECRET }),
      }),
    );
    assert.equal(renewedLogin.status, 200);
    const renewedCookiePair = (renewedLogin.headers.get("set-cookie") ?? "").split(";")[0];
    const renewedToken = decodeURIComponent(renewedCookiePair.slice("sf_session=".length));
    assert.notEqual(renewedToken, nearExpiryToken);
    const renewedPayload = await verifySignedToken(renewedToken, TEST_SECRET);
    assert.ok(renewedPayload?.jti && renewedPayload.jti !== nearExpiryPayload.jti);
  });
});

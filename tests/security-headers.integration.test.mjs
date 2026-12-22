import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";

async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Unable to allocate TCP port")));
        return;
      }
      const { port } = address;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function waitForServer(baseUrl, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;

  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/`, { redirect: "manual" });
      if (response.status >= 200 && response.status < 500) {
        return;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  throw new Error(`Timed out waiting for Next.js server at ${baseUrl}: ${lastError}`);
}

function assertSecurityHeaders(headers) {
  const csp = headers.get("content-security-policy");
  assert.ok(csp, "Missing Content-Security-Policy header");
  assert.match(csp, /\bdefault-src 'self'/);
  assert.match(csp, /\bframe-ancestors 'none'/);
  assert.doesNotMatch(csp, /'unsafe-eval'/);

  assert.equal(headers.get("x-frame-options"), "DENY");
  assert.equal(headers.get("x-content-type-options"), "nosniff");
  assert.equal(headers.get("referrer-policy"), "strict-origin-when-cross-origin");
  assert.equal(headers.get("permissions-policy"), "camera=(), microphone=(), geolocation=()");
}

describe("HTTP security headers integration", () => {
  const testAuthSecret = "test-security-headers-secret";
  let baseUrl = "";
  let sessionCookie = "";
  let serverProcess = null;
  let serverLogs = "";

  before(async () => {
    const port = await getFreePort();
    baseUrl = `http://127.0.0.1:${port}`;

    const nextBin = resolve(process.cwd(), "node_modules/next/dist/bin/next");
    serverProcess = spawn(process.execPath, [nextBin, "start", "-H", "127.0.0.1", "-p", String(port)], {
      cwd: process.cwd(),
      detached: process.platform !== "win32",
      env: {
        ...process.env,
        NODE_ENV: "production",
        OPENAI_BASE_URL: "",
        OPENAI_MODEL: "",
        OPENAI_API_KEY: "",
        SCRIPTFORGE_AUTH_SECRET: testAuthSecret,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    serverProcess.stdout?.on("data", (chunk) => {
      serverLogs += chunk.toString();
    });
    serverProcess.stderr?.on("data", (chunk) => {
      serverLogs += chunk.toString();
    });

    await waitForServer(baseUrl);

    const authResponse = await fetch(`${baseUrl}/api/auth/session`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrl,
      },
      body: JSON.stringify({ token: testAuthSecret }),
    });
    assert.equal(authResponse.status, 200, `Failed to authenticate test session. Server logs:\n${serverLogs}`);
    const setCookie = authResponse.headers.get("set-cookie");
    assert.ok(setCookie, "Missing Set-Cookie header from /api/auth/session");
    sessionCookie = setCookie.split(";")[0];
  });

  after(async () => {
    if (!serverProcess || serverProcess.exitCode !== null) return;
    const stopProcess = (signal) => {
      try {
        if (process.platform !== "win32" && serverProcess?.pid) {
          process.kill(-serverProcess.pid, signal);
        } else {
          serverProcess?.kill(signal);
        }
      } catch {
        // already exited
      }
    };
    stopProcess("SIGTERM");
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        stopProcess("SIGKILL");
        resolve();
      }, 5_000);
      timer.unref();
      serverProcess?.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  });

  it("returns security headers on GET / without breaking HTML rendering", async () => {
    const response = await fetch(`${baseUrl}/`);
    assert.equal(response.status, 200, `Unexpected status. Server logs:\n${serverLogs}`);
    assertSecurityHeaders(response.headers);

    const html = await response.text();
    assert.match(html, /ScriptForge/);
  });

  it("returns security headers on static assets in public/", async () => {
    const response = await fetch(`${baseUrl}/scriptforge-badge.svg`);
    assert.equal(response.status, 200);
    assertSecurityHeaders(response.headers);
  });

  it("returns security headers on POST /api/generate JSON error responses", async () => {
    const response = await fetch(`${baseUrl}/api/generate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrl,
        Cookie: sessionCookie,
      },
      body: JSON.stringify({}),
    });

    assert.equal(response.status, 400);
    assertSecurityHeaders(response.headers);

    const body = await response.json();
    assert.equal(typeof body.error, "string");
  });

  it("preserves SSE headers alongside security headers on POST /api/generate", async () => {
    const response = await fetch(`${baseUrl}/api/generate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        Origin: baseUrl,
        Cookie: sessionCookie,
      },
      body: JSON.stringify({
        source: {
          title: "测试小说",
          raw_text: "第一章 雾港\n\n夜色降临，海风吹过港口。",
        },
        adaptation: {
          style: "标准剧本",
          audience: "",
          notes: [],
        },
      }),
    });

    assert.equal(response.status, 200);
    assertSecurityHeaders(response.headers);

    assert.equal(response.headers.get("content-type"), "text/event-stream; charset=utf-8");
    assert.equal(response.headers.get("cache-control"), "no-cache, no-transform");
    const contentEncoding = response.headers.get("content-encoding");
    assert.ok(
      contentEncoding === null || contentEncoding === "identity",
      `Expected uncompressed SSE response, got content-encoding=${contentEncoding}`,
    );
    assert.equal(response.headers.get("x-accel-buffering"), "no");

    const streamText = await response.text();
    assert.match(streamText, /^data:\s*\{/m);
  });
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import nextConfig from "../next.config.ts";

function toHeaderMap(headers) {
  return new Map(headers.map(({ key, value }) => [key, value]));
}

describe("next.config.ts security headers", () => {
  it("configures baseline security headers for /(.*) in production", async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";

    try {
      assert.equal(typeof nextConfig.headers, "function");
      const rules = await nextConfig.headers();
      const catchAll = rules.find((rule) => rule.source === "/(.*)");

      assert.ok(catchAll, "Expected a catch-all header rule for /(.*)");
      const headers = toHeaderMap(catchAll.headers);

      assert.equal(headers.get("X-Content-Type-Options"), "nosniff");
      assert.equal(headers.get("X-Frame-Options"), "DENY");
      assert.equal(headers.get("Referrer-Policy"), "strict-origin-when-cross-origin");
      assert.equal(headers.get("Permissions-Policy"), "camera=(), microphone=(), geolocation=()");

      const csp = headers.get("Content-Security-Policy");
      assert.ok(csp, "Expected Content-Security-Policy header");
      assert.match(csp, /\bdefault-src 'self'/);
      assert.match(csp, /\bframe-ancestors 'none'/);
      assert.match(csp, /\bobject-src 'none'/);
      assert.match(csp, /\bbase-uri 'self'/);
      assert.match(csp, /\bform-action 'self'/);
      assert.match(csp, /\bimg-src 'self' data: blob:/);
      assert.match(csp, /\bfont-src 'self' data:/);
      assert.match(csp, /\bstyle-src 'self' 'unsafe-inline'/);
      assert.match(csp, /\bscript-src 'self' 'unsafe-inline'/);
      assert.doesNotMatch(csp, /'unsafe-eval'/);
    } finally {
      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previousNodeEnv;
      }
    }
  });

  it("allows 'unsafe-eval' in script-src only outside production", async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "development";

    try {
      const rules = await nextConfig.headers();
      const catchAll = rules.find((rule) => rule.source === "/(.*)");
      assert.ok(catchAll, "Expected a catch-all header rule for /(.*)");

      const headers = toHeaderMap(catchAll.headers);
      const csp = headers.get("Content-Security-Policy") ?? "";
      assert.match(csp, /\bscript-src 'self' 'unsafe-inline' 'unsafe-eval'/);
    } finally {
      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previousNodeEnv;
      }
    }
  });

  it("defines matching Cloudflare static asset headers in public/_headers", () => {
    const content = readFileSync(resolve(process.cwd(), "public/_headers"), "utf8");
    assert.match(content, /^\/\*\s*$/m);
    assert.match(content, /^\s+Content-Security-Policy:\s+.*frame-ancestors 'none'/m);
    assert.match(content, /^\s+X-Content-Type-Options:\s+nosniff$/m);
    assert.match(content, /^\s+X-Frame-Options:\s+DENY$/m);
    assert.match(content, /^\s+Referrer-Policy:\s+strict-origin-when-cross-origin$/m);
    assert.match(content, /^\s+Permissions-Policy:\s+camera=\(\), microphone=\(\), geolocation=\(\)$/m);
  });
});

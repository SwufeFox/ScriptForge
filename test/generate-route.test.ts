import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { after, describe, it, mock } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { GenerateRequest, GenerateResponse } from "../src/types/api";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function resolveTsPath(basePath: string): string | null {
  for (const candidate of [basePath, `${basePath}.ts`, `${basePath}.tsx`, path.join(basePath, "index.ts")]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return pathToFileURL(candidate).href;
    }
  }
  return null;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const [cleanSpecifier, query] = specifier.split("?");
    const suffix = query ? `?${query}` : "";
    if (cleanSpecifier.startsWith("@/")) {
      const resolved = resolveTsPath(path.join(repoRoot, "src", cleanSpecifier.slice(2)));
      if (resolved) return { url: `${resolved}${suffix}`, shortCircuit: true };
    }
    if (cleanSpecifier === "next/server") {
      return nextResolve("next/server.js", context);
    }
    if ((cleanSpecifier.startsWith("./") || cleanSpecifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const resolved = resolveTsPath(path.resolve(parentDir, cleanSpecifier));
      if (resolved) return { url: `${resolved}${suffix}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { GenerationError } = await import("../src/server/errors");
const { createSignedToken } = await import("../src/server/auth");
const TEST_AUTH_SECRET = "test-generate-route-secret";
const TEST_AUTH_TOKEN = await createSignedToken(TEST_AUTH_SECRET);

function makeValidRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    source: {
      title: "雾港回声",
      author: "测试作者",
      chapters: [{ index: 1, title: "第一章 雾港", content: "夜雾笼罩着码头，船笛低沉响起。" }],
    },
    adaptation: {
      style: "电影剧本",
      audience: "成人观众",
      notes: ["保持悬疑节奏"],
    },
    ...overrides,
  };
}

function makeValidProject(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: "1.0",
    source: {
      title: "雾港回声",
      language: "zh-CN",
      chapter_count: 1,
      chapters: [{ index: 1, title: "第一章 雾港", adaptation: null, review_note: "待核对" }],
    },
    adaptation: {
      style: "电影剧本",
    },
    entities: [{ id: "char_lin", type: "character", name: "林远", properties: { role: "主角" } }],
    relations: [{ id: "rel_1", from: "char_lin", type: "knows", to: "char_lin" }],
    scenes: [],
    ...overrides,
  };
}

const sampleResponse: GenerateResponse = {
  screenplay: {
    version: "1.0",
    source: {
      title: "雾港回声",
      author: "测试作者",
      language: "zh-CN",
      chapter_count: 1,
      chapters: [{ index: 1, title: "第一章 雾港" }],
    },
    adaptation: {
      style: "电影剧本",
      audience: "成人观众",
      notes: ["保持悬疑节奏"],
    },
    entities: [],
    relations: [],
    scenes: [],
  },
  agent: {
    turns: 1,
    toolCalls: 1,
    summary: "已更新剧本。",
  },
};

function makeJsonRequest(body: unknown, accept = "application/json"): Request {
  return new Request("http://localhost/api/generate", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: accept,
      Authorization: `Bearer ${TEST_AUTH_TOKEN}`,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("generateScreenplay error sanitization", () => {
  it("sanitizes unexpected runtime errors into a generic 502 GenerationError and preserves AbortError and GenerationError", async () => {
    let behavior: () => Promise<unknown> = async () => {
      throw new TypeError("Cannot read properties of null (reading 'index')");
    };

    const agentMock = mock.module(pathToFileURL(path.join(repoRoot, "src/server/screenplay-agent.ts")).href, {
      namedExports: {
        runScreenplayAgent: async () => behavior(),
        buildScreenplayDocument: () => sampleResponse.screenplay,
      },
    });

    try {
      const generateUrl = `${pathToFileURL(path.join(repoRoot, "src/server/generate.ts")).href}?test=${Date.now()}`;
      const { generateScreenplay } = (await import(generateUrl)) as typeof import("../src/server/generate");
      const req = makeValidRequest() as unknown as GenerateRequest;

      await assert.rejects(
        () => generateScreenplay(req),
        (err: unknown) => {
          assert.ok(err instanceof GenerationError);
          assert.equal(err.status, 502);
          assert.equal(err.message, "Agent 运行失败");
          assert.ok(!err.message.includes("TypeError"));
          assert.ok(!err.message.includes("index"));
          return true;
        },
      );

      behavior = async () => {
        const abortErr = new Error("The operation was aborted");
        abortErr.name = "AbortError";
        throw abortErr;
      };
      await assert.rejects(
        () => generateScreenplay(req),
        (err: unknown) => {
          assert.ok(err instanceof GenerationError);
          assert.equal(err.status, 499);
          assert.equal(err.message, "已停止生成");
          return true;
        },
      );

      behavior = async () => {
        throw new GenerationError("模型上下文不足，请缩小本次改编范围。", 422);
      };
      await assert.rejects(
        () => generateScreenplay(req),
        (err: unknown) => {
          assert.ok(err instanceof GenerationError);
          assert.equal(err.status, 422);
          assert.equal(err.message, "模型上下文不足，请缩小本次改编范围。");
          return true;
        },
      );
    } finally {
      agentMock.restore();
    }
  });
});

describe("POST /api/generate validation and error sanitization", async () => {
  const prevAuthSecret = process.env.SCRIPTFORGE_AUTH_SECRET;
  const prevRateLimitMax = process.env.SCRIPTFORGE_RATE_LIMIT_MAX;
  process.env.SCRIPTFORGE_AUTH_SECRET = TEST_AUTH_SECRET;
  process.env.SCRIPTFORGE_RATE_LIMIT_MAX = "100";

  let generateBehavior: (req: GenerateRequest) => Promise<GenerateResponse> = async () => sampleResponse;

  const generateMock = mock.module(pathToFileURL(path.join(repoRoot, "src/server/generate.ts")).href, {
    namedExports: {
      GenerationError,
      generateScreenplay: async (req: GenerateRequest) => generateBehavior(req),
    },
  });

  const { POST } = await import("../app/api/generate/route");

  after(() => {
    generateMock.restore();
    if (prevAuthSecret === undefined) delete process.env.SCRIPTFORGE_AUTH_SECRET;
    else process.env.SCRIPTFORGE_AUTH_SECRET = prevAuthSecret;
    if (prevRateLimitMax === undefined) delete process.env.SCRIPTFORGE_RATE_LIMIT_MAX;
    else process.env.SCRIPTFORGE_RATE_LIMIT_MAX = prevRateLimitMax;
  });

  it("accepts valid requests including optional backward-compatible fields", async () => {
    generateBehavior = async () => sampleResponse;

    const jsonRes = await POST(
      makeJsonRequest(
        makeValidRequest({
          project: makeValidProject(),
          context: {
            chapter: 1,
            conversation: [{ request: "你好", reply: "已收到" }],
          },
        }),
      ),
    );
    assert.equal(jsonRes.status, 200);
    const jsonBody = (await jsonRes.json()) as GenerateResponse;
    assert.equal(jsonBody.agent.summary, "已更新剧本。");

    const revisionRes = await POST(
      makeJsonRequest(
        makeValidRequest({
          source: { title: "雾港回声", author: "测试作者", chapters: [] },
          project: makeValidProject(),
          mode: "edit",
          instruction: "调整节奏",
          context: {
            conversation: [],
            revisions: [{ author: "user", time: 1700000000000, title: "手动修改", changes: [] }],
          },
        }),
      ),
    );
    assert.equal(revisionRes.status, 200);

    const sseRes = await POST(makeJsonRequest(makeValidRequest(), "text/event-stream"));
    assert.equal(sseRes.status, 200);
    const sseText = await sseRes.text();
    assert.ok(sseText.includes('"type":"done"'));
  });

  it("returns sanitized HTTP 400 for malformed JSON without leaking parser diagnostics", async () => {
    const res = await POST(makeJsonRequest("{not valid json"));
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, "请求体无效");
    assert.ok(!/SyntaxError|JSON|position|Unexpected/i.test(body.error));
  });

  it("returns HTTP 400 for malformed source and adaptation fields", async () => {
    const cases: unknown[] = [
      [],
      null,
      makeValidRequest({ source: { title: 123, author: "", chapters: [] } }),
      makeValidRequest({ adaptation: { style: 456, audience: "", notes: [] } }),
      makeValidRequest({ adaptation: { style: "电影剧本", audience: {}, notes: [] } }),
      makeValidRequest({ adaptation: { style: "电影剧本", audience: "", notes: [123] } }),
      makeValidRequest({ source: { title: "x", author: "", chapters: [null] } }),
      makeValidRequest({ mode: "invalid_mode" }),
    ];

    for (const payload of cases) {
      const res = await POST(makeJsonRequest(payload));
      assert.equal(res.status, 400);
      const body = (await res.json()) as { error: string };
      assert.ok(typeof body.error === "string" && body.error.length > 0);
      assert.ok(!body.error.includes("TypeError"));
    }
  });

  it("returns HTTP 400 for malformed nested project payloads", async () => {
    const cases: unknown[] = [
      makeValidRequest({ project: "bad" }),
      makeValidRequest({ project: makeValidProject({ adaptation: null }) }),
      makeValidRequest({ project: makeValidProject({ adaptation: { style: 99 } }) }),
      makeValidRequest({
        project: makeValidProject({
          source: { title: "雾港回声", language: "zh-CN", chapter_count: 1, chapters: [null] },
        }),
      }),
      makeValidRequest({ project: makeValidProject({ entities: [null] }) }),
      makeValidRequest({ project: makeValidProject({ relations: [{ id: "r1", from: "a", type: "t", to: 123 }] }) }),
      makeValidRequest({ project: makeValidProject({ scenes: [null] }) }),
      makeValidRequest({
        project: makeValidProject({
          scenes: [
            {
              id: "s1",
              title: "场景1",
              source_chapters: ["not-a-number"],
              slugline: { interior_exterior: null, location_id: null, time: null },
              summary: null,
              beats: [],
            },
          ],
        }),
      }),
    ];

    for (const payload of cases) {
      const res = await POST(makeJsonRequest(payload));
      assert.equal(res.status, 400);
      const body = (await res.json()) as { error: string };
      assert.ok(typeof body.error === "string" && body.error.length > 0);
      assert.ok(!body.error.includes("TypeError"));
    }
  });

  it("returns HTTP 400 for malformed context payloads", async () => {
    const cases: unknown[] = [
      makeValidRequest({ context: "bad" }),
      makeValidRequest({ context: { conversation: "not-an-array" } }),
      makeValidRequest({ context: { conversation: [null] } }),
      makeValidRequest({ context: { conversation: [{ request: 123, reply: "ok" }] } }),
      makeValidRequest({ context: { conversation: [{ request: "hi", reply: null }] } }),
      makeValidRequest({ context: { conversation: [], revisions: "bad" } }),
      makeValidRequest({
        context: {
          conversation: [],
          revisions: [{ author: "user", time: 1, title: "t", changes: "not-array" }],
        },
      }),
      makeValidRequest({
        context: {
          conversation: [],
          revisions: [{ author: "user", time: 1, title: "t", changes: [null] }],
        },
      }),
    ];

    for (const payload of cases) {
      const res = await POST(makeJsonRequest(payload));
      assert.equal(res.status, 400);
      const body = (await res.json()) as { error: string };
      assert.ok(typeof body.error === "string" && body.error.length > 0);
      assert.ok(!body.error.includes("TypeError"));
    }
  });

  it("sanitizes unexpected internal errors in JSON and SSE responses", async () => {
    generateBehavior = async () => {
      throw new TypeError("Cannot read properties of undefined (reading 'slice')");
    };

    const jsonRes = await POST(makeJsonRequest(makeValidRequest()));
    assert.equal(jsonRes.status, 500);
    const jsonBody = (await jsonRes.json()) as { error: string };
    assert.equal(jsonBody.error, "生成失败");
    assert.ok(!jsonBody.error.includes("TypeError"));
    assert.ok(!jsonBody.error.includes("slice"));

    const sseRes = await POST(makeJsonRequest(makeValidRequest(), "text/event-stream"));
    assert.equal(sseRes.status, 200);
    const sseText = await sseRes.text();
    assert.ok(sseText.includes('"type":"error"'));
    assert.ok(sseText.includes('"message":"生成失败"'));
    assert.ok(!sseText.includes("TypeError"));
    assert.ok(!sseText.includes("slice"));

    generateBehavior = async () => {
      throw new GenerationError("Agent 运行失败", 502);
    };
    const safeRes = await POST(makeJsonRequest(makeValidRequest()));
    assert.equal(safeRes.status, 502);
    const safeBody = (await safeRes.json()) as { error: string };
    assert.equal(safeBody.error, "Agent 运行失败");

    generateBehavior = async () => {
      throw new GenerationError("已停止生成", 499);
    };
    const abortRes = await POST(makeJsonRequest(makeValidRequest()));
    assert.equal(abortRes.status, 499);
    const abortBody = (await abortRes.json()) as { error: string };
    assert.equal(abortBody.error, "已停止生成");

    generateMock.restore();
  });
});

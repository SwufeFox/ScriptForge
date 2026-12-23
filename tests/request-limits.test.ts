import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import { POST } from "../app/api/generate/route";
import { FuelBudget } from "../src/server/agent-session";
import { createSignedToken } from "../src/server/auth";
import { draftChapters } from "../src/server/draft-chapters";
import { GenerationError } from "../src/server/errors";
import { getRequestLimits } from "../src/server/limits";
import { resetRateLimitStateForTests } from "../src/server/request-guard";
import { readRequest } from "../src/server/request-validation";
import type { GenerateRequest } from "../src/types/api";

const TEST_AUTH_SECRET = "test-request-limits-secret";
const TEST_AUTH_TOKEN = await createSignedToken(TEST_AUTH_SECRET);

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${TEST_AUTH_TOKEN}`,
    ...extra,
  };
}

type MockHandler = (
  req: http.IncomingMessage,
  body: Record<string, unknown>,
  res: http.ServerResponse,
) => void;

function makeChapter(index: number, content = "林冲推门而出，风雪扑面而来。") {
  return {
    index,
    title: `第${index}章 风雪夜`,
    content,
  };
}

function makeBaseRequest(overrides: Partial<GenerateRequest> = {}): GenerateRequest {
  return {
    source: {
      title: "测试小说",
      author: "测试作者",
      chapters: [makeChapter(1)],
    },
    adaptation: {
      style: "标准剧本",
      audience: "",
      notes: [],
    },
    ...overrides,
  };
}

function responsesJsonPayload(text: string) {
  return {
    id: "resp_mock",
    object: "response",
    status: "completed",
    output: [
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text }],
      },
    ],
    usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
  };
}

function extractChapterIndexesFromInput(body: Record<string, unknown>): number[] {
  const input = Array.isArray(body.input) ? body.input : [];
  const text = input
    .map((item) => (typeof item === "object" && item !== null && "content" in item ? String(item.content) : ""))
    .join("\n");
  const matches = [...text.matchAll(/【索引 (\d+)】/g)];
  return matches.map((m) => Number(m[1]));
}

function makeSceneResponse(chapterIndexes: number[]) {
  return JSON.stringify({
    desc: "编写初稿场景",
    scenes: chapterIndexes.map((idx) => ({
      source_chapters: [idx],
      title: `第${idx}章核心戏`,
      location: "山神庙",
      time: "雪夜",
      interior_exterior: "EXT",
      summary: "风雪交加中的关键抉择。",
      objective: "活下去",
      quote: null,
      beats: [
        { type: "action", content: "风雪拍打着庙门。" },
        { type: "dialogue", speaker: "林冲", content: "今夜必有一战。" },
      ],
    })),
  });
}

async function withEnv(
  vars: Record<string, string | undefined>,
  fn: () => Promise<void> | void,
) {
  resetRateLimitStateForTests();
  const effectiveVars: Record<string, string | undefined> = {
    SCRIPTFORGE_AUTH_SECRET: TEST_AUTH_SECRET,
    ...vars,
  };
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(effectiveVars)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    resetRateLimitStateForTests();
    for (const [key, value] of previous.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe("Request bounds, draftChapters caps, shared fuel budget, and timeout", () => {
  let server: http.Server;
  let baseURL = "";
  let currentHandler: MockHandler = (_req, body, res) => {
    const indexes = extractChapterIndexesFromInput(body);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(responsesJsonPayload(makeSceneResponse(indexes.length ? indexes : [1]))));
  };

  before(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        let parsed: Record<string, unknown> = {};
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>;
        } catch {
          parsed = {};
        }
        currentHandler(req, parsed, res);
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    baseURL = `http://127.0.0.1:${addr.port}/v1`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it("rejects oversized body via Content-Length with HTTP 413 before JSON.parse", async () => {
    await withEnv({ MAX_REQUEST_BODY_BYTES: "64" }, async () => {
      // Intentionally invalid JSON to prove 413 happens before JSON.parse
      const invalidOversized = "{not-valid-json-" + "x".repeat(200);
      const req = new Request("http://localhost/api/generate", {
        method: "POST",
        headers: authHeaders({
          "Content-Length": String(Buffer.byteLength(invalidOversized)),
        }),
        body: invalidOversized,
      });

      const res = await POST(req);
      assert.equal(res.status, 413);
      const json = (await res.json()) as { error: string };
      assert.match(json.error, /请求体过大/);
    });
  });

  it("rejects oversized streamed body without Content-Length with HTTP 413 before JSON.parse", async () => {
    await withEnv({ MAX_REQUEST_BODY_BYTES: "64" }, async () => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("{invalid-"));
          controller.enqueue(encoder.encode("a".repeat(100)));
          controller.close();
        },
      });
      const req = new Request("http://localhost/api/generate", {
        method: "POST",
        headers: authHeaders(),
        body: stream,
        // @ts-expect-error Node fetch RequestInit supports duplex
        duplex: "half",
      });

      const res = await POST(req);
      assert.equal(res.status, 413);
      const json = (await res.json()) as { error: string };
      assert.match(json.error, /请求体过大/);
    });
  });

  it("rejects oversized raw_text, chapters, chapter content, notes, project arrays, and context arrays with HTTP 400", async () => {
    await withEnv(
      {
        MAX_RAW_TEXT_CHARS: "50",
        MAX_CHAPTERS_PER_REQUEST: "2",
        MAX_CHAPTER_CONTENT_CHARS: "30",
        MAX_ADAPTATION_NOTES: "2",
        MAX_ADAPTATION_NOTE_CHARS: "10",
        MAX_PROJECT_ENTITIES: "2",
        MAX_PROJECT_RELATIONS: "2",
        MAX_PROJECT_SCENES: "2",
        MAX_CONTEXT_CONVERSATION: "2",
        MAX_CONTEXT_REVISIONS: "2",
      },
      async () => {
        const limits = getRequestLimits();

        // 1. raw_text too long
        assert.throws(
          () =>
            readRequest(
              {
                source: { title: "t", author: "", chapters: [], raw_text: "字".repeat(51) },
                adaptation: { style: "标准剧本", audience: "", notes: [] },
              },
              limits,
            ),
          (err: unknown) => err instanceof GenerationError && err.status === 400 && /原文内容过长/.test(err.message),
        );

        // 2. chapters count exceeded via POST
        const tooManyChaptersReq = new Request("http://localhost/api/generate", {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify(
            makeBaseRequest({
              source: {
                title: "多章测试",
                author: "",
                chapters: [makeChapter(1), makeChapter(2), makeChapter(3)],
              },
            }),
          ),
        });
        const tooManyChaptersRes = await POST(tooManyChaptersReq);
        assert.equal(tooManyChaptersRes.status, 400);
        const tooManyChaptersBody = (await tooManyChaptersRes.json()) as { error: string };
        assert.match(tooManyChaptersBody.error, /最多支持 2 章/);

        // 3. per-chapter content too long
        assert.throws(
          () =>
            readRequest(
              makeBaseRequest({
                source: { title: "t", author: "", chapters: [makeChapter(1, "长".repeat(31))] },
              }),
              limits,
            ),
          (err: unknown) => err instanceof GenerationError && err.status === 400 && /正文过长/.test(err.message),
        );

        // 4. adaptation.notes count & length
        assert.throws(
          () =>
            readRequest(
              makeBaseRequest({
                adaptation: { style: "标准剧本", audience: "", notes: ["a", "b", "c"] },
              }),
              limits,
            ),
          (err: unknown) => err instanceof GenerationError && err.status === 400 && /改编备注过多/.test(err.message),
        );
        assert.throws(
          () =>
            readRequest(
              makeBaseRequest({
                adaptation: { style: "标准剧本", audience: "", notes: ["注".repeat(11)] },
              }),
              limits,
            ),
          (err: unknown) => err instanceof GenerationError && err.status === 400 && /单条改编备注过长/.test(err.message),
        );

        // 5. project arrays (entities, relations, scenes)
        const emptyProject = {
          version: "1.0" as const,
          source: { title: "t", language: "zh-CN" as const, chapter_count: 1, chapters: [{ index: 1, title: "一" }] },
          adaptation: { style: "标准剧本" },
          entities: [],
          relations: [],
          scenes: [],
        };
        assert.throws(
          () =>
            readRequest(
              makeBaseRequest({
                project: {
                  ...emptyProject,
                  entities: [
                    { id: "e1", type: "character", name: "A", properties: {} },
                    { id: "e2", type: "character", name: "B", properties: {} },
                    { id: "e3", type: "character", name: "C", properties: {} },
                  ],
                },
              }),
              limits,
            ),
          (err: unknown) => err instanceof GenerationError && err.status === 400 && /实体数量超过上限/.test(err.message),
        );
        assert.throws(
          () =>
            readRequest(
              makeBaseRequest({
                project: {
                  ...emptyProject,
                  relations: [
                    { id: "r1", from: "e1", to: "e2", type: "友" },
                    { id: "r2", from: "e1", to: "e2", type: "敌" },
                    { id: "r3", from: "e1", to: "e2", type: "师" },
                  ],
                },
              }),
              limits,
            ),
          (err: unknown) => err instanceof GenerationError && err.status === 400 && /关系数量超过上限/.test(err.message),
        );
        assert.throws(
          () =>
            readRequest(
              makeBaseRequest({
                project: {
                  ...emptyProject,
                  scenes: [
                    { id: "s1", title: "1", summary: null, source_chapters: [1], slugline: { location_id: null, time: null, interior_exterior: null }, beats: [] },
                    { id: "s2", title: "2", summary: null, source_chapters: [1], slugline: { location_id: null, time: null, interior_exterior: null }, beats: [] },
                    { id: "s3", title: "3", summary: null, source_chapters: [1], slugline: { location_id: null, time: null, interior_exterior: null }, beats: [] },
                  ],
                },
              }),
              limits,
            ),
          (err: unknown) => err instanceof GenerationError && err.status === 400 && /场景数量超过上限/.test(err.message),
        );

        // 6. context.conversation & context.revisions via POST
        const tooMuchHistoryReq = new Request("http://localhost/api/generate", {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify(
            makeBaseRequest({
              context: {
                conversation: [
                  { request: "q1", reply: "a1" },
                  { request: "q2", reply: "a2" },
                  { request: "q3", reply: "a3" },
                ],
              },
            }),
          ),
        });
        const tooMuchHistoryRes = await POST(tooMuchHistoryReq);
        assert.equal(tooMuchHistoryRes.status, 400);
        const tooMuchHistoryBody = (await tooMuchHistoryRes.json()) as { error: string };
        assert.match(tooMuchHistoryBody.error, /历史对话记录过多/);

        assert.throws(
          () =>
            readRequest(
              makeBaseRequest({
                context: {
                  conversation: [],
                  revisions: [
                    { author: "user", time: 1, title: "r1", changes: [] },
                    { author: "user", time: 2, title: "r2", changes: [] },
                    { author: "user", time: 3, title: "r3", changes: [] },
                  ],
                },
              }),
              limits,
            ),
          (err: unknown) => err instanceof GenerationError && err.status === 400 && /历史修改记录过多/.test(err.message),
        );
      },
    );
  });

  it("rejects excessive pending chapters and passage blocks in draftChapters with HTTP 400 before calling upstream LLM", async () => {
    let llmHits = 0;
    currentHandler = (_req, _body, res) => {
      llmHits++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(responsesJsonPayload(makeSceneResponse([1]))));
    };

    await withEnv(
      {
        OPENAI_BASE_URL: baseURL,
        OPENAI_MODEL: "mock-model",
        OPENAI_API_KEY: "test-key",
        MAX_DRAFT_PENDING_CHAPTERS: "2",
        MAX_DRAFT_BLOCKS: "2",
        AGENT_CONTEXT_WINDOW: "300", // block size = 100 chars
      },
      async () => {
        const reqTooManyPending = makeBaseRequest({
          source: {
            title: "批处理上限测试",
            author: "",
            chapters: [makeChapter(1), makeChapter(2), makeChapter(3)],
          },
        });
        await assert.rejects(
          () => draftChapters(reqTooManyPending, { entities: [], relations: [], scenes: [] }, [], {}),
          (err: unknown) => err instanceof GenerationError && err.status === 400 && /单次最多改编 2 篇/.test(err.message),
        );
        assert.equal(llmHits, 0);
      },
    );

    await withEnv(
      {
        OPENAI_BASE_URL: baseURL,
        OPENAI_MODEL: "mock-model",
        OPENAI_API_KEY: "test-key",
        MAX_DRAFT_PENDING_CHAPTERS: "5",
        MAX_DRAFT_BLOCKS: "2",
        AGENT_CONTEXT_WINDOW: "300", // block size = 100 chars -> 3 chapters of 80 chars = 3 blocks
      },
      async () => {
        const reqTooManyBlocks = makeBaseRequest({
          source: {
            title: "分块上限测试",
            author: "",
            chapters: [
              makeChapter(1, "甲".repeat(80)),
              makeChapter(2, "乙".repeat(80)),
              makeChapter(3, "丙".repeat(80)),
            ],
          },
        });
        await assert.rejects(
          () => draftChapters(reqTooManyBlocks, { entities: [], relations: [], scenes: [] }, [], {}),
          (err: unknown) => err instanceof GenerationError && err.status === 400 && /分块数超过上限/.test(err.message),
        );
        assert.equal(llmHits, 0);
      },
    );
  });

  it("enforces a single shared FuelBudget across multi-block draftChapters instead of resetting per block", async () => {
    let llmHits = 0;
    currentHandler = (_req, body, res) => {
      llmHits++;
      const indexes = extractChapterIndexesFromInput(body);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(responsesJsonPayload(makeSceneResponse(indexes.length ? indexes : [1]))));
    };

    // Each block takes 2 fuel units (1 llm + 1 write_scenes tool call).
    // With 3 blocks (6 units needed) and AGENT_FUEL=3, the shared budget must exhaust with HTTP 422
    // and never reset to 3 per block.
    await withEnv(
      {
        OPENAI_BASE_URL: baseURL,
        OPENAI_MODEL: "mock-model",
        OPENAI_API_KEY: "test-key",
        AGENT_FUEL: "3",
        AGENT_CONTEXT_WINDOW: "300", // block size = 100 chars -> 3 chapters of 80 chars = 3 blocks
        MAX_CHAPTERS_PER_REQUEST: "10",
        MAX_DRAFT_PENDING_CHAPTERS: "10",
        MAX_DRAFT_BLOCKS: "10",
      },
      async () => {
        const budget = new FuelBudget(3);
        const req = makeBaseRequest({
          source: {
            title: "共享预算测试",
            author: "",
            chapters: [
              makeChapter(1, "甲".repeat(80)),
              makeChapter(2, "乙".repeat(80)),
              makeChapter(3, "丙".repeat(80)),
            ],
          },
        });
        const project = { entities: [], relations: [], scenes: [] };
        await assert.rejects(
          () => draftChapters(req, project, [], {}, undefined, undefined, budget),
          (err: unknown) => err instanceof GenerationError && err.status === 422 && /预算/.test(err.message),
        );
        assert.equal(budget.left, 0);
        assert.equal(budget.used, 3);
        assert.ok(llmHits <= 3, `expected at most 3 upstream LLM calls, got ${llmHits}`);
      },
    );
  });

  it("aborts stalled upstream calls when REQUEST_TIMEOUT_MS expires (JSON 504 and SSE error)", async () => {
    currentHandler = (req, _body, res) => {
      const timer = setTimeout(() => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(responsesJsonPayload(makeSceneResponse([1]))));
      }, 5000);
      req.on("close", () => clearTimeout(timer));
    };

    await withEnv(
      {
        OPENAI_BASE_URL: baseURL,
        OPENAI_MODEL: "mock-model",
        OPENAI_API_KEY: "test-key",
        REQUEST_TIMEOUT_MS: "80",
      },
      async () => {
        // JSON mode -> HTTP 504
        const jsonReq = new Request("http://localhost/api/generate", {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify(makeBaseRequest()),
        });
        const jsonRes = await POST(jsonReq);
        assert.equal(jsonRes.status, 504);
        const jsonBody = (await jsonRes.json()) as { error: string };
        assert.match(jsonBody.error, /超时/);

        // SSE mode -> error event
        const sseReq = new Request("http://localhost/api/generate", {
          method: "POST",
          headers: authHeaders({
            Accept: "text/event-stream",
          }),
          body: JSON.stringify(makeBaseRequest()),
        });
        const sseRes = await POST(sseReq);
        assert.equal(sseRes.status, 200);
        const sseText = await sseRes.text();
        assert.match(sseText, /"type":"error"/);
        assert.match(sseText, /超时/);
      },
    );
  });

  it("completes valid within-limit multi-chapter adaptation end-to-end via POST /api/generate", async () => {
    let llmHits = 0;
    currentHandler = (_req, body, res) => {
      llmHits++;
      const indexes = extractChapterIndexesFromInput(body);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(responsesJsonPayload(makeSceneResponse(indexes.length ? indexes : [1]))));
    };

    await withEnv(
      {
        OPENAI_BASE_URL: baseURL,
        OPENAI_MODEL: "mock-model",
        OPENAI_API_KEY: "test-key",
        AGENT_FUEL: "10",
        AGENT_CONTEXT_WINDOW: "300", // block size = 100 chars -> 2 blocks for 2 chapters of 80 chars
        REQUEST_TIMEOUT_MS: "5000",
      },
      async () => {
        const req = new Request("http://localhost/api/generate", {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify(
            makeBaseRequest({
              source: {
                title: "正常多章改编",
                author: "作者",
                chapters: [
                  makeChapter(1, "风雪夜归人，林冲独自推开山神庙大门。".repeat(4)),
                  makeChapter(2, "次日清晨，大雪初霁，林冲踏上前往梁山之路。".repeat(4)),
                ],
              },
            }),
          ),
        });

        const res = await POST(req);
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          screenplay: { scenes: { source_chapters: number[] }[] };
          agent: { turns: number; toolCalls: number };
        };
        assert.equal(body.screenplay.scenes.length, 2);
        assert.equal(llmHits, 2);
        assert.equal(body.agent.turns, 2);
        assert.equal(body.agent.toolCalls, 2);
      },
    );
  });

  it("draws requeued retries from the same shared FuelBudget and returns HTTP 422 end-to-end without stack traces", async () => {
    let llmHits = 0;
    currentHandler = (_req, _body, res) => {
      llmHits++;
      // Return 502 InterruptedResponse so a multi-chapter block requeues chapters individually
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "upstream interrupted" }));
    };

    await withEnv(
      {
        OPENAI_BASE_URL: baseURL,
        OPENAI_MODEL: "mock-model",
        OPENAI_API_KEY: "test-key",
        AGENT_FUEL: "2",
        AGENT_CONTEXT_WINDOW: "30000", // puts all 3 short chapters into 1 multi-chapter block
        REQUEST_TIMEOUT_MS: "5000",
      },
      async () => {
        const req = new Request("http://localhost/api/generate", {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify(
            makeBaseRequest({
              source: {
                title: "重试共享预算测试",
                author: "",
                chapters: [makeChapter(1), makeChapter(2), makeChapter(3)],
              },
            }),
          ),
        });

        const res = await POST(req);
        assert.equal(res.status, 422);
        const body = (await res.json()) as { error: string };
        assert.match(body.error, /预算/);
        assert.ok(!body.error.includes("at "), "error response should not expose stack traces");
        assert.equal(llmHits, 2);
      },
    );
  });

  it("streams valid within-limit adaptation events over SSE", async () => {
    currentHandler = (_req, body, res) => {
      const indexes = extractChapterIndexesFromInput(body);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(responsesJsonPayload(makeSceneResponse(indexes.length ? indexes : [1]))));
    };

    await withEnv(
      {
        OPENAI_BASE_URL: baseURL,
        OPENAI_MODEL: "mock-model",
        OPENAI_API_KEY: "test-key",
        AGENT_FUEL: "10",
        REQUEST_TIMEOUT_MS: "5000",
      },
      async () => {
        const req = new Request("http://localhost/api/generate", {
          method: "POST",
          headers: authHeaders({
            Accept: "text/event-stream",
          }),
          body: JSON.stringify(makeBaseRequest()),
        });

        const res = await POST(req);
        assert.equal(res.status, 200);
        const text = await res.text();
        assert.match(text, /"type":"reading"/);
        assert.match(text, /"type":"draft"/);
        assert.match(text, /"type":"done"/);
      },
    );
  });

  it("parses MAX_DRAFT_CONCURRENCY with default 4, ignores invalid values, and clamps to maxDraftBlocks", async () => {
    await withEnv({ MAX_DRAFT_CONCURRENCY: undefined, MAX_DRAFT_BLOCKS: undefined }, () => {
      assert.equal(getRequestLimits().maxDraftConcurrency, 4);
    });

    await withEnv({ MAX_DRAFT_CONCURRENCY: "2", MAX_DRAFT_BLOCKS: "20" }, () => {
      assert.equal(getRequestLimits().maxDraftConcurrency, 2);
    });

    await withEnv({ MAX_DRAFT_CONCURRENCY: "6", MAX_DRAFT_BLOCKS: "20" }, () => {
      assert.equal(getRequestLimits().maxDraftConcurrency, 6);
    });

    await withEnv({ MAX_DRAFT_CONCURRENCY: "3.9", MAX_DRAFT_BLOCKS: "20" }, () => {
      assert.equal(getRequestLimits().maxDraftConcurrency, 3);
    });

    for (const invalid of ["", "0", "-3", "abc", "NaN", "Infinity"]) {
      await withEnv({ MAX_DRAFT_CONCURRENCY: invalid, MAX_DRAFT_BLOCKS: "20" }, () => {
        assert.equal(
          getRequestLimits().maxDraftConcurrency,
          4,
          `expected invalid MAX_DRAFT_CONCURRENCY=${JSON.stringify(invalid)} to fall back to 4`,
        );
      });
    }

    await withEnv({ MAX_DRAFT_CONCURRENCY: "12", MAX_DRAFT_BLOCKS: "5" }, () => {
      assert.equal(getRequestLimits().maxDraftConcurrency, 5);
    });

    await withEnv({ MAX_DRAFT_CONCURRENCY: undefined, MAX_DRAFT_BLOCKS: "2" }, () => {
      assert.equal(getRequestLimits().maxDraftConcurrency, 2);
    });
  });

  it("runs up to 4 draftChapters blocks concurrently by default and honors MAX_DRAFT_CONCURRENCY overrides", async () => {
    const runWithConcurrency = async (
      blockCount: number,
      concurrencyEnv: string | undefined,
      delayMs = 80,
    ) => {
      let inFlight = 0;
      let peakInFlight = 0;
      currentHandler = (req, body, res) => {
        inFlight++;
        if (inFlight > peakInFlight) peakInFlight = inFlight;
        const indexes = extractChapterIndexesFromInput(body);
        const timer = setTimeout(() => {
          inFlight--;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(responsesJsonPayload(makeSceneResponse(indexes.length ? indexes : [1]))));
        }, delayMs);
        res.on("close", () => {
          if (!res.writableEnded) {
            clearTimeout(timer);
            inFlight--;
          }
        });
      };

      const chapters = Array.from({ length: blockCount }, (_, i) =>
        makeChapter(i + 1, `第${i + 1}章正文内容。`.repeat(12)),
      );
      const project = { entities: [], relations: [], scenes: [] };
      const req = makeBaseRequest({
        source: { title: "并发度测试", author: "作者", chapters },
      });

      await withEnv(
        {
          OPENAI_BASE_URL: baseURL,
          OPENAI_MODEL: "mock-model",
          OPENAI_API_KEY: "test-key",
          AGENT_FUEL: "100",
          AGENT_CONTEXT_WINDOW: "300", // block size = 100 chars -> 1 chapter per block
          MAX_DRAFT_PENDING_CHAPTERS: "20",
          MAX_DRAFT_BLOCKS: "20",
          MAX_DRAFT_CONCURRENCY: concurrencyEnv,
          REQUEST_TIMEOUT_MS: "10000",
        },
        async () => {
          await draftChapters(req, project, [], {});
        },
      );

      assert.equal(project.scenes.length, blockCount);
      return peakInFlight;
    };

    // Default concurrency = 4 (regression guard against hardcoded cap of 2)
    const defaultPeak = await runWithConcurrency(6, undefined);
    assert.equal(defaultPeak, 4);

    // Lower override = 2
    const loweredPeak = await runWithConcurrency(6, "2");
    assert.equal(loweredPeak, 2);

    // Higher override = 6
    const raisedPeak = await runWithConcurrency(6, "6");
    assert.equal(raisedPeak, 6);

    // Never spawns more workers than queue.length
    const smallQueuePeak = await runWithConcurrency(2, undefined);
    assert.equal(smallQueuePeak, 2);
  });

  it("keeps project.scenes sorted by source_chapters[0] when parallel blocks finish out of order", async () => {
    const delaysByChapter: Record<number, number> = {
      1: 140,
      2: 100,
      3: 60,
      4: 20,
    };
    const completionOrder: number[] = [];

    currentHandler = (req, body, res) => {
      const indexes = extractChapterIndexesFromInput(body);
      const chapterIndex = indexes[0] ?? 1;
      const delayMs = delaysByChapter[chapterIndex] ?? 20;
      const timer = setTimeout(() => {
        completionOrder.push(chapterIndex);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(responsesJsonPayload(makeSceneResponse([chapterIndex]))));
      }, delayMs);
      res.on("close", () => {
        if (!res.writableEnded) clearTimeout(timer);
      });
    };

    const chapters = [1, 2, 3, 4].map((idx) => makeChapter(idx, `第${idx}章乱序完成测试。`.repeat(10)));
    const project: { entities: unknown[]; relations: unknown[]; scenes: { source_chapters: number[] }[] } = {
      entities: [],
      relations: [],
      scenes: [],
    };
    const req = makeBaseRequest({
      source: { title: "乱序完成测试", author: "作者", chapters },
    });

    await withEnv(
      {
        OPENAI_BASE_URL: baseURL,
        OPENAI_MODEL: "mock-model",
        OPENAI_API_KEY: "test-key",
        AGENT_FUEL: "100",
        AGENT_CONTEXT_WINDOW: "300", // block size = 100 chars -> 1 chapter per block
        MAX_DRAFT_PENDING_CHAPTERS: "20",
        MAX_DRAFT_BLOCKS: "20",
        MAX_DRAFT_CONCURRENCY: undefined,
        REQUEST_TIMEOUT_MS: "10000",
      },
      async () => {
        await draftChapters(
          req,
          project as Parameters<typeof draftChapters>[1],
          [],
          {},
        );
      },
    );

    assert.deepEqual(completionOrder, [4, 3, 2, 1]);
    assert.deepEqual(
      project.scenes.map((scene) => scene.source_chapters[0]),
      [1, 2, 3, 4],
    );
  });
});

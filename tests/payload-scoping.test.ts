import assert from "node:assert/strict";
import http from "node:http";
import { performance } from "node:perf_hooks";
import { after, before, describe, it } from "node:test";
import { POST } from "../app/api/generate/route";
import { runStreamWithHydration } from "../src/features/workspace/agent";
import { blankWorkspaceFormValues } from "../src/features/workspace/form";
import { boundHistory, hydrateRequestChapters, mapDraftToGenerateRequest } from "../src/features/workspace/mapper";
import type { ConversationTurn } from "../src/features/workspace/storage";
import { isNeedSourceError, streamScreenplay } from "../src/lib/http";
import { parseManuscript, type Manuscript } from "../src/lib/manuscript";
import { createSignedToken } from "../src/server/auth";
import { RequestValidationError } from "../src/server/errors";
import { DEFAULT_REQUEST_LIMITS, getRequestLimits } from "../src/server/limits";
import { resetRateLimitStateForTests } from "../src/server/request-guard";
import { readJsonBodyWithLimit, readRequest } from "../src/server/request-validation";
import type { GenerateRequest, Revision } from "../src/types/api";
import type { ScreenplayDocument } from "../src/types/screenplay";

const TEST_AUTH_SECRET = "test-payload-scoping-secret";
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

function makeBook(chapterCount: number, charsPerChapter = 400): Manuscript {
  const chapters = Array.from({ length: chapterCount }, (_, i) => {
    const idx = i + 1;
    const unit = `第${idx}章正文内容，林冲在风雪中前行，火光映照着破败的山神庙。`;
    const repeat = Math.max(1, Math.ceil(charsPerChapter / unit.length));
    const content = unit.repeat(repeat).slice(0, charsPerChapter);
    return {
      index: idx,
      title: `第${idx}章 风雪夜`,
      content,
    };
  });
  return {
    title: "水浒节选",
    author: "施耐庵",
    chapters,
    indexed: true,
    words: chapters.reduce((sum, c) => sum + c.content.length, 0),
  };
}

function makeProject(chapterCount: number, sceneCount: number): ScreenplayDocument {
  const chapters = Array.from({ length: chapterCount }, (_, i) => ({
    index: i + 1,
    title: `第${i + 1}章 风雪夜`,
    summary: `第${i + 1}章摘要`,
    ...(i === chapterCount - 1 ? { adaptation: null, review_note: "待补充细节" } : {}),
  }));
  const scenes = Array.from({ length: sceneCount }, (_, i) => {
    const chapterIndex = (i % Math.max(1, chapterCount - 1)) + 1;
    return {
      id: `scene_${String(i + 1).padStart(3, "0")}`,
      title: `场次 ${i + 1} · 风雪对峙`,
      source_chapters: [chapterIndex],
      slugline: {
        interior_exterior: "EXT" as const,
        location_id: "ent_temple",
        time: "雪夜",
      },
      summary: `第 ${i + 1} 场围绕草料场与山神庙展开冲突，人物做出关键抉择。`,
      objective: "揭开阴谋并求生",
      evidence: { chapter_index: chapterIndex, quote: "林冲在风雪中前行" },
      beats: [
        { type: "action" as const, content: "北风呼啸，大雪封住了庙门，火盆里的炭火噼啪作响。" },
        { type: "dialogue" as const, entity_id: "ent_linchong", content: "今夜风雪太大，草料场恐怕撑不住了。", emotion: "警觉" },
        { type: "action" as const, content: "他攥紧花枪，透过门缝望向远处渐起的火光。" },
      ],
      notes: {
        adaptation_reason: "保留原著节奏与悬念",
        open_questions: ["陆谦何时现身"],
      },
    };
  });
  return {
    version: "1.0",
    source: {
      title: "水浒节选",
      author: "施耐庵",
      language: "zh-CN",
      chapter_count: chapterCount,
      chapters,
    },
    adaptation: {
      style: "电影剧本",
      audience: "成人观众",
      notes: ["忠实原著对白"],
    },
    entities: [
      { id: "ent_linchong", type: "character", name: "林冲", properties: { role: "主角" } },
      { id: "ent_temple", type: "location", name: "山神庙", properties: { weather: "大雪" } },
    ],
    relations: [
      { id: "rel_1", from: "ent_linchong", type: "located_at", to: "ent_temple", properties: { time: "雪夜" } },
    ],
    scenes,
  };
}

function makeHistory(turnCount: number, revisionCount: number): {
  conversation: ConversationTurn[];
  revisions: Revision[];
} {
  const baseTime = Date.UTC(2026, 0, 1, 0, 0, 0);
  const conversation: ConversationTurn[] = Array.from({ length: turnCount }, (_, i) => ({
    time: baseTime + i * 1000,
    request: `第 ${i + 1} 轮修改请求：请把这一段对白改得更有张力一些。`,
    scope: `场次 ${(i % 10) + 1}`,
    mode: "edit",
    reply: `已完成第 ${i + 1} 轮修改，强化了人物情绪与动作衔接。`,
    actions: [{ desc: `修改片段 #${i + 1}`, ok: true }],
    state: "done",
    sceneIds: [`scene_${String((i % 10) + 1).padStart(3, "0")}`],
  }));
  const revisions: Revision[] = Array.from({ length: revisionCount }, (_, i) => ({
    author: i % 2 === 0 ? "assistant" : "user",
    time: baseTime + i * 500,
    title: `修改记录 #${i + 1}`,
    turn: i % Math.max(1, turnCount),
    changes: [
      {
        path: `场景 · 场次 ${(i % 10) + 1} [scene_${String((i % 10) + 1).padStart(3, "0")}] / 片段 / 1 / 内容`,
        before: `旧版本内容第 ${i + 1} 条，描述雪夜前的平静。`,
        after: `新版本内容第 ${i + 1} 条，增强了冲突张力与画面感。`,
      },
    ],
  }));
  return { conversation, revisions };
}

function responsesFunctionCall(callId: string, name: string, args: Record<string, unknown>) {
  return {
    id: `resp_${callId}`,
    object: "response",
    status: "completed",
    output: [
      {
        type: "function_call",
        call_id: callId,
        name,
        arguments: JSON.stringify(args),
      },
    ],
    usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
  };
}

function responsesText(text: string) {
  return {
    id: "resp_text",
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

describe("Mode-aware payload scoping, history bounding, and need_source hydration", () => {
  let server: http.Server;
  let baseURL = "";
  let currentHandler: MockHandler = (_req, _body, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(responsesText("ok")));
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

  it("scopes chapter content correctly across edit, targeted adapt, incremental adapt, ask, and auto modes", () => {
    const book = makeBook(20, 500);
    const project = makeProject(20, 10);
    // Scenes 1..10 cover chapters 1..10; chapter 20 is marked adaptation: null; chapters 11..19 are uncovered.
    const draft = { ...blankWorkspaceFormValues, title: "水浒节选", author: "施耐庵", style: "电影剧本" };

    // 1. Single-beat edit targeting scene_003 (source_chapters: [3])
    const editPayload = mapDraftToGenerateRequest(draft, book, {
      mode: "edit",
      project,
      sceneId: "scene_003",
      target: { kind: "beat", id: "scene_003", beat: 0, label: "场次 3 · 片段 1" },
    });
    assert.equal(editPayload.source.raw_text, undefined);
    assert.equal(editPayload.source.chapters.length, 20);
    assert.deepEqual(
      editPayload.source.chapters.filter((c) => !c.content_omitted).map((c) => c.index),
      [3],
    );
    assert.equal(editPayload.source.chapters[19].adaptation, null);
    assert.equal(editPayload.source.chapters[19].review_note, "待补充细节");
    assert.equal(editPayload.source.chapters[19].summary, "第20章摘要");
    assert.equal(editPayload.source.chapters[19].content, undefined);
    assert.equal(editPayload.source.chapters[19].content_omitted, true);

    // 2. Targeted adapt (chapter_indexes: [7])
    const targetedAdapt = mapDraftToGenerateRequest(draft, book, {
      mode: "adapt",
      project,
      chapter: 7,
      chapterIndexes: [7],
    });
    assert.deepEqual(
      targetedAdapt.source.chapters.filter((c) => !c.content_omitted).map((c) => c.index),
      [7],
    );
    assert.equal(targetedAdapt.source.chapters.filter((c) => c.content_omitted).length, 19);

    // 3. Incremental adapt (no chapter_indexes): only uncovered & non-deferred chapters 11..19
    const incrementalAdapt = mapDraftToGenerateRequest(draft, book, {
      mode: "adapt",
      project,
    });
    assert.deepEqual(
      incrementalAdapt.source.chapters.filter((c) => !c.content_omitted).map((c) => c.index),
      [11, 12, 13, 14, 15, 16, 17, 18, 19],
    );

    // 4. Unscoped ask & auto: active chapter only on first attempt, or all when includeAllChapters is true
    const askPayload = mapDraftToGenerateRequest(draft, book, {
      mode: "ask",
      project,
      chapter: 2,
      target: { kind: "project", label: "整部作品" },
    });
    assert.deepEqual(
      askPayload.source.chapters.filter((c) => !c.content_omitted).map((c) => c.index),
      [2],
    );
    const fullAskPayload = mapDraftToGenerateRequest(draft, book, {
      mode: "ask",
      project,
      chapter: 2,
      target: { kind: "project", label: "整部作品" },
      includeAllChapters: true,
    });
    assert.equal(fullAskPayload.source.chapters.filter((c) => !c.content_omitted).length, 20);

    // 5. Focused auto on entity/relation/scene/beat/source
    const focusedAuto = mapDraftToGenerateRequest(draft, book, {
      mode: "auto",
      project,
      chapter: 4,
      sceneId: "scene_002",
      target: { kind: "scene", id: "scene_002", label: "场次 2" },
    });
    assert.deepEqual(
      focusedAuto.source.chapters.filter((c) => !c.content_omitted).map((c) => c.index),
      [2, 4],
    );
  });

  it("slices unindexed manuscripts client-side when project.source.chapters has valid start/end offsets and omits raw_text", () => {
    const rawText = "第一段风雪夜林冲投宿山神庙。第二段陆谦火烧草料场。第三段林冲雪夜上梁山。";
    const unindexedBook = parseManuscript(rawText);
    assert.equal(unindexedBook.indexed, false);
    const project: ScreenplayDocument = {
      ...makeProject(3, 1),
      source: {
        title: "无标题手稿",
        language: "zh-CN",
        chapter_count: 3,
        chapters: [
          { index: 1, title: "段一", start: 0, end: 14 },
          { index: 2, title: "段二", start: 14, end: 25 },
          { index: 3, title: "段三", start: 25, end: rawText.length },
        ],
      },
    };
    const draft = { ...blankWorkspaceFormValues, title: "无标题手稿", rawText };
    const payload = mapDraftToGenerateRequest(draft, unindexedBook, {
      mode: "edit",
      project,
      sceneId: "scene_001",
      target: { kind: "beat", id: "scene_001", beat: 0, label: "片段" },
    });

    assert.equal(payload.source.raw_text, undefined);
    assert.equal(payload.source.chapters.length, 3);
    assert.equal(payload.source.chapters[0].content, "第一段风雪夜林冲投宿山神庙。");
    assert.equal(payload.source.chapters[1].content, undefined);
    assert.equal(payload.source.chapters[1].content_omitted, true);
    assert.equal(payload.source.chapters[1].start, 14);
    assert.equal(payload.source.chapters[1].end, 25);

    // Server readRequest accepts it cleanly without invoking parseManuscript
    payload.instruction = "润色第一段";
    const validated = readRequest(structuredClone(payload), DEFAULT_REQUEST_LIMITS);
    assert.equal(validated.source.raw_text, undefined);
    assert.equal(validated.source.chapters.length, 3);
    assert.equal(validated.source.chapters[0].content, "第一段风雪夜林冲投宿山神庙。");
    assert.equal(validated.source.chapters[1].content_omitted, true);
  });

  it("validates stub chapters in readRequest and rejects stubs on unindexed full adapt", () => {
    const stubRequest: GenerateRequest = {
      mode: "edit",
      instruction: "润色第一句对白",
      source: {
        title: "测试",
        author: "作者",
        chapters: [
          { index: 1, title: "第一章", content: "正文内容" },
          { index: 2, title: "第二章", start: 10, end: 20, adaptation: null, review_note: "待核对", summary: "摘要" },
        ],
      },
      adaptation: { style: "电影剧本", audience: "", notes: [] },
      project: makeProject(2, 1),
    };
    const parsed = readRequest(structuredClone(stubRequest), DEFAULT_REQUEST_LIMITS);
    assert.equal(parsed.source.chapters[1].content, undefined);
    assert.equal(parsed.source.chapters[1].content_omitted, true);
    assert.equal(parsed.source.chapters[1].review_note, "待核对");
    assert.equal(parsed.source.chapters[1].summary, "摘要");

    // Full adapt without project or chapter_indexes must reject omitted chapter content
    const invalidFullAdapt: GenerateRequest = {
      mode: "adapt",
      source: {
        title: "测试",
        author: "",
        chapters: [
          { index: 1, title: "第一章", content: "正文内容" },
          { index: 2, title: "第二章", content_omitted: true },
        ],
      },
      adaptation: { style: "电影剧本", audience: "", notes: [] },
    };
    assert.throws(
      () => readRequest(structuredClone(invalidFullAdapt), DEFAULT_REQUEST_LIMITS),
      (err: unknown) => err instanceof RequestValidationError && err.status === 400,
    );
  });

  it("bounds 150 conversation turns and 250 revisions so POST /api/generate succeeds with HTTP 200 while preserving full local arrays", async () => {
    const book = makeBook(3, 200);
    const project = makeProject(3, 3);
    const { conversation, revisions } = makeHistory(150, 250);
    const draft = { ...blankWorkspaceFormValues, title: "水浒节选", author: "施耐庵", style: "电影剧本" };

    const bounded = boundHistory(conversation, revisions);
    assert.ok(bounded.conversation.length <= 20);
    assert.ok(bounded.revisions.length <= 50);
    assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= 32 * 1024 + 64);

    // Local arrays must remain completely intact
    assert.equal(conversation.length, 150);
    assert.equal(revisions.length, 250);

    const payload = mapDraftToGenerateRequest(draft, book, {
      mode: "ask",
      project,
      chapter: 1,
      target: { kind: "project", label: "整部作品" },
      conversation,
      revisions,
    });
    payload.project = project;
    payload.instruction = "总结一下最近的改动";

    currentHandler = (_req, _body, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(responsesText("最近改动强化了风雪夜的冲突张力。")));
    };

    await withEnv(
      { OPENAI_BASE_URL: baseURL, OPENAI_MODEL: "mock-model", OPENAI_API_KEY: "mock-key" },
      async () => {
        const res = await POST(
          new Request("http://localhost/api/generate", {
            method: "POST",
            headers: authHeaders({ Accept: "application/json" }),
            body: JSON.stringify(payload),
          }),
        );
        assert.equal(res.status, 200);
        const json = (await res.json()) as { readOnly?: boolean; agent: { summary: string } };
        assert.equal(json.readOnly, true);
        assert.match(json.agent.summary, /冲突张力/);
      },
    );

    // Double-check local history is still untouched
    assert.equal(conversation.length, 150);
    assert.equal(revisions.length, 250);
  });

  it("triggers a single transparent need_source hydration retry for read_chapter and search_novel and returns identical results", async () => {
    const book = makeBook(5, 300);
    const project = makeProject(5, 2);
    const draft = { ...blankWorkspaceFormValues, title: "水浒节选", author: "施耐庵", style: "电影剧本" };

    // Case A: read_chapter on omitted chapter 4 (SSE streaming)
    const scopedAsk = mapDraftToGenerateRequest(draft, book, {
      mode: "ask",
      project,
      chapter: 1,
      target: { kind: "project", label: "整部作品" },
    });
    scopedAsk.project = project;
    scopedAsk.instruction = "第四章讲了什么？";

    let llmStep = 0;
    currentHandler = (_req, body, res) => {
      llmStep++;
      const input = JSON.stringify(body.input ?? []);
      if (!input.includes("function_call_output")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify(
            responsesFunctionCall("call_read_4", "read_chapter", { chapter_index: 4, desc: "阅读第四章" }),
          ),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(responsesText("第四章描写了林冲在风雪中前行前往山神庙。")));
    };

    await withEnv(
      { OPENAI_BASE_URL: baseURL, OPENAI_MODEL: "mock-model", OPENAI_API_KEY: "mock-key" },
      async () => {
        const originalFetch = globalThis.fetch;
        let postCalls = 0;
        let retriedIndexes: number[] | "all" | undefined;
        globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
          const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
          if (href === "/api/generate") {
            postCalls++;
            const req = new Request("http://localhost/api/generate", {
              method: "POST",
              headers: authHeaders({ Accept: "text/event-stream" }),
              body: init?.body,
            });
            return POST(req);
          }
          return originalFetch(url, init);
        }) as typeof fetch;

        try {
          const { result, retried } = await runStreamWithHydration(scopedAsk, {
            book,
            project,
            hasMutated: () => false,
            onRetry(_next, indexes) {
              retriedIndexes = indexes;
            },
          });
          assert.equal(retried, true);
          assert.equal(postCalls, 2);
          assert.deepEqual(retriedIndexes, [4]);
          assert.equal(result.readOnly, true);
          assert.equal(result.agent.summary, "第四章描写了林冲在风雪中前行前往山神庙。");

          // Compare with unscoped request
          const unscopedAsk = hydrateRequestChapters(scopedAsk, "all", book, project);
          const unscopedResult = await streamScreenplay(unscopedAsk);
          assert.equal(unscopedResult.agent.summary, result.agent.summary);

          // Also verify non-streaming JSON caller receives HTTP 409 with structured need_source payload
          const jsonRes = await POST(
            new Request("http://localhost/api/generate", {
              method: "POST",
              headers: authHeaders({ Accept: "application/json" }),
              body: JSON.stringify(scopedAsk),
            }),
          );
          assert.equal(jsonRes.status, 409);
          const jsonBody = (await jsonRes.json()) as { code: string; chapter_indexes: number[] };
          assert.equal(jsonBody.code, "need_source");
          assert.deepEqual(jsonBody.chapter_indexes, [4]);

          // Case B: search_novel triggers need_source: "all" and succeeds after single hydration retry
          postCalls = 0;
          retriedIndexes = undefined;
          currentHandler = (_req, body, res) => {
            const input = JSON.stringify(body.input ?? []);
            if (!input.includes("function_call_output")) {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify(
                  responsesFunctionCall("call_search", "search_novel", { query: "山神庙", desc: "全文检索山神庙" }),
                ),
              );
              return;
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(responsesText("全书共 5 章均提及山神庙。")));
          };
          const searchRun = await runStreamWithHydration(scopedAsk, {
            book,
            project,
            hasMutated: () => false,
            onRetry(_next, indexes) {
              retriedIndexes = indexes;
            },
          });
          assert.equal(searchRun.retried, true);
          assert.equal(postCalls, 2);
          assert.equal(retriedIndexes, "all");
          assert.equal(searchRun.result.agent.summary, "全书共 5 章均提及山神庙。");
        } finally {
          globalThis.fetch = originalFetch;
        }
      },
    );
    assert.ok(llmStep >= 2);
  });

  it("never triggers need_source after a mutation has occurred and caps retries at 1", async () => {
    const book = makeBook(3, 200);
    const project = makeProject(3, 1);
    const draft = { ...blankWorkspaceFormValues, title: "水浒节选", author: "施耐庵", style: "电影剧本" };
    const scopedEdit = mapDraftToGenerateRequest(draft, book, {
      mode: "edit",
      project,
      sceneId: "scene_001",
      target: { kind: "scene", id: "scene_001", label: "场次 1" },
    });
    scopedEdit.project = project;
    scopedEdit.instruction = "新增一个实体并查阅第 3 章后完成";

    let step = 0;
    currentHandler = (_req, body, res) => {
      step++;
      const input = JSON.stringify(body.input ?? []);
      if (step === 1) {
        // First: mutate project
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify(
            responsesFunctionCall("call_upsert", "upsert_entity", {
              type: "prop",
              name: "花枪",
              desc: "新增花枪实体",
            }),
          ),
        );
        return;
      }
      if (step === 2) {
        // Second: read omitted chapter 3 AFTER mutation -> must NOT throw 409 need_source
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify(
            responsesFunctionCall("call_read_3", "read_chapter", { chapter_index: 3, desc: "读取第3章" }),
          ),
        );
        return;
      }
      // Verify the tool returned a normal error message and session continues to finish
      assert.match(input, /未包含在本次请求中/);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify(
          responsesFunctionCall("call_finish", "finish", { summary: "已新增花枪实体。", desc: "完成修订" }),
        ),
      );
    };

    await withEnv(
      { OPENAI_BASE_URL: baseURL, OPENAI_MODEL: "mock-model", OPENAI_API_KEY: "mock-key" },
      async () => {
        const res = await POST(
          new Request("http://localhost/api/generate", {
            method: "POST",
            headers: authHeaders({ Accept: "application/json" }),
            body: JSON.stringify(scopedEdit),
          }),
        );
        assert.equal(res.status, 200);
        const json = (await res.json()) as { screenplay: ScreenplayDocument };
        assert.ok(json.screenplay.entities.some((e) => e.name === "花枪"));
      },
    );

    // Also verify runStreamWithHydration never retries more than once
    let calls = 0;
    await assert.rejects(
      () =>
        runStreamWithHydration(scopedEdit, {
          book,
          project,
          hasMutated: () => false,
          streamFn: async () => {
            calls++;
            const err = Object.assign(new Error("need_source"), {
              status: 409,
              code: "need_source",
              chapterIndexes: [2],
            });
            // Throw real HttpError via streamScreenplay simulation
            const mockRes = new Response(
              JSON.stringify({ error: "need_source", code: "need_source", chapter_indexes: [2] }),
              { status: 409, headers: { "Content-Type": "application/json" } },
            );
            const orig = globalThis.fetch;
            globalThis.fetch = (async () => mockRes) as typeof fetch;
            try {
              return await streamScreenplay(scopedEdit);
            } finally {
              globalThis.fetch = orig;
              void err;
            }
          },
        }),
      (err: unknown) => isNeedSourceError(err) && err.status === 409,
    );
    assert.equal(calls, 2); // 1 initial + at most 1 retry
  });

  it("cuts 20-chapter, 100-scene, 40-turn, 100-revision single-beat edit payload below 210 KB and CPU time by >= 65%", async () => {
    // Build fixture matching the ~777.8 KB benchmark (~576 KB source, ~162 KB project, ~39 KB history)
    const book = makeBook(20, 10_000);
    const project = makeProject(20, 100);
    // Add extra beats so project matches ~162 KB (100 scenes)
    for (const scene of project.scenes) {
      scene.beats.push(
        { type: "dialogue", entity_id: "ent_linchong", content: "风雪越来越急，我必须尽快查清草料场起火的真相，绝不能坐以待毙。", emotion: "坚定" },
        { type: "action", content: "庙外脚步声由远及近，火光映红了半边天际，几道人影在风雪中低声交谈。" },
      );
    }
    const { conversation, revisions } = makeHistory(40, 100);
    const draft = { ...blankWorkspaceFormValues, title: "水浒节选", author: "施耐庵", style: "电影剧本" };
    const target = { kind: "beat" as const, id: "scene_001", beat: 0, label: "场次 1 · 片段 1" };

    // Unscoped baseline payload (old behavior)
    const unscopedPayload: GenerateRequest = {
      ...mapDraftToGenerateRequest(draft, book),
      mode: "edit",
      instruction: "让这句动作描写更紧凑",
      project,
      context: {
        scene: "scene_001",
        target,
        conversation,
        revisions,
      },
    };

    // Scoped payload (new behavior)
    const scopedPayload = mapDraftToGenerateRequest(draft, book, {
      mode: "edit",
      project,
      sceneId: "scene_001",
      target,
      conversation,
      revisions,
    });
    scopedPayload.project = project;
    scopedPayload.instruction = "让这句动作描写更紧凑";

    const unscopedBytes = Buffer.byteLength(JSON.stringify(unscopedPayload), "utf-8");
    const scopedBytes = Buffer.byteLength(JSON.stringify(scopedPayload), "utf-8");

    assert.ok(unscopedBytes > 700 * 1024, `expected unscoped baseline > 700 KB, got ${(unscopedBytes / 1024).toFixed(1)} KB`);
    assert.ok(scopedBytes < 210 * 1024, `expected scoped payload < 210 KB, got ${(scopedBytes / 1024).toFixed(1)} KB`);

    const limits = getRequestLimits();
    async function measureMedianMs(payload: GenerateRequest, runs = 15): Promise<number> {
      const samples: number[] = [];
      // Warmup
      for (let w = 0; w < 3; w++) {
        const json = JSON.stringify(payload);
        const req = new Request("http://localhost/api/generate", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(json)) },
          body: json,
        });
        const body = await readJsonBodyWithLimit(req, limits.maxRequestBodyBytes);
        readRequest(body, limits);
      }
      for (let i = 0; i < runs; i++) {
        const t0 = performance.now();
        const json = JSON.stringify(payload);
        const req = new Request("http://localhost/api/generate", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(json)) },
          body: json,
        });
        const body = await readJsonBodyWithLimit(req, limits.maxRequestBodyBytes);
        readRequest(body, limits);
        samples.push(performance.now() - t0);
      }
      samples.sort((a, b) => a - b);
      return samples[Math.floor(samples.length / 2)];
    }

    const unscopedMedianMs = await measureMedianMs(unscopedPayload);
    const scopedMedianMs = await measureMedianMs(scopedPayload);
    const cpuReductionPct = ((unscopedMedianMs - scopedMedianMs) / unscopedMedianMs) * 100;

    console.log(
      `[bench] unscoped=${(unscopedBytes / 1024).toFixed(1)}KB (${unscopedMedianMs.toFixed(2)}ms) -> ` +
        `scoped=${(scopedBytes / 1024).toFixed(1)}KB (${scopedMedianMs.toFixed(2)}ms), ` +
        `sizeReduction=${(((unscopedBytes - scopedBytes) / unscopedBytes) * 100).toFixed(1)}%, ` +
        `cpuReduction=${cpuReductionPct.toFixed(1)}%`,
    );

    assert.ok(
      cpuReductionPct >= 65,
      `expected >= 65% CPU reduction, got ${cpuReductionPct.toFixed(1)}% (${unscopedMedianMs.toFixed(2)}ms -> ${scopedMedianMs.toFixed(2)}ms)`,
    );
  });
});

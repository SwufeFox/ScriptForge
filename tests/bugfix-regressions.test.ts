import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { POST as postSession } from "../app/api/auth/session/route";
import { POST as postGenerate } from "../app/api/generate/route";
import { extractAppicaImports } from "../scripts/sync-appica-sources.mjs";
import { StatusRegion } from "../src/components/a11y-primitives";
import { AgentPanel } from "../src/components/agent-panel";
import { attachSelectionListeners, buildChapterSourceIndex, DirectionContext, type SelectionBubble } from "../src/components/direct-edit";
import { PropertiesEditor } from "../src/components/properties-editor";
import { runStreamWithHydration } from "../src/features/workspace/agent";
import { createLiveOutput } from "../src/features/workspace/live-output";
import { blankWorkspaceFormValues } from "../src/features/workspace/form";
import { mapDraftToGenerateRequest } from "../src/features/workspace/mapper";
import { saveWorkspace, type Snapshot } from "../src/features/workspace/storage";
import { createBookSearchClient, getSearchCorpus } from "../src/lib/book-search";
import { HttpError } from "../src/lib/http";
import type { Manuscript } from "../src/lib/manuscript";
import { computeInitialLayout, createNodePositionStore } from "../src/lib/story-graph-utils";
import { createSignedToken, isTrustedProxyEnabled, verifySignedToken } from "../src/server/auth";
import { NeedSourceError } from "../src/server/errors";
import {
  MAX_TRACKED_CLIENTS,
  checkSlidingWindowLimit,
  resetRateLimitStateForTests,
} from "../src/server/request-guard";
import { runScreenplayAgent } from "../src/server/screenplay-agent";
import type { AgentStreamEvent, GenerateRequest } from "../src/types/api";
import type { ScreenplayDocument } from "../src/types/screenplay";

const TEST_SECRET = "bugfix-regression-test-secret-123456";
const TEST_BASE_URL = "https://mock-llm.internal/v1";

function makeProject(): ScreenplayDocument {
  return {
    version: "1.0",
    source: {
      title: "水浒节选",
      author: "施耐庵",
      language: "zh-CN",
      chapter_count: 3,
      chapters: [
        { index: 1, title: "第一章" },
        { index: 2, title: "第二章" },
        { index: 3, title: "第三章" },
      ],
    },
    adaptation: { style: "标准剧本", audience: "剧集观众", notes: ["保持原著台词质感"] },
    entities: [
      { id: "ent_linchong", type: "character", name: "林冲", properties: { weapon: "花枪" } },
      { id: "ent_luqian", type: "character", name: "陆谦", properties: { role: "反派" } },
    ],
    relations: [
      { id: "rel_rivals", from: "ent_linchong", to: "ent_luqian", type: "enemy", properties: {} },
    ],
    scenes: [
      {
        id: "scene_001",
        title: "风雪山神庙",
        source_chapters: [1],
        slugline: { interior_exterior: "EXT", location_id: null, time: "夜" },
        summary: "林冲冒雪入庙。",
        evidence: { chapter_index: 1, quote: "林冲冒雪来到风雪山神庙。" },
        beats: [
          { type: "action", content: "大雪纷飞。" },
          { type: "dialogue", entity_id: "ent_linchong", content: "这雪下得真紧。" },
        ],
      },
    ],
  };
}

function makeBook(): Manuscript {
  return {
    title: "水浒节选",
    author: "施耐庵",
    indexed: true,
    words: 90,
    chapters: [
      { index: 1, title: "第一章", content: "林冲冒雪来到风雪山神庙。", start: 0, end: 12 },
      { index: 2, title: "第二章", content: "陆谦在草料场外纵火。", start: 13, end: 23 },
      { index: 3, title: "第三章", content: "林冲手刃仇敌后投奔梁山。", start: 24, end: 36 },
    ],
  };
}

function makeRequest(overrides: Partial<GenerateRequest> = {}): GenerateRequest {
  return {
    mode: "auto",
    instruction: "修订剧本",
    source: {
      title: "水浒节选",
      author: "施耐庵",
      chapters: [
        { index: 1, title: "第一章", content: "林冲冒雪来到风雪山神庙。" },
        { index: 2, title: "第二章", content: "陆谦在草料场外纵火。" },
        { index: 3, title: "第三章", content: "林冲手刃仇敌后投奔梁山。" },
      ],
    },
    adaptation: { style: "标准剧本", audience: "剧集观众", notes: ["保持原著台词质感"] },
    project: makeProject(),
    ...overrides,
  };
}

function toolCall(id: string, name: string, args: Record<string, unknown>) {
  return { type: "function_call", call_id: id, name, arguments: JSON.stringify(args) };
}

function textReply(text: string) {
  return { type: "message", content: [{ type: "output_text", text }] };
}

function mockJsonResponse(output: unknown[]): Response {
  return new Response(
    JSON.stringify({
      id: "resp_mock",
      status: "completed",
      output,
      usage: { input_tokens: 40, output_tokens: 20, total_tokens: 60 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

function parseSseEvents(raw: string): AgentStreamEvent[] {
  return raw
    .split("\n\n")
    .map((block) => block.trim())
    .filter(Boolean)
    .flatMap((block) => {
      const dataLines = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart());
      if (dataLines.length === 0) return [];
      return [JSON.parse(dataLines.join("\n")) as AgentStreamEvent];
    });
}

describe("Post-merge bugfix regressions (server & pipeline)", () => {
  const originalFetch = globalThis.fetch;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    resetRateLimitStateForTests();
    for (const key of [
      "SCRIPTFORGE_AUTH_SECRET",
      "SCRIPTFORGE_ALLOWED_ORIGINS",
      "SCRIPTFORGE_TRUST_PROXY",
      "SCRIPTFORGE_TRUSTED_PROXY",
      "SCRIPTFORGE_TRUSTED_PROXY_HOPS",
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
    delete process.env.SCRIPTFORGE_TRUSTED_PROXY;
    delete process.env.SCRIPTFORGE_TRUSTED_PROXY_HOPS;
    process.env.SCRIPTFORGE_RATE_LIMIT_MAX = "100";
    process.env.SCRIPTFORGE_RATE_LIMIT_WINDOW_MS = "60000";
    process.env.SCRIPTFORGE_MAX_CONCURRENT_STREAMS = "4";
    process.env.OPENAI_BASE_URL = TEST_BASE_URL;
    process.env.OPENAI_MODEL = "mock-model";
    process.env.OPENAI_API_KEY = "sk-test";
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    resetRateLimitStateForTests();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("enables trusted proxy origin & Secure cookie handling when SCRIPTFORGE_TRUSTED_PROXY is cloudflare/xff unless explicitly disabled", async () => {
    delete process.env.SCRIPTFORGE_ALLOWED_ORIGINS;
    delete process.env.SCRIPTFORGE_TRUST_PROXY;

    process.env.SCRIPTFORGE_TRUSTED_PROXY = "cloudflare";
    assert.equal(isTrustedProxyEnabled(), true);

    const okRes = await postSession(
      new Request("http://127.0.0.1:3000/api/auth/session", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://proxy.example.com",
          "X-Forwarded-Host": "proxy.example.com",
          "X-Forwarded-Proto": "https",
        },
        body: JSON.stringify({ token: TEST_SECRET }),
      }),
    );
    assert.equal(okRes.status, 200);
    assert.ok((okRes.headers.get("set-cookie") ?? "").includes("; Secure"));

    // Explicit SCRIPTFORGE_TRUST_PROXY=false overrides SCRIPTFORGE_TRUSTED_PROXY
    process.env.SCRIPTFORGE_TRUST_PROXY = "false";
    assert.equal(isTrustedProxyEnabled(), false);

    const rejectedRes = await postSession(
      new Request("http://127.0.0.1:3000/api/auth/session", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://proxy.example.com",
          "X-Forwarded-Host": "proxy.example.com",
          "X-Forwarded-Proto": "https",
        },
        body: JSON.stringify({ token: TEST_SECRET }),
      }),
    );
    assert.equal(rejectedRes.status, 403);
  });

  it("isolates /api/generate rate-limit buckets from /api/auth/session floods and respects per-key windowMs", async () => {
    process.env.SCRIPTFORGE_TRUSTED_PROXY = "cloudflare";
    process.env.SCRIPTFORGE_RATE_LIMIT_MAX = "1";
    process.env.SCRIPTFORGE_RATE_LIMIT_WINDOW_MS = "60000";

    globalThis.fetch = (async () => mockJsonResponse([textReply("回答完成。")])) as typeof fetch;
    const token = await createSignedToken(TEST_SECRET);

    // 1. Authenticated user consumes their single /api/generate request
    const gen1 = await postGenerate(
      new Request("https://studio.example.com/api/generate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
          Authorization: `Bearer ${token}`,
          "CF-Connecting-IP": "198.51.100.10",
        },
        body: JSON.stringify(makeRequest({ mode: "ask", instruction: "测试" })),
      }),
    );
    assert.equal(gen1.status, 200);

    // 2. Unauthenticated flood exceeding MAX_TRACKED_CLIENTS hits /api/auth/session
    for (let i = 0; i < MAX_TRACKED_CLIENTS + 50; i++) {
      const res = await postSession(
        new Request("https://studio.example.com/api/auth/session", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://studio.example.com",
            "Sec-Fetch-Site": "same-origin",
            "CF-Connecting-IP": `flood-${i}`,
          },
          body: JSON.stringify({ token: "wrong" }),
        }),
      );
      assert.equal(res.status, 401);
    }

    // 3. Authenticated user's /api/generate bucket must STILL be intact (rate limited -> 429)
    const gen2 = await postGenerate(
      new Request("https://studio.example.com/api/generate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
          Authorization: `Bearer ${token}`,
          "CF-Connecting-IP": "198.51.100.10",
        },
        body: JSON.stringify(makeRequest({ mode: "ask", instruction: "测试 2" })),
      }),
    );
    assert.equal(gen2.status, 429);

    // 4. Per-key windowMs prevents short-window pruning from deleting active long-window buckets
    resetRateLimitStateForTests();
    const t0 = 1_800_000_000_000;
    assert.equal(checkSlidingWindowLimit("auth:long-window", 1, 900_000, t0).allowed, true);
    // Trigger prune interval with a shorter 60s window at t0 + 120s
    assert.equal(checkSlidingWindowLimit("gen:short-window", 5, 60_000, t0 + 120_000).allowed, true);
    // The 15-minute auth bucket must still be active and deny a second request at t0 + 121s
    assert.equal(checkSlidingWindowLimit("auth:long-window", 1, 900_000, t0 + 121_000).allowed, false);
  });

  it("keeps req.project.scenes immutable when partial upsert_scene is followed by edit_beat", async () => {
    const req = makeRequest({
      mode: "auto",
      instruction: "改标题和第一句动作",
      context: {
        scene: "scene_001",
        target: { kind: "beat", id: "scene_001", beat: 0, label: "场次 1 动作" },
        conversation: [],
      },
    });
    const before = JSON.stringify(req.project);

    let step = 0;
    globalThis.fetch = (async () => {
      step++;
      if (step === 1) {
        return mockJsonResponse([
          toolCall("call_1", "upsert_scene", { desc: "更新场次标题", id: "scene_001", title: "山神庙夜雪" }),
        ]);
      }
      if (step === 2) {
        return mockJsonResponse([
          toolCall("call_2", "edit_beat", { desc: "修改动作", content: "鹅毛大雪卷过破庙门缝。" }),
        ]);
      }
      return mockJsonResponse([toolCall("call_3", "finish", { desc: "完成", summary: "已更新标题和动作。" })]);
    }) as typeof fetch;

    const result = await runScreenplayAgent(req);
    assert.equal(result.scenes[0].title, "山神庙夜雪");
    assert.equal(result.scenes[0].beats[0].content, "鹅毛大雪卷过破庙门缝。");
    // Original req.project must remain completely unmodified
    assert.equal(req.project!.scenes[0].title, "风雪山神庙");
    assert.equal(req.project!.scenes[0].beats[0].content, "大雪纷飞。");
    assert.equal(JSON.stringify(req.project), before);
  });

  it("preserves verified evidence on omitted chapters and throws NeedSourceError before mutation for new quotes on omitted chapters", async () => {
    // Case A: re-submitting the same verified quote while chapter 1 content is omitted preserves evidence
    const reqSameQuote = makeRequest({
      mode: "edit",
      source: {
        title: "水浒节选",
        author: "施耐庵",
        chapters: [
          { index: 1, title: "第一章", content_omitted: true },
          { index: 2, title: "第二章", content: "陆谦在草料场外纵火。" },
        ],
      },
    });
    let stepA = 0;
    globalThis.fetch = (async () => {
      stepA++;
      if (stepA === 1) {
        return mockJsonResponse([
          toolCall("call_1", "upsert_scene", {
            desc: "微调场次",
            id: "scene_001",
            title: "山神庙避雪",
            quote: "林冲冒雪来到风雪山神庙。",
          }),
        ]);
      }
      return mockJsonResponse([toolCall("call_2", "finish", { desc: "完成", summary: "已微调。" })]);
    }) as typeof fetch;

    const resA = await runScreenplayAgent(reqSameQuote);
    assert.deepEqual(resA.scenes[0].evidence, { chapter_index: 1, quote: "林冲冒雪来到风雪山神庙。" });

    // Case B: submitting a NEW quote against an omitted chapter before mutation throws NeedSourceError without mutating req.project
    const reqNewQuote = makeRequest({
      mode: "edit",
      source: {
        title: "水浒节选",
        author: "施耐庵",
        chapters: [
          { index: 1, title: "第一章", content_omitted: true },
          { index: 2, title: "第二章", content: "陆谦在草料场外纵火。" },
        ],
      },
    });
    const projectBefore = JSON.stringify(reqNewQuote.project);
    globalThis.fetch = (async () =>
      mockJsonResponse([
        toolCall("call_1", "upsert_scene", {
          desc: "更新引文",
          id: "scene_001",
          title: "新标题",
          quote: "一条全新待核验的引文",
        }),
      ])) as typeof fetch;

    await assert.rejects(
      () => runScreenplayAgent(reqNewQuote),
      (err: unknown) => err instanceof NeedSourceError && Array.isArray(err.chapterIndexes) && err.chapterIndexes.includes(1),
    );
    assert.equal(JSON.stringify(reqNewQuote.project), projectBefore);
  });

  it("marks session mutated when draftChapters writes scenes so follow-up omitted read_chapter returns tool error instead of 409", async () => {
    const req = makeRequest({
      mode: "adapt",
      instruction: undefined,
      chapter_indexes: [2, 3],
      source: {
        title: "水浒节选",
        author: "施耐庵",
        chapters: [
          { index: 1, title: "第一章", content_omitted: true },
          { index: 2, title: "第二章", content: "陆谦在草料场外纵火。" },
          { index: 3, title: "第三章", content: "林冲手刃仇敌后投奔梁山。" },
        ],
      },
    });

    let callCount = 0;
    let sawOmittedErrorInToolOutput = false;
    globalThis.fetch = (async (_url, init) => {
      callCount++;
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      if (callCount === 1) {
        // Turn 1 inside draftChapters writes chapter 2 (chapter 3 still remaining -> triggers onMutate)
        return mockJsonResponse([
          textReply(
            JSON.stringify({
              desc: "写入第二章场次",
              scenes: [
                {
                  source_chapters: [2],
                  title: "火烧草料场",
                  beats: [{ type: "action", content: "草料场外火光冲天。" }],
                },
              ],
            }),
          ),
        ]);
      }
      if (callCount === 2) {
        // Turn 2 inside draftChapters reads omitted chapter 1 via outputTool lookup AFTER chapter 2 was already drafted
        return mockJsonResponse([
          textReply(JSON.stringify({ lookup: "read_chapter", chapter_index: 1, desc: "回看第一章" })),
        ]);
      }
      if (bodyStr.includes("未包含在本次请求中")) {
        sawOmittedErrorInToolOutput = true;
      }
      return mockJsonResponse([
        textReply(
          JSON.stringify({
            desc: "写入第三章场次",
            scenes: [
              {
                source_chapters: [3],
                title: "雪夜上梁山",
                beats: [{ type: "action", content: "林冲提枪步入茫茫风雪。" }],
              },
            ],
          }),
        ),
      ]);
    }) as typeof fetch;

    const result = await runScreenplayAgent(req);
    assert.equal(sawOmittedErrorInToolOutput, true, "expected read_chapter on omitted chapter after draft write to return tool error");
    assert.ok(result.scenes.some((s) => s.title === "火烧草料场"));
    assert.ok(result.scenes.some((s) => s.title === "雪夜上梁山"));
  });

  it("settles sibling draftChapters workers on failure without throwing ERR_INVALID_STATE on SSE stream", async () => {
    const token = await createSignedToken(TEST_SECRET);
    const req = makeRequest({
      mode: "adapt",
      instruction: undefined,
      chapter_indexes: [2, 3],
      project: {
        ...makeProject(),
        scenes: [],
      },
    });

    let fetchIndex = 0;
    globalThis.fetch = (async (_url, init) => {
      fetchIndex++;
      if (fetchIndex === 1) {
        // First worker fails immediately with HTTP 500
        return new Response("upstream exploded", { status: 500 });
      }
      // Second worker lingers briefly and respects abort signal
      await new Promise<void>((resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
        const timer = setTimeout(resolve, 100);
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(signal.reason ?? new Error("aborted"));
        }, { once: true });
      });
      return mockJsonResponse([textReply("should never finish")]);
    }) as typeof fetch;

    const res = await postGenerate(
      new Request("https://studio.example.com/api/generate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(req),
      }),
    );

    assert.equal(res.status, 200);
    const events = parseSseEvents(await res.text());
    const errorIndex = events.findIndex((event) => event.type === "error");
    assert.ok(errorIndex >= 0, "expected SSE error event when worker fails");
    assert.equal(errorIndex, events.length - 1, "expected no SSE events after error event");
  });

  it("escalates runStreamWithHydration to 'all' on a second distinct omitted chapter while capping duplicate requests at 2 calls", async () => {
    const book = makeBook();
    const project = makeProject();
    const draft = { ...blankWorkspaceFormValues, title: "水浒节选", author: "施耐庵", style: "标准剧本" };
    const scoped = mapDraftToGenerateRequest(draft, book, {
      mode: "ask",
      project,
      chapter: 1,
      target: { kind: "project", label: "整部作品" },
    });
    scoped.project = project;
    scoped.instruction = "对比第二章和第三章";

    const retryHistory: Array<number[] | "all"> = [];
    let calls = 0;
    const { result, retried } = await runStreamWithHydration(scoped, {
      book,
      project,
      hasMutated: () => false,
      onRetry(_next, indexes) {
        retryHistory.push(indexes);
      },
      streamFn: async (activePayload) => {
        calls++;
        const ch2Omitted = activePayload.source.chapters[1]?.content_omitted;
        const ch3Omitted = activePayload.source.chapters[2]?.content_omitted;
        if (ch2Omitted) {
          throw new HttpError("需要第 2 章", { status: 409, code: "need_source", chapterIndexes: [2] });
        }
        if (ch3Omitted) {
          throw new HttpError("需要第 3 章", { status: 409, code: "need_source", chapterIndexes: [3] });
        }
        return {
          readOnly: true,
          agent: { turns: 1, toolCalls: 2, summary: "已对比第二章与第三章。" },
        };
      },
    });

    assert.equal(retried, true);
    assert.equal(calls, 3);
    assert.deepEqual(retryHistory, [[2], "all"]);
    assert.equal(result.agent.summary, "已对比第二章与第三章。");

    // Duplicate need_source for already-hydrated chapter [2] stops at 2 calls
    let dupCalls = 0;
    await assert.rejects(
      () =>
        runStreamWithHydration(scoped, {
          book,
          project,
          hasMutated: () => false,
          streamFn: async () => {
            dupCalls++;
            throw new HttpError("需要第 2 章", { status: 409, code: "need_source", chapterIndexes: [2] });
          },
        }),
      (err: unknown) => err instanceof HttpError && err.status === 409,
    );
    assert.equal(dupCalls, 2);
  });

  it("clears orphaned attempt-1 writers in live.start() so retry patches render cleanly", () => {
    const live = createLiveOutput();
    live.start(undefined, undefined, true);

    // Attempt 1 pushes patches then aborts/retries without calling complete("attempt_1")
    live.push({ type: "patch", id: "attempt_1", patch: { component: "activity", description: "首轮尝试" } });
    live.push({ type: "patch", id: "attempt_1", patch: { component: "scene", index: 0, fields: { title: "旧场景" } } });
    assert.equal(live.getSnapshot().description, "首轮尝试");
    assert.equal(live.getSnapshot().scenes?.[0]?.title, "旧场景");

    // Attempt 2 calls live.start(...)
    live.start(undefined, undefined, true);
    assert.equal(live.getSnapshot().description, undefined);
    assert.equal(live.getSnapshot().scenes, undefined);

    // Attempt 2 patches must paint immediately without being blocked by orphaned attempt_1 writer
    live.push({ type: "patch", id: "attempt_2", patch: { component: "activity", description: "补充章节后重试" } });
    live.push({ type: "patch", id: "attempt_2", patch: { component: "scene", index: 0, fields: { title: "新场景" } } });
    assert.equal(live.getSnapshot().description, "补充章节后重试");
    assert.equal(live.getSnapshot().scenes?.[0]?.title, "新场景");
  });
});

describe("Post-merge bugfix regressions (UI, helpers & components)", () => {
  it("handles omitted optional chapter.content safely in getSearchCorpus", () => {
    const corpus = getSearchCorpus(
      [
        { index: 1, title: "第一章 风雪", content_omitted: true },
        { index: 2, title: "第二章 纵火", content: "陆谦在草料场外纵火。" },
      ],
      null,
    );
    assert.equal(corpus.length, 2);
    assert.equal(corpus[0], "第一章风雪");
    assert.equal(corpus[1], "第二章纵火陆谦在草料场外纵火。");
  });

  it("prunes deleted entity positions in NodePositionStore.deletePosition", () => {
    const store = createNodePositionStore();
    const entities = [
      { id: "e1", type: "character", name: "林冲", properties: {} },
      { id: "e2", type: "character", name: "陆谦", properties: {} },
    ];
    store.setPositions(computeInitialLayout(entities, []));
    assert.equal(store.getPositionedIds().has("e1"), true);
    assert.ok(store.getCachedPositions().e1);

    let notified = 0;
    const unsub = store.subscribe(() => {
      notified++;
    });
    store.deletePosition("e1");
    unsub();

    assert.equal(notified, 1);
    assert.equal(store.getPosition("e1"), undefined);
    assert.equal(store.getPositionedIds().has("e1"), false);
    assert.equal(store.getCachedPositions().e1, undefined);
    assert.ok(store.getPosition("e2"));
  });

  it("renders visible children immediately in StatusRegion even when debounceMs > 0", () => {
    const html = renderToStaticMarkup(
      React.createElement(StatusRegion, { debounceMs: 500, className: "zoom-pill" }, "145%"),
    );
    assert.ok(html.includes('aria-hidden="true">145%</span>'), `expected immediate visible text in: ${html}`);
    assert.ok(html.includes('role="status"'), `expected sr-only live region in: ${html}`);
    assert.ok(html.includes("sr-only"), `expected sr-only class on debounced live announcement in: ${html}`);
  });

  it("renders PropertiesEditor safely with prototype-named keys and disables editing when running", () => {
    const live = createLiveOutput();
    const html = renderToStaticMarkup(
      React.createElement(
        DirectionContext.Provider,
        {
          value: {
            aim: () => {},
            running: true,
            reading: new Set<number>(),
            live,
          },
        },
        React.createElement(PropertiesEditor, {
          properties: { toString: "自定义值", weapon: "花枪" },
          onChange: () => {},
          owner: { kind: "entity", id: "ent_1", label: "林冲" },
        }),
      ),
    );
    assert.ok(html.includes("toString"), "expected prototype-named property key to render");
    assert.ok(html.includes("disabled"), "expected controls to be disabled while running=true");
  });

  it("renders AgentPanel safely when a conversation turn has an invalid NaN timestamp", () => {
    const live = createLiveOutput();
    const html = renderToStaticMarkup(
      React.createElement(AgentPanel, {
        conversation: [
          {
            time: Number.NaN,
            request: "测试问题",
            scope: "整部作品",
            mode: "ask",
            state: "done",
            reply: "正常回复",
            actions: [],
            sceneIds: [],
          },
        ],
        revisions: [],
        open: true,
        setOpen: () => {},
        historyPanelId: "history-panel",
        historyButtonRef: { current: null },
        doc: null,
        scope: "整部作品",
        unpin: () => {},
        focusRequest: 0,
        status: "",
        stream: [],
        live,
        undo: () => {},
        stop: () => {},
        inspect: () => {},
        submit: () => true,
        resetKey: 0,
      }),
    );
    assert.ok(html.includes("正常回复"));
    assert.equal(html.includes("Invalid Date"), false);
  });

  it("preserves key structural safeguards across ScriptStudio, StoryGraph, Workspace, BookReader, and workspace agent", () => {
    const root = path.resolve(import.meta.dirname, "..");
    const scriptStudio = fs.readFileSync(path.join(root, "src/components/script-studio.tsx"), "utf-8");
    const storyGraph = fs.readFileSync(path.join(root, "src/components/story-graph.tsx"), "utf-8");
    const agentClient = fs.readFileSync(path.join(root, "src/features/workspace/agent.ts"), "utf-8");
    const workspace = fs.readFileSync(path.join(root, "src/components/workspace.tsx"), "utf-8");
    const bookReader = fs.readFileSync(path.join(root, "src/components/book-reader.tsx"), "utf-8");

    assert.match(scriptStudio, /<SceneFormView[\s\S]*?key=\{currentScene\.id\}/);
    assert.match(scriptStudio, /runningRef\.current/);
    assert.match(storyGraph, /<SelectedNodePositionControls[\s\S]*?key=\{selectedEntity\.id\}/);
    assert.match(storyGraph, /getSvgMeetMetrics/);
    assert.doesNotMatch(storyGraph, /setPendingDelete\(\(current\)\s*=>\s*\{[\s\S]*?(removeEntity|removeRelation)/);
    assert.match(agentClient, /case "draft":\s*\{[\s\S]*?initialDocument\(activePayload\)/);
    assert.match(agentClient, /live\.clear\(\)/);
    assert.match(workspace, /writing=\{writing \|\| \(view === "text" && !formats\)\}/);
    assert.match(bookReader, /sharedSimplifiedQueryCache/);
  });
});

describe("Post-PR #41-#51 bugfix regressions", () => {
  const originalFetch = globalThis.fetch;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    resetRateLimitStateForTests();
    for (const key of [
      "SCRIPTFORGE_AUTH_SECRET",
      "SCRIPTFORGE_ALLOWED_ORIGINS",
      "SCRIPTFORGE_TRUSTED_PROXY",
      "SCRIPTFORGE_RATE_LIMIT_MAX",
      "SCRIPTFORGE_RATE_LIMIT_WINDOW_MS",
      "SCRIPTFORGE_MAX_CONCURRENT_STREAMS",
      "SCRIPTFORGE_GLOBAL_RATE_LIMIT_MAX",
      "SCRIPTFORGE_GLOBAL_MAX_CONCURRENT_STREAMS",
      "REQUEST_TIMEOUT_MS",
      "OPENAI_BASE_URL",
      "OPENAI_MODEL",
      "OPENAI_API_KEY",
    ]) {
      savedEnv[key] = process.env[key];
    }

    process.env.SCRIPTFORGE_AUTH_SECRET = TEST_SECRET;
    process.env.SCRIPTFORGE_ALLOWED_ORIGINS = "https://studio.example.com";
    process.env.OPENAI_BASE_URL = TEST_BASE_URL;
    process.env.OPENAI_MODEL = "mock-model";
    process.env.OPENAI_API_KEY = "sk-test";
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    resetRateLimitStateForTests();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("extracts @appica/ui-react imports accurately via AST across import type and barrel imports", () => {
    const afterImportType = `
      import type { ReactNode } from "react";
      import { buttonVariants } from "@appica/ui-react/button";
      const pattern = /[\\\\/:*?"<>|]+/g;
    `;
    const res1 = extractAppicaImports(afterImportType);
    assert.deepEqual([...res1.subpaths], ["button"]);

    const barrelAfterReact = `
      import { useState } from "react";
      import { Dialog } from "@appica/ui-react";
    `;
    const res2 = extractAppicaImports(barrelAfterReact);
    assert.deepEqual([...res2.barrelSymbols], ["Dialog"]);
    assert.equal(res2.hasNamespaceBarrelImport, false);

    const typeOnlyAfterValue = `
      import { useState } from "react";
      import type { BadgeProps } from "@appica/ui-react/badge";
    `;
    const res3 = extractAppicaImports(typeOnlyAfterValue);
    assert.deepEqual([...res3.subpaths], []);

    // Verify real repository files previously dropped by cross-statement regex
    const root = path.resolve(import.meta.dirname, "..");
    assert.ok(extractAppicaImports(fs.readFileSync(path.join(root, "src/components/chip.tsx"), "utf-8")).subpaths.has("button"));
    assert.ok(extractAppicaImports(fs.readFileSync(path.join(root, "src/components/skip-link.tsx"), "utf-8")).subpaths.has("button"));
    assert.ok(extractAppicaImports(fs.readFileSync(path.join(root, "src/components/providers.tsx"), "utf-8")).subpaths.has("providers/theme-provider"));
  });

  it("reuses valid non-expiring sf_session cookie on POST /api/auth/session even when Authorization Bearer header is also present", async () => {
    const cookieToken = await createSignedToken(TEST_SECRET);
    const bearerToken = await createSignedToken(TEST_SECRET);
    const cookiePayload = await verifySignedToken(cookieToken, TEST_SECRET);
    assert.ok(cookiePayload);

    const res = await postSession(
      new Request("https://studio.example.com/api/auth/session", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
          Authorization: `Bearer ${bearerToken}`,
          Cookie: `sf_session=${cookieToken}`,
        },
        body: JSON.stringify({ token: TEST_SECRET }),
      }),
    );
    assert.equal(res.status, 200);
    const setCookie = res.headers.get("set-cookie") ?? "";
    const match = /^sf_session=([^;]+)/.exec(setCookie);
    assert.ok(match, "expected Set-Cookie with sf_session");
    const issuedPayload = await verifySignedToken(match[1], TEST_SECRET);
    assert.equal(issuedPayload?.jti, cookiePayload.jti);
  });

  it("protects gen-global aggregate ceiling from unauthenticated /api/auth/session floods", async () => {
    process.env.SCRIPTFORGE_TRUSTED_PROXY = "cloudflare";
    process.env.SCRIPTFORGE_RATE_LIMIT_MAX = "5";
    process.env.SCRIPTFORGE_GLOBAL_RATE_LIMIT_MAX = "1";
    globalThis.fetch = (async () => mockJsonResponse([textReply("ok")])) as typeof fetch;

    const token1 = await createSignedToken(TEST_SECRET);
    const token2 = await createSignedToken(TEST_SECRET);

    const res1 = await postGenerate(
      new Request("https://studio.example.com/api/generate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
          Authorization: `Bearer ${token1}`,
          "CF-Connecting-IP": "198.51.100.1",
        },
        body: JSON.stringify(makeRequest({ mode: "ask", instruction: "测试全局上限" })),
      }),
    );
    assert.equal(res1.status, 200);

    // Flood /api/auth/session past MAX_TRACKED_CLIENTS
    for (let i = 0; i < MAX_TRACKED_CLIENTS + 20; i++) {
      const authRes = await postSession(
        new Request("https://studio.example.com/api/auth/session", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://studio.example.com",
            "Sec-Fetch-Site": "same-origin",
            "CF-Connecting-IP": `global-flood-${i}`,
          },
          body: JSON.stringify({ token: "wrong" }),
        }),
      );
      assert.equal(authRes.status, 401);
    }

    // Another session from another IP must STILL be rejected by gen-global (429)
    const res2 = await postGenerate(
      new Request("https://studio.example.com/api/generate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
          Authorization: `Bearer ${token2}`,
          "CF-Connecting-IP": "198.51.100.2",
        },
        body: JSON.stringify(makeRequest({ mode: "ask", instruction: "测试全局上限 2" })),
      }),
    );
    assert.equal(res2.status, 429);
  });

  it("emits timeout error event and releases concurrency slots when SSE stream resolves after timeout", async () => {
    process.env.SCRIPTFORGE_MAX_CONCURRENT_STREAMS = "1";
    process.env.SCRIPTFORGE_GLOBAL_MAX_CONCURRENT_STREAMS = "1";
    process.env.REQUEST_TIMEOUT_MS = "30";
    const token = await createSignedToken(TEST_SECRET);

    // Ignore abort signal and resolve slightly after the 30ms timeout to simulate resolution racing with timeout
    globalThis.fetch = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return mockJsonResponse([textReply("迟到的回复")]);
    }) as typeof fetch;

    const timedOutRes = await postGenerate(
      new Request("https://studio.example.com/api/generate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(makeRequest({ mode: "ask", instruction: "触发超时竞态" })),
      }),
    );
    assert.equal(timedOutRes.status, 200);
    const events = parseSseEvents(await timedOutRes.text());
    assert.ok(events.some((event) => event.type === "error" && event.message.includes("超时")));

    // Next request must succeed with 200 (proving global and per-session concurrency slots were released)
    process.env.REQUEST_TIMEOUT_MS = "5000";
    globalThis.fetch = (async () => mockJsonResponse([textReply("恢复正常")])) as typeof fetch;
    const followUp = await postGenerate(
      new Request("https://studio.example.com/api/generate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://studio.example.com",
          "Sec-Fetch-Site": "same-origin",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(makeRequest({ mode: "ask", instruction: "验证并发槽位释放" })),
      }),
    );
    assert.equal(followUp.status, 200);
  });

  it("deletes legacy IndexedDB 'draft' key on initial split saveWorkspace migration", async () => {
    const store = new Map<string, unknown>([
      ["draft", { ...blankWorkspaceFormValues, title: "旧书", rawText: "旧副本正文" }],
    ]);
    const deleted: string[] = [];
    const backend = {
      getMany: async (keys: string[]) => keys.map((key) => store.get(key)),
      setMany: async (entries: [string, unknown][]) => {
        for (const [key, value] of entries) store.set(key, value);
      },
      del: async (key: string) => {
        deleted.push(key);
        store.delete(key);
      },
    };
    const snap: Snapshot = {
      draft: { ...blankWorkspaceFormValues, title: "新书", rawText: "新正文" },
      document: null,
      original: null,
      rawEdit: null,
      chapter: 1,
      scene: null,
      reading: true,
      conversation: [],
      revisions: [],
      undo: null,
    };

    await saveWorkspace(snap, null, backend);
    assert.deepEqual(deleted, ["draft"]);
    assert.equal(store.has("draft"), false);
    assert.equal(store.get("rawText"), "新正文");
  });

  it("tears down worker and fails over all concurrent pending requests when postMessage throws", async () => {
    let terminated = 0;
    let removedListeners = 0;
    let postCalls = 0;
    const mockWorker = {
      addEventListener: () => {},
      removeEventListener: () => {
        removedListeners++;
      },
      terminate: () => {
        terminated++;
      },
      postMessage: () => {
        postCalls++;
        if (postCalls === 2) {
          throw new Error("DataCloneError / worker dead");
        }
      },
    };

    const client = createBookSearchClient({
      createWorker: () => mockWorker,
      loadFallbackSimplifier: async () => (text) => text.replace(/臺/g, "台"),
    });

    const chapters = [{ index: 1, title: "第一章", content: "臺北夜雨" }];
    const corpusPromise = client.indexCorpus(chapters);
    const queryPromise = client.normalizeQuery("臺北");

    const [corpus, term] = await Promise.all([corpusPromise, queryPromise]);
    assert.equal(terminated, 1);
    assert.ok(removedListeners >= 2);
    assert.deepEqual(corpus, ["第一章台北夜雨"]);
    assert.equal(term, "台北");
    client.dispose();
  });

  it("clears bubble on pointerdown and recovers dragging state on window blur and pointercancel", () => {
    const docListeners = new Map<string, Set<EventListener>>();
    const winListeners = new Map<string, Set<EventListener>>();
    const rafQueue: Array<() => void> = [];
    const add = (map: Map<string, Set<EventListener>>, type: string, fn: EventListener) => {
      let set = map.get(type);
      if (!set) {
        set = new Set();
        map.set(type, set);
      }
      set.add(fn);
    };
    const remove = (map: Map<string, Set<EventListener>>, type: string, fn: EventListener) => {
      map.get(type)?.delete(fn);
    };
    const dispatch = (map: Map<string, Set<EventListener>>, type: string, event: unknown = {}) => {
      for (const fn of map.get(type) ?? []) fn(event as Event);
    };

    const fakeMain = { closest: (sel: string) => (sel === "main" ? fakeMain : null) };
    let currentBubble: SelectionBubble | undefined = {
      left: 10,
      top: 10,
      target: { kind: "source", label: "旧选区", excerpt: "旧文本" },
    };
    let measuredBubble: SelectionBubble | undefined = {
      left: 20,
      top: 20,
      target: { kind: "source", label: "新选区", excerpt: "新文本" },
    };

    const getCurrentBubble = (): SelectionBubble | undefined => currentBubble;
    const detach = attachSelectionListeners({
      doc: {
        addEventListener: (type: string, fn: EventListener) => add(docListeners, type, fn),
        removeEventListener: (type: string, fn: EventListener) => remove(docListeners, type, fn),
        querySelector: () => null,
      } as unknown as Document,
      win: {
        addEventListener: (type: string, fn: EventListener) => add(winListeners, type, fn),
        removeEventListener: (type: string, fn: EventListener) => remove(winListeners, type, fn),
        requestAnimationFrame: (cb: () => void) => rafQueue.push(cb),
        cancelAnimationFrame: () => {},
      } as unknown as Window,
      chapterIndex: buildChapterSourceIndex("", makeBook(), 1),
      scope: { kind: "source", label: "第一章" },
      aim: () => {},
      getBubble: getCurrentBubble,
      setBubble: (next) => {
        currentBubble = next;
      },
      measure: () => measuredBubble,
    });

    // 1. pointerdown inside main immediately clears stale bubble
    dispatch(docListeners, "pointerdown", { button: 0, target: fakeMain });
    assert.equal(getCurrentBubble(), undefined);

    // 2. window blur (pointer released outside window) resets dragging and schedules re-sync
    dispatch(winListeners, "blur");
    assert.ok(rafQueue.length > 0);
    while (rafQueue.length) rafQueue.shift()?.();
    assert.equal(getCurrentBubble()?.target.excerpt, "新文本");

    // 3. pointerdown then pointercancel clears stale bubble and re-syncs instead of freezing stale state
    measuredBubble = undefined;
    dispatch(docListeners, "pointerdown", { button: 0, target: fakeMain });
    assert.equal(getCurrentBubble(), undefined);
    dispatch(winListeners, "pointercancel");
    while (rafQueue.length) rafQueue.shift()?.();
    assert.equal(getCurrentBubble(), undefined);

    // 4. Subsequent selectionchange works (dragging is not stuck)
    measuredBubble = { left: 30, top: 30, target: { kind: "source", label: "恢复后", excerpt: "恢复文本" } };
    dispatch(docListeners, "selectionchange");
    while (rafQueue.length) rafQueue.shift()?.();
    assert.equal(getCurrentBubble()?.target.excerpt, "恢复文本");

    detach();
  });
});

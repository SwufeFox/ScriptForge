import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { POST as postGenerate } from "../app/api/generate/route";
import { createLiveOutput } from "../src/features/workspace/live-output";
import { createSignedToken } from "../src/server/auth";
import { componentStream } from "../src/server/component-stream";
import { resetRateLimitStateForTests } from "../src/server/request-guard";
import { createSseCoalescer } from "../src/server/sse-coalescer";
import type { AgentStreamEvent } from "../src/types/api";
import type { ScreenplayDocument } from "../src/types/screenplay";

const encoder = new TextEncoder();

function makeDoc(): ScreenplayDocument {
  return {
    version: "1.0",
    source: { title: "雾港回声", author: "测试", language: "zh-CN", chapter_count: 2, chapters: [] },
    adaptation: { style: "悬疑", audience: "通用", notes: [] },
    entities: [
      { id: "loc_harbor", type: "location", name: "雾港老码头", properties: {} },
      { id: "ent_linwu", type: "character", name: "林雾", properties: {} },
      { id: "ent_chen", type: "character", name: "陈屿", properties: {} },
    ],
    relations: [],
    scenes: [],
  };
}

function wireBytesFor(events: AgentStreamEvent[]): number {
  let bytes = 0;
  for (const event of events) {
    bytes += encoder.encode(`data: ${JSON.stringify(event)}\n\n`).byteLength;
  }
  return bytes;
}

function buildWriteScenesPayload(sceneCount: number, beatsPerScene: number): string {
  const scenes = Array.from({ length: sceneCount }, (_, s) => ({
    source_chapters: [s + 1],
    title: `第${s + 1}场 雾港码头夜色`,
    slugline: { location: "雾港老码头", location_id: "loc_harbor", time: "深夜" },
    summary: `第${s + 1}场潮水退去后，林雾在灯塔下方发现了生锈的铁箱与残缺日志。`,
    objective: `决定是否在第${s + 1}场打开铁箱并隐瞒线索`,
    beats: Array.from({ length: beatsPerScene }, (_, b) =>
      b % 2 === 0
        ? {
            type: "action",
            content: `雾气顺着第${s + 1}场第${b + 1}拍的石阶缓缓翻涌上来，铁链在潮声里发出低沉摩擦声。`,
          }
        : {
            type: "dialogue",
            speaker: "林雾",
            entity_id: "ent_linwu",
            content: `别再往前走了，第${s + 1}场第${b + 1}拍这里藏着当年失踪船员留下的记号。`,
          },
    ),
  }));
  return JSON.stringify({ desc: "撰写雾港回声初稿场景", scenes });
}

function parseSseFrames(raw: string): AgentStreamEvent[] {
  const events: AgentStreamEvent[] = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const dataLines = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart());
    if (dataLines.length === 0) continue;
    events.push(JSON.parse(dataLines.join("\n")) as AgentStreamEvent);
  }
  return events;
}

describe("createSseCoalescer replay equivalence and semantics", () => {
  it("produces identical createLiveOutput snapshots across 1, 4, 6, and 8-char chunks for write_scenes, upsert_scene, edit_beat, activity, and answer", () => {
    const doc = makeDoc();
    const cases: {
      name: string;
      toolName?: string;
      payload?: string;
      answerText?: string;
      target?: { kind: "beat"; label: string; id: string; beat: number };
    }[] = [
      {
        name: "write_scenes",
        toolName: "write_scenes",
        payload: JSON.stringify({
          desc: "撰写雾港第一场与第二场",
          scenes: [
            {
              source_chapters: [1],
              title: "雾港码头夜色",
              slugline: { location: "码头", location_id: "loc_harbor", time: "深夜" },
              summary: "潮水退去后发现铁箱",
              objective: "决定是否打开铁箱",
              beats: [
                { type: "action", content: "雾气顺着堤坝翻涌上来，海风刺骨。" },
                { type: "dialogue", speaker: "林", entity_id: "ent_linwu", content: "快退后！这里有陷阱😀" },
              ],
            },
            {
              source_chapters: [2],
              title: "灯塔值班室",
              slugline: { location: "灯塔", time: "凌晨" },
              summary: "陈屿翻出旧航海日志",
              objective: "核对失踪日期",
              beats: [
                { type: "dialogue", speaker: "陈屿", entity_id: "ent_chen", content: "那艘船三年前就该沉了。" },
              ],
            },
          ],
        }),
      },
      {
        name: "upsert_scene",
        toolName: "upsert_scene",
        payload: JSON.stringify({
          desc: "更新第一场内容",
          id: "scene_1",
          source_chapters: [1],
          title: "雾港码头重逢",
          slugline: { location: "老码头", location_id: "loc_harbor", time: "黎明" },
          summary: "两人在晨雾中交换证据",
          objective: "达成暂时合作",
          beats: [
            { type: "action", content: "远处的汽笛划破雾层。" },
            { type: "dialogue", speaker: "林雾", entity_id: "ent_linwu", content: "把日志给我看一眼。" },
          ],
        }),
      },
      {
        name: "edit_beat",
        toolName: "edit_beat",
        target: { kind: "beat", label: "第1场 第2拍", id: "scene_1", beat: 1 },
        payload: JSON.stringify({
          desc: "润色林雾的台词",
          id: "scene_1",
          content: "别再往前一步，潮水马上就要漫过堤坝了！",
        }),
      },
      {
        name: "activity",
        toolName: "read_manuscript",
        payload: JSON.stringify({
          desc: "正在通读第一章并提取关键人物线索与时间线信息",
        }),
      },
      {
        name: "answer",
        answerText: "雾港回声围绕林雾与陈屿在雾港老码头发现的铁箱展开，逐步揭示三年前失踪船只的真相。",
      },
    ];

    for (const testCase of cases) {
      for (const chunkSize of [1, 4, 6, 8]) {
        const unbatchedLive = createLiveOutput();
        const coalescedLive = createLiveOutput();
        unbatchedLive.start(testCase.target, doc, true);
        coalescedLive.start(testCase.target, doc, true);

        const unbatchedEvents: AgentStreamEvent[] = [];
        const coalescedEvents: AgentStreamEvent[] = [];
        const coalescer = createSseCoalescer((event) => coalescedEvents.push(event));

        if (testCase.answerText !== undefined) {
          for (let i = 0; i < testCase.answerText.length; i += chunkSize) {
            const ev: AgentStreamEvent = { type: "answer", delta: testCase.answerText.slice(i, i + chunkSize) };
            unbatchedEvents.push(ev);
            coalescer.push(ev);
          }
        } else {
          const stream = componentStream("call_eq", testCase.toolName!, (event) => {
            unbatchedEvents.push(event);
            coalescer.push(event);
          });
          for (let i = 0; i < testCase.payload!.length; i += chunkSize) {
            stream.push(testCase.payload!.slice(i, i + chunkSize));
          }
        }
        coalescer.flush();
        coalescer.cancel();

        for (const ev of unbatchedEvents) {
          if (ev.type === "patch" || ev.type === "answer") unbatchedLive.push(ev);
        }
        for (const ev of coalescedEvents) {
          if (ev.type === "patch" || ev.type === "answer") coalescedLive.push(ev);
        }

        assert.deepStrictEqual(
          coalescedLive.getSnapshot(),
          unbatchedLive.getSnapshot(),
          `snapshot mismatch for ${testCase.name} at chunkSize=${chunkSize}`,
        );
      }
    }
  });

  it("preserves exact append semantics on conflicts (append->replace and initial->append for missing key)", () => {
    const emitted: AgentStreamEvent[] = [];
    const coalescer = createSseCoalescer((event) => emitted.push(event), {
      flushIntervalMs: 50,
      maxBatchPerTarget: 8,
      maxPendingUpdates: 32,
    });

    // 1. append: true followed by replacement (append omitted) must flush first
    coalescer.push({ type: "patch", id: "c1", patch: { component: "activity", description: "片段A", append: true } });
    coalescer.push({ type: "patch", id: "c1", patch: { component: "activity", description: "片段B", append: true } });
    coalescer.push({ type: "patch", id: "c1", patch: { component: "activity", description: "重置描述" } });
    coalescer.flush();

    assert.deepStrictEqual(emitted, [
      { type: "patch", id: "c1", patch: { component: "activity", description: "片段A片段B", append: true } },
      { type: "patch", id: "c1", patch: { component: "activity", description: "重置描述" } },
    ]);

    emitted.length = 0;

    // 2. Initial patch followed by append: true for a key already in buffer merges into initial patch
    coalescer.push({ type: "patch", id: "c2", patch: { component: "beat", scene: 0, index: 0, fields: { content: "你好" } } });
    coalescer.push({ type: "patch", id: "c2", patch: { component: "beat", scene: 0, index: 0, fields: { content: "世界" }, append: true } });
    // 3. Then append: true for a key NOT in buffer (speaker) must flush the buffered initial patch first
    coalescer.push({
      type: "patch",
      id: "c2",
      patch: { component: "beat", scene: 0, index: 0, fields: { speaker: "雾", content: "！" }, append: true },
    });
    coalescer.flush();
    coalescer.cancel();

    assert.deepStrictEqual(emitted, [
      { type: "patch", id: "c2", patch: { component: "beat", scene: 0, index: 0, fields: { content: "你好世界" } } },
      { type: "patch", id: "c2", patch: { component: "beat", scene: 0, index: 0, fields: { speaker: "雾", content: "！" }, append: true } },
    ]);
  });

  it("flushes buffered events via timer within 50ms and cancels pending timer cleanly on cancel()", async () => {
    const emitted: AgentStreamEvent[] = [];
    const coalescer = createSseCoalescer((event) => emitted.push(event), {
      flushIntervalMs: 25,
      maxBatchPerTarget: 8,
      maxPendingUpdates: 32,
    });

    coalescer.push({ type: "answer", delta: "第" });
    coalescer.push({ type: "answer", delta: "一句" });
    assert.equal(emitted.length, 0);

    await new Promise((r) => setTimeout(r, 45));
    assert.deepStrictEqual(emitted, [{ type: "answer", delta: "第一句" }]);

    // Now buffer another event and cancel immediately; nothing should be emitted after timer window
    emitted.length = 0;
    coalescer.push({ type: "answer", delta: "不应发出" });
    coalescer.cancel();
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(emitted.length, 0);

    // Subsequent pushes after cancel are ignored
    coalescer.push({ type: "answer", delta: "忽略" });
    coalescer.push({ type: "done", response: { agent: { turns: 1, toolCalls: 0, summary: "" } } });
    assert.equal(emitted.length, 0);
  });

  it("preserves per-worker state, first-seen target order, and strict barrier ordering across 4 concurrent workers", () => {
    const doc = makeDoc();
    const unbatchedEvents: AgentStreamEvent[] = [];
    const coalescedEvents: AgentStreamEvent[] = [];
    const coalescer = createSseCoalescer((event) => coalescedEvents.push(event));

    const emitBoth = (event: AgentStreamEvent) => {
      unbatchedEvents.push(event);
      coalescer.push(event);
    };

    const payloads = Array.from({ length: 4 }, (_, w) =>
      JSON.stringify({
        desc: `工作线程${w + 1}编写第${w + 1}章`,
        scenes: [
          {
            source_chapters: [w + 1],
            title: `工人${w + 1}场景`,
            slugline: { location: "老码头", location_id: "loc_harbor", time: "夜" },
            summary: `工人${w + 1}摘要`,
            objective: `工人${w + 1}目标`,
            beats: [
              { type: "action", content: `工人${w + 1}动作描写内容。` },
              { type: "dialogue", speaker: "林雾", entity_id: "ent_linwu", content: `工人${w + 1}台词内容！` },
            ],
          },
        ],
      }),
    );

    const workers = payloads.map((_, w) => componentStream(`worker_${w + 1}`, "write_scenes", emitBoth));
    const maxLen = Math.max(...payloads.map((p) => p.length));
    let discardedWorker2 = false;

    for (let offset = 0; offset < maxLen; offset += 5) {
      for (let w = 0; w < 4; w++) {
        if (w === 1 && discardedWorker2) continue;
        const slice = payloads[w].slice(offset, offset + 5);
        if (slice) workers[w].push(slice);
      }
      // Mid-stream barrier: discard worker 2 and emit a draft progress event
      if (!discardedWorker2 && offset >= 40) {
        discardedWorker2 = true;
        workers[1].discard();
        emitBoth({
          type: "draft",
          changes: { entities: [], relations: [], scenes: [] },
          deferred: [{ index: 2, reason: "retry" }],
          completed: 1,
          total: 4,
        });
      }
    }

    emitBoth({ type: "done", response: { agent: { turns: 1, toolCalls: 4, summary: "完成" } } });
    coalescer.cancel();

    // Verify barrier ordering: tool_discard comes before draft, draft comes before done,
    // and no worker_2 patches appear after tool_discard.
    const discardIdx = coalescedEvents.findIndex((e) => e.type === "tool_discard" && e.id === "worker_2");
    const draftIdx = coalescedEvents.findIndex((e) => e.type === "draft");
    const doneIdx = coalescedEvents.findIndex((e) => e.type === "done");
    assert.ok(discardIdx > 0, "expected tool_discard event");
    assert.equal(draftIdx, discardIdx + 1, "expected draft immediately after tool_discard");
    assert.equal(doneIdx, coalescedEvents.length - 1, "expected done as final event");
    assert.ok(
      coalescedEvents.slice(discardIdx + 1).every((e) => !(e.type === "patch" && e.id === "worker_2")),
      "no worker_2 patches may appear after tool_discard barrier",
    );

    // Replay into createLiveOutput for each surviving worker and compare against unbatched
    const replay = (events: AgentStreamEvent[]) => {
      const live = createLiveOutput();
      live.start(undefined, doc, true);
      const snapshots: Record<string, ReturnType<typeof live.getSnapshot>> = {};
      for (const ev of events) {
        if (ev.type === "patch" || ev.type === "answer") live.push(ev);
        else if (ev.type === "tool_discard") live.complete(ev.id);
      }
      for (const id of ["worker_1", "worker_3", "worker_4"]) {
        snapshots[id] = structuredClone(live.getSnapshot());
        live.complete(id);
      }
      return snapshots;
    };

    assert.deepStrictEqual(replay(coalescedEvents), replay(unbatchedEvents));
    assert.ok(coalescedEvents.length < unbatchedEvents.length * 0.35, "expected substantial frame reduction across 4 workers");
  });

  it("meets frame count and wire byte reduction thresholds on 5x10 write_scenes and 1980-char answer workloads", () => {
    const wsPayload = buildWriteScenesPayload(5, 10);
    const wsUnbatched: AgentStreamEvent[] = [];
    const wsCoalesced: AgentStreamEvent[] = [];
    const wsCoalescer = createSseCoalescer((e) => wsCoalesced.push(e));
    const wsStream = componentStream("call_bench_ws", "write_scenes", (e) => {
      wsUnbatched.push(e);
      wsCoalescer.push(e);
    });
    for (let i = 0; i < wsPayload.length; i += 8) {
      wsStream.push(wsPayload.slice(i, i + 8));
    }
    wsCoalescer.flush();
    wsCoalescer.cancel();

    const wsBaseBytes = wireBytesFor(wsUnbatched);
    const wsCoalBytes = wireBytesFor(wsCoalesced);
    const wsFrameReduction = (wsUnbatched.length - wsCoalesced.length) / wsUnbatched.length;
    const wsByteReduction = (wsBaseBytes - wsCoalBytes) / wsBaseBytes;

    assert.ok(
      wsFrameReduction >= 0.75,
      `expected >=75% write_scenes frame reduction, got ${(wsFrameReduction * 100).toFixed(1)}% (${wsUnbatched.length} -> ${wsCoalesced.length})`,
    );
    assert.ok(
      wsByteReduction >= 0.65,
      `expected >=65% write_scenes wire byte reduction, got ${(wsByteReduction * 100).toFixed(1)}% (${wsBaseBytes} -> ${wsCoalBytes})`,
    );

    // 1,980-char answer workload in 4-char chunks
    const unit = "雾港码头夜色深沉，林雾站在灯塔下回想失踪船员的线索，潮水拍打石阶发出低沉回响。";
    const answerText = unit.repeat(Math.ceil(1980 / unit.length)).slice(0, 1980);
    const ansUnbatched: AgentStreamEvent[] = [];
    const ansCoalesced: AgentStreamEvent[] = [];
    const ansCoalescer = createSseCoalescer((e) => ansCoalesced.push(e));
    for (let i = 0; i < answerText.length; i += 4) {
      const ev: AgentStreamEvent = { type: "answer", delta: answerText.slice(i, i + 4) };
      ansUnbatched.push(ev);
      ansCoalescer.push(ev);
    }
    ansCoalescer.flush();
    ansCoalescer.cancel();

    const ansBaseBytes = wireBytesFor(ansUnbatched);
    const ansCoalBytes = wireBytesFor(ansCoalesced);
    const ansFrameReduction = (ansUnbatched.length - ansCoalesced.length) / ansUnbatched.length;
    const ansByteReduction = (ansBaseBytes - ansCoalBytes) / ansBaseBytes;

    assert.equal(
      ansCoalesced.map((e) => (e.type === "answer" ? e.delta : "")).join(""),
      answerText,
    );
    assert.ok(
      ansFrameReduction >= 0.80,
      `expected >=80% answer frame reduction, got ${(ansFrameReduction * 100).toFixed(1)}% (${ansUnbatched.length} -> ${ansCoalesced.length})`,
    );
    assert.ok(
      ansByteReduction >= 0.60,
      `expected >=60% answer wire byte reduction, got ${(ansByteReduction * 100).toFixed(1)}% (${ansBaseBytes} -> ${ansCoalBytes})`,
    );
  });
});

describe("POST /api/generate SSE coalescing and lifecycle integration", () => {
  const TEST_SECRET = "sse-coalescer-test-secret-123456";
  const TEST_BASE_URL = "https://mock-sse-llm.internal/v1";
  const originalFetch = globalThis.fetch;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    resetRateLimitStateForTests();
    for (const key of [
      "SCRIPTFORGE_AUTH_SECRET",
      "SCRIPTFORGE_ALLOWED_ORIGINS",
      "SCRIPTFORGE_MAX_CONCURRENT_STREAMS",
      "REQUEST_TIMEOUT_MS",
      "OPENAI_BASE_URL",
      "OPENAI_MODEL",
      "OPENAI_API_KEY",
    ]) {
      savedEnv[key] = process.env[key];
    }
    process.env.SCRIPTFORGE_AUTH_SECRET = TEST_SECRET;
    process.env.SCRIPTFORGE_ALLOWED_ORIGINS = "https://studio.example.com";
    process.env.SCRIPTFORGE_MAX_CONCURRENT_STREAMS = "2";
    delete process.env.REQUEST_TIMEOUT_MS;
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

  async function makeSseRequest(signal?: AbortSignal): Promise<Request> {
    const token = await createSignedToken(TEST_SECRET);
    return new Request("https://studio.example.com/api/generate", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        Origin: "https://studio.example.com",
        "Sec-Fetch-Site": "same-origin",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        mode: "ask",
        instruction: "总结这段文本",
        source: {
          title: "雾港回声",
          author: "测试",
          raw_text: "第一章 雾港\n\n雾色笼罩着老码头。",
          chapters: [],
        },
        adaptation: { style: "悬疑", audience: "通用", notes: [] },
      }),
      signal,
    });
  }

  it("coalesces streaming answer deltas in POST /api/generate SSE responses and bounds frame count and wire bytes", async () => {
    const unit = "雾港码头夜色深沉，林雾站在灯塔下回想失踪船员的线索，潮水拍打石阶发出低沉回响。";
    const answerText = unit.repeat(Math.ceil(1980 / unit.length)).slice(0, 1980);
    const chunks: string[] = [];
    for (let i = 0; i < answerText.length; i += 4) {
      chunks.push(answerText.slice(i, i + 4));
    }

    globalThis.fetch = (async () => {
      const upstream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const delta of chunks) {
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ type: "response.output_text.delta", delta })}\n\n`),
            );
          }
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                type: "response.completed",
                response: {
                  id: "resp_stream_1",
                  status: "completed",
                  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: answerText }] }],
                  usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
                },
              })}\n\n`,
            ),
          );
          controller.close();
        },
      });
      return new Response(upstream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }) as typeof fetch;

    const res = await postGenerate(await makeSseRequest());
    assert.equal(res.status, 200);
    const rawSse = await res.text();
    const events = parseSseFrames(rawSse);

    const answerEvents = events.filter((e): e is Extract<AgentStreamEvent, { type: "answer" }> => e.type === "answer");
    const reconstructed = answerEvents.map((e) => e.delta).join("");
    assert.equal(reconstructed, answerText);
    assert.equal(events.at(-1)?.type, "done");

    // Unbatched would emit 495 answer frames (~23,760 wire bytes). Coalesced must be <= 20% frames and <= 40% bytes.
    const baselineBytes = wireBytesFor(chunks.map((delta) => ({ type: "answer", delta })));
    const coalescedBytes = wireBytesFor(answerEvents);
    assert.ok(
      answerEvents.length <= Math.ceil(chunks.length * 0.2),
      `expected coalesced answer frames (${answerEvents.length}) <= ${Math.ceil(chunks.length * 0.2)} (baseline ${chunks.length})`,
    );
    assert.ok(
      coalescedBytes <= Math.ceil(baselineBytes * 0.4),
      `expected coalesced answer wire bytes (${coalescedBytes}) <= ${Math.ceil(baselineBytes * 0.4)} (baseline ${baselineBytes})`,
    );
  });

  it("cancels pending flush timer cleanly when client cancels stream mid-flight without enqueuing after close", async () => {
    let upstreamCancelled = false;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const upstream = new ReadableStream<Uint8Array>({
        start(controller) {
          // Emit 2 deltas (below batch cap of 8 so they stay buffered in coalescer with a 50ms timer)
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "缓冲" })}\n\n`));
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "中…" })}\n\n`));
          init?.signal?.addEventListener("abort", () => {
            upstreamCancelled = true;
            try { controller.close(); } catch { /* already closed */ }
          });
        },
      });
      return new Response(upstream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }) as typeof fetch;

    const res = await postGenerate(await makeSseRequest());
    assert.equal(res.status, 200);
    assert.ok(res.body);

    // Wait briefly so deltas enter coalescer buffer, then cancel stream before 50ms flush fires
    await new Promise((r) => setTimeout(r, 10));
    await res.body.cancel();

    // Wait past the 50ms flush interval to ensure no unhandled timer error or late enqueue occurs
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(upstreamCancelled, true);
  });

  it("cancels buffered patches on request timeout, emits timeout error event, and releases guard", async () => {
    process.env.REQUEST_TIMEOUT_MS = "40";
    process.env.SCRIPTFORGE_MAX_CONCURRENT_STREAMS = "1";

    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const upstream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "未刷新" })}\n\n`));
          init?.signal?.addEventListener("abort", () => {
            controller.error(new DOMException("Aborted", "AbortError"));
          });
        },
      });
      return new Response(upstream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }) as typeof fetch;

    const res = await postGenerate(await makeSseRequest());
    assert.equal(res.status, 200);
    const rawSse = await res.text();
    const events = parseSseFrames(rawSse);

    assert.ok(
      events.some((e) => e.type === "error" && e.message.includes("超时")),
      `expected timeout error event, got ${JSON.stringify(events)}`,
    );

    // Guard slot was released cleanly, so a subsequent request is not blocked by 429
    delete process.env.REQUEST_TIMEOUT_MS;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          id: "resp_after_timeout",
          status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "恢复正常" }] }],
          usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch;

    const followUp = await postGenerate(await makeSseRequest());
    assert.equal(followUp.status, 200);
    await followUp.text();
  });
});

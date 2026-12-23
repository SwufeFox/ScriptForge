import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { POST as postGenerate } from "../app/api/generate/route";
import { createSignedToken } from "../src/server/auth";
import { generateScreenplay, shouldIncludeStreamScreenplay } from "../src/server/generate";
import { resetRateLimitStateForTests } from "../src/server/request-guard";
import { buildScreenplayDocument, emptyState, runScreenplayAgent } from "../src/server/screenplay-agent";
import type { AgentStreamEvent, GenerateRequest } from "../src/types/api";
import type { ScreenplayDocument } from "../src/types/screenplay";

const TEST_SECRET = "test-cow-done-secret-123456";
const TEST_BASE_URL = "https://mock-llm.internal/v1";

function makeProject(): ScreenplayDocument {
  return {
    version: "1.0",
    source: {
      title: "水浒节选",
      author: "施耐庵",
      language: "zh-CN",
      chapter_count: 2,
      chapters: [
        { index: 1, title: "第一章" },
        { index: 2, title: "第二章" },
      ],
    },
    adaptation: { style: "标准剧本", audience: "", notes: [] },
    entities: [
      { id: "ent_linchong", type: "character", name: "林冲", properties: { weapon: "花枪" } },
      { id: "ent_luqian", type: "character", name: "陆谦", properties: { role: "反派" } },
    ],
    relations: [
      { id: "rel_rivals", from: "ent_linchong", to: "ent_luqian", type: "enemy", properties: { intensity: "高" } },
    ],
    scenes: [
      {
        id: "scene_001",
        title: "初到沧州",
        source_chapters: [1],
        slugline: { interior_exterior: "EXT", location_id: null, time: "夜" },
        summary: "林冲抵达。",
        beats: [
          { type: "action", content: "大雪纷飞。" },
          { type: "dialogue", entity_id: "ent_linchong", content: "这雪下得真紧。" },
        ],
      },
    ],
  };
}

function makeRequest(overrides: Partial<GenerateRequest> = {}): GenerateRequest {
  return {
    mode: "auto",
    instruction: "查看第一章",
    source: {
      title: "水浒节选",
      author: "施耐庵",
      chapters: [
        { index: 1, title: "第一章", content: "林冲冒雪来到风雪山神庙。" },
        { index: 2, title: "第二章", content: "陆谦在草料场外纵火。" },
      ],
    },
    adaptation: { style: "标准剧本", audience: "", notes: [] },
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
      usage: { input_tokens: 50, output_tokens: 25, total_tokens: 75 },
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

describe("Lazy copy-on-write and optional SSE done screenplay", () => {
  const originalFetch = globalThis.fetch;
  const originalStructuredClone = globalThis.structuredClone;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    resetRateLimitStateForTests();
    for (const key of [
      "SCRIPTFORGE_AUTH_SECRET",
      "SCRIPTFORGE_ALLOWED_ORIGINS",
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
    process.env.SCRIPTFORGE_RATE_LIMIT_MAX = "100";
    process.env.SCRIPTFORGE_RATE_LIMIT_WINDOW_MS = "60000";
    process.env.SCRIPTFORGE_MAX_CONCURRENT_STREAMS = "4";
    process.env.OPENAI_BASE_URL = TEST_BASE_URL;
    process.env.OPENAI_MODEL = "mock-model";
    process.env.OPENAI_API_KEY = "sk-test";
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.structuredClone = originalStructuredClone;
    resetRateLimitStateForTests();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function countStructuredClones(): { getCount: () => number; reset: () => void } {
    let count = 0;
    globalThis.structuredClone = ((value: unknown, options?: StructuredSerializeOptions) => {
      count++;
      return originalStructuredClone(value, options);
    }) as typeof structuredClone;
    return {
      getCount: () => count,
      reset: () => {
        count = 0;
      },
    };
  }

  it("performs zero structuredClone calls on ask, read-only auto, replace_selection, and buildScreenplayDocument", async () => {
    const tracker = countStructuredClones();

    // 1. ask mode
    globalThis.fetch = (async () => mockJsonResponse([textReply("林冲拿的是花枪。")])) as typeof fetch;
    const askReq = makeRequest({ mode: "ask", instruction: "林冲拿的什么武器？" });
    const askBefore = JSON.stringify(askReq.project);
    const askResult = await runScreenplayAgent(askReq);
    assert.equal(askResult.readOnly, true);
    assert.equal(tracker.getCount(), 0);
    assert.equal(JSON.stringify(askReq.project), askBefore);

    // 2. buildScreenplayDocument does not re-clone
    const builtDoc = buildScreenplayDocument(askReq, askResult);
    assert.equal(tracker.getCount(), 0);
    assert.equal(builtDoc.scenes.length, 1);

    // 3. read-only auto mode
    tracker.reset();
    const autoReq = makeRequest({ mode: "auto", instruction: "林冲和陆谦是什么关系？" });
    const autoResult = await runScreenplayAgent(autoReq);
    assert.equal(autoResult.readOnly, true);
    assert.equal(tracker.getCount(), 0);

    // 4. replace_selection edit
    tracker.reset();
    globalThis.fetch = (async () =>
      mockJsonResponse([toolCall("call_1", "replace_selection", { desc: "精简原文", text: "林冲冒雪入庙。" })])) as typeof fetch;
    const selReq = makeRequest({
      mode: "auto",
      instruction: "精简这段原文",
      context: {
        chapter: 1,
        target: { kind: "source", label: "第一章选段", excerpt: "林冲冒雪来到风雪山神庙。", start: 0 },
        conversation: [],
      },
    });
    const selBefore = JSON.stringify(selReq.project);
    const selResult = await runScreenplayAgent(selReq);
    assert.equal(selResult.replacement, "林冲冒雪入庙。");
    assert.equal(tracker.getCount(), 0);
    assert.equal(JSON.stringify(selReq.project), selBefore);
  });

  it("clones only mutated collections lazily and keeps req.project immutable", async () => {
    const tracker = countStructuredClones();

    // edit_beat should only clone scenes (1 clone) and leave entities/relations shared & req.project untouched
    const beatReq = makeRequest({
      mode: "auto",
      instruction: "改写台词",
      context: {
        scene: "scene_001",
        target: { kind: "beat", id: "scene_001", beat: 1, label: "林冲的对白" },
        conversation: [],
      },
    });
    const beatProjectBefore = JSON.stringify(beatReq.project);
    globalThis.fetch = (async () =>
      mockJsonResponse([toolCall("call_1", "edit_beat", { desc: "改写对白", content: "快进庙避雪！" })])) as typeof fetch;

    const beatResult = await runScreenplayAgent(beatReq);
    assert.equal(tracker.getCount(), 1);
    assert.equal(beatResult.scenes[0].beats[1].content, "快进庙避雪！");
    assert.equal(beatReq.project!.scenes[0].beats[1].content, "这雪下得真紧。");
    assert.equal(JSON.stringify(beatReq.project), beatProjectBefore);
    assert.equal(beatResult.entities, beatReq.project!.entities);
    assert.equal(beatResult.relations, beatReq.project!.relations);

    // set_property on entity should only clone entities (1 clone)
    tracker.reset();
    const propReq = makeRequest({
      mode: "auto",
      instruction: "改武器",
      context: {
        target: { kind: "entity", id: "ent_linchong", property: "weapon", label: "林冲 · weapon" },
        conversation: [],
      },
    });
    const propProjectBefore = JSON.stringify(propReq.project);
    globalThis.fetch = (async () =>
      mockJsonResponse([toolCall("call_1", "set_property", { desc: "修改武器", action: "set", value: "丈八蛇矛" })])) as typeof fetch;

    const propResult = await runScreenplayAgent(propReq);
    assert.equal(tracker.getCount(), 1);
    assert.equal(propResult.entities[0].properties.weapon, "丈八蛇矛");
    assert.equal(propReq.project!.entities[0].properties.weapon, "花枪");
    assert.equal(JSON.stringify(propReq.project), propProjectBefore);

    // draftChapters keeps req.project immutable even when adding entities & scenes
    tracker.reset();
    const adaptReq = makeRequest({
      mode: "adapt",
      instruction: undefined,
      chapter_indexes: [2],
    });
    const adaptProjectBefore = JSON.stringify(adaptReq.project);
    globalThis.fetch = (async () =>
      mockJsonResponse([
        textReply(
          JSON.stringify({
            desc: "起草第二章",
            entities: [{ name: "林冲", type: "character", properties: { mood: "警觉" } }],
            scenes: [
              {
                source_chapters: [2],
                title: "火烧草料场",
                beats: [{ type: "action", content: "草料场燃起大火。" }],
              },
            ],
          }),
        ),
      ])) as typeof fetch;

    const adaptResult = await runScreenplayAgent(adaptReq);
    assert.equal(adaptResult.scenes.length, 2);
    assert.equal(adaptResult.entities[0].properties.mood, "警觉");
    assert.equal(adaptReq.project!.scenes.length, 1);
    assert.equal(adaptReq.project!.entities[0].properties.mood, undefined);
    assert.equal(JSON.stringify(adaptReq.project), adaptProjectBefore);
    // Relations were not added so relations should not have been cloned
    assert.equal(adaptResult.relations, adaptReq.project!.relations);

    // emptyState by itself performs 0 clones
    tracker.reset();
    const freshState = emptyState(makeRequest());
    assert.equal(tracker.getCount(), 0);
    assert.equal(freshState.scenes.length, 1);
  });

  it("omits screenplay from SSE done event on readOnly, replacement, and delta-synced turns, while keeping it on JSON and unsynced fallbacks", async () => {
    const token = await createSignedToken(TEST_SECRET);
    const baseHeaders = {
      "Content-Type": "application/json",
      Origin: "https://studio.example.com",
      "Sec-Fetch-Site": "same-origin",
      Authorization: `Bearer ${token}`,
    };

    // 1. Non-streaming JSON request returns full screenplay
    globalThis.fetch = (async () => mockJsonResponse([textReply("林冲拿的是花枪。")])) as typeof fetch;
    const jsonRes = await postGenerate(
      new Request("https://studio.example.com/api/generate", {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify(makeRequest({ mode: "ask", instruction: "林冲拿的什么武器？" })),
      }),
    );
    assert.equal(jsonRes.status, 200);
    const jsonBody = (await jsonRes.json()) as { screenplay?: ScreenplayDocument; readOnly?: boolean };
    assert.equal(jsonBody.readOnly, true);
    assert.ok(jsonBody.screenplay);
    assert.equal(jsonBody.screenplay.scenes.length, 1);

    // Direct generateScreenplay call also returns full screenplay
    const directRes = await generateScreenplay(makeRequest({ mode: "ask", instruction: "林冲拿的什么武器？" }));
    assert.ok(directRes.screenplay);
    assert.equal(directRes.screenplay.scenes.length, 1);

    // 2. SSE read-only ask omits screenplay in done event
    const sseAskRes = await postGenerate(
      new Request("https://studio.example.com/api/generate", {
        method: "POST",
        headers: { ...baseHeaders, Accept: "text/event-stream" },
        body: JSON.stringify(makeRequest({ mode: "ask", instruction: "林冲拿的什么武器？" })),
      }),
    );
    assert.equal(sseAskRes.status, 200);
    const askEvents = parseSseEvents(await sseAskRes.text());
    const askDone = askEvents.find((e) => e.type === "done");
    assert.ok(askDone && askDone.type === "done");
    assert.equal(askDone.response.readOnly, true);
    assert.equal(askDone.response.screenplay, undefined);
    assert.equal("screenplay" in askDone.response, false);

    // 3. SSE replace_selection omits screenplay in done event
    globalThis.fetch = (async () =>
      mockJsonResponse([toolCall("call_1", "replace_selection", { desc: "精简原文", text: "林冲冒雪入庙。" })])) as typeof fetch;
    const sseReplaceRes = await postGenerate(
      new Request("https://studio.example.com/api/generate", {
        method: "POST",
        headers: { ...baseHeaders, Accept: "text/event-stream" },
        body: JSON.stringify(
          makeRequest({
            mode: "auto",
            instruction: "精简这段原文",
            context: {
              chapter: 1,
              target: { kind: "source", label: "第一章选段", excerpt: "林冲冒雪来到风雪山神庙。", start: 0 },
              conversation: [],
            },
          }),
        ),
      }),
    );
    assert.equal(sseReplaceRes.status, 200);
    const replaceEvents = parseSseEvents(await sseReplaceRes.text());
    const replaceDone = replaceEvents.find((e) => e.type === "done");
    assert.ok(replaceDone && replaceDone.type === "done");
    assert.equal(replaceDone.response.replacement, "林冲冒雪入庙。");
    assert.equal("screenplay" in replaceDone.response, false);

    // 4. SSE delta-synced edit omits screenplay in done event
    let step = 0;
    globalThis.fetch = (async () => {
      step++;
      if (step === 1) {
        return mockJsonResponse([toolCall("call_1", "upsert_scene", { desc: "改标题", id: "scene_001", title: "风雪山神庙" })]);
      }
      return mockJsonResponse([toolCall("call_2", "finish", { desc: "完成", summary: "已更新标题。" })]);
    }) as typeof fetch;
    const sseEditRes = await postGenerate(
      new Request("https://studio.example.com/api/generate", {
        method: "POST",
        headers: { ...baseHeaders, Accept: "text/event-stream" },
        body: JSON.stringify(makeRequest({ mode: "auto", instruction: "把第一场标题改为风雪山神庙" })),
      }),
    );
    assert.equal(sseEditRes.status, 200);
    const editEvents = parseSseEvents(await sseEditRes.text());
    assert.ok(editEvents.some((e) => e.type === "mutation" && e.mutation.op === "upsert_scene"));
    const editDone = editEvents.find((e) => e.type === "done");
    assert.ok(editDone && editDone.type === "done");
    assert.equal("screenplay" in editDone.response, false);

    // 5. SSE uninitialized client with no streamed state deltas includes screenplay fallback
    globalThis.fetch = (async () =>
      mockJsonResponse([toolCall("call_1", "finish", { desc: "完成", summary: "无需改动。" })])) as typeof fetch;
    const sseFallbackRes = await postGenerate(
      new Request("https://studio.example.com/api/generate", {
        method: "POST",
        headers: { ...baseHeaders, Accept: "text/event-stream" },
        body: JSON.stringify(
          makeRequest({
            mode: "edit",
            project: undefined,
            instruction: "检查空工程",
          }),
        ),
      }),
    );
    assert.equal(sseFallbackRes.status, 200);
    const fallbackEvents = parseSseEvents(await sseFallbackRes.text());
    assert.ok(!fallbackEvents.some((e) => e.type === "mutation" || e.type === "draft"));
    const fallbackDone = fallbackEvents.find((e) => e.type === "done");
    assert.ok(fallbackDone && fallbackDone.type === "done");
    assert.ok(fallbackDone.response.screenplay, "uninitialized stream without deltas must include screenplay");

    // 6. shouldIncludeStreamScreenplay returns true on unsynced mutation fallback
    assert.equal(
      shouldIncludeStreamScreenplay(makeRequest(), {
        hasUnsyncedMutation: true,
        emittedStateDelta: false,
      }),
      true,
    );
  });
});

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createLiveOutput } from "../src/features/workspace/live-output";
import { componentStream } from "../src/server/component-stream";
import type { AgentStreamEvent } from "../src/types/api";
import type { ScreenplayDocument } from "../src/types/screenplay";

function makeDoc(): ScreenplayDocument {
  return {
    version: "1.0",
    source: { title: "雾港回声", author: "测试", language: "zh-CN", chapter_count: 1, chapters: [] },
    adaptation: { style: "悬疑", audience: "通用", notes: [] },
    entities: [
      { id: "loc_harbor", type: "location", name: "雾港老码头", properties: {} },
      { id: "ent_linwu", type: "character", name: "林雾", properties: {} },
    ],
    relations: [],
    scenes: [],
  };
}

function withAnimatedEnvironment(fn: (stepFrames: (count: number, stepMs?: number) => void) => void) {
  const g = globalThis as Record<string, unknown>;
  const origWindow = g.window;
  const origDocument = g.document;
  const origRaf = g.requestAnimationFrame;
  const origCaf = g.cancelAnimationFrame;

  let nextId = 1;
  let now = 100;
  const callbacks = new Map<number, (time: number) => void>();

  g.window = {
    matchMedia: () => ({ matches: false }),
  };
  g.document = {
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
  };
  g.requestAnimationFrame = (cb: (time: number) => void) => {
    const id = nextId++;
    callbacks.set(id, cb);
    return id;
  };
  g.cancelAnimationFrame = (id: number) => {
    callbacks.delete(id);
  };

  const stepFrames = (count: number, stepMs = 50) => {
    for (let i = 0; i < count; i++) {
      const pending = Array.from(callbacks.entries());
      callbacks.clear();
      if (!pending.length) break;
      now += stepMs;
      for (const [, cb] of pending) cb(now);
    }
  };

  try {
    fn(stepFrames);
  } finally {
    if (origWindow === undefined) delete g.window;
    else g.window = origWindow;
    if (origDocument === undefined) delete g.document;
    else g.document = origDocument;
    if (origRaf === undefined) delete g.requestAnimationFrame;
    else g.requestAnimationFrame = origRaf;
    if (origCaf === undefined) delete g.cancelAnimationFrame;
    else g.cancelAnimationFrame = origCaf;
  }
}

describe("createLiveOutput incremental append deltas", () => {
  it("replays componentStream write_scenes patches identically across 1-char, 4-char, and 8-char chunks", () => {
    const doc = makeDoc();
    const payload = JSON.stringify({
      desc: "撰写雾港第一场",
      scenes: [
        {
          source_chapters: [1],
          title: "雾港码头夜色",
          slugline: { location: "码头", location_id: "loc_harbor", time: "深夜" },
          summary: "潮水退去后发现铁箱",
          objective: "决定是否打开铁箱",
          beats: [
            { type: "action", content: "雾气顺着堤坝翻涌上来。" },
            { type: "dialogue", speaker: "林", entity_id: "ent_linwu", content: "快退后！" },
          ],
        },
      ],
    });

    for (const chunkSize of [1, 4, 8]) {
      const live = createLiveOutput();
      live.start(undefined, doc, true);
      const stream = componentStream("call_ws", "write_scenes", (event: AgentStreamEvent) => {
        if (event.type === "patch") live.push(event);
      });
      for (let i = 0; i < payload.length; i += chunkSize) {
        stream.push(payload.slice(i, i + chunkSize));
      }

      const snap = live.getSnapshot();
      assert.equal(snap.description, "撰写雾港第一场");
      assert.equal(snap.scenes?.length, 1);
      assert.deepStrictEqual(snap.scenes?.[0], {
        chapter: 1,
        title: "雾港码头夜色",
        location: "雾港老码头",
        locationId: "loc_harbor",
        time: "深夜",
        summary: "潮水退去后发现铁箱",
        objective: "决定是否打开铁箱",
        beats: [
          { type: "action", content: "雾气顺着堤坝翻涌上来。" },
          { type: "dialogue", speaker: "林雾", speakerId: "ent_linwu", content: "快退后！" },
        ],
      });
    }
  });

  it("supports legacy full-string patches (without append) alongside append-delta patches", () => {
    const live = createLiveOutput();
    live.start({ kind: "text", label: "选区改写" }, undefined, true);

    // Legacy full-string activity & edit patches
    live.push({ type: "patch", id: "c1", patch: { component: "activity", description: "正在" } });
    live.push({ type: "patch", id: "c1", patch: { component: "activity", description: "正在改写" } });
    assert.equal(live.getSnapshot().description, "正在改写");

    // Subsequent append-delta activity patch
    live.push({ type: "patch", id: "c1", patch: { component: "activity", description: "选区", append: true } });
    assert.equal(live.getSnapshot().description, "正在改写选区");

    // Legacy full-string edit patches
    live.push({ type: "patch", id: "c1", patch: { component: "edit", field: "selection", text: "第一句" } });
    live.push({ type: "patch", id: "c1", patch: { component: "edit", field: "selection", text: "第一句，第二句" } });
    assert.equal(live.getEdit()?.text, "第一句，第二句");

    // Append-delta edit patch on top of legacy patch
    live.push({ type: "patch", id: "c1", patch: { component: "edit", field: "selection", text: "，第三句。", append: true } });
    assert.equal(live.getEdit()?.text, "第一句，第二句，第三句。");

    // Legacy full-string scene and beat patches
    live.push({ type: "patch", id: "c2", patch: { component: "scene", index: 0, fields: { title: "旧标题" } } });
    live.push({ type: "patch", id: "c2", patch: { component: "scene", index: 0, fields: { title: "新标题" } } });
    live.push({ type: "patch", id: "c2", patch: { component: "beat", scene: 0, index: 0, fields: { content: "动作一" } } });
    live.push({ type: "patch", id: "c2", patch: { component: "beat", scene: 0, index: 0, fields: { content: "动作一继续" } } });
    live.complete("c1");
    assert.equal(live.getSnapshot().scenes?.[0]?.title, "新标题");
    assert.equal(live.getSnapshot().scenes?.[0]?.beats[0]?.content, "动作一继续");
  });

  it("handles non-prefix replacements cleanly for set_chapters and set_property", () => {
    const liveChapters = createLiveOutput();
    liveChapters.start(undefined, undefined, true);
    const chPayload = JSON.stringify({
      desc: "整理目录",
      chapters: [{ title: "第一章 雾港" }, { title: "第二章 钟声" }],
    });
    const chStream = componentStream("c_ch", "set_chapters", (event) => {
      if (event.type === "patch") liveChapters.push(event);
    });
    for (let i = 0; i < chPayload.length; i += 3) chStream.push(chPayload.slice(i, i + 3));
    assert.equal(liveChapters.getEdit()?.field, "chapter");
    assert.equal(liveChapters.getEdit()?.text, "第二章 钟声");

    const liveProp = createLiveOutput();
    liveProp.start({ kind: "entity", label: "角色属性", id: "ent_linwu", property: "身份" }, undefined, true);
    liveProp.push({ type: "patch", id: "c_prop", patch: { component: "edit", field: "property", text: "船", objectId: "ent_linwu" } });
    liveProp.push({ type: "patch", id: "c_prop", patch: { component: "edit", field: "property", text: "长", objectId: "ent_linwu", append: true } });
    assert.equal(liveProp.getEdit()?.text, "船长");
    // Non-prefix replacement (no append)
    liveProp.push({ type: "patch", id: "c_prop", patch: { component: "edit", field: "property", text: "删除属性", objectId: "ent_linwu" } });
    assert.equal(liveProp.getEdit()?.text, "删除属性");
  });

  it("preserves split UTF-16 surrogate pairs in both immediate and animated reveal modes", () => {
    // Immediate mode (no window)
    const immediate = createLiveOutput();
    immediate.start({ kind: "text", label: "选区" }, undefined, true);
    immediate.push({ type: "patch", id: "c_s1", patch: { component: "edit", field: "selection", text: "海雾\uD83D" } });
    immediate.push({ type: "patch", id: "c_s1", patch: { component: "edit", field: "selection", text: "\uDE00灯塔", append: true } });
    assert.equal(immediate.getEdit()?.text, "海雾😀灯塔");

    // Animated mode with requestAnimationFrame stepping
    withAnimatedEnvironment((stepFrames) => {
      const animated = createLiveOutput();
      animated.start({ kind: "text", label: "选区" }, undefined, true);
      animated.push({ type: "patch", id: "c_s2", patch: { component: "edit", field: "selection", text: "海雾\uD83D" } });
      animated.push({ type: "patch", id: "c_s2", patch: { component: "edit", field: "selection", text: "\uDE00灯塔", append: true } });

      // Step frame by frame and verify no revealed frame ends on an unpaired high surrogate
      for (let i = 0; i < 20; i++) {
        stepFrames(1, 30);
        const text = animated.getEdit()?.text ?? "";
        if (text.length > 0) {
          const lastCode = text.charCodeAt(text.length - 1);
          assert.ok(lastCode < 0xd800 || lastCode > 0xdbff, `frame ${i} split surrogate pair: ${JSON.stringify(text)}`);
        }
      }
      stepFrames(40, 50);
      assert.equal(animated.getEdit()?.text, "海雾😀灯塔");
      animated.clear();
    });
  });

  it("reconstructs incremental locationId and speakerId before resolving entity names", () => {
    const doc = makeDoc();
    const live = createLiveOutput();
    live.start(undefined, doc, true);

    live.push({ type: "patch", id: "c_ent", patch: { component: "scene", index: 0, fields: { locationId: "loc_" } } });
    assert.equal(live.getSnapshot().scenes?.[0]?.location, undefined);

    live.push({ type: "patch", id: "c_ent", patch: { component: "scene", index: 0, fields: { locationId: "harbor" }, append: true } });
    assert.equal(live.getSnapshot().scenes?.[0]?.locationId, "loc_harbor");
    assert.equal(live.getSnapshot().scenes?.[0]?.location, "雾港老码头");

    live.push({ type: "patch", id: "c_ent", patch: { component: "beat", scene: 0, index: 0, fields: { speakerId: "ent_" } } });
    assert.equal(live.getSnapshot().scenes?.[0]?.beats[0]?.speaker, undefined);

    live.push({ type: "patch", id: "c_ent", patch: { component: "beat", scene: 0, index: 0, fields: { speakerId: "linwu" }, append: true } });
    assert.equal(live.getSnapshot().scenes?.[0]?.beats[0]?.speakerId, "ent_linwu");
    assert.equal(live.getSnapshot().scenes?.[0]?.beats[0]?.speaker, "林雾");
  });
});

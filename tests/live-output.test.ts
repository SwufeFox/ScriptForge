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

interface MockBrowserControls {
  stepFrames: (count: number, stepMs?: number) => void;
  setHidden: (hidden: boolean) => void;
  getRafCalls: () => number;
  getPendingRafCount: () => number;
}

function withMockBrowserEnvironment(
  options: { reducedMotion?: boolean; hidden?: boolean },
  fn: (controls: MockBrowserControls) => void,
) {
  const g = globalThis as Record<string, unknown>;
  const origWindow = g.window;
  const origDocument = g.document;
  const origRaf = g.requestAnimationFrame;
  const origCaf = g.cancelAnimationFrame;

  let nextId = 1;
  let now = 100;
  let rafCalls = 0;
  const callbacks = new Map<number, (time: number) => void>();
  const visibilityListeners = new Set<() => void>();

  const mockDoc = {
    hidden: options.hidden ?? false,
    addEventListener(type: string, cb: () => void) {
      if (type === "visibilitychange") visibilityListeners.add(cb);
    },
    removeEventListener(type: string, cb: () => void) {
      if (type === "visibilitychange") visibilityListeners.delete(cb);
    },
  };

  g.window = {
    matchMedia: () => ({ matches: options.reducedMotion ?? false }),
  };
  g.document = mockDoc;
  g.requestAnimationFrame = (cb: (time: number) => void) => {
    rafCalls++;
    const id = nextId++;
    callbacks.set(id, cb);
    return id;
  };
  g.cancelAnimationFrame = (id: number) => {
    callbacks.delete(id);
  };

  const controls: MockBrowserControls = {
    stepFrames(count: number, stepMs = 50) {
      for (let i = 0; i < count; i++) {
        const pending = Array.from(callbacks.entries());
        callbacks.clear();
        if (!pending.length) break;
        now += stepMs;
        for (const [, cb] of pending) cb(now);
      }
    },
    setHidden(hidden: boolean) {
      mockDoc.hidden = hidden;
      for (const listener of Array.from(visibilityListeners)) listener();
    },
    getRafCalls: () => rafCalls,
    getPendingRafCount: () => callbacks.size,
  };

  try {
    fn(controls);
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

describe("createLiveOutput lazy background staging and coalesced flushes", () => {
  it("defers background writer materialization with zero entity lookups on discard and flushes full preview on promotion", () => {
    const baseDoc = makeDoc();
    let entityArrayAccesses = 0;
    let entityFindCalls = 0;
    const trackedEntities = new Proxy(baseDoc.entities, {
      get(target, prop, receiver) {
        if (prop === "find") {
          entityFindCalls++;
        }
        entityArrayAccesses++;
        return Reflect.get(target, prop, receiver);
      },
    });
    const doc: ScreenplayDocument = { ...baseDoc, entities: trackedEntities };

    const live = createLiveOutput();
    let subscriberCalls = 0;
    const unsubscribe = live.subscribe(() => { subscriberCalls++; });

    live.start(undefined, doc, true);
    // Entity index is built once in start(); reset counters to verify zero post-start doc.entities scans
    const startAccesses = entityArrayAccesses;
    assert.ok(startAccesses > 0, "expected start() to index doc.entities once");
    assert.equal(entityFindCalls, 0, "expected start() to index entities without calling Array.find()");
    entityArrayAccesses = 0;
    subscriberCalls = 0;

    // Foreground writer w1 starts streaming
    live.push({ type: "patch", id: "w1", patch: { component: "scene", index: 0, fields: { title: "第一章场景", locationId: "loc_harbor" } } });
    assert.equal(entityArrayAccesses, 0, "foreground lookup must use indexed entityNames map");
    assert.equal(subscriberCalls, 1);
    const fgSnapshot = live.getSnapshot();
    assert.equal(fgSnapshot.scenes?.[0]?.title, "第一章场景");
    assert.equal(fgSnapshot.scenes?.[0]?.location, "雾港老码头");

    // Background writer w2 streams scenes & beats with entity IDs, then completes before promotion
    subscriberCalls = 0;
    live.push({ type: "patch", id: "w2", patch: { component: "scene", index: 0, fields: { title: "第二章丢弃", locationId: "loc_harbor" } } });
    live.push({ type: "patch", id: "w2", patch: { component: "beat", scene: 0, index: 0, fields: { type: "dialogue", speakerId: "ent_linwu", content: "不会被渲染" } } });
    live.complete("w2");

    // Background writer w2 completing before promotion must trigger zero entity lookups and zero paints
    assert.equal(entityArrayAccesses, 0);
    assert.equal(entityFindCalls, 0);
    assert.equal(subscriberCalls, 0);
    assert.strictEqual(live.getSnapshot(), fgSnapshot);

    // Background writer w3 accumulates multiple scenes, beats, and split entity IDs
    live.push({ type: "patch", id: "w3", patch: { component: "activity", description: "起草第三章" } });
    live.push({ type: "patch", id: "w3", patch: { component: "scene", index: 0, fields: { chapter: 3, title: "第三章", locationId: "loc_" } } });
    live.push({ type: "patch", id: "w3", patch: { component: "scene", index: 0, fields: { title: "暗潮", locationId: "harbor" }, append: true } });
    live.push({ type: "patch", id: "w3", patch: { component: "beat", scene: 0, index: 0, fields: { type: "action", content: "海面翻涌" } } });
    live.push({ type: "patch", id: "w3", patch: { component: "beat", scene: 0, index: 0, fields: { content: "，警报响起。" }, append: true } });
    live.push({ type: "patch", id: "w3", patch: { component: "beat", scene: 0, index: 1, fields: { type: "dialogue", speakerId: "ent_linwu", content: "准备登船。" } } });

    assert.equal(subscriberCalls, 0, "background writer pushes must not notify subscribers");
    assert.strictEqual(live.getSnapshot(), fgSnapshot);

    // Complete w1 -> w3 is promoted and immediately renders its full accumulated scenes and beats
    live.complete("w1");
    assert.equal(subscriberCalls, 1);
    assert.equal(entityArrayAccesses, 0);
    assert.equal(entityFindCalls, 0);

    const promoted = live.getSnapshot();
    assert.equal(promoted.description, "起草第三章");
    assert.equal(promoted.scenes?.length, 1);
    assert.deepStrictEqual(promoted.scenes?.[0], {
      chapter: 3,
      title: "第三章暗潮",
      locationId: "loc_harbor",
      location: "雾港老码头",
      beats: [
        { type: "action", content: "海面翻涌，警报响起。" },
        { type: "dialogue", speakerId: "ent_linwu", speaker: "林雾", content: "准备登船。" },
      ],
    });

    unsubscribe();
    live.clear();
  });

  it("coalesces foreground bursts to one animation frame and one subscriber notification in reduced-motion mode", () => {
    withMockBrowserEnvironment({ reducedMotion: true, hidden: false }, (browser) => {
      const doc = makeDoc();
      const live = createLiveOutput();
      let notifications = 0;
      const unsubscribe = live.subscribe(() => { notifications++; });

      live.start(undefined, doc, true);
      notifications = 0;

      // Push a burst of foreground patches (activity + scene + multiple beats with deltas)
      live.push({ type: "patch", id: "fg", patch: { component: "activity", description: "正在撰写" } });
      live.push({ type: "patch", id: "fg", patch: { component: "activity", description: "第一章", append: true } });
      live.push({ type: "patch", id: "fg", patch: { component: "scene", index: 0, fields: { title: "雾港", locationId: "loc_harbor" } } });
      live.push({ type: "patch", id: "fg", patch: { component: "scene", index: 0, fields: { title: "夜色" }, append: true } });
      live.push({ type: "patch", id: "fg", patch: { component: "beat", scene: 0, index: 0, fields: { type: "action", content: "第一句" } } });
      live.push({ type: "patch", id: "fg", patch: { component: "beat", scene: 0, index: 0, fields: { content: "，第二句。" }, append: true } });
      live.push({ type: "patch", id: "fg", patch: { component: "beat", scene: 0, index: 1, fields: { type: "dialogue", speakerId: "ent_linwu", content: "有人来了。" } } });

      // Before the animation frame runs: 1 rAF scheduled, 0 synchronous subscriber notifications
      assert.equal(browser.getRafCalls(), 1);
      assert.equal(browser.getPendingRafCount(), 1);
      assert.equal(notifications, 0);

      // Step one animation frame: single subscriber notification with complete coalesced snapshot
      browser.stepFrames(1);
      assert.equal(notifications, 1);
      assert.equal(browser.getPendingRafCount(), 0);

      const snap1 = live.getSnapshot();
      assert.equal(snap1.description, "正在撰写第一章");
      assert.equal(snap1.scenes?.[0]?.title, "雾港夜色");
      assert.equal(snap1.scenes?.[0]?.location, "雾港老码头");
      assert.equal(snap1.scenes?.[0]?.beats[0]?.content, "第一句，第二句。");
      assert.equal(snap1.scenes?.[0]?.beats[1]?.speaker, "林雾");
      assert.equal(snap1.scenes?.[0]?.beats[1]?.content, "有人来了。");

      // Push a second burst modifying only beat 1 and verify reference immutability for memo(LiveBeat)
      live.push({ type: "patch", id: "fg", patch: { component: "beat", scene: 0, index: 1, fields: { content: "快躲起来！" }, append: true } });
      assert.equal(browser.getRafCalls(), 2);
      assert.equal(notifications, 1);

      browser.stepFrames(1);
      assert.equal(notifications, 2);

      const snap2 = live.getSnapshot();
      assert.notStrictEqual(snap2.scenes, snap1.scenes);
      assert.notStrictEqual(snap2.scenes?.[0], snap1.scenes?.[0]);
      assert.notStrictEqual(snap2.scenes?.[0]?.beats, snap1.scenes?.[0]?.beats);
      assert.strictEqual(snap2.scenes?.[0]?.beats[0], snap1.scenes?.[0]?.beats[0], "untouched beat must keep stable reference");
      assert.notStrictEqual(snap2.scenes?.[0]?.beats[1], snap1.scenes?.[0]?.beats[1], "updated beat must get a new reference");
      assert.equal(snap2.scenes?.[0]?.beats[1]?.content, "有人来了。快躲起来！");

      // Pending flush is cancelled cleanly on clear()
      live.push({ type: "patch", id: "fg", patch: { component: "beat", scene: 0, index: 1, fields: { content: "尾声" }, append: true } });
      assert.equal(browser.getPendingRafCount(), 1);
      live.clear();
      assert.equal(browser.getPendingRafCount(), 0);
      assert.equal(live.getSnapshot().scenes, undefined);

      unsubscribe();
    });
  });

  it("skips paints while tab is hidden and flushes immediately on visibilitychange or complete", () => {
    withMockBrowserEnvironment({ reducedMotion: false, hidden: true }, (browser) => {
      const doc = makeDoc();
      const live = createLiveOutput();
      let notifications = 0;
      const unsubscribe = live.subscribe(() => { notifications++; });

      live.start(undefined, doc, true);
      notifications = 0;

      // Hidden tab receives foreground patches: no rAF scheduled and no subscriber notifications
      live.push({ type: "patch", id: "fg", patch: { component: "scene", index: 0, fields: { title: "隐藏标签场景", locationId: "loc_harbor" } } });
      live.push({ type: "patch", id: "fg", patch: { component: "beat", scene: 0, index: 0, fields: { content: "后台累计文本" } } });
      browser.stepFrames(5);
      assert.equal(browser.getRafCalls(), 0);
      assert.equal(notifications, 0);

      // Becoming visible flushes accumulated foreground state immediately via visibilitychange
      browser.setHidden(false);
      assert.equal(notifications, 1);
      assert.equal(live.getSnapshot().scenes?.[0]?.title, "隐藏标签场景");
      assert.equal(live.getSnapshot().scenes?.[0]?.location, "雾港老码头");
      assert.equal(live.getSnapshot().scenes?.[0]?.beats[0]?.content, "后台累计文本");

      // Hide again, push background writer + foreground delta, then complete foreground while hidden
      browser.setHidden(true);
      live.push({ type: "patch", id: "bg", patch: { component: "scene", index: 0, fields: { title: "接替场景" } } });
      live.complete("fg");
      assert.equal(notifications, 2);
      assert.equal(live.getSnapshot().scenes?.[0]?.title, "接替场景");

      unsubscribe();
      live.clear();
    });
  });
});

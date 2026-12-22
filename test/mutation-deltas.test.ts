import test from "node:test";
import assert from "node:assert/strict";
import type { JsonObject } from "@earendil-works/pi-ai";
import {
  MUTATING_TOOLS,
  buildScreenplayDocument,
  buildTools,
  createAgentActivity,
  emptyState,
} from "../src/server/screenplay-agent";
import { applyMutation } from "../src/features/workspace/agent";
import { recordChange } from "../src/features/workspace/revisions";
import { blankWorkspaceFormValues } from "../src/features/workspace/form";
import type { AgentStreamEvent, GenerateRequest } from "../src/types/api";
import type { ScreenplayDocument } from "../src/types/screenplay";
import type { Snapshot } from "../src/features/workspace/storage";

function makeSnapshot(doc: ScreenplayDocument | null): Snapshot {
  return {
    draft: blankWorkspaceFormValues,
    document: doc,
    original: doc,
    rawEdit: null,
    chapter: 1,
    scene: doc?.scenes[0]?.id ?? null,
    reading: false,
    conversation: [],
    revisions: [],
    undo: null,
  };
}

function wireRoundTrip<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function makeFixtureDoc(sceneCount: number): ScreenplayDocument {
  const chapters = Array.from({ length: Math.max(10, Math.ceil(sceneCount / 3)) }, (_, i) => ({
    index: i + 1,
    title: `第${i + 1}章`,
  }));
  const entities = Array.from({ length: 12 }, (_, i) => ({
    id: `ent_${i + 1}`,
    type: i < 4 ? "location" : "character",
    name: i < 4 ? `地点${i + 1}` : `人物${i + 1}`,
    properties: { role: i < 4 ? "场景" : "角色", rank: i + 1 },
  }));
  const relations = Array.from({ length: 8 }, (_, i) => ({
    id: `rel_${i + 1}`,
    from: `ent_${(i % 6) + 5}`,
    type: "knows",
    to: `ent_${((i + 1) % 6) + 5}`,
    properties: { level: "familiar" },
  }));
  const scenes = Array.from({ length: sceneCount }, (_, i) => ({
    id: `scene_${String(i + 1).padStart(3, "0")}`,
    title: `场次 ${i + 1}`,
    source_chapters: [(i % chapters.length) + 1],
    slugline: {
      interior_exterior: "INT" as const,
      location_id: `ent_${(i % 4) + 1}`,
      time: "夜",
    },
    summary: `第 ${i + 1} 场摘要`,
    objective: `推进第 ${i + 1} 场冲突`,
    evidence: null,
    beats: Array.from({ length: 6 }, (_, j) =>
      j % 2 === 0
        ? { type: "action" as const, content: `场次 ${i + 1} 动作 ${j + 1}` }
        : {
            type: "dialogue" as const,
            content: `场次 ${i + 1} 对白 ${j + 1}`,
            entity_id: `ent_${((i + j) % 8) + 5}`,
            emotion: "冷静",
          },
    ),
  }));
  return {
    version: "1.0",
    source: {
      title: "雾港回声",
      author: "测试作者",
      language: "zh-CN",
      chapter_count: chapters.length,
      chapters,
    },
    adaptation: {
      style: "悬疑电影",
      audience: "院线观众",
      notes: ["保持紧凑节奏"],
    },
    entities,
    relations,
    scenes,
  };
}

test("all 11 mutating tools emit typed deltas that achieve exact parity with buildScreenplayDocument and recordChange", async () => {
  const rawText =
    "第一章 雾起\n林舟站在码头的灯塔下，听见远处的汽笛声。周岚走近他，递过一封没有署名的信。\n\n" +
    "第二章 迷踪\n旧仓库里只剩一盏昏黄的灯，桌面上留着半张航海图。\n\n" +
    "第三章 尾声\n海雾散去，港口恢复了寂静。";

  const req: GenerateRequest = {
    source: {
      title: "雾港旧事",
      author: "",
      chapters: [],
      raw_text: rawText,
    },
    adaptation: {
      style: "标准剧本",
      audience: "",
      notes: [],
    },
    mode: "edit",
    instruction: "逐步改编并修订",
    context: { conversation: [] },
  };

  const state = emptyState(req);
  let clientDoc: ScreenplayDocument = {
    version: "1.0",
    source: {
      title: req.source.title,
      language: "zh-CN",
      chapter_count: 0,
      chapters: [],
    },
    adaptation: {
      style: req.adaptation.style,
      notes: req.adaptation.notes,
    },
    entities: [],
    relations: [],
    scenes: [],
  };

  let deltaSnap = makeSnapshot(clientDoc);
  let fullSnap = makeSnapshot(structuredClone(clientDoc));
  const seenTools = new Set<string>();

  async function invokeTool(name: string, args: JsonObject, target?: NonNullable<GenerateRequest["context"]>["target"]) {
    req.context = { ...(req.context ?? { conversation: [] }), target };
    const tools = buildTools(state, false, req);
    const handler = tools.find((tool) => tool.info.name === name);
    assert.ok(handler, `expected tool ${name} to exist`);

    const emitted: AgentStreamEvent[] = [];
    const activity = createAgentActivity(state, req, () => 1, (event) => emitted.push(wireRoundTrip(event)));
    const call = { type: "toolCall" as const, id: `call_${name}_${seenTools.size}`, name, arguments: args };
    activity.onToolStart?.(call);
    const result = await handler.run(args);
    assert.ok(!result.isError, `tool ${name} returned error: ${result.text}`);
    activity.onToolEnd?.(call, { text: result.text, isError: Boolean(result.isError) });

    // Regression assertion: never emit full-document state events
    assert.equal(
      emitted.some((event) => event.type === "state"),
      false,
      `tool ${name} must not emit full-document state event`,
    );

    if (name === "replace_selection") {
      assert.equal(emitted.some((event) => event.type === "mutation"), false);
      return;
    }

    const mutationEvents = emitted.filter((event) => event.type === "mutation");
    assert.equal(mutationEvents.length, 1, `tool ${name} must emit exactly one mutation event`);
    const mutationEvent = mutationEvents[0];
    assert.equal(mutationEvent.mutation.op, name);
    assert.ok(mutationEvent.touched, `tool ${name} must include touched metadata`);

    const expectedKind = name === "set_property" && target?.kind === "relation" ? "relation" : MUTATING_TOOLS[name];
    assert.equal(mutationEvent.touched?.kind, expectedKind);

    // Apply delta on client
    clientDoc = applyMutation(clientDoc, mutationEvent.mutation);
    const serverDoc = wireRoundTrip(buildScreenplayDocument(req, state));
    assert.deepStrictEqual(clientDoc, serverDoc, `clientDoc diverged from buildScreenplayDocument after ${name}`);

    // Verify revision history equivalence
    const origin = { author: "assistant" as const, time: 1000, title: name, turn: 0 };
    deltaSnap = recordChange(deltaSnap, { ...deltaSnap, document: clientDoc }, origin);
    fullSnap = recordChange(fullSnap, { ...fullSnap, document: serverDoc }, origin);
    assert.deepStrictEqual(
      deltaSnap.revisions,
      fullSnap.revisions,
      `revisions diverged between delta and full-snapshot after ${name}`,
    );

    seenTools.add(name);
  }

  // 1. set_chapters
  const ch2Start = rawText.indexOf("第二章");
  const ch3Start = rawText.indexOf("第三章");
  await invokeTool("set_chapters", {
    chapters: [
      { title: "第一章 雾起", start: 0, end: ch2Start },
      { title: "第二章 迷踪", start: ch2Start, end: ch3Start },
      { title: "第三章 尾声", start: ch3Start, end: rawText.length },
    ],
  });

  // 2. update_project
  await invokeTool("update_project", {
    title: "雾港回声",
    author: "陈墨",
    style: "黑色电影",
    audience: "影迷",
    notes: ["克制对白", "突出环境声"],
  });

  // 3. mark_unresolved (string reason, null reason, omitted reason)
  await invokeTool("mark_unresolved", { chapter_index: 2, reason: "人物动机不足" });
  await invokeTool("mark_unresolved", { chapter_index: 3, reason: null });
  await invokeTool("mark_unresolved", { chapter_index: 3 });

  // 4. upsert_entity (create + update)
  await invokeTool("upsert_entity", { id: "ent_linzhou", type: "character", name: "林舟", properties: { age: 32 } });
  await invokeTool("upsert_entity", { id: "ent_zhoulan", type: "character", name: "周岚", properties: { role: "来客" } });
  await invokeTool("upsert_entity", { id: "ent_dock", type: "location", name: "码头灯塔", properties: { mood: "冷峻" } });
  await invokeTool("upsert_entity", { type: "character", name: "林舟", properties: { trait: "寡言" } });

  // 5. upsert_relation (create + update)
  await invokeTool("upsert_relation", {
    id: "rel_meet",
    from: "ent_linzhou",
    type: "meets",
    to: "ent_zhoulan",
    properties: { trust: "low" },
  });
  await invokeTool("upsert_relation", {
    id: "rel_at",
    from: "ent_linzhou",
    type: "located_at",
    to: "ent_dock",
  });
  await invokeTool("upsert_relation", {
    from: "ent_linzhou",
    type: "meets",
    to: "ent_zhoulan",
    properties: { scene: "dock" },
  });

  // 6. upsert_scene (create on ch1, create on unresolved ch2 -> clears adaptation: null & review_note, then update)
  await invokeTool("upsert_scene", {
    id: "scene_001",
    title: "灯塔递信",
    source_chapters: [1],
    slugline: { interior_exterior: "EXT", location_id: "ent_dock", time: "暮色" },
    summary: "周岚在码头把匿名信交给林舟。",
    objective: "引出神秘信件",
    quote: "递过一封没有署名的信",
    beats: [
      { type: "action", content: "汽笛在雾中响起。" },
      { type: "dialogue", content: "这封信没有署名。", entity_id: "ent_zhoulan", emotion: "警惕" },
    ],
  });
  await invokeTool("upsert_scene", {
    id: "scene_002",
    title: "仓库残图",
    source_chapters: [2],
    slugline: { interior_exterior: "INT", location_id: "ent_dock", time: "夜" },
    summary: "仓库桌面上留着半张航海图。",
    beats: [{ type: "action", content: "昏黄灯光照亮桌面。" }],
  });
  assert.equal(clientDoc.source.chapters[1].adaptation, undefined);
  assert.equal(clientDoc.source.chapters[1].review_note, undefined);

  // 7. edit_beat (update dialogue, then switch type to action -> deletes entity_id)
  await invokeTool(
    "edit_beat",
    { content: "信封上什么也没写。", emotion: "压低声音" },
    { kind: "beat", label: "片段 2", id: "scene_001", beat: 1 },
  );
  await invokeTool(
    "edit_beat",
    { type: "action", content: "周岚把无名信按在栏杆上。" },
    { kind: "beat", label: "片段 2", id: "scene_001", beat: 1 },
  );
  assert.equal("entity_id" in clientDoc.scenes[0].beats[1], false);

  // 8. set_property (entity set/mark_unknown/delete + relation set/mark_unknown/delete)
  await invokeTool(
    "set_property",
    { action: "set", value: 34 },
    { kind: "entity", label: "林舟 · age", id: "ent_linzhou", property: "age" },
  );
  await invokeTool(
    "set_property",
    { action: "mark_unknown" },
    { kind: "entity", label: "林舟 · trait", id: "ent_linzhou", property: "trait" },
  );
  await invokeTool(
    "set_property",
    { action: "delete" },
    { kind: "entity", label: "林舟 · age", id: "ent_linzhou", property: "age" },
  );
  await invokeTool(
    "set_property",
    { action: "set", value: "guarded" },
    { kind: "relation", label: "关系 · trust", id: "rel_meet", property: "trust" },
  );
  await invokeTool(
    "set_property",
    { action: "mark_unknown" },
    { kind: "relation", label: "关系 · scene", id: "rel_meet", property: "scene" },
  );
  await invokeTool(
    "set_property",
    { action: "delete" },
    { kind: "relation", label: "关系 · trust", id: "rel_meet", property: "trust" },
  );

  // 9. delete_relation
  await invokeTool("delete_relation", { id: "rel_meet" });

  // 10. delete_entity (cascades rel_at + clears scene_001/scene_002 slugline.location_id)
  await invokeTool("delete_entity", { id: "ent_dock" });
  assert.equal(clientDoc.relations.length, 0);
  assert.equal(clientDoc.scenes[0].slugline.location_id, null);

  // 11. delete_scene
  await invokeTool("delete_scene", { id: "scene_002" });

  // Also verify replace_selection does not emit mutation or state
  await invokeTool(
    "replace_selection",
    { text: "雾起得更浓了。" },
    { kind: "source", label: "原文选段", excerpt: "第一章 雾起", start: 0 },
  );

  const expectedMutating = Object.keys(MUTATING_TOOLS).filter((name) => name !== "replace_selection").sort();
  assert.deepStrictEqual([...seenTools].sort(), expectedMutating);
});

test("applyMutation preserves object identity for all untouched arrays and items", () => {
  const doc = makeFixtureDoc(30);

  // edit_beat preserves all untouched top-level branches, 29 scenes, and 5 beats in the edited scene
  const afterBeat = applyMutation(doc, {
    op: "edit_beat",
    sceneId: "scene_015",
    beatIndex: 2,
    beat: { type: "action", content: "修订后的动作" },
  });
  assert.equal(afterBeat.source, doc.source);
  assert.equal(afterBeat.adaptation, doc.adaptation);
  assert.equal(afterBeat.entities, doc.entities);
  assert.equal(afterBeat.relations, doc.relations);
  for (let i = 0; i < doc.scenes.length; i++) {
    if (i === 14) {
      assert.notEqual(afterBeat.scenes[i], doc.scenes[i]);
      assert.equal(afterBeat.scenes[i].slugline, doc.scenes[i].slugline);
      assert.equal(afterBeat.scenes[i].source_chapters, doc.scenes[i].source_chapters);
      for (let j = 0; j < doc.scenes[i].beats.length; j++) {
        if (j === 2) assert.notEqual(afterBeat.scenes[i].beats[j], doc.scenes[i].beats[j]);
        else assert.equal(afterBeat.scenes[i].beats[j], doc.scenes[i].beats[j]);
      }
    } else {
      assert.equal(afterBeat.scenes[i], doc.scenes[i]);
    }
  }

  // upsert_scene on an already-covered chapter preserves doc.source and all untouched scenes
  const updatedScene = { ...doc.scenes[0], title: "新场名" };
  const afterScene = applyMutation(doc, { op: "upsert_scene", scene: updatedScene });
  assert.equal(afterScene.source, doc.source);
  assert.equal(afterScene.entities, doc.entities);
  assert.equal(afterScene.relations, doc.relations);
  assert.equal(afterScene.scenes[0], updatedScene);
  for (let i = 1; i < doc.scenes.length; i++) {
    assert.equal(afterScene.scenes[i], doc.scenes[i]);
  }

  // delete_entity for an unreferenced entity preserves relations and scenes arrays
  const afterDeleteUnused = applyMutation(doc, { op: "delete_entity", id: "ent_nonexistent" });
  assert.equal(afterDeleteUnused.entities, doc.entities);
  assert.equal(afterDeleteUnused.relations, doc.relations);
  assert.equal(afterDeleteUnused.scenes, doc.scenes);

  // delete_entity for a referenced location preserves untouched scenes
  const afterDeleteLoc = applyMutation(doc, { op: "delete_entity", id: "ent_1" });
  assert.equal(afterDeleteLoc.relations, doc.relations);
  for (let i = 0; i < doc.scenes.length; i++) {
    if (doc.scenes[i].slugline.location_id === "ent_1") {
      assert.notEqual(afterDeleteLoc.scenes[i], doc.scenes[i]);
      assert.equal(afterDeleteLoc.scenes[i].slugline.location_id, null);
      assert.equal(afterDeleteLoc.scenes[i].beats, doc.scenes[i].beats);
    } else {
      assert.equal(afterDeleteLoc.scenes[i], doc.scenes[i]);
    }
  }
});

test("regression: activity.onToolEnd never emits a full ScreenplayDocument on single-item mutations", async () => {
  const project = makeFixtureDoc(30);
  const req: GenerateRequest = {
    source: {
      title: project.source.title,
      author: project.source.author ?? "",
      chapters: project.source.chapters.map((ch) => ({ ...ch, content: `${ch.title} 正文` })),
    },
    adaptation: {
      style: project.adaptation.style,
      audience: project.adaptation.audience ?? "",
      notes: [...(project.adaptation.notes ?? [])],
    },
    project,
    mode: "edit",
    instruction: "单条修改回归测试",
    context: {
      conversation: [],
      target: { kind: "beat", label: "片段 1", id: "scene_001", beat: 0 },
    },
  };
  const state = emptyState(req);
  const emitted: AgentStreamEvent[] = [];
  const activity = createAgentActivity(state, req, () => 1, (event) => emitted.push(wireRoundTrip(event)));
  const tool = buildTools(state, false, req).find((item) => item.info.name === "edit_beat");
  assert.ok(tool);
  const call = { type: "toolCall" as const, id: "call_reg_1", name: "edit_beat", arguments: { content: "单条修改后的动作" } };
  const result = await tool.run(call.arguments);
  activity.onToolEnd?.(call, { text: result.text, isError: Boolean(result.isError) });

  for (const event of emitted) {
    assert.notEqual(event.type, "state", "onToolEnd must never emit a full state snapshot");
    assert.equal("screenplay" in event, false, "event payload must not embed a full ScreenplayDocument");
  }
  const mutationEvent = emitted.find((event) => event.type === "mutation");
  assert.ok(mutationEvent);
  const frameBytes = Buffer.byteLength(`data: ${JSON.stringify(mutationEvent)}\n\n`, "utf8");
  assert.ok(frameBytes < 1024, `expected compact delta frame (<1KB), got ${frameBytes} bytes`);
});

test("mid-stream abort preserves every applied mutation as a valid ScreenplayDocument", async () => {
  const project = makeFixtureDoc(10);
  const req: GenerateRequest = {
    source: {
      title: project.source.title,
      author: project.source.author ?? "",
      chapters: project.source.chapters.map((ch) => ({ ...ch, content: `${ch.title} 正文` })),
    },
    adaptation: {
      style: project.adaptation.style,
      audience: project.adaptation.audience ?? "",
      notes: [...(project.adaptation.notes ?? [])],
    },
    project,
    mode: "edit",
    instruction: "中途取消测试",
    context: { conversation: [] },
  };
  const state = emptyState(req);
  let current: ScreenplayDocument = structuredClone(project);
  const activity = createAgentActivity(state, req, () => 1, (event) => {
    const parsed = wireRoundTrip(event);
    if (parsed.type === "mutation") {
      current = applyMutation(current, parsed.mutation);
    }
  });

  const tools = buildTools(state, false, req);
  const upsertEntity = tools.find((t) => t.info.name === "upsert_entity")!;
  const deleteScene = tools.find((t) => t.info.name === "delete_scene")!;

  const c1 = { type: "toolCall" as const, id: "c1", name: "upsert_entity", arguments: { id: "ent_new", type: "character", name: "新角色", properties: {} } };
  const r1 = await upsertEntity.run(c1.arguments);
  activity.onToolEnd?.(c1, { text: r1.text, isError: Boolean(r1.isError) });

  const c2 = { type: "toolCall" as const, id: "c2", name: "delete_scene", arguments: { id: "scene_010" } };
  const r2 = await deleteScene.run(c2.arguments);
  activity.onToolEnd?.(c2, { text: r2.text, isError: Boolean(r2.isError) });

  // Simulate abort before `done` event arrives: `current` must already equal server state
  assert.deepStrictEqual(current, wireRoundTrip(buildScreenplayDocument(req, state)));
  assert.equal(current.entities.some((e) => e.id === "ent_new"), true);
  assert.equal(current.scenes.length, 9);
});

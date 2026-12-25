import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import { buildTools, emptyState } from "../src/server/screenplay-agent";
import type { GenerateRequest } from "../src/types/api";
import type { ScreenplayEntity } from "../src/types/screenplay";

function makeRequest(entities?: ScreenplayEntity[]): GenerateRequest {
  return {
    mode: "edit",
    instruction: "维护实体列表",
    source: {
      title: "测试作品",
      author: "测试作者",
      chapters: [{ index: 1, title: "第一章", content: "林冲风雪夜宿山神庙。" }],
    },
    adaptation: { style: "标准剧本", audience: "", notes: [] },
    project: entities
      ? {
          version: "1.0",
          source: {
            title: "测试作品",
            author: "测试作者",
            language: "zh-CN",
            chapter_count: 1,
            chapters: [{ index: 1, title: "第一章" }],
          },
          adaptation: { style: "标准剧本", audience: "", notes: [] },
          entities,
          relations: [],
          scenes: [],
        }
      : undefined,
  };
}

function getTool(req: GenerateRequest, state = emptyState(req)) {
  const tools = buildTools(state, false, req);
  const upsertTool = tools.find((tool) => tool.info.name === "upsert_entity");
  const deleteTool = tools.find((tool) => tool.info.name === "delete_entity");
  assert.ok(upsertTool, "upsert_entity tool must exist");
  assert.ok(deleteTool, "delete_entity tool must exist");

  const upsert = (args: Parameters<typeof upsertTool.run>[0]): ScreenplayEntity => {
    const result = upsertTool.run(args);
    assert.ok(!(result instanceof Promise));
    assert.equal(result.isError, undefined, `Unexpected upsert_entity error: ${result.text}`);
    return (JSON.parse(result.text) as { entity: ScreenplayEntity }).entity;
  };

  const remove = (id: string): { deleted: boolean; removed_relations: number } => {
    const result = deleteTool.run({ id });
    assert.ok(!(result instanceof Promise));
    assert.equal(result.isError, undefined, `Unexpected delete_entity error: ${result.text}`);
    return JSON.parse(result.text) as { deleted: boolean; removed_relations: number };
  };

  return { state, upsert, remove };
}

describe("upsert_entity indexed lookup and performance", () => {
  it("matches by ID, deduplicates Simplified/Traditional Chinese subjectKey, merges properties, and generates unique IDs", () => {
    const req = makeRequest();
    const { state, upsert } = getTool(req);

    // Create with Traditional Chinese name and English type alias
    const created = upsert({
      type: "character",
      name: "許七安",
      properties: { rank: "铜锣", mood: "警觉" },
    });
    assert.equal(created.id, "ent_許七安");
    assert.equal(created.type, "人物");
    assert.equal(created.name, "許七安");
    assert.deepEqual(created.properties, { rank: "铜锣", mood: "警觉" });

    // Upsert with Simplified Chinese name and Chinese type alias deduplicates and merges properties
    const merged = upsert({
      type: "角色",
      name: "许七安",
      properties: { mood: "冷静", weapon: "佩刀" },
    });
    assert.equal(merged.id, created.id);
    assert.equal(state.entities.length, 1);
    assert.equal(merged.name, "许七安");
    assert.deepEqual(merged.properties, { rank: "铜锣", mood: "冷静", weapon: "佩刀" });

    // Custom requestedId is preserved when unique
    const custom = upsert({
      id: "ent_custom_loc",
      type: "location",
      name: "京兆府",
      properties: { district: "内城" },
    });
    assert.equal(custom.id, "ent_custom_loc");
    assert.equal(custom.type, "地点");

    // Matching by requestedId updates properties directly
    const updatedById = upsert({
      id: "ent_custom_loc",
      type: "地点",
      name: "京兆府",
      properties: { guards: 12 },
    });
    assert.equal(updatedById.id, "ent_custom_loc");
    assert.deepEqual(updatedById.properties, { district: "内城", guards: 12 });

    // uniqueId collision suffixing across distinct types sharing the same name slug
    const locNamedSame = upsert({ type: "地点", name: "许七安" });
    assert.equal(locNamedSame.id, "ent_许七安");
    const propNamedSame = upsert({ type: "器物", name: "许七安" });
    assert.equal(propNamedSame.id, "ent_许七安_2");
    const orgNamedSame = upsert({ type: "组织", name: "许七安" });
    assert.equal(orgNamedSame.id, "ent_许七安_3");
  });

  it("updates byKey on rename/retype by ID while preserving pre-existing duplicate keys and first-match semantics", () => {
    const initial: ScreenplayEntity[] = [
      { id: "ent_dup_1", type: "人物", name: "林冲", properties: { first: true } },
      { id: "ent_dup_2", type: "人物", name: "林沖", properties: { second: true } },
    ];
    const req = makeRequest(initial);
    const { state, upsert } = getTool(req);

    // Pre-existing duplicate subjectKey matches first element (like Array.prototype.find)
    const firstMatch = upsert({ type: "character", name: "林冲", properties: { checked: 1 } });
    assert.equal(firstMatch.id, "ent_dup_1");
    assert.deepEqual(firstMatch.properties, { first: true, checked: 1 });

    // Renaming the second duplicate by ID must NOT remove the first duplicate's byKey entry
    const renamedSecond = upsert({ id: "ent_dup_2", type: "人物", name: "豹子头", properties: { alias: true } });
    assert.equal(renamedSecond.id, "ent_dup_2");
    assert.equal(renamedSecond.name, "豹子头");

    // Old key still resolves to ent_dup_1; new key resolves to ent_dup_2
    const stillFirst = upsert({ type: "人物", name: "林冲", properties: { checked: 2 } });
    assert.equal(stillFirst.id, "ent_dup_1");
    const byNewName = upsert({ type: "人物", name: "豹子头", properties: { confirmed: true } });
    assert.equal(byNewName.id, "ent_dup_2");
    assert.equal(byNewName.properties.confirmed, true);

    // Renaming/retyping ent_dup_1 removes its stale key so a subsequent upsert for "林冲" creates a new entity
    const retypedFirst = upsert({ id: "ent_dup_1", type: "地点", name: "风雪山神庙" });
    assert.equal(retypedFirst.id, "ent_dup_1");
    assert.equal(retypedFirst.type, "地点");

    const recreated = upsert({ type: "人物", name: "林冲", properties: { fresh: true } });
    assert.notEqual(recreated.id, "ent_dup_1");
    assert.equal(state.entities.length, 3);

    // New key of ent_dup_1 resolves to ent_dup_1
    const matchedRetyped = upsert({ type: "location", name: "風雪山神廟", properties: { snowy: true } });
    assert.equal(matchedRetyped.id, "ent_dup_1");
    assert.equal(matchedRetyped.properties.snowy, true);
  });

  it("invalidates index on delete_entity, preserves COW immutability, and resyncs after external in-place pushes", () => {
    const originalEntities: ScreenplayEntity[] = [
      { id: "ent_linchong", type: "人物", name: "林冲", properties: { weapon: "花枪" } },
    ];
    const req = makeRequest(originalEntities);
    const snapshotBefore = JSON.stringify(req.project);
    const { state, upsert, remove } = getTool(req);

    // First upsert triggers copy-on-write clone; req.project.entities stays immutable
    const updated = upsert({ id: "ent_linchong", type: "人物", name: "林冲", properties: { mood: "隐忍" } });
    assert.equal(updated.properties.mood, "隐忍");
    assert.equal(req.project!.entities[0].properties.mood, undefined);
    assert.equal(JSON.stringify(req.project), snapshotBefore);
    assert.notEqual(state.entities, req.project!.entities);

    // delete_entity replaces state.entities via withoutEntity -> index rebuilds on next upsert
    const delRes = remove("ent_linchong");
    assert.equal(delRes.deleted, true);
    assert.equal(state.entities.length, 0);

    const recreated = upsert({ type: "人物", name: "林冲", properties: { fresh: true } });
    assert.equal(state.entities.length, 1);
    assert.deepEqual(recreated.properties, { fresh: true });

    // External in-place push (as performed by draftChapters) changes entities.length -> index rebuilds
    state.entities.push({
      id: "ent_draft_luqian",
      type: "人物",
      name: "陸謙",
      properties: { role: "反派" },
    });

    const matchedExternal = upsert({ type: "character", name: "陆谦", properties: { seen: true } });
    assert.equal(matchedExternal.id, "ent_draft_luqian");
    assert.deepEqual(matchedExternal.properties, { role: "反派", seen: true });
    assert.equal(state.entities.length, 2);
  });

  it("scales linearly for 500 inserts from empty and 100 inserts into a 500-entity project", () => {
    // Warm up OpenCC converter and JIT before timing
    {
      const warmReq = makeRequest();
      const { upsert } = getTool(warmReq);
      for (let i = 0; i < 10; i++) {
        upsert({ type: "character", name: `預熱角色_${i}` });
      }
    }

    // 1. 500 entity upserts from empty
    const emptyReq = makeRequest();
    const emptyCtx = getTool(emptyReq);
    const start500 = performance.now();
    for (let i = 0; i < 500; i++) {
      emptyCtx.upsert({
        type: i % 2 === 0 ? "character" : "location",
        name: `實體對象_${i}`,
        properties: { index: i },
      });
    }
    const elapsed500 = performance.now() - start500;
    assert.equal(emptyCtx.state.entities.length, 500);
    assert.ok(
      elapsed500 < 150,
      `Expected 500 entity upserts to stay linear (< 150 ms), took ${elapsed500.toFixed(2)} ms`,
    );

    // 2. 100 entity upserts into an existing 500-entity project
    const existing500: ScreenplayEntity[] = Array.from({ length: 500 }, (_, i) => ({
      id: `ent_existing_${i}`,
      type: i % 2 === 0 ? "人物" : "地点",
      name: `已有實體_${i}`,
      properties: { index: i },
    }));
    const prefilledReq = makeRequest(existing500);
    const prefilledCtx = getTool(prefilledReq);
    const start100Into500 = performance.now();
    for (let i = 0; i < 100; i++) {
      prefilledCtx.upsert({
        type: i % 2 === 0 ? "character" : "location",
        name: `新增實體_${i}`,
        properties: { index: i },
      });
    }
    const elapsed100Into500 = performance.now() - start100Into500;
    assert.equal(prefilledCtx.state.entities.length, 600);
    assert.ok(
      elapsed100Into500 < 100,
      `Expected 100 upserts into 500 entities to stay linear (< 100 ms), took ${elapsed100Into500.toFixed(2)} ms`,
    );
  });
});

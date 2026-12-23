import test from "node:test";
import assert from "node:assert/strict";
import { componentStream } from "./component-stream.ts";

function streamInChunks(name, payload, chunkSize, id = "call_1") {
  const events = [];
  const stream = componentStream(id, name, (event) => events.push(event));
  for (let i = 0; i < payload.length; i += chunkSize) {
    stream.push(payload.slice(i, i + chunkSize));
  }
  return { events, stream };
}

function applyFields(target, fields, append) {
  for (const [key, value] of Object.entries(fields)) {
    if (append && typeof value === "string") {
      target[key] = (typeof target[key] === "string" ? target[key] : "") + value;
    } else {
      target[key] = value;
    }
  }
}

function replayEvents(events) {
  const scenes = [];
  let description = "";
  let edit;
  const editHistory = [];
  for (const event of events) {
    if (event.type !== "patch") continue;
    const { patch } = event;
    if (patch.component === "activity") {
      description = patch.append ? description + patch.description : patch.description;
    } else if (patch.component === "scene") {
      const target = (scenes[patch.index] ??= { fields: {}, beats: [] });
      applyFields(target.fields, patch.fields, patch.append);
    } else if (patch.component === "beat") {
      const target = (scenes[patch.scene] ??= { fields: {}, beats: [] });
      const beat = (target.beats[patch.index] ??= {});
      applyFields(beat, patch.fields, patch.append);
    } else if (patch.component === "edit") {
      const text = patch.append && edit?.field === patch.field ? edit.text + patch.text : patch.text;
      edit = { component: "edit", field: patch.field, text, objectId: patch.objectId };
      editHistory.push(edit);
    }
  }
  return { description, scenes, edit, editHistory };
}

test("write_scenes streams scene and beat patches identically in 1-char, 4-char, and 8-char chunks", () => {
  const payload = JSON.stringify({
    desc: "撰写雾港第一场",
    scenes: [
      {
        source_chapters: [1, 2],
        title: "雾港码头\n夜色",
        slugline: { location: "码头", location_id: "loc_1", time: "夜" },
        summary: '林雾说："潮水退了"😀',
        objective: "寻找旧船",
        beats: [
          { type: "action", content: "雾气弥漫\t灯塔闪烁。" },
          { type: "dialogue", speaker: "林雾", entity_id: "e1", content: "快走！" },
        ],
      },
      {
        source_chapters: [3],
        title: "灯塔内部",
        location: "灯塔",
        location_id: "loc_2",
        time: "深夜",
        beats: [{ type: "action", content: "齿轮转动。" }],
      },
    ],
  });

  const expectedFinal = {
    description: "撰写雾港第一场",
    scenes: [
      {
        fields: {
          chapter: 1,
          title: "雾港码头\n夜色",
          location: "码头",
          locationId: "loc_1",
          time: "夜",
          summary: '林雾说："潮水退了"😀',
          objective: "寻找旧船",
        },
        beats: [
          { type: "action", content: "雾气弥漫\t灯塔闪烁。" },
          { type: "dialogue", speaker: "林雾", speakerId: "e1", content: "快走！" },
        ],
      },
      {
        fields: {
          chapter: 3,
          title: "灯塔内部",
          location: "灯塔",
          locationId: "loc_2",
          time: "深夜",
        },
        beats: [{ type: "action", content: "齿轮转动。" }],
      },
    ],
  };

  for (const chunkSize of [1, 4, 8]) {
    const { events } = streamInChunks("write_scenes", payload, chunkSize);
    const replayed = replayEvents(events);
    assert.deepStrictEqual({ description: replayed.description, scenes: replayed.scenes }, expectedFinal);
    assert.ok(events.length > 10, `expected progressive events for chunkSize=${chunkSize}`);
  }
});

test("upsert_scene streams beats as scene patches and title/summary as edit patches", () => {
  const withBeats = JSON.stringify({
    desc: "更新场景",
    id: "sc_1",
    title: "新标题",
    summary: "新摘要",
    beats: [{ type: "action", content: "推门而入" }],
  });
  for (const chunkSize of [1, 4, 8]) {
    const { events } = streamInChunks("upsert_scene", withBeats, chunkSize);
    const replayed = replayEvents(events);
    assert.equal(replayed.description, "更新场景");
    assert.deepStrictEqual(replayed.scenes, [
      {
        fields: { title: "新标题", summary: "新摘要" },
        beats: [{ type: "action", content: "推门而入" }],
      },
    ]);
  }

  const titleOnly = JSON.stringify({ desc: "改标题", id: "sc_2", title: "仅改标题" });
  for (const chunkSize of [1, 4, 8]) {
    const { events } = streamInChunks("upsert_scene", titleOnly, chunkSize);
    const replayed = replayEvents(events);
    assert.equal(replayed.description, "改标题");
    assert.deepStrictEqual(replayed.edit, {
      component: "edit",
      field: "title",
      text: "仅改标题",
      objectId: "sc_2",
    });
  }

  const summaryOnly = JSON.stringify({ id: "sc_3", objective: "确认潮汐" });
  for (const chunkSize of [1, 4, 8]) {
    const { events } = streamInChunks("upsert_scene", summaryOnly, chunkSize);
    const replayed = replayEvents(events);
    assert.deepStrictEqual(replayed.edit, {
      component: "edit",
      field: "summary",
      text: "确认潮汐",
      objectId: "sc_3",
    });
  }
});

test("set_chapters streams latest chapter title across array entries", () => {
  const payload = JSON.stringify({
    desc: "整理目录",
    chapters: [{ title: "第一章 雾港" }, { title: "第二章 钟声" }],
  });
  for (const chunkSize of [1, 4, 8]) {
    const { events } = streamInChunks("set_chapters", payload, chunkSize);
    const replayed = replayEvents(events);
    const chapterTexts = replayed.editHistory.map((e) => e.text);
    if (chunkSize <= 4) assert.ok(chapterTexts.includes("第一章 雾港"));
    assert.equal(chapterTexts.at(-1), "第二章 钟声");
  }
});

test("set_property handles string, number, boolean, null, mark_unknown, and delete", () => {
  const cases = [
    [{ id: "e1", action: "set", value: null }, "未知"],
    [{ id: "e1", action: "mark_unknown" }, "未知"],
    [{ id: "e1", action: "delete" }, "删除属性"],
    [{ id: "e1", action: "set", value: true }, "true"],
    [{ id: "e1", action: "set", value: false }, "false"],
    [{ id: "e1", action: "set", value: -42.5 }, "-42.5"],
    [{ id: "e1", action: "set", value: "船长" }, "船长"],
  ];

  for (const [body, expectedText] of cases) {
    const payload = JSON.stringify(body);
    for (const chunkSize of [1, 4, 8]) {
      const { events } = streamInChunks("set_property", payload, chunkSize);
      const replayed = replayEvents(events);
      assert.deepStrictEqual(replayed.edit, {
        component: "edit",
        field: "property",
        text: expectedText,
        objectId: "e1",
      });
    }
  }
});

test("replace_selection handles leading whitespace, split escapes, and surrogate pairs", () => {
  const payload = '  \n\t{"desc":"替换选区","text":"中文\\u4e2d\\u6587\\n\\"quote\\"\\\\slash\\t\\uD83D\\uDE00"}';
  const expected = '中文中文\n"quote"\\slash\t😀';

  for (const chunkSize of [1, 4, 8]) {
    const { events } = streamInChunks("replace_selection", payload, chunkSize);
    const replayed = replayEvents(events);
    assert.equal(replayed.description, "替换选区");
    assert.deepStrictEqual(replayed.edit, {
      component: "edit",
      field: "selection",
      text: expected,
      objectId: undefined,
    });
  }
});

test("lookup suppresses scene and edit patches while still emitting activity desc", () => {
  const payload = JSON.stringify({
    desc: "检索设定",
    lookup: { query: "雾港" },
    scenes: [{ title: "不应发出" }],
  });
  for (const chunkSize of [1, 4, 8]) {
    const { events } = streamInChunks("write_scenes", payload, chunkSize);
    assert.ok(events.length > 0);
    assert.ok(events.every((e) => e.type === "patch" && e.patch.component === "activity"));
    const replayed = replayEvents(events);
    assert.equal(replayed.description, "检索设定");
  }
});

test("malformed and non-object JSON halt silently without throwing", () => {
  const malformedPayloads = [
    "not json at all",
    "[1, 2, 3]",
    '"just a string"',
    '{"text":"bad\\xescape"}',
    '{"text":"bad\\u123g"}',
    '{"text":"raw\nnewline"}',
    '{"text":"ok", broken}',
    '{"value":01}',
    '{"text":"ok"} trailing garbage',
  ];

  for (const payload of malformedPayloads) {
    for (const chunkSize of [1, 4, 8]) {
      assert.doesNotThrow(() => {
        streamInChunks("replace_selection", payload, chunkSize);
      });
    }
  }

  // Valid prefix emits before malformed suffix halts silently.
  const events = [];
  const stream = componentStream("call_bad", "replace_selection", (e) => events.push(e));
  stream.push('{"text":"hello"');
  stream.push(", broken}");
  stream.push('{"text":"ignored"}');
  assert.deepStrictEqual(events, [
    { type: "patch", id: "call_bad", patch: { component: "edit", field: "selection", text: "hello", objectId: undefined } },
  ]);
});

test("discard emits tool_discard only after non-empty delta arrived", () => {
  const emptyEvents = [];
  const emptyStream = componentStream("call_empty", "write_scenes", (e) => emptyEvents.push(e));
  emptyStream.discard();
  emptyStream.push("");
  emptyStream.discard();
  assert.deepStrictEqual(emptyEvents, []);

  const nonEmptyEvents = [];
  const nonEmptyStream = componentStream("call_nonempty", "write_scenes", (e) => nonEmptyEvents.push(e));
  nonEmptyStream.push(" ");
  nonEmptyStream.discard();
  assert.deepStrictEqual(nonEmptyEvents, [{ type: "tool_discard", id: "call_nonempty" }]);
});

test("regression: growing strings emit incremental append deltas without re-emitting full prefixes", () => {
  const longText = "雾港灯塔夜色潮水退去脚步声回荡在石板路上。".repeat(20);
  const payload = JSON.stringify({ desc: "长文本替换测试描述", text: longText });
  const { events } = streamInChunks("replace_selection", payload, 4);

  const activityPatches = events.filter((e) => e.type === "patch" && e.patch.component === "activity").map((e) => e.patch);
  assert.ok(activityPatches.length > 2);
  assert.equal(activityPatches[0].append, undefined);
  for (const patch of activityPatches.slice(1)) {
    assert.equal(patch.append, true);
    assert.ok(patch.description.length <= 4, `expected delta suffix, got length ${patch.description.length}`);
  }

  const editPatches = events.filter((e) => e.type === "patch" && e.patch.component === "edit").map((e) => e.patch);
  assert.ok(editPatches.length > 50);
  assert.equal(editPatches[0].append, undefined);
  const totalEmittedChars = editPatches.reduce((sum, p) => sum + p.text.length, 0);
  assert.equal(totalEmittedChars, longText.length, "total emitted edit characters must equal final string length (no prefix re-emission)");
  for (const patch of editPatches.slice(1)) {
    assert.equal(patch.append, true);
    assert.ok(patch.text.length <= 4, `expected delta suffix <= 4 chars, got ${patch.text.length}`);
  }

  // Same check for write_scenes beat content
  const scenePayload = JSON.stringify({
    scenes: [{ title: "第一场雾港码头夜色", beats: [{ type: "action", content: longText }] }],
  });
  const sceneStream = streamInChunks("write_scenes", scenePayload, 4);
  const beatContentPatches = sceneStream.events
    .filter((e) => e.type === "patch" && e.patch.component === "beat" && typeof e.patch.fields.content === "string")
    .map((e) => e.patch);
  assert.ok(beatContentPatches.length > 50);
  const totalBeatChars = beatContentPatches.reduce((sum, p) => sum + p.fields.content.length, 0);
  assert.equal(totalBeatChars, longText.length, "total emitted beat content characters must equal final string length");
  assert.equal(replayEvents(sceneStream.events).scenes[0].beats[0].content, longText);
});

test("mixed field transitions keep append valid for new fields and omit append on non-prefix replacements", () => {
  // Single chunk closes a growing title and opens summary on the same scene object.
  const events = [];
  const stream = componentStream("call_mix", "write_scenes", (e) => events.push(e));
  stream.push('{"scenes":[{"title":"雾');
  stream.push('港","summary":"潮水');
  stream.push('退去"}]}');

  const scenePatches = events.filter((e) => e.type === "patch" && e.patch.component === "scene").map((e) => e.patch);
  assert.deepStrictEqual(scenePatches, [
    { component: "scene", index: 0, fields: { title: "雾" } },
    { component: "scene", index: 0, fields: { title: "港", summary: "潮水" }, append: true },
    { component: "scene", index: 0, fields: { summary: "退去" }, append: true },
  ]);
  assert.deepStrictEqual(replayEvents(events).scenes, [
    { fields: { title: "雾港", summary: "潮水退去" }, beats: [] },
  ]);

  // Non-prefix replacement in set_chapters omits append when moving to next chapter.
  const chapterEvents = [];
  const chapterStream = componentStream("call_ch", "set_chapters", (e) => chapterEvents.push(e));
  chapterStream.push('{"chapters":[{"title":"第一章"},{"title":"第二章');
  chapterStream.push(' 钟声"}]}');
  const chapterPatches = chapterEvents.filter((e) => e.type === "patch" && e.patch.component === "edit").map((e) => e.patch);
  assert.equal(chapterPatches[0].append, undefined);
  assert.equal(chapterPatches[0].text, "第二章");
  assert.equal(chapterPatches[1].append, true);
  assert.equal(chapterPatches[1].text, " 钟声");
});

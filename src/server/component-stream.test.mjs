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

function replayScenes(events) {
  const scenes = [];
  let description = "";
  for (const event of events) {
    if (event.type !== "patch") continue;
    if (event.patch.component === "activity") {
      description = event.patch.description;
    } else if (event.patch.component === "scene") {
      const target = (scenes[event.patch.index] ??= { fields: {}, beats: [] });
      Object.assign(target.fields, event.patch.fields);
    } else if (event.patch.component === "beat") {
      const target = (scenes[event.patch.scene] ??= { fields: {}, beats: [] });
      const beat = (target.beats[event.patch.index] ??= {});
      Object.assign(beat, event.patch.fields);
    }
  }
  return { description, scenes };
}

test("write_scenes streams scene and beat patches identically in 1-char and 4-char chunks", () => {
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

  for (const chunkSize of [1, 4]) {
    const { events } = streamInChunks("write_scenes", payload, chunkSize);
    assert.deepStrictEqual(replayScenes(events), expectedFinal);
    assert.ok(events.length > 20, `expected progressive events for chunkSize=${chunkSize}`);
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
  for (const chunkSize of [1, 4]) {
    const { events } = streamInChunks("upsert_scene", withBeats, chunkSize);
    const replayed = replayScenes(events);
    assert.equal(replayed.description, "更新场景");
    assert.deepStrictEqual(replayed.scenes, [
      {
        fields: { title: "新标题", summary: "新摘要" },
        beats: [{ type: "action", content: "推门而入" }],
      },
    ]);
  }

  const titleOnly = JSON.stringify({ desc: "改标题", id: "sc_2", title: "仅改标题" });
  for (const chunkSize of [1, 4]) {
    const { events } = streamInChunks("upsert_scene", titleOnly, chunkSize);
    const edits = events.filter((e) => e.type === "patch" && e.patch.component === "edit");
    assert.deepStrictEqual(edits.at(-1), {
      type: "patch",
      id: "call_1",
      patch: { component: "edit", field: "title", text: "仅改标题", objectId: "sc_2" },
    });
  }

  const summaryOnly = JSON.stringify({ id: "sc_3", objective: "确认潮汐" });
  for (const chunkSize of [1, 4]) {
    const { events } = streamInChunks("upsert_scene", summaryOnly, chunkSize);
    const edits = events.filter((e) => e.type === "patch" && e.patch.component === "edit");
    assert.deepStrictEqual(edits.at(-1), {
      type: "patch",
      id: "call_1",
      patch: { component: "edit", field: "summary", text: "确认潮汐", objectId: "sc_3" },
    });
  }
});

test("set_chapters streams latest chapter title across array entries", () => {
  const payload = JSON.stringify({
    desc: "整理目录",
    chapters: [{ title: "第一章 雾港" }, { title: "第二章 钟声" }],
  });
  for (const chunkSize of [1, 4]) {
    const { events } = streamInChunks("set_chapters", payload, chunkSize);
    const chapterTexts = events
      .filter((e) => e.type === "patch" && e.patch.component === "edit")
      .map((e) => e.patch.text);
    assert.ok(chapterTexts.includes("第一章 雾港"));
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
    for (const chunkSize of [1, 4]) {
      const { events } = streamInChunks("set_property", payload, chunkSize);
      const last = events.at(-1);
      assert.deepStrictEqual(last, {
        type: "patch",
        id: "call_1",
        patch: { component: "edit", field: "property", text: expectedText, objectId: "e1" },
      });
    }
  }
});

test("replace_selection handles leading whitespace, split escapes, and surrogate pairs", () => {
  const payload = '  \n\t{"desc":"替换选区","text":"中文\\u4e2d\\u6587\\n\\"quote\\"\\\\slash\\t\\uD83D\\uDE00"}';
  const expected = '中文中文\n"quote"\\slash\t😀';

  for (const chunkSize of [1, 4]) {
    const { events } = streamInChunks("replace_selection", payload, chunkSize);
    const activity = events.filter((e) => e.type === "patch" && e.patch.component === "activity");
    const edits = events.filter((e) => e.type === "patch" && e.patch.component === "edit");
    assert.deepStrictEqual(activity.at(-1), {
      type: "patch",
      id: "call_1",
      patch: { component: "activity", description: "替换选区" },
    });
    assert.deepStrictEqual(edits.at(-1), {
      type: "patch",
      id: "call_1",
      patch: { component: "edit", field: "selection", text: expected, objectId: undefined },
    });
  }
});

test("lookup suppresses scene and edit patches while still emitting activity desc", () => {
  const payload = JSON.stringify({
    desc: "检索设定",
    lookup: { query: "雾港" },
    scenes: [{ title: "不应发出" }],
  });
  for (const chunkSize of [1, 4]) {
    const { events } = streamInChunks("write_scenes", payload, chunkSize);
    assert.ok(events.length > 0);
    assert.ok(events.every((e) => e.type === "patch" && e.patch.component === "activity"));
    const last = events.at(-1);
    assert.deepStrictEqual(last, {
      type: "patch",
      id: "call_1",
      patch: { component: "activity", description: "检索设定" },
    });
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
    for (const chunkSize of [1, 4]) {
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

import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { runScreenplayAgent } from "./screenplay-agent";
import { generateScreenplay } from "./generate";
import type { AgentStreamEvent, GenerateRequest } from "../types/api";
import type { ScreenplayDocument } from "../types/screenplay";

interface ResponsesBody {
  tools?: { name: string }[];
  input?: { role?: string; type?: string; content?: string; output?: string; name?: string }[];
  text?: { format?: { type?: string } };
}

interface MockStepContext {
  postIndex: number;
  body: ResponsesBody;
  declaredTools: string[];
}

async function withMockResponses(
  handler: (ctx: MockStepContext) => unknown[],
  fn: (stats: { posts: ResponsesBody[] }) => Promise<void>,
) {
  const posts: ResponsesBody[] = [];
  const server = http.createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/responses") {
      res.writeHead(404);
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ResponsesBody;
    posts.push(body);
    const declaredTools = (body.tools ?? []).map(t => t.name);
    const output = handler({ postIndex: posts.length, body, declaredTools });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      output,
      usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
    }));
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const prevUrl = process.env.OPENAI_BASE_URL;
  const prevModel = process.env.OPENAI_MODEL;
  const prevKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${address.port}`;
  process.env.OPENAI_MODEL = "mock-model";
  process.env.OPENAI_API_KEY = "mock-key";

  try {
    await fn({ posts });
  } finally {
    server.close();
    if (prevUrl === undefined) delete process.env.OPENAI_BASE_URL; else process.env.OPENAI_BASE_URL = prevUrl;
    if (prevModel === undefined) delete process.env.OPENAI_MODEL; else process.env.OPENAI_MODEL = prevModel;
    if (prevKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prevKey;
  }
}

function baseProject(): ScreenplayDocument {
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
    adaptation: { style: "标准剧本" },
    entities: [
      { id: "ent_linchong", type: "character", name: "林冲", properties: { weapon: "花枪" } },
    ],
    relations: [],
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

function baseRequest(overrides: Partial<GenerateRequest> = {}): GenerateRequest {
  return {
    mode: "auto",
    instruction: "根据第一章原文把第一场标题改成风雪山神庙",
    source: {
      title: "水浒节选",
      author: "施耐庵",
      chapters: [
        { index: 1, title: "第一章", content: "林冲冒雪来到风雪山神庙。" },
        { index: 2, title: "第二章", content: "陆谦在草料场外纵火。" },
      ],
    },
    adaptation: { style: "标准剧本", audience: "", notes: [] },
    project: baseProject(),
    ...overrides,
  };
}

function toolCall(id: string, name: string, args: Record<string, unknown>) {
  return { type: "function_call", call_id: id, name, arguments: JSON.stringify(args) };
}

function textReply(text: string) {
  return { type: "message", content: [{ type: "output_text", text }] };
}

describe("Unified auto mode single-session agent", () => {
  it("completes auto edit in one session with zero start_writing round-trips and zero duplicate reads", async () => {
    let readChapterCalls = 0;
    const events: AgentStreamEvent[] = [];

    await withMockResponses(({ postIndex, body, declaredTools }) => {
      // Regression assertion: auto mode must never declare start_writing
      assert.ok(!declaredTools.includes("start_writing"), "auto mode must not expose start_writing");
      assert.ok(declaredTools.includes("read_chapter"));
      assert.ok(declaredTools.includes("upsert_scene"));
      assert.ok(declaredTools.includes("finish"));
      assert.ok(declaredTools.includes("draft_chapters"));

      const input = body.input ?? [];
      const hasReadResult = input.some(m => m.type === "function_call_output" && m.output?.includes("风雪山神庙"));
      const hasUpsertResult = input.some(m => m.type === "function_call_output" && m.output?.includes("\"title\":\"风雪山神庙\""));

      if (!hasReadResult) {
        readChapterCalls++;
        return [toolCall(`call_${postIndex}`, "read_chapter", { desc: "查阅第一章", chapter_index: 1 })];
      }
      if (!hasUpsertResult) {
        return [toolCall(`call_${postIndex}`, "upsert_scene", { desc: "修改场名", id: "scene_001", title: "风雪山神庙" })];
      }
      return [toolCall(`call_${postIndex}`, "finish", { desc: "完成修改", summary: "已将第一场标题改为风雪山神庙。" })];
    }, async ({ posts }) => {
      const response = await generateScreenplay(baseRequest(), { onEvent: e => events.push(e) });
      // Benchmark assertion: 3 POSTs (read -> edit -> finish) vs 5 POSTs before, 0 duplicate reads vs 1 before
      assert.equal(posts.length, 3, `Expected 3 HTTP POSTs, got ${posts.length}`);
      assert.equal(readChapterCalls, 1, `Expected 1 read_chapter call (0 duplicates), got ${readChapterCalls}`);
      assert.equal(response.readOnly, undefined);
      assert.equal(response.screenplay.scenes[0].title, "风雪山神庙");
      assert.equal(response.agent.summary, "已将第一场标题改为风雪山神庙。");
      assert.ok(events.some(e => e.type === "mutation" && e.mutation.op === "upsert_scene" && e.touched?.kind === "scene" && e.touched.id === "scene_001"));
      assert.ok(!events.some(e => e.type === "state"));
      assert.ok(!events.some(e => e.type === "tool_start" && e.name === "start_writing"));
    });
  });

  it("answers read-only questions in auto mode with readOnly: true and zero mutations", async () => {
    const req = baseRequest({ instruction: "第一章里林冲去了哪里？" });
    const before = JSON.stringify(req.project);

    await withMockResponses(({ postIndex, body }) => {
      const hasReadResult = (body.input ?? []).some(m => m.type === "function_call_output" && m.output?.includes("风雪山神庙"));
      if (!hasReadResult) {
        return [toolCall(`call_${postIndex}`, "read_chapter", { desc: "查阅第一章", chapter_index: 1 })];
      }
      return [textReply("第一章里林冲冒雪来到了风雪山神庙。")];
    }, async ({ posts }) => {
      const result = await runScreenplayAgent(req);
      assert.equal(posts.length, 2);
      assert.equal(result.readOnly, true);
      assert.equal(result.trace.summary, "第一章里林冲冒雪来到了风雪山神庙。");
      assert.deepEqual(result.entities, req.project!.entities);
      assert.deepEqual(result.relations, req.project!.relations);
      assert.deepEqual(result.scenes, req.project!.scenes);
      assert.equal(JSON.stringify(req.project), before);
    });
  });

  it("keeps ask mode strictly read-only with only reader tools", async () => {
    const req = baseRequest({ mode: "ask", instruction: "林冲拿的什么武器？" });

    await withMockResponses(({ declaredTools }) => {
      assert.ok(declaredTools.includes("read_chapter"));
      assert.ok(declaredTools.includes("get_project"));
      assert.ok(!declaredTools.includes("upsert_scene"));
      assert.ok(!declaredTools.includes("upsert_entity"));
      assert.ok(!declaredTools.includes("edit_beat"));
      assert.ok(!declaredTools.includes("finish"));
      assert.ok(!declaredTools.includes("draft_chapters"));
      assert.ok(!declaredTools.includes("start_writing"));
      return [textReply("林冲拿的是花枪。")];
    }, async ({ posts }) => {
      const result = await runScreenplayAgent(req);
      assert.equal(posts.length, 1);
      assert.equal(result.readOnly, true);
      assert.equal(result.trace.summary, "林冲拿的是花枪。");
    });
  });

  it("disallows plain-text completion after a mutating tool succeeds until finish passes validateProject", async () => {
    await withMockResponses(({ postIndex }) => {
      if (postIndex === 1) {
        return [toolCall("call_1", "upsert_scene", { desc: "更新场名", id: "scene_001", title: "山神庙夜雪" })];
      }
      if (postIndex === 2) {
        // Model attempts to exit on plain text after mutating; session must reject this
        return [textReply("我已经把标题改成山神庙夜雪了。")];
      }
      return [toolCall("call_3", "finish", { desc: "核对剧本", summary: "已更新标题为山神庙夜雪。" })];
    }, async ({ posts }) => {
      const result = await runScreenplayAgent(baseRequest());
      assert.equal(posts.length, 3);
      assert.equal(result.readOnly, undefined);
      assert.equal(result.scenes[0].title, "山神庙夜雪");
      assert.equal(result.trace.summary, "已更新标题为山神庙夜雪。");
      // Verify the session prompted the model to call finish after the rejected plain-text reply
      const lastInput = posts[2].input ?? [];
      assert.ok(lastInput.some(m => m.role === "user" && m.content?.includes("finish")));
    });
  });

  it("allows direct edit_beat in auto mode without a routing turn or extra finish turn", async () => {
    const events: AgentStreamEvent[] = [];
    const req = baseRequest({
      instruction: "把这句台词改得更急促",
      context: {
        scene: "scene_001",
        target: { kind: "beat", id: "scene_001", beat: 1, label: "林冲的对白" },
        conversation: [],
      },
    });

    await withMockResponses(({ declaredTools }) => {
      assert.ok(declaredTools.includes("edit_beat"));
      assert.ok(!declaredTools.includes("start_writing"));
      return [toolCall("call_1", "edit_beat", { desc: "改写林冲对白", content: "雪越来越大了，快进去！" })];
    }, async ({ posts }) => {
      const result = await runScreenplayAgent(req, { onEvent: e => events.push(e) });
      assert.equal(posts.length, 1);
      assert.equal(result.readOnly, undefined);
      assert.equal(result.scenes[0].beats[1].content, "雪越来越大了，快进去！");
      assert.equal(result.trace.summary, "改写林冲对白");
      assert.ok(events.some(e => e.type === "mutation" && e.mutation.op === "edit_beat" && e.touched?.kind === "scene"));
    });
  });

  it("allows direct set_property and replace_selection in auto mode in 1 turn", async () => {
    const propReq = baseRequest({
      instruction: "把武器改成丈八蛇矛",
      context: {
        target: { kind: "entity", id: "ent_linchong", property: "weapon", label: "林冲 · weapon" },
        conversation: [],
      },
    });

    await withMockResponses(({ declaredTools }) => {
      assert.ok(declaredTools.includes("set_property"));
      return [toolCall("call_1", "set_property", { desc: "修改武器属性", action: "set", value: "丈八蛇矛" })];
    }, async ({ posts }) => {
      const result = await runScreenplayAgent(propReq);
      assert.equal(posts.length, 1);
      assert.equal(result.readOnly, undefined);
      assert.equal(result.entities[0].properties.weapon, "丈八蛇矛");
    });

    const events: AgentStreamEvent[] = [];
    const selReq = baseRequest({
      instruction: "精简这段原文",
      context: {
        chapter: 1,
        target: { kind: "source", label: "第一章选段", excerpt: "林冲冒雪来到风雪山神庙。", start: 0 },
        conversation: [],
      },
    });

    await withMockResponses(({ declaredTools }) => {
      assert.ok(declaredTools.includes("replace_selection"));
      return [toolCall("call_1", "replace_selection", { desc: "精简原文选段", text: "林冲冒雪入庙。" })];
    }, async ({ posts }) => {
      const result = await runScreenplayAgent(selReq, { onEvent: e => events.push(e) });
      assert.equal(posts.length, 1);
      assert.equal(result.readOnly, undefined);
      assert.equal(result.replacement, "林冲冒雪入庙。");
      assert.ok(!events.some(e => e.type === "state" || e.type === "mutation"));
    });
  });

  it("requires finish when a focused edit is combined with another mutating tool", async () => {
    const req = baseRequest({
      instruction: "添加新角色陆谦并修改这句对白",
      context: {
        scene: "scene_001",
        target: { kind: "beat", id: "scene_001", beat: 1, label: "林冲的对白" },
        conversation: [],
      },
    });

    await withMockResponses(({ postIndex }) => {
      if (postIndex === 1) {
        return [
          toolCall("call_1", "edit_beat", { desc: "修改对白", content: "外面是谁？" }),
          toolCall("call_2", "upsert_entity", { desc: "新增陆谦", type: "character", name: "陆谦" }),
        ];
      }
      return [toolCall("call_3", "finish", { desc: "核对剧本", summary: "已更新对白并新增陆谦。" })];
    }, async ({ posts }) => {
      const result = await runScreenplayAgent(req);
      assert.equal(posts.length, 2);
      assert.equal(result.readOnly, undefined);
      assert.equal(result.scenes[0].beats[1].content, "外面是谁？");
      assert.ok(result.entities.some(e => e.name === "陆谦"));
      assert.equal(result.trace.summary, "已更新对白并新增陆谦。");
    });
  });

  it("triggers draftChapters when draft_chapters handoff tool is called in auto mode", async () => {
    const events: AgentStreamEvent[] = [];
    const req = baseRequest({
      instruction: "改编当前章",
      context: { chapter: 2, conversation: [] },
    });

    await withMockResponses(({ postIndex, body }) => {
      if (postIndex === 1) {
        return [toolCall("call_1", "draft_chapters", { desc: "改编第二章", target: "current" })];
      }
      // draftChapters uses outputTool JSON mode (text.format.type === "json_object")
      assert.equal(body.text?.format?.type, "json_object");
      return [textReply(JSON.stringify({
        desc: "起草第二章",
        scenes: [{
          source_chapters: [2],
          title: "火烧草料场",
          location: "草料场",
          time: "夜",
          interior_exterior: "EXT",
          summary: "陆谦纵火。",
          quote: "陆谦在草料场外纵火。",
          beats: [{ type: "action", content: "火光冲天，草料场燃起大火。" }],
        }],
      }))];
    }, async ({ posts }) => {
      const result = await runScreenplayAgent(req, { onEvent: e => events.push(e) });
      assert.equal(posts.length, 2);
      assert.equal(result.readOnly, undefined);
      assert.equal(result.scenes.length, 2);
      assert.ok(result.scenes.some(s => s.title === "火烧草料场" && s.source_chapters.includes(2)));
      assert.ok(events.some(e => e.type === "reading" && e.chapters.includes(2)));
      assert.ok(events.some(e => e.type === "draft"));
    });
  });

  it("keeps draft_chapters error inside unified session when target chapter is already covered", async () => {
    const req = baseRequest({
      instruction: "把第一章的场景重写一下",
      context: { chapter: 1, conversation: [] },
    });

    await withMockResponses(({ postIndex, body }) => {
      if (postIndex === 1) {
        return [toolCall("call_1", "draft_chapters", { desc: "尝试改编第一章", target: "current" })];
      }
      if (postIndex === 2) {
        const lastOutput = (body.input ?? []).findLast(m => m.type === "function_call_output")?.output ?? "";
        assert.ok(lastOutput.includes("已有场景"));
        return [toolCall("call_2", "upsert_scene", { desc: "重写第一场", id: "scene_001", title: "大雪夜行" })];
      }
      return [toolCall("call_3", "finish", { desc: "完成重写", summary: "已重写第一场。" })];
    }, async ({ posts }) => {
      const result = await runScreenplayAgent(req);
      assert.equal(posts.length, 3);
      assert.equal(result.scenes[0].title, "大雪夜行");
      assert.equal(result.readOnly, undefined);
    });
  });

  it("triggers draftChapters for chapters and book targets and validates full coverage on book", async () => {
    const chaptersReq = baseRequest({
      instruction: "把第二章改编成剧本",
      context: { conversation: [] },
    });

    await withMockResponses(({ postIndex, body }) => {
      if (postIndex === 1) {
        return [toolCall("call_1", "draft_chapters", { desc: "改编指定章节", target: "chapters", chapters: [2] })];
      }
      assert.equal(body.text?.format?.type, "json_object");
      return [textReply(JSON.stringify({
        desc: "起草第二章",
        scenes: [{
          source_chapters: [2],
          title: "草料场纵火",
          beats: [{ type: "action", content: "陆谦点燃火折子。" }],
        }],
      }))];
    }, async ({ posts }) => {
      const result = await runScreenplayAgent(chaptersReq);
      assert.equal(posts.length, 2);
      assert.equal(result.readOnly, undefined);
      assert.ok(result.scenes.some(s => s.title === "草料场纵火" && s.source_chapters.includes(2)));
    });

    const bookReq = baseRequest({
      instruction: "把整本书改编为剧本",
      project: undefined,
      context: { conversation: [] },
    });

    await withMockResponses(({ postIndex, body }) => {
      if (postIndex === 1) {
        return [toolCall("call_1", "draft_chapters", { desc: "改编全书", target: "book" })];
      }
      assert.equal(body.text?.format?.type, "json_object");
      return [textReply(JSON.stringify({
        desc: "起草全书",
        scenes: [
          {
            source_chapters: [1],
            title: "雪夜赴庙",
            beats: [{ type: "action", content: "林冲冒雪赶往山神庙。" }],
          },
          {
            source_chapters: [2],
            title: "火烧草料场",
            beats: [{ type: "action", content: "草料场外火光冲天。" }],
          },
        ],
      }))];
    }, async ({ posts }) => {
      const result = await runScreenplayAgent(bookReq);
      assert.equal(posts.length, 2);
      assert.equal(result.readOnly, undefined);
      assert.equal(result.scenes.length, 2);
      assert.deepEqual(result.scenes.flatMap(s => s.source_chapters).sort(), [1, 2]);
    });
  });

  it("keeps direct edit and adapt modes unchanged", async () => {
    const editReq = baseRequest({
      mode: "edit",
      instruction: "修改这句台词",
      context: {
        scene: "scene_001",
        target: { kind: "beat", id: "scene_001", beat: 1, label: "林冲的对白" },
        conversation: [],
      },
    });
    await withMockResponses(({ body }) => {
      assert.equal(body.text?.format?.type, "json_object");
      return [textReply(JSON.stringify({ desc: "更新台词", content: "风雪更紧了。" }))];
    }, async ({ posts }) => {
      const result = await runScreenplayAgent(editReq);
      assert.equal(posts.length, 1);
      assert.equal(result.scenes[0].beats[1].content, "风雪更紧了。");
    });

    const adaptReq = baseRequest({
      mode: "adapt",
      instruction: undefined,
      chapter_indexes: [2],
    });
    await withMockResponses(({ body }) => {
      assert.equal(body.text?.format?.type, "json_object");
      return [textReply(JSON.stringify({
        desc: "起草第二章",
        scenes: [{
          source_chapters: [2],
          title: "草料场起火",
          beats: [{ type: "action", content: "火焰吞没草料场。" }],
        }],
      }))];
    }, async ({ posts }) => {
      const result = await runScreenplayAgent(adaptReq);
      assert.equal(posts.length, 1);
      assert.equal(result.scenes.length, 2);
      assert.ok(result.scenes.some(s => s.title === "草料场起火"));
    });
  });
});

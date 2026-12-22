import { NextResponse } from "next/server";
import { parseManuscript } from "@/lib/manuscript";
import { RequestValidationError } from "@/server/errors";
import { GenerationError, generateScreenplay } from "@/server/generate";
import { guardGenerateRequest } from "@/server/request-guard";
import type { AgentStreamEvent, GenerateRequest } from "@/types/api";

export const runtime = "nodejs";

const VALID_MODES = new Set(["ask", "edit", "adapt", "auto"]);
const VALID_TARGET_KINDS = new Set(["source", "scene", "beat", "entity", "relation", "text", "project"]);
const VALID_BEAT_TYPES = new Set(["action", "dialogue", "transition", "note"]);
const VALID_INT_EXT = new Set(["INT", "EXT", "INT/EXT"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function isOptionalNullableString(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === "string";
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function validateProjectChapter(chapter: unknown): void {
  if (!isRecord(chapter) || !isPositiveInt(chapter.index) || typeof chapter.title !== "string") {
    throw new RequestValidationError("project.source.chapters 格式无效");
  }
  if (chapter.adaptation !== undefined && chapter.adaptation !== null) {
    throw new RequestValidationError("project.source.chapters 格式无效");
  }
  if (!isOptionalNullableString(chapter.review_note) || !isOptionalNullableString(chapter.summary)) {
    throw new RequestValidationError("project.source.chapters 格式无效");
  }
  if (chapter.start !== undefined && !isNonNegativeInt(chapter.start)) {
    throw new RequestValidationError("project.source.chapters 格式无效");
  }
  if (chapter.end !== undefined && !isNonNegativeInt(chapter.end)) {
    throw new RequestValidationError("project.source.chapters 格式无效");
  }
}

function validateProject(project: unknown): void {
  if (!isRecord(project)) {
    throw new RequestValidationError("project 格式无效");
  }
  if (!isRecord(project.source) || typeof project.source.title !== "string" || !isOptionalString(project.source.author)) {
    throw new RequestValidationError("project.source 格式无效");
  }
  if (!Array.isArray(project.source.chapters)) {
    throw new RequestValidationError("project.source.chapters 格式无效");
  }
  for (const chapter of project.source.chapters) {
    validateProjectChapter(chapter);
  }

  if (!isRecord(project.adaptation) || typeof project.adaptation.style !== "string" || !isOptionalString(project.adaptation.audience)) {
    throw new RequestValidationError("project.adaptation 格式无效");
  }
  if (project.adaptation.notes !== undefined && !isStringArray(project.adaptation.notes)) {
    throw new RequestValidationError("project.adaptation 格式无效");
  }

  if (!Array.isArray(project.entities)) {
    throw new RequestValidationError("project.entities 格式无效");
  }
  for (const entity of project.entities) {
    if (
      !isRecord(entity) ||
      typeof entity.id !== "string" ||
      typeof entity.type !== "string" ||
      typeof entity.name !== "string" ||
      !isRecord(entity.properties)
    ) {
      throw new RequestValidationError("project.entities 格式无效");
    }
  }

  if (!Array.isArray(project.relations)) {
    throw new RequestValidationError("project.relations 格式无效");
  }
  for (const relation of project.relations) {
    if (
      !isRecord(relation) ||
      typeof relation.id !== "string" ||
      typeof relation.from !== "string" ||
      typeof relation.type !== "string" ||
      typeof relation.to !== "string" ||
      (relation.properties !== undefined && !isRecord(relation.properties))
    ) {
      throw new RequestValidationError("project.relations 格式无效");
    }
  }

  if (!Array.isArray(project.scenes)) {
    throw new RequestValidationError("project.scenes 格式无效");
  }
  for (const scene of project.scenes) {
    if (
      !isRecord(scene) ||
      typeof scene.id !== "string" ||
      typeof scene.title !== "string" ||
      !Array.isArray(scene.source_chapters) ||
      !scene.source_chapters.every((chapterIndex) => typeof chapterIndex === "number" && Number.isInteger(chapterIndex)) ||
      !isRecord(scene.slugline) ||
      !isOptionalNullableString(scene.summary) ||
      !isOptionalNullableString(scene.objective) ||
      !Array.isArray(scene.beats)
    ) {
      throw new RequestValidationError("project.scenes 格式无效");
    }
    const { interior_exterior, location_id, time } = scene.slugline;
    if (
      (interior_exterior !== null && (typeof interior_exterior !== "string" || !VALID_INT_EXT.has(interior_exterior))) ||
      (location_id !== null && typeof location_id !== "string") ||
      (time !== null && typeof time !== "string")
    ) {
      throw new RequestValidationError("project.scenes 格式无效");
    }
    if (scene.evidence !== undefined && scene.evidence !== null) {
      if (
        !isRecord(scene.evidence) ||
        typeof scene.evidence.chapter_index !== "number" ||
        !Number.isInteger(scene.evidence.chapter_index) ||
        typeof scene.evidence.quote !== "string"
      ) {
        throw new RequestValidationError("project.scenes 格式无效");
      }
    }
    for (const beat of scene.beats) {
      if (
        !isRecord(beat) ||
        typeof beat.type !== "string" ||
        !VALID_BEAT_TYPES.has(beat.type) ||
        typeof beat.content !== "string" ||
        !isOptionalNullableString(beat.entity_id) ||
        !isOptionalNullableString(beat.emotion)
      ) {
        throw new RequestValidationError("project.scenes 格式无效");
      }
    }
    if (scene.notes !== undefined && scene.notes !== null) {
      if (
        !isRecord(scene.notes) ||
        !isOptionalNullableString(scene.notes.adaptation_reason) ||
        (scene.notes.open_questions !== undefined &&
          scene.notes.open_questions !== null &&
          !isStringArray(scene.notes.open_questions))
      ) {
        throw new RequestValidationError("project.scenes 格式无效");
      }
    }
  }
}

function validateContext(context: unknown): void {
  if (!isRecord(context)) {
    throw new RequestValidationError("context 格式无效");
  }
  if (context.chapter !== undefined && !isPositiveInt(context.chapter)) {
    throw new RequestValidationError("context.chapter 格式无效");
  }
  if (!isOptionalString(context.scene)) {
    throw new RequestValidationError("context.scene 格式无效");
  }
  if (context.target !== undefined) {
    const target = context.target;
    if (
      !isRecord(target) ||
      typeof target.kind !== "string" ||
      !VALID_TARGET_KINDS.has(target.kind) ||
      typeof target.label !== "string" ||
      !isOptionalString(target.id) ||
      (target.beat !== undefined && !isNonNegativeInt(target.beat)) ||
      !isOptionalString(target.property) ||
      !isOptionalString(target.excerpt) ||
      (target.start !== undefined && !isNonNegativeInt(target.start))
    ) {
      throw new RequestValidationError("context.target 格式无效");
    }
  }
  if (!Array.isArray(context.conversation)) {
    throw new RequestValidationError("context.conversation 格式无效");
  }
  for (const item of context.conversation) {
    if (
      !isRecord(item) ||
      typeof item.request !== "string" ||
      typeof item.reply !== "string" ||
      !isOptionalString(item.scope) ||
      !isOptionalString(item.state) ||
      (item.time !== undefined && (typeof item.time !== "number" || !Number.isFinite(item.time))) ||
      !isOptionalString(item.excerpt) ||
      !isOptionalString(item.replacement)
    ) {
      throw new RequestValidationError("context.conversation 格式无效");
    }
    if (item.actions !== undefined) {
      if (!Array.isArray(item.actions)) {
        throw new RequestValidationError("context.conversation 格式无效");
      }
      for (const action of item.actions) {
        if (
          !isRecord(action) ||
          typeof action.desc !== "string" ||
          !isOptionalString(action.detail) ||
          typeof action.ok !== "boolean"
        ) {
          throw new RequestValidationError("context.conversation 格式无效");
        }
      }
    }
  }
  if (context.revisions !== undefined) {
    if (!Array.isArray(context.revisions)) {
      throw new RequestValidationError("context.revisions 格式无效");
    }
    for (const revision of context.revisions) {
      if (
        !isRecord(revision) ||
        (revision.author !== "user" && revision.author !== "assistant") ||
        typeof revision.time !== "number" ||
        !Number.isFinite(revision.time) ||
        typeof revision.title !== "string" ||
        (revision.turn !== undefined && (typeof revision.turn !== "number" || !Number.isFinite(revision.turn))) ||
        !Array.isArray(revision.changes)
      ) {
        throw new RequestValidationError("context.revisions 格式无效");
      }
      for (const change of revision.changes) {
        if (
          !isRecord(change) ||
          typeof change.path !== "string" ||
          !isOptionalString(change.before) ||
          !isOptionalString(change.after)
        ) {
          throw new RequestValidationError("context.revisions 格式无效");
        }
      }
    }
  }
}

function readRequest(body: unknown): GenerateRequest {
  if (!isRecord(body)) {
    throw new RequestValidationError("请求体必须是 JSON 对象");
  }
  if (!isRecord(body.source) || !isRecord(body.adaptation)) {
    throw new RequestValidationError("缺少 source 或 adaptation");
  }
  if (!isOptionalString(body.source.title)) {
    throw new RequestValidationError("source.title 必须是字符串");
  }
  if (!isOptionalString(body.source.author)) {
    throw new RequestValidationError("source.author 必须是字符串");
  }
  if (!isOptionalString(body.source.raw_text)) {
    throw new RequestValidationError("source.raw_text 必须是字符串");
  }
  if (!isOptionalString(body.adaptation.style)) {
    throw new RequestValidationError("adaptation.style 必须是字符串");
  }
  if (!isOptionalString(body.adaptation.audience)) {
    throw new RequestValidationError("adaptation.audience 必须是字符串");
  }
  if (body.adaptation.notes !== undefined && !isStringArray(body.adaptation.notes)) {
    throw new RequestValidationError("adaptation.notes 必须是字符串数组");
  }
  if (body.mode !== undefined && (typeof body.mode !== "string" || !VALID_MODES.has(body.mode))) {
    throw new RequestValidationError("mode 无效");
  }
  if (!isOptionalString(body.instruction)) {
    throw new RequestValidationError("instruction 必须是字符串");
  }
  if (body.project !== undefined) {
    validateProject(body.project);
  }
  if (body.context !== undefined) {
    validateContext(body.context);
  }

  const req = body as unknown as GenerateRequest;
  req.source.title = (req.source.title ?? "").trim() || "未命名作品";
  req.source.author = req.source.author ?? "";
  req.adaptation.style = (req.adaptation.style ?? "").trim() || "标准剧本";
  req.adaptation.audience = (req.adaptation.audience ?? "").trim();
  req.adaptation.notes = req.adaptation.notes ?? [];
  const hasRawText = typeof req.source.raw_text === "string" && req.source.raw_text.trim().length > 0;
  if (hasRawText) {
    const book = parseManuscript(req.source.raw_text!);
    req.source.chapters = book.indexed ? book.chapters : [];
    req.source.raw_text = book.indexed ? undefined : book.chapters[0]?.content;
    if (book.title && req.source.title === "未命名作品") req.source.title = book.title;
    req.source.author ||= book.author;
  } else {
    req.source.raw_text = undefined;
    if (req.source.chapters !== undefined && !Array.isArray(req.source.chapters)) {
      throw new RequestValidationError("source.chapters 必须是数组");
    }
    if (!Array.isArray(req.source.chapters)) req.source.chapters = [];
    req.source.chapters.forEach((chapter, i) => {
      if (!isRecord(chapter)) {
        throw new RequestValidationError("source.chapters 格式无效");
      }
      if (typeof chapter.title !== "string" || typeof chapter.content !== "string" || !chapter.title.trim() || !chapter.content.trim()) {
        throw new RequestValidationError("章节标题和正文不能为空");
      }
      if (chapter.adaptation !== undefined && chapter.adaptation !== null) {
        throw new RequestValidationError("source.chapters 格式无效");
      }
      if (!isOptionalNullableString(chapter.review_note) || !isOptionalNullableString(chapter.summary)) {
        throw new RequestValidationError("source.chapters 格式无效");
      }
      if (chapter.start !== undefined && !isNonNegativeInt(chapter.start)) {
        throw new RequestValidationError("source.chapters 格式无效");
      }
      if (chapter.end !== undefined && !isNonNegativeInt(chapter.end)) {
        throw new RequestValidationError("source.chapters 格式无效");
      }
      chapter.index = i + 1;
    });
  }
  if (req.chapter_indexes !== undefined && (!Array.isArray(req.chapter_indexes) || !req.chapter_indexes.length ||
    req.chapter_indexes.some((id) => !Number.isInteger(id) || id < 1 || id > req.source.chapters.length))) {
    throw new RequestValidationError("请选择原文中存在的章节。");
  }
  if ((req.mode === "ask" || req.mode === "edit" || req.mode === "auto") && !req.instruction?.trim()) {
    throw new RequestValidationError("请输入问题或修改要求。");
  }
  if (!req.source.raw_text && !req.source.chapters.length && !(req.project && req.instruction?.trim())) {
    throw new RequestValidationError("请粘贴或导入小说原文。");
  }
  if (req.project && !req.source.raw_text && !req.source.chapters.length) {
    req.source.chapters = req.project.source.chapters.map(({ index, title }) => ({ index, title, content: "" }));
  }
  return req;
}

export async function POST(request: Request) {
  const guard = await guardGenerateRequest(request);
  if (!guard.ok) {
    return guard.response;
  }

  let req: GenerateRequest;
  try {
    req = readRequest(await request.json());
  } catch (error) {
    guard.release();
    const message = error instanceof RequestValidationError ? error.message : "请求体无效";
    return NextResponse.json({ error: message }, { status: 400 });
  }

  const wantsStream = request.headers.get("accept")?.includes("text/event-stream") ?? false;
  if (!wantsStream) {
    try {
      const result = await generateScreenplay(req, { signal: request.signal });
      return NextResponse.json(result);
    } catch (error) {
      const status = error instanceof GenerationError ? error.status : 500;
      const message = error instanceof GenerationError ? error.message : "生成失败";
      console.error("generate failed:", error instanceof Error ? error.message : "生成失败");
      return NextResponse.json({ error: message }, { status });
    } finally {
      guard.release();
    }
  }

  const encoder = new TextEncoder();
  const cancelled = new AbortController();
  const signal = AbortSignal.any([request.signal, cancelled.signal]);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      function send(event: AgentStreamEvent) {
        if (!cancelled.signal.aborted) controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      }
      void generateScreenplay(req, { signal, onEvent: send })
        .then((response) => send({ type: "done", response }))
        .catch((error: unknown) => {
          console.error("generate stream failed", error);
          if (!signal.aborted) {
            const message = error instanceof GenerationError ? error.message : "生成失败";
            send({ type: "error", message });
          }
        })
        .finally(() => {
          guard.release();
          if (!cancelled.signal.aborted) controller.close();
        });
    },
    cancel() {
      cancelled.abort();
      guard.release();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Content-Encoding": "identity",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

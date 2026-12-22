import { parseManuscript } from "@/lib/manuscript";
import { GenerationError } from "./errors";
import { formatByteLimit, getRequestLimits, type RequestLimits } from "./limits";
import type { GenerateRequest } from "@/types/api";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function readJsonBodyWithLimit(request: Request, maxBytes: number): Promise<unknown> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      throw new GenerationError(
        `请求体过大，单次请求不能超过 ${formatByteLimit(maxBytes)}，请分批改编。`,
        413,
      );
    }
  }

  if (!request.body) {
    throw new GenerationError("请求体不能为空", 400);
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new GenerationError(
          `请求体过大，单次请求不能超过 ${formatByteLimit(maxBytes)}，请分批改编。`,
          413,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (totalBytes === 0) {
    throw new GenerationError("请求体不能为空", 400);
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const rawText = new TextDecoder("utf-8").decode(combined);
  try {
    return JSON.parse(rawText) as unknown;
  } catch {
    throw new GenerationError("请求体必须是有效的 JSON 格式", 400);
  }
}

export function readRequest(body: unknown, limits: RequestLimits = getRequestLimits()): GenerateRequest {
  if (!isPlainObject(body)) {
    throw new GenerationError("请求体必须是 JSON 对象", 400);
  }
  const req = body as unknown as GenerateRequest;
  if (!isPlainObject(req.source) || !isPlainObject(req.adaptation)) {
    throw new GenerationError("缺少 source 或 adaptation", 400);
  }
  req.source.title = req.source.title?.trim() || "未命名作品";
  req.adaptation.style = req.adaptation.style?.trim() || "标准剧本";
  req.adaptation.audience = req.adaptation.audience?.trim() || "";
  req.adaptation.notes = Array.isArray(req.adaptation.notes) ? req.adaptation.notes : [];
  if (req.adaptation.notes.length > limits.maxAdaptationNotes) {
    throw new GenerationError(`改编备注过多，单次最多支持 ${limits.maxAdaptationNotes} 条。`, 400);
  }
  for (const note of req.adaptation.notes) {
    if (typeof note !== "string") {
      throw new GenerationError("改编备注必须为文本。", 400);
    }
    if (note.length > limits.maxAdaptationNoteChars) {
      throw new GenerationError(`单条改编备注过长，最多支持 ${limits.maxAdaptationNoteChars} 字。`, 400);
    }
  }

  if (req.source.raw_text !== undefined && typeof req.source.raw_text !== "string") {
    throw new GenerationError("source.raw_text 必须为字符串。", 400);
  }
  if (typeof req.source.raw_text === "string" && req.source.raw_text.length > limits.maxRawTextChars) {
    throw new GenerationError(
      `原文内容过长，单次请求最多支持 ${limits.maxRawTextChars} 字，请分段或分批改编。`,
      400,
    );
  }

  const hasRawText = typeof req.source.raw_text === "string" && req.source.raw_text.trim().length > 0;
  if (hasRawText) {
    const book = parseManuscript(req.source.raw_text!);
    if (book.indexed && book.chapters.length > limits.maxChaptersPerRequest) {
      throw new GenerationError(
        `单次请求最多支持 ${limits.maxChaptersPerRequest} 章（当前解析出 ${book.chapters.length} 章），请分批改编。`,
        400,
      );
    }
    for (const chapter of book.chapters) {
      if (chapter.content.length > limits.maxChapterContentChars) {
        throw new GenerationError(
          `第 ${chapter.index} 章正文过长，单章最多支持 ${limits.maxChapterContentChars} 字，请分段后再试。`,
          400,
        );
      }
    }
    req.source.chapters = book.indexed ? book.chapters : [];
    req.source.raw_text = book.indexed ? undefined : book.chapters[0]?.content;
    if (book.title && req.source.title === "未命名作品") req.source.title = book.title;
    req.source.author ||= book.author;
  } else {
    req.source.raw_text = undefined;
    if (!Array.isArray(req.source.chapters)) req.source.chapters = [];
    if (req.source.chapters.length > limits.maxChaptersPerRequest) {
      throw new GenerationError(
        `单次请求最多支持 ${limits.maxChaptersPerRequest} 章（当前 ${req.source.chapters.length} 章），请分批改编。`,
        400,
      );
    }
    req.source.chapters.forEach((chapter, i) => {
      if (!chapter?.title?.trim() || !chapter.content?.trim()) {
        throw new GenerationError("章节标题和正文不能为空", 400);
      }
      if (chapter.content.length > limits.maxChapterContentChars) {
        throw new GenerationError(
          `第 ${i + 1} 章正文过长，单章最多支持 ${limits.maxChapterContentChars} 字，请分段后再试。`,
          400,
        );
      }
      chapter.index = i + 1;
    });
  }

  if (req.chapter_indexes && (!Array.isArray(req.chapter_indexes) || !req.chapter_indexes.length ||
    req.chapter_indexes.some((id) => !Number.isInteger(id) || id < 1 || id > req.source.chapters.length))) {
    throw new GenerationError("请选择原文中存在的章节。", 400);
  }
  if (req.project !== undefined) {
    if (
      !isPlainObject(req.project) ||
      !Array.isArray(req.project.source?.chapters) ||
      !Array.isArray(req.project.entities) ||
      !Array.isArray(req.project.relations) ||
      !Array.isArray(req.project.scenes)
    ) {
      throw new GenerationError("project 格式无效", 400);
    }
    if (req.project.source.chapters.length > limits.maxChaptersPerRequest) {
      throw new GenerationError(
        `项目章节数过多，单次请求最多支持 ${limits.maxChaptersPerRequest} 章。`,
        400,
      );
    }
    if (req.project.entities.length > limits.maxProjectEntities) {
      throw new GenerationError(
        `项目实体数量超过上限，最多支持 ${limits.maxProjectEntities} 个。`,
        400,
      );
    }
    if (req.project.relations.length > limits.maxProjectRelations) {
      throw new GenerationError(
        `项目关系数量超过上限，最多支持 ${limits.maxProjectRelations} 条。`,
        400,
      );
    }
    if (req.project.scenes.length > limits.maxProjectScenes) {
      throw new GenerationError(
        `项目场景数量超过上限，最多支持 ${limits.maxProjectScenes} 场。`,
        400,
      );
    }
  }
  if (req.context !== undefined) {
    if (!isPlainObject(req.context)) {
      throw new GenerationError("context 格式无效", 400);
    }
    if (req.context.conversation !== undefined && !Array.isArray(req.context.conversation)) {
      throw new GenerationError("context.conversation 格式无效", 400);
    }
    if (Array.isArray(req.context.conversation) && req.context.conversation.length > limits.maxContextConversation) {
      throw new GenerationError(
        `历史对话记录过多，单次请求最多支持 ${limits.maxContextConversation} 条。`,
        400,
      );
    }
    if (req.context.revisions !== undefined && !Array.isArray(req.context.revisions)) {
      throw new GenerationError("context.revisions 格式无效", 400);
    }
    if (Array.isArray(req.context.revisions) && req.context.revisions.length > limits.maxContextRevisions) {
      throw new GenerationError(
        `历史修改记录过多，单次请求最多支持 ${limits.maxContextRevisions} 条。`,
        400,
      );
    }
  }
  if ((req.mode === "ask" || req.mode === "edit" || req.mode === "auto") && !req.instruction?.trim()) {
    throw new GenerationError("请输入问题或修改要求。", 400);
  }
  if (!req.source.raw_text && !req.source.chapters.length && !(req.project && req.instruction?.trim())) {
    throw new GenerationError("请粘贴或导入小说原文。", 400);
  }
  if (req.project && !req.source.raw_text && !req.source.chapters.length) {
    req.source.chapters = req.project.source.chapters.map(({ index, title }) => ({ index, title, content: "" }));
  }
  return req;
}

import { NextResponse } from "next/server";
import { parseManuscript } from "@/lib/manuscript";
import { GenerationError, generateScreenplay } from "@/server/generate";
import { guardGenerateRequest } from "@/server/request-guard";
import type { AgentStreamEvent, GenerateRequest } from "@/types/api";

export const runtime = "nodejs";

function readRequest(body: unknown): GenerateRequest {
  if (typeof body !== "object" || body === null) {
    throw new Error("请求体必须是 JSON 对象");
  }
  const req = body as GenerateRequest;
  if (!req.source || !req.adaptation) {
    throw new Error("缺少 source 或 adaptation");
  }
  req.source.title = req.source.title?.trim() || "未命名作品";
  req.adaptation.style = req.adaptation.style?.trim() || "标准剧本";
  req.adaptation.audience = req.adaptation.audience?.trim() || "";
  req.adaptation.notes = Array.isArray(req.adaptation.notes) ? req.adaptation.notes : [];
  const hasRawText = typeof req.source.raw_text === "string" && req.source.raw_text.trim().length > 0;
  if (hasRawText) {
    const book = parseManuscript(req.source.raw_text!);
    req.source.chapters = book.indexed ? book.chapters : [];
    req.source.raw_text = book.indexed ? undefined : book.chapters[0]?.content;
    if (book.title && req.source.title === "未命名作品") req.source.title = book.title;
    req.source.author ||= book.author;
  } else {
    req.source.raw_text = undefined;
    if (!Array.isArray(req.source.chapters)) req.source.chapters = [];
    req.source.chapters.forEach((chapter, i) => {
      if (!chapter?.title?.trim() || !chapter.content?.trim()) throw new Error("章节标题和正文不能为空");
      chapter.index = i + 1;
    });
  }
  if (req.chapter_indexes && (!Array.isArray(req.chapter_indexes) || !req.chapter_indexes.length ||
    req.chapter_indexes.some((id) => !Number.isInteger(id) || id < 1 || id > req.source.chapters.length))) {
    throw new Error("请选择原文中存在的章节。");
  }
  if (
    req.project &&
    (!Array.isArray(req.project.source?.chapters) ||
      !Array.isArray(req.project.entities) ||
      !Array.isArray(req.project.relations) ||
      !Array.isArray(req.project.scenes))
  ) {
    throw new Error("project 格式无效");
  }
  if ((req.mode === "ask" || req.mode === "edit" || req.mode === "auto") && !req.instruction?.trim()) throw new Error("请输入问题或修改要求。");
  if (!req.source.raw_text && !req.source.chapters.length && !(req.project && req.instruction?.trim())) {
    throw new Error("请粘贴或导入小说原文。");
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
    const message = error instanceof Error ? error.message : "请求体无效";
    return NextResponse.json({ error: message }, { status: 400 });
  }

  const wantsStream = request.headers.get("accept")?.includes("text/event-stream") ?? false;
  if (!wantsStream) {
    try {
      const result = await generateScreenplay(req, { signal: request.signal });
      return NextResponse.json(result);
    } catch (error) {
      const status = error instanceof GenerationError ? error.status : 500;
      const message = error instanceof Error ? error.message : "生成失败";
      console.error("generate failed:", message);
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
          if (!signal.aborted) send({ type: "error", message: error instanceof Error ? error.message : "生成失败" });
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

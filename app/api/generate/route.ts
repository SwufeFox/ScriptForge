import { NextResponse } from "next/server";
import { NeedSourceError, RequestValidationError } from "@/server/errors";
import { GenerationError, generateScreenplay, generateScreenplayStream } from "@/server/generate";
import { guardGenerateRequest } from "@/server/request-guard";
import { getRequestLimits } from "@/server/limits";
import { readJsonBodyWithLimit, readRequest } from "@/server/request-validation";
import type { AgentStreamEvent, GenerateRequest } from "@/types/api";

export const runtime = "nodejs";

function createRequestTimeout(timeoutMs: number) {
  const controller = new AbortController();
  let timedOut = false;
  const timeoutError = new GenerationError("请求处理超时，已停止生成，可从已保存的进度继续。", 504);
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(timeoutError);
  }, timeoutMs);
  return {
    signal: controller.signal,
    error: timeoutError,
    isTimedOut: () => timedOut,
    clear: () => clearTimeout(timer),
  };
}

export async function POST(request: Request) {
  const guard = await guardGenerateRequest(request);
  if (!guard.ok) {
    return guard.response;
  }

  const limits = getRequestLimits();
  let req: GenerateRequest;
  try {
    const rawBody = await readJsonBodyWithLimit(request, limits.maxRequestBodyBytes);
    req = readRequest(rawBody, limits);
  } catch (error) {
    guard.release();
    if (error instanceof RequestValidationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof GenerationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "请求体无效" }, { status: 400 });
  }

  const wantsStream = request.headers.get("accept")?.includes("text/event-stream") ?? false;
  if (!wantsStream) {
    const timeout = createRequestTimeout(limits.requestTimeoutMs);
    const signal = AbortSignal.any([request.signal, timeout.signal]);
    try {
      const result = await generateScreenplay(req, { signal });
      return NextResponse.json(result);
    } catch (error) {
      const resolved = timeout.isTimedOut() ? timeout.error : error;
      if (resolved instanceof NeedSourceError) {
        return NextResponse.json(
          { error: resolved.message, code: "need_source", chapter_indexes: resolved.chapterIndexes },
          { status: 409 },
        );
      }
      const status = resolved instanceof GenerationError ? resolved.status : 500;
      const message = resolved instanceof GenerationError ? resolved.message : "生成失败";
      console.error("generate failed:", resolved instanceof Error ? resolved.message : "生成失败");
      return NextResponse.json({ error: message }, { status });
    } finally {
      timeout.clear();
      guard.release();
    }
  }

  const encoder = new TextEncoder();
  const cancelled = new AbortController();
  const timeout = createRequestTimeout(limits.requestTimeoutMs);
  const signal = AbortSignal.any([request.signal, cancelled.signal, timeout.signal]);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      function send(event: AgentStreamEvent) {
        if (!cancelled.signal.aborted) controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      }
      void generateScreenplayStream(req, { signal, onEvent: send })
        .then((response) => send({ type: "done", response }))
        .catch((error: unknown) => {
          const resolved = timeout.isTimedOut() ? timeout.error : error;
          if (resolved instanceof NeedSourceError) {
            if (!signal.aborted) {
              send({ type: "need_source", chapter_indexes: resolved.chapterIndexes, reason: resolved.message });
            }
            return;
          }
          console.error("generate stream failed:", resolved instanceof Error ? resolved.message : "生成失败");
          if (timeout.isTimedOut() && !cancelled.signal.aborted && !request.signal.aborted) {
            send({ type: "error", message: timeout.error.message });
          } else if (!signal.aborted) {
            const message = error instanceof GenerationError ? error.message : "生成失败";
            send({ type: "error", message });
          }
        })
        .finally(() => {
          timeout.clear();
          guard.release();
          if (!cancelled.signal.aborted) controller.close();
        });
    },
    cancel() {
      timeout.clear();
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

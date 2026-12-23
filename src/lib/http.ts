import type { AgentStreamEvent, GenerateRequest, GenerateResponse, StreamDoneResponse } from "../types/api";

export type HttpErrorCode =
  | "unauthorized"
  | "forbidden"
  | "rate_limited"
  | "unsupported_media_type"
  | "need_source"
  | "request_failed";

export class HttpError extends Error {
  status: number;
  code: HttpErrorCode;
  retryAfterSeconds?: number;
  chapterIndexes?: number[] | "all";

  constructor(
    message: string,
    options: { status: number; code: HttpErrorCode; retryAfterSeconds?: number; chapterIndexes?: number[] | "all" },
  ) {
    super(message);
    this.name = "HttpError";
    this.status = options.status;
    this.code = options.code;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.chapterIndexes = options.chapterIndexes;
  }
}

export function isHttpError(error: unknown): error is HttpError {
  return error instanceof HttpError;
}

export function isNeedSourceError(
  error: unknown,
): error is HttpError & { code: "need_source"; chapterIndexes: number[] | "all" } {
  return isHttpError(error) && error.code === "need_source" && error.chapterIndexes !== undefined;
}

export function parseRetryAfterHeader(value: string | null, nowMs = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    const diff = Math.ceil((timestamp - nowMs) / 1000);
    return diff > 0 ? diff : undefined;
  }
  return undefined;
}

async function toHttpError(response: Response, fallbackMessage: string): Promise<HttpError> {
  let serverMessage = "";
  let body: { error?: string; code?: string; chapter_indexes?: unknown } | null = null;
  try {
    body = (await response.json()) as { error?: string; code?: string; chapter_indexes?: unknown };
    if (typeof body.error === "string" && body.error.trim()) {
      serverMessage = body.error.trim();
    }
  } catch {
    // ignore non-json error body
  }

  const retryAfterSeconds = parseRetryAfterHeader(response.headers.get("retry-after"));

  if (response.status === 409 && body?.code === "need_source") {
    const indexes = body.chapter_indexes;
    const validIndexes =
      indexes === "all" ||
      (Array.isArray(indexes) && indexes.every((item) => typeof item === "number" && Number.isInteger(item)));
    if (validIndexes) {
      return new HttpError(serverMessage || "需要补充原文章节正文。", {
        status: 409,
        code: "need_source",
        chapterIndexes: indexes as number[] | "all",
      });
    }
  }

  if (response.status === 401) {
    return new HttpError(
      serverMessage || "需要验证访问口令后才能使用 AI 改编服务，请先登录。",
      { status: 401, code: "unauthorized" },
    );
  }
  if (response.status === 403) {
    return new HttpError(
      serverMessage || "请求来源未通过安全校验，请刷新页面后从当前站点重试。",
      { status: 403, code: "forbidden" },
    );
  }
  if (response.status === 415) {
    return new HttpError(
      serverMessage || "请求格式不受支持，请刷新页面后重试。",
      { status: 415, code: "unsupported_media_type" },
    );
  }
  if (response.status === 429) {
    const base = serverMessage || "请求过于频繁，请稍后再试。";
    const message = retryAfterSeconds && !base.includes("秒")
      ? `${base}（约 ${retryAfterSeconds} 秒后可重试）`
      : base;
    return new HttpError(message, {
      status: 429,
      code: "rate_limited",
      retryAfterSeconds,
    });
  }

  return new HttpError(serverMessage || fallbackMessage, {
    status: response.status,
    code: "request_failed",
    retryAfterSeconds,
  });
}

export interface AuthSessionStatus {
  authenticated: boolean;
  configured: boolean;
}

export async function getAuthSession(): Promise<AuthSessionStatus> {
  const response = await fetch("/api/auth/session", {
    method: "GET",
    credentials: "same-origin",
    cache: "no-store",
  });
  if (!response.ok) {
    throw await toHttpError(response, "无法获取登录状态");
  }
  return (await response.json()) as AuthSessionStatus;
}

export async function signInWithToken(token: string): Promise<void> {
  const response = await fetch("/api/auth/session", {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ token }),
  }).catch((error: unknown) => {
    throw new Error("无法连接验证服务，请检查网络后重试。", { cause: error });
  });
  if (!response.ok) {
    throw await toHttpError(response, "访问口令验证失败");
  }
}

export async function signOutSession(): Promise<void> {
  const response = await fetch("/api/auth/session", {
    method: "DELETE",
    credentials: "same-origin",
  }).catch((error: unknown) => {
    throw new Error("无法连接验证服务，请检查网络后重试。", { cause: error });
  });
  if (!response.ok) {
    throw await toHttpError(response, "退出登录失败");
  }
}

export async function streamScreenplay(
  payload: GenerateRequest,
  options: {
    signal?: AbortSignal;
    onEvent?: (event: AgentStreamEvent) => void;
  } = {},
): Promise<StreamDoneResponse> {
  const response = await fetch("/api/generate", {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify(payload),
    signal: options.signal,
  }).catch((error: unknown) => {
    if (options.signal?.aborted) throw error;
    throw new Error("无法连接改编服务，请检查网络和服务是否已启动后重试。", { cause: error });
  });

  if (!response.ok) {
    throw await toHttpError(response, "生成失败");
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream") || !response.body) {
    const body = (await response.json()) as GenerateResponse;
    options.onEvent?.({ type: "done", response: body });
    return body;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finalResponse: StreamDoneResponse | null = null;

  const flushChunk = (rawBlock: string) => {
    const lines = rawBlock.split(/\r?\n/);
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return;
    const event = JSON.parse(dataLines.join("\n")) as AgentStreamEvent;
    options.onEvent?.(event);
    if (event.type === "done") {
      finalResponse = event.response;
    } else if (event.type === "need_source") {
      throw new HttpError(event.reason || "需要补充原文章节正文。", {
        status: 409,
        code: "need_source",
        chapterIndexes: event.chapter_indexes,
      });
    } else if (event.type === "error") {
      throw new Error(event.message);
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let separatorIndex = buffer.indexOf("\n\n");
      while (separatorIndex !== -1) {
        const block = buffer.slice(0, separatorIndex);
        buffer = buffer.slice(separatorIndex + 2);
        if (block.trim()) {
          flushChunk(block);
        }
        separatorIndex = buffer.indexOf("\n\n");
      }
    }

    if (buffer.trim()) {
      flushChunk(buffer);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }

  if (!finalResponse) {
    throw new Error("改编连接已中断，请重新提交。");
  }
  return finalResponse;
}

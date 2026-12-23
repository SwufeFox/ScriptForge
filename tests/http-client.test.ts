import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { HttpError, isHttpError, parseRetryAfterHeader, streamScreenplay } from "../src/lib/http";
import type { GenerateRequest } from "../src/types/api";

const SAMPLE_REQUEST: GenerateRequest = {
  mode: "ask",
  instruction: "测试问题",
  source: {
    title: "测试",
    author: "",
    raw_text: "测试正文",
    chapters: [],
  },
  adaptation: {
    style: "标准剧本",
    audience: "",
    notes: [],
  },
};

describe("src/lib/http.ts client error handling and SSE streaming", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("parses Retry-After header values in seconds and HTTP-date", () => {
    assert.equal(parseRetryAfterHeader("30"), 30);
    assert.equal(parseRetryAfterHeader("0"), undefined);
    assert.equal(parseRetryAfterHeader(null), undefined);

    const now = Date.UTC(2026, 0, 1, 0, 0, 0);
    const futureDate = new Date(now + 12_000).toUTCString();
    assert.equal(parseRetryAfterHeader(futureDate, now), 12);
  });

  it("maps HTTP 401, 403, 415, and 429 responses to structured HttpError instances", async () => {
    const cases: Array<{
      status: number;
      code: "unauthorized" | "forbidden" | "unsupported_media_type" | "rate_limited";
      headers: Record<string, string>;
    }> = [
      { status: 401, code: "unauthorized", headers: {} },
      { status: 403, code: "forbidden", headers: {} },
      { status: 415, code: "unsupported_media_type", headers: {} },
      { status: 429, code: "rate_limited", headers: { "Retry-After": "15" } },
    ];

    for (const testCase of cases) {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: `err-${testCase.status}` }), {
          status: testCase.status,
          headers: { "Content-Type": "application/json", ...testCase.headers },
        })) as typeof fetch;

      await assert.rejects(
        () => streamScreenplay(SAMPLE_REQUEST),
        (err: unknown) => {
          assert.ok(isHttpError(err));
          assert.ok(err instanceof HttpError);
          assert.equal(err.status, testCase.status);
          assert.equal(err.code, testCase.code);
          if (testCase.status === 429) {
            assert.equal(err.retryAfterSeconds, 15);
            assert.ok(err.message.includes("15"));
          }
          return true;
        },
      );
    }
  });

  it("preserves SSE streaming behavior and sends credentials: same-origin", async () => {
    let capturedInit: RequestInit | undefined;
    const encoder = new TextEncoder();
    const sseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        const doneEvent = {
          type: "done",
          response: {
            screenplay: {
              version: "1.0",
              source: { title: "测试", language: "zh-CN", chapter_count: 0, chapters: [] },
              adaptation: { style: "标准剧本" },
              scenes: [],
              relations: [],
              entities: [],
            },
            agent: { turns: 1, toolCalls: 0, summary: "流式回答完成" },
            readOnly: true,
          },
        };
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(doneEvent)}\n\n`));
        controller.close();
      },
    });

    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedInit = init;
      return new Response(sseBody, {
        status: 200,
        headers: { "Content-Type": "text/event-stream; charset=utf-8" },
      });
    }) as typeof fetch;

    const result = await streamScreenplay(SAMPLE_REQUEST);
    assert.equal(capturedInit?.credentials, "same-origin");
    assert.equal(result.readOnly, true);
    assert.equal(result.agent.summary, "流式回答完成");
  });

  it("accepts SSE done events without a screenplay field cleanly", async () => {
    const encoder = new TextEncoder();
    const sseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        const doneEvent = {
          type: "done",
          response: {
            agent: { turns: 1, toolCalls: 0, summary: "精简完成事件" },
            readOnly: true,
          },
        };
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(doneEvent)}\n\n`));
        controller.close();
      },
    });

    globalThis.fetch = (async () =>
      new Response(sseBody, {
        status: 200,
        headers: { "Content-Type": "text/event-stream; charset=utf-8" },
      })) as typeof fetch;

    const events: unknown[] = [];
    const result = await streamScreenplay(SAMPLE_REQUEST, { onEvent: (event) => events.push(event) });
    assert.equal(result.screenplay, undefined);
    assert.equal(result.readOnly, true);
    assert.equal(result.agent.summary, "精简完成事件");
    assert.equal(events.length, 1);
  });
});

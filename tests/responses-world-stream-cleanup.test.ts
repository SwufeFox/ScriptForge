import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, it } from "node:test";
import type { LLMRequest } from "agent-loop-dsl/src/core/types";
import { GenerationError, InterruptedResponse } from "../src/server/errors";
import { createResponsesWorld } from "../src/server/responses-world";

const SAMPLE_LLM_REQUEST: LLMRequest = {
  system: "你是测试助手。",
  messages: [
    {
      role: "user",
      content: "测试请求",
      timestamp: 0,
    },
  ],
};

function makeCompletedEvent(text = "测试回复"): Record<string, unknown> {
  return {
    type: "response.completed",
    response: {
      output: [
        {
          type: "message",
          content: [{ type: "output_text", text }],
        },
      ],
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        total_tokens: 15,
      },
    },
  };
}

function createMockSseStream(
  chunks: string[],
  options: { closeAfterChunks?: boolean; onCancel?: () => void | Promise<void> } = {},
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(encoder.encode(chunks[index++]));
        if (index === chunks.length && options.closeAfterChunks) {
          controller.close();
        }
      }
      // When closeAfterChunks is false/omitted, leave the stream open
      // to simulate an upstream SSE connection that has not closed yet.
    },
    cancel() {
      return options.onCancel?.();
    },
  });
}

function createWorld(baseURL = "https://example.invalid/v1") {
  return createResponsesWorld({
    baseURL,
    model: "test-model",
    apiKey: "test-key",
    handlers: [],
  });
}

describe("createResponsesWorld().llm() SSE reader cleanup", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("cancels the upstream stream on response.completed before EOF and preserves the reply", async () => {
    let cancelCount = 0;
    globalThis.fetch = (async () =>
      new Response(
        createMockSseStream([`data: ${JSON.stringify(makeCompletedEvent("已完成"))}\n\n`], {
          onCancel: () => {
            cancelCount += 1;
          },
        }),
        {
          status: 200,
          headers: { "Content-Type": "text/event-stream; charset=utf-8" },
        },
      )) as typeof fetch;

    const reply = await createWorld().llm(SAMPLE_LLM_REQUEST);
    assert.equal(cancelCount, 1);
    assert.equal(reply.role, "assistant");
    assert.equal(reply.stopReason, "stop");
    assert.deepEqual(reply.content, [{ type: "text", text: "已完成" }]);
  });

  it("cancels the upstream stream on response.failed, response.incomplete, and error events", async () => {
    const cases: Array<{
      name: string;
      event: Record<string, unknown>;
      expectedError: typeof GenerationError | typeof InterruptedResponse;
      expectInterrupted: boolean;
    }> = [
      {
        name: "response.failed (rate_limit)",
        event: { type: "response.failed", response: { error: { code: "rate_limit" } } },
        expectedError: GenerationError,
        expectInterrupted: false,
      },
      {
        name: "response.failed (server_error)",
        event: { type: "response.failed", response: { error: { code: "server_error" } } },
        expectedError: InterruptedResponse,
        expectInterrupted: true,
      },
      {
        name: "response.incomplete (max_output_tokens)",
        event: { type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" } } },
        expectedError: InterruptedResponse,
        expectInterrupted: true,
      },
      {
        name: "response.incomplete (content_filter)",
        event: { type: "response.incomplete", response: { incomplete_details: { reason: "content_filter" } } },
        expectedError: GenerationError,
        expectInterrupted: false,
      },
      {
        name: "error event",
        event: { type: "error", code: "invalid_request" },
        expectedError: GenerationError,
        expectInterrupted: false,
      },
    ];

    for (const testCase of cases) {
      let cancelCount = 0;
      globalThis.fetch = (async () =>
        new Response(
          createMockSseStream([`data: ${JSON.stringify(testCase.event)}\n\n`], {
            onCancel: () => {
              cancelCount += 1;
            },
          }),
          {
            status: 200,
            headers: { "Content-Type": "text/event-stream; charset=utf-8" },
          },
        )) as typeof fetch;

      await assert.rejects(
        () => createWorld().llm(SAMPLE_LLM_REQUEST),
        (err: unknown) => {
          assert.ok(err instanceof testCase.expectedError, `${testCase.name} should throw expected error type`);
          assert.equal(
            err instanceof InterruptedResponse,
            testCase.expectInterrupted,
            `${testCase.name} InterruptedResponse mismatch`,
          );
          return true;
        },
      );
      assert.equal(cancelCount, 1, `${testCase.name} should cancel the stream once`);
    }
  });

  it("cancels the upstream stream when AbortSignal aborts during streaming", async () => {
    const controller = new AbortController();
    const abortReason = new DOMException("aborted by test", "AbortError");
    let cancelCount = 0;

    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(
          encoder.encode(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "半句" })}\n\n`),
        );
      },
      cancel() {
        cancelCount += 1;
      },
    });

    globalThis.fetch = (async () =>
      new Response(body, {
        status: 200,
        headers: { "Content-Type": "text/event-stream; charset=utf-8" },
      })) as typeof fetch;

    const world = createResponsesWorld({
      baseURL: "https://example.invalid/v1",
      model: "test-model",
      apiKey: "test-key",
      handlers: [],
      onStream: () => {
        controller.abort(abortReason);
      },
    });

    await assert.rejects(
      () => world.llm(SAMPLE_LLM_REQUEST, controller.signal),
      (err: unknown) => err === abortReason,
    );
    assert.equal(cancelCount, 1);
  });

  it("does not mask the original error if reader.cancel() rejects", async () => {
    let cancelCount = 0;
    globalThis.fetch = (async () =>
      new Response(
        createMockSseStream([`data: ${JSON.stringify({ type: "error", code: "bad_request" })}\n\n`], {
          onCancel: async () => {
            cancelCount += 1;
            throw new Error("cancel failed");
          },
        }),
        {
          status: 200,
          headers: { "Content-Type": "text/event-stream; charset=utf-8" },
        },
      )) as typeof fetch;

    await assert.rejects(
      () => createWorld().llm(SAMPLE_LLM_REQUEST),
      (err: unknown) => {
        assert.ok(err instanceof GenerationError);
        assert.ok(!(err instanceof InterruptedResponse));
        assert.match(err.message, /bad_request/);
        return true;
      },
    );
    assert.equal(cancelCount, 1);
  });

  it("skips redundant cancellation when the stream reaches clean EOF", async () => {
    // Case 1: EOF reached without response.completed -> InterruptedResponse, no cancel()
    let cancelCountInterrupted = 0;
    globalThis.fetch = (async () =>
      new Response(
        createMockSseStream(
          [`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "片段" })}\n\n`],
          {
            closeAfterChunks: true,
            onCancel: () => {
              cancelCountInterrupted += 1;
            },
          },
        ),
        {
          status: 200,
          headers: { "Content-Type": "text/event-stream; charset=utf-8" },
        },
      )) as typeof fetch;

    await assert.rejects(
      () => createWorld().llm(SAMPLE_LLM_REQUEST),
      (err: unknown) => err instanceof InterruptedResponse,
    );
    assert.equal(cancelCountInterrupted, 0);

    // Case 2: response.completed delivered without trailing newline, flushed on EOF -> reply returned, no cancel()
    let cancelCountCompletedOnEof = 0;
    globalThis.fetch = (async () =>
      new Response(
        createMockSseStream([`data: ${JSON.stringify(makeCompletedEvent("EOF完成"))}`], {
          closeAfterChunks: true,
          onCancel: () => {
            cancelCountCompletedOnEof += 1;
          },
        }),
        {
          status: 200,
          headers: { "Content-Type": "text/event-stream; charset=utf-8" },
        },
      )) as typeof fetch;

    const reply = await createWorld().llm(SAMPLE_LLM_REQUEST);
    assert.deepEqual(reply.content, [{ type: "text", text: "EOF完成" }]);
    assert.equal(cancelCountCompletedOnEof, 0);
  });

  it("closes all upstream HTTP/1.1 responses across repeated completed turns", async () => {
    let openResponses = 0;
    let totalRequests = 0;
    const closedPromises: Promise<void>[] = [];

    const server = http.createServer((_req, res) => {
      totalRequests += 1;
      openResponses += 1;
      let closed = false;
      const closedPromise = new Promise<void>((resolve) => {
        const markClosed = () => {
          if (closed) return;
          closed = true;
          openResponses -= 1;
          resolve();
        };
        res.on("close", markClosed);
        res.on("finish", markClosed);
      });
      closedPromises.push(closedPromise);

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
      });
      res.write(`data: ${JSON.stringify(makeCompletedEvent(`回合-${totalRequests}`))}\n\n`);
      // Intentionally do not call res.end() to simulate an upstream SSE stream
      // that stays open until the client cancels the response body.
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    try {
      const world = createWorld(`http://127.0.0.1:${port}/v1`);
      for (let turn = 1; turn <= 4; turn += 1) {
        const reply = await world.llm(SAMPLE_LLM_REQUEST);
        assert.deepEqual(reply.content, [{ type: "text", text: `回合-${turn}` }]);
      }

      await Promise.race([
        Promise.all(closedPromises),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Expected 0 open upstream responses, still have ${openResponses}`)), 2000),
        ),
      ]);

      assert.equal(totalRequests, 4);
      assert.equal(openResponses, 0);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

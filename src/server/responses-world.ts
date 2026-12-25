import type { Api, JsonObject, Model } from "@earendil-works/pi-ai";
import type {
  AssistantMessage,
  LLMRequest,
  Messages,
  ToolCall,
  ToolInfo,
  ToolResult,
  World,
} from "agent-loop-dsl/src/core/types";
import { GenerationError, InterruptedResponse, NeedSourceError } from "./errors";
import type { AgentStreamEvent } from "../types/api";
import { componentStream } from "./component-stream";

export interface AgentToolHandler {
  info: ToolInfo;
  run: (args: JsonObject) => Promise<{ text: string; isError?: boolean }> | { text: string; isError?: boolean };
}

export interface ResponsesWorldOptions {
  baseURL: string;
  model: string;
  apiKey: string;
  handlers: AgentToolHandler[];
  outputTool?: { name: string; id: string };
  onStream?: (event: AgentStreamEvent) => void;
  onToolStart?: (call: ToolCall) => void;
  onToolEnd?: (call: ToolCall, result: { text: string; isError: boolean }) => void;
}

function contentText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((part) => {
      if (typeof part !== "object" || part === null || !("text" in part)) {
        return "";
      }
      return typeof part.text === "string" ? part.text : "";
    })
    .join("");
}

function toResponsesInput(messages: Messages): unknown[] {
  const input: unknown[] = [];
  for (const message of messages) {
    const m = message as unknown as {
      role: string;
      content?: unknown;
      summary?: string;
      toolCallId?: string;
      toolName?: string;
    };

    if (m.role === "system") {
      continue;
    }
    if (m.role === "user") {
      input.push({ role: "user", content: contentText(m.content) });
      continue;
    }
    if (m.role === "assistant" && Array.isArray(m.content)) {
      const texts: string[] = [];
      for (const part of m.content as unknown[]) {
        if (typeof part !== "object" || part === null) {
          continue;
        }
        const p = part as { type?: string; text?: string; id?: string; name?: string; arguments?: unknown; argumentsError?: string };
        if (p.type === "text" && typeof p.text === "string" && p.text.trim()) {
          texts.push(p.text);
        } else if (p.type === "toolCall" && typeof p.name === "string") {
          input.push({
            type: "function_call",
            call_id: p.id,
            name: p.name,
            arguments: p.argumentsError ?? JSON.stringify(p.arguments ?? {}),
          });
        }
      }
      if (texts.length > 0) {
        input.push({ role: "assistant", content: texts.join("\n") });
      }
      continue;
    }
    if (m.role === "toolResult") {
      input.push({
        type: "function_call_output",
        call_id: m.toolCallId,
        output: contentText(m.content),
      });
      continue;
    }
    if (m.role === "compactionSummary" || m.role === "branchSummary") {
      input.push({ role: "user", content: m.summary ?? "" });
      continue;
    }
    if (m.role === "custom") {
      input.push({ role: "user", content: contentText(m.content) });
    }
  }
  return input;
}

export function parseToolCall(id: string, name: string, json: string): ToolCall {
  let args: JsonObject = {};
  let argumentsError: string | undefined;
  try {
    const parsed: unknown = JSON.parse(json);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) args = parsed as JsonObject;
    else argumentsError = "工具参数必须是 JSON 对象";
  } catch (error) {
    argumentsError = error instanceof Error ? error.message : "JSON 格式无效";
  }
  return { type: "toolCall", id, name, arguments: args, ...(argumentsError ? { argumentsError } : {}) };
}

function parseAssistantReply(
  body: unknown,
  model: string,
): AssistantMessage {
  const response = body as {
    output?: {
      type?: string;
      id?: string;
      call_id?: string;
      name?: string;
      arguments?: string;
      content?: { type?: string; text?: string; refusal?: string }[];
    }[];
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      total_tokens?: number;
      input_tokens_details?: { cached_tokens?: number };
    };
  };

  const textParts: string[] = [];
  const calls: ToolCall[] = [];
  for (const item of response.output ?? []) {
    if (item.type === "message") {
      for (const part of item.content ?? []) {
        if (part.type === "output_text" && typeof part.text === "string") {
          textParts.push(part.text);
        } else if (part.type === "refusal" && typeof part.refusal === "string") {
          throw new GenerationError(`模型拒绝生成：${part.refusal}`);
        }
      }
      continue;
    }
    if (item.type === "function_call") {
      calls.push(parseToolCall(item.call_id ?? item.id ?? `call_${calls.length + 1}`, item.name ?? "", item.arguments ?? "{}"));
    }
  }

  if (textParts.length === 0 && calls.length === 0) {
    throw new GenerationError("Responses API 没有返回文本或工具调用");
  }

  const inputTokens = response.usage?.input_tokens ?? 0;
  const outputTokens = response.usage?.output_tokens ?? 0;
  const cacheRead = response.usage?.input_tokens_details?.cached_tokens ?? 0;

  return {
    role: "assistant",
    content: [
      ...(textParts.length > 0 ? [{ type: "text" as const, text: textParts.join("\n") }] : []),
      ...calls,
    ],
    api: "openai-responses",
    provider: "openai",
    model,
    usage: {
      input: inputTokens,
      output: outputTokens,
      cacheRead,
      cacheWrite: 0,
      totalTokens: response.usage?.total_tokens ?? inputTokens + outputTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: calls.length > 0 ? "toolUse" : "stop",
    timestamp: Date.now(),
  };
}

export function createResponsesWorld(options: ResponsesWorldOptions): World {
  const { baseURL, model, apiKey, handlers, onToolStart, onToolEnd, onStream, outputTool } = options;
  const declarations = handlers.map(({ info }) => {
    const parameters = info.parameters as { properties?: Record<string, unknown>; required?: string[] };
    return {
      ...info,
      parameters: {
        ...parameters,
        properties: {
          desc: { type: ["string", "null"], description: "给用户看的简短中文操作标题。写出具体人物、事件或正在核对的问题，如『核对林冲认出陆谦的时机』。不要复述工具说明，不要写推理过程。" },
          ...parameters.properties,
        },
        required: ["desc", ...(parameters.required ?? [])],
      } as typeof info.parameters,
    };
  });
  // Some providers buffer nested function arguments and insist on calling a
  // function when tools are present. Writers stream JSON and may request a read
  // instead of a write. Both go through the same agent tool dispatcher.
  const output = outputTool && declarations.find(t => t.name === outputTool.name);
  const tools = output ? [] : declarations;
  const outputInstructions = output ? `\n${output.description} 直接输出符合以下 JSON Schema 的对象，不加外层包装或 Markdown。已有资料足够时立即提交，不调用工具核对。\n${JSON.stringify(output.parameters)}
仅当缺少必要资料时，改为输出一个查询对象，lookup 填查询名，desc 和查询参数放在同一层，例如 {"lookup":"read_chapter","chapter_index":2,"desc":"查阅第二章的离别场景"}。得到结果后继续写作。可用查询和参数如下：
${declarations.filter(t => t !== output).map(t => `${t.name} ${t.description} ${JSON.stringify(t.parameters)}`).join("\n")}` : "";
  const modelInfo: Model<Api> = {
    id: model,
    name: model,
    api: "openai-responses",
    provider: "openai",
    baseUrl: baseURL,
    input: ["text"],
    reasoning: false,
    contextWindow: 128_000,
    maxTokens: 8_192,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };

  return {
    model: modelInfo,
    tools,

    async llm(req: LLMRequest, signal?: AbortSignal) {
      const body: Record<string, unknown> = {
        model,
        stream: true,
        instructions: req.system + outputInstructions,
        ...(model.startsWith("minimax-code/") && { reasoning: { effort: "low" } }),
        ...(output && { text: { format: { type: "json_object" } } }),
        input: toResponsesInput(req.messages),
      };
      if (req.tools && req.tools.length > 0) {
        body.tools = req.tools.map((tool) => ({
          type: "function",
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
          strict: false,
        }));
        if (req.options?.toolChoice === "none") {
          body.tool_choice = "none";
        }
      }
      if (req.options?.maxTokens) {
        body.max_output_tokens = req.options.maxTokens;
      }

      const response = await fetch(`${baseURL.replace(/\/+$/, "")}/responses`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal,
      }).catch((error: unknown) => {
        if (signal?.aborted) throw error;
        const code = error instanceof Error && error.cause && typeof error.cause === "object" && "code" in error.cause ? String(error.cause.code) : "";
        const ErrorType = code === "UND_ERR_HEADERS_TIMEOUT" || code === "UND_ERR_SOCKET" || code === "ECONNRESET" ? InterruptedResponse : GenerationError;
        throw new ErrorType(`模型服务连接中断${code ? `（${code}）` : ""}，可继续未完成的章节。`);
      });
      if (!response.ok) {
        await response.body?.cancel();
        const ErrorType = [502, 503, 504].includes(response.status) ? InterruptedResponse : GenerationError;
        throw new ErrorType(`模型服务返回 ${response.status}，请检查服务状态后继续。`);
      }
      if (!response.headers.get("content-type")?.includes("text/event-stream")) {
        return parseAssistantReply(await response.json(), model);
      }
      if (!response.body) throw new GenerationError("模型没有返回内容。");
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let pending = "";
      let streamDone = false;
      const items: unknown[] = [];
      const calls = new Map<number, ReturnType<typeof componentStream>>();
      const draft = outputTool && onStream && componentStream(outputTool.id, outputTool.name, onStream);
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) streamDone = true;
          const lines = (pending + (value ?? "")).split(/\r?\n/);
          pending = done ? "" : lines.pop()!;
          for (const line of lines) {
            if (signal?.aborted) {
              signal.throwIfAborted();
            }
            if (!line.startsWith("data:")) continue;
            const payload = line.slice(5).trim();
            if (!payload || payload === "[DONE]") continue;
            const event = JSON.parse(payload);
            if (onStream) {
              if (event.type === "response.output_item.added" && event.item.type === "function_call") {
                const { call_id, id, name } = event.item;
                // The session rejects undeclared calls before invoking our tool hooks.
                if (tools.some(tool => tool.name === name)) calls.set(event.output_index, componentStream(call_id ?? id, name, onStream));
              } else if (event.type === "response.function_call_arguments.delta" && event.delta) {
                calls.get(event.output_index)?.push(event.delta);
              } else if (event.type === "response.output_text.delta" && event.delta) {
                if (draft) draft.push(event.delta);
                else onStream({ type: "answer", delta: event.delta });
              }
            }
            if (event.type === "response.output_item.done") items.push(event.item);
            if (event.type === "response.completed") {
              const result = event.response;
              const reply = parseAssistantReply(result?.output?.length ? result : { ...result, output: items }, model);
              if (reply.stopReason === "toolUse") draft?.discard();
              for (const call of calls.values()) {
                if (!reply.content.some(item => item.type === "toolCall" && item.id === call.id)) call.discard();
              }
              return reply;
            }
            if (event.type === "error" || event.type === "response.failed" || event.type === "response.incomplete") {
              const reason = event.response?.incomplete_details?.reason ?? event.response?.error?.code ?? event.code;
              const ErrorType = reason === "server_error" || reason === "max_output_tokens" ? InterruptedResponse : GenerationError;
              throw new ErrorType(`模型未完成本次生成${reason ? `（${reason}）` : ""}，可以继续改编。`);
            }
          }
          if (done) break;
        }
        throw new InterruptedResponse("模型输出中断，请继续未完成的章节。");
      } catch (error) {
        signal?.throwIfAborted();
        draft?.discard();
        for (const call of calls.values()) call.discard();
        if (error instanceof TypeError && error.cause) throw new InterruptedResponse("模型输出中断，请继续未完成的章节。");
        throw error;
      } finally {
        if (!streamDone) {
          await reader.cancel().catch(() => {});
        }
        reader.releaseLock();
      }
    },

    async tool(call: ToolCall, _ctx, signal): Promise<ToolResult> {
      signal?.throwIfAborted();
      onToolStart?.(call);
      const handler = handlers.find((item) => item.info.name === call.name);
      let result: {text: string; isError?: boolean};
      if (call.argumentsError) {
        result = { text: `工具参数无法解析，请重新提交：${call.argumentsError}`, isError: true };
      } else if (!handler) {
        result = { text: `未知工具: ${call.name}`, isError: true };
      } else {
        try {
          result = await handler.run(call.arguments);
        } catch (error) {
          signal?.throwIfAborted();
          if (error instanceof NeedSourceError) {
            throw error;
          }
          result = { text: error instanceof Error ? error.message : "工具执行失败", isError: true };
        }
      }
      const isError = Boolean(result.isError);
      onToolEnd?.(call, { text: result.text, isError });
      return {
        role: "toolResult", toolCallId: call.id, toolName: call.name,
        content: [{ type: "text", text: result.text }], isError, timestamp: Date.now(),
      };
    },

    async readFile() {
      return undefined;
    },
  };
}

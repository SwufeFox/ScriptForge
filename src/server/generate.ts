import type { GenerateRequest, GenerateResponse, StreamDoneResponse } from "@/types/api";
import { GenerationError } from "./errors";
import {
  buildScreenplayDocument,
  runScreenplayAgent,
  type AgentRunOptions,
  type AgentRunResult,
} from "./screenplay-agent";

export { GenerationError };

function handleGenerateError(error: unknown, options?: AgentRunOptions): never {
  if (error instanceof GenerationError) {
    throw error;
  }
  if (options?.signal?.aborted && options.signal.reason instanceof GenerationError) {
    throw options.signal.reason;
  }
  if (error instanceof Error && error.name === "AbortError") {
    throw new GenerationError("已停止生成", 499);
  }
  console.error("generateScreenplay unexpected error", error);
  throw new GenerationError("Agent 运行失败", 502);
}

export function shouldIncludeStreamScreenplay(
  req: GenerateRequest,
  result: Pick<AgentRunResult, "readOnly" | "replacement" | "hasUnsyncedMutation" | "emittedStateDelta">,
): boolean {
  if (result.readOnly) return false;
  if (result.replacement !== undefined) return false;
  if (result.hasUnsyncedMutation) return true;
  if (!req.project && !result.emittedStateDelta) return true;
  return false;
}

export async function generateScreenplay(
  req: GenerateRequest,
  options?: AgentRunOptions,
): Promise<GenerateResponse> {
  try {
    const result = await runScreenplayAgent(req, options);
    return {
      screenplay: buildScreenplayDocument(req, result),
      agent: result.trace,
      replacement: result.replacement,
      readOnly: result.readOnly,
    };
  } catch (error) {
    handleGenerateError(error, options);
  }
}

export async function generateScreenplayStream(
  req: GenerateRequest,
  options?: AgentRunOptions,
): Promise<StreamDoneResponse> {
  try {
    const result = await runScreenplayAgent(req, options);
    const response: StreamDoneResponse = {
      agent: result.trace,
      ...(result.replacement !== undefined ? { replacement: result.replacement } : {}),
      ...(result.readOnly !== undefined ? { readOnly: result.readOnly } : {}),
    };
    if (shouldIncludeStreamScreenplay(req, result)) {
      response.screenplay = buildScreenplayDocument(req, result);
    }
    return response;
  } catch (error) {
    handleGenerateError(error, options);
  }
}

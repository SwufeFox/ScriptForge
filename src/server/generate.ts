import type { GenerateRequest, GenerateResponse } from "@/types/api";
import { GenerationError } from "./errors";
import {
  buildScreenplayDocument,
  runScreenplayAgent,
  type AgentRunOptions,
} from "./screenplay-agent";

export { GenerationError };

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
}

import { guard, OutOfFuel } from "agent-loop-dsl/src/core/run";
import type { Messages, World } from "agent-loop-dsl/src/core/types";
import { textOf, toolCalls, user } from "agent-loop-dsl/src/lib/msg";
import { start } from "agent-loop-dsl/src/session";
import { truncate } from "agent-loop-dsl/src/steps/compaction/truncate";
import type { AgentTrace } from "@/types/api";
import { GenerationError } from "./errors";
import { getRequestLimits } from "./limits";
import { createResponsesWorld, parseToolCall, type ResponsesWorldOptions } from "./responses-world";

export class FuelBudget {
  readonly limit: number;
  private remaining: number;

  constructor(limit: number) {
    this.limit = Math.max(0, Math.floor(limit));
    this.remaining = this.limit;
  }

  get left(): number {
    return this.remaining;
  }

  get used(): number {
    return this.limit - this.remaining;
  }

  consume(units = 1): void {
    if (this.remaining < units) {
      this.remaining = 0;
      throw new OutOfFuel(`fuel exhausted (${this.limit})`);
    }
    this.remaining -= units;
  }
}

export function createFuelBudget(limit?: number): FuelBudget {
  return new FuelBudget(limit ?? getRequestLimits().agentFuel);
}

interface SessionOptions extends ResponsesWorldOptions {
  signal?: AbortSignal;
  fuelBudget?: FuelBudget;
  task: string;
  system: string;
  complete: () => boolean;
  acceptAnswer?: boolean | (() => boolean);
  onTurn?: (turn: number) => void;
  nextStep: () => string;
}

export function modelSettings() {
  const baseURL = (process.env.OPENAI_BASE_URL ?? process.env.LLM_BASE_URL)?.trim();
  const model = (process.env.OPENAI_MODEL ?? process.env.LLM_MODEL)?.trim();
  const apiKey = (process.env.OPENAI_API_KEY ?? process.env.LLM_API_KEY)?.trim();
  if (!baseURL || !model || !apiKey) throw new GenerationError("请在服务端配置模型地址、名称和密钥。", 500);
  return { baseURL, model, apiKey };
}

function withFuelBudget(world: World, budget: FuelBudget): World {
  return {
    model: world.model,
    tools: world.tools,
    ...(world.thinking === undefined ? {} : { thinking: world.thinking }),
    ...(world.isOverflow ? { isOverflow: world.isOverflow.bind(world) } : {}),
    async llm(req, signal) {
      budget.consume(1);
      return world.llm(req, signal);
    },
    async tool(call, ctx, signal) {
      budget.consume(1);
      return world.tool(call, ctx, signal);
    },
    async readFile(path, signal) {
      budget.consume(1);
      return world.readFile(path, signal);
    },
  };
}

export async function runSession(options: SessionOptions): Promise<AgentTrace> {
  const { task, system, signal, complete, nextStep, onTurn } = options;
  const budget = options.fuelBudget ?? createFuelBudget();
  const trace = { turns: 0, toolCalls: 0, summary: "" };
  const meteredWorld = withFuelBudget(createResponsesWorld(options), budget);
  const io = guard(meteredWorld, {
    fuel: Number.MAX_SAFE_INTEGER,
    emit(event) {
      if (event.type === "tool") trace.toolCalls++;
    },
  });
  io.fuelLeft = () => budget.left;
  const session = start(task, { io, signal, window: Number(process.env.AGENT_CONTEXT_WINDOW) || 120000 }, {
    system: `${system}\n每次调用工具用 desc 向用户写一个短标题，如“比对林冲两次赴约的措辞”。只写一个动宾短语。不列情节、不复述用户要求、不写思考过程或工具名。不同操作分别描述，确实没有可说明的内容时填 null。`,
    remember: truncate({ threshold: 0.85, target: 0.5 }),
  });
  let history: Messages = [session.task];
  try {
    while (!complete()) {
      signal?.throwIfAborted();
      const turn = ++trace.turns;
      onTurn?.(turn);
      const reply = await session.query(history);
      if (session.isOverflow(reply)) {
        const smaller = await session.recover(history, turn);
        if (!smaller) throw new GenerationError("模型上下文不足，请缩小本次改编范围。");
        history = smaller;
        continue;
      }
      const hasCalls = toolCalls(reply).length > 0;
      if (!hasCalls) {
        const answer = textOf(reply).trim();
        const allowAnswer = typeof options.acceptAnswer === "function" ? options.acceptAnswer() : Boolean(options.acceptAnswer);
        if (allowAnswer && answer) return { ...trace, summary: answer };
        if (options.outputTool) {
          const { id, name } = options.outputTool;
          const call = parseToolCall(id, name, answer);
          const { lookup } = call.arguments;
          const request = typeof lookup === "string" ? { ...call, name: lookup } : call;
          const result = await io.tool(request, { assistant: reply, messages: [...history, reply] }, signal);
          if (complete()) break;
          options.outputTool.id = crypto.randomUUID();
          history.push(reply, user(`${textOf(result)}\n${nextStep()}`, history));
          history = await session.remember(history, turn);
          continue;
        }
      }
      const results = await session.execute(reply, history, turn, { parallel: false });
      if (complete()) break;
      history.push(reply, ...results);
      if (!hasCalls) history.push(user(nextStep(), history));
      history = await session.remember(history, turn);
    }
    return trace;
  } catch (error) {
    if (error instanceof OutOfFuel) throw new GenerationError("本轮已达到模型调用预算，可从已保存的进度继续。", 422);
    throw error;
  }
}

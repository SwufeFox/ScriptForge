import { performance } from "node:perf_hooks";
import { componentStream } from "../src/server/component-stream";
import { createSseCoalescer } from "../src/server/sse-coalescer";
import type { AgentStreamEvent } from "../src/types/api";

const encoder = new TextEncoder();

interface BenchResult {
  frames: number;
  wireBytes: number;
  rawBytes: number;
  amplification: number;
  encodeMs: number;
}

function buildWriteScenesPayload(sceneCount = 5, beatsPerScene = 10): string {
  const scenes = Array.from({ length: sceneCount }, (_, s) => ({
    source_chapters: [s + 1],
    title: `第${s + 1}场 雾港码头夜色`,
    slugline: { location: "雾港老码头", location_id: "loc_harbor", time: "深夜" },
    summary: `第${s + 1}场潮水退去后，林雾在灯塔下方发现了生锈的铁箱与残缺日志。`,
    objective: `决定是否在第${s + 1}场打开铁箱并隐瞒线索`,
    beats: Array.from({ length: beatsPerScene }, (_, b) =>
      b % 2 === 0
        ? {
            type: "action",
            content: `雾气顺着第${s + 1}场第${b + 1}拍的石阶缓缓翻涌上来，铁链在潮声里发出低沉摩擦声。`,
          }
        : {
            type: "dialogue",
            speaker: "林雾",
            entity_id: "ent_linwu",
            content: `别再往前走了，第${s + 1}场第${b + 1}拍这里藏着当年失踪船员留下的记号。`,
          },
    ),
  }));
  return JSON.stringify({ desc: "撰写雾港回声五场戏初稿", scenes });
}

function buildAnswerText(charCount = 1980): string {
  const unit = "雾港码头夜色深沉，林雾站在灯塔下回想失踪船员的线索，潮水拍打石阶发出低沉回响。";
  let out = "";
  while (out.length < charCount) out += unit;
  return out.slice(0, charCount);
}

function measureEvents(events: AgentStreamEvent[], rawBytes: number, iterations = 25): BenchResult {
  let frames = 0;
  let wireBytes = 0;

  // Warmup
  for (const event of events) {
    const encoded = encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
    frames += 1;
    wireBytes += encoded.byteLength;
  }

  const start = performance.now();
  for (let iter = 0; iter < iterations; iter++) {
    for (const event of events) {
      encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
    }
  }
  const encodeMs = (performance.now() - start) / iterations;

  return {
    frames,
    wireBytes,
    rawBytes,
    amplification: wireBytes / rawBytes,
    encodeMs,
  };
}

function collectWriteScenesEvents(payload: string, chunkSize: number, coalesced: boolean): AgentStreamEvent[] {
  const emitted: AgentStreamEvent[] = [];
  if (!coalesced) {
    const stream = componentStream("call_ws_1", "write_scenes", (event) => emitted.push(event));
    for (let i = 0; i < payload.length; i += chunkSize) {
      stream.push(payload.slice(i, i + chunkSize));
    }
    return emitted;
  }

  const coalescer = createSseCoalescer((event) => emitted.push(event));
  const stream = componentStream("call_ws_1", "write_scenes", (event) => coalescer.push(event));
  for (let i = 0; i < payload.length; i += chunkSize) {
    stream.push(payload.slice(i, i + chunkSize));
  }
  coalescer.flush();
  coalescer.cancel();
  return emitted;
}

function collectFourWorkerWriteScenesEvents(payload: string, chunkSize: number, coalesced: boolean): AgentStreamEvent[] {
  const emitted: AgentStreamEvent[] = [];
  const sink = coalesced ? createSseCoalescer((event) => emitted.push(event)) : null;
  const push = sink ? (event: AgentStreamEvent) => sink.push(event) : (event: AgentStreamEvent) => emitted.push(event);
  const workers = Array.from({ length: 4 }, (_, idx) => componentStream(`call_worker_${idx + 1}`, "write_scenes", push));

  for (let i = 0; i < payload.length; i += chunkSize) {
    const chunk = payload.slice(i, i + chunkSize);
    for (const worker of workers) {
      worker.push(chunk);
    }
  }
  if (sink) {
    sink.flush();
    sink.cancel();
  }
  return emitted;
}

function collectAnswerEvents(answer: string, chunkSize: number, coalesced: boolean): AgentStreamEvent[] {
  const emitted: AgentStreamEvent[] = [];
  if (!coalesced) {
    for (let i = 0; i < answer.length; i += chunkSize) {
      emitted.push({ type: "answer", delta: answer.slice(i, i + chunkSize) });
    }
    return emitted;
  }

  const coalescer = createSseCoalescer((event) => emitted.push(event));
  for (let i = 0; i < answer.length; i += chunkSize) {
    coalescer.push({ type: "answer", delta: answer.slice(i, i + chunkSize) });
  }
  coalescer.flush();
  coalescer.cancel();
  return emitted;
}

function pctReduction(before: number, after: number): string {
  return `${(((before - after) / before) * 100).toFixed(1)}%`;
}

function printComparison(label: string, baseline: BenchResult, coalesced: BenchResult) {
  console.log(`\n=== ${label} ===`);
  console.log(
    `Baseline : ${baseline.frames} frames | ${baseline.wireBytes} bytes (${baseline.amplification.toFixed(2)}x) | ${baseline.encodeMs.toFixed(3)} ms encode`,
  );
  console.log(
    `Coalesced: ${coalesced.frames} frames | ${coalesced.wireBytes} bytes (${coalesced.amplification.toFixed(2)}x) | ${coalesced.encodeMs.toFixed(3)} ms encode`,
  );
  console.log(
    `Reduction: frames -${pctReduction(baseline.frames, coalesced.frames)} | wire bytes -${pctReduction(baseline.wireBytes, coalesced.wireBytes)} | encode time -${pctReduction(baseline.encodeMs, coalesced.encodeMs)}`,
  );
}

const writeScenesPayload = buildWriteScenesPayload(5, 10);
const writeScenesRawBytes = encoder.encode(writeScenesPayload).byteLength;

const wsBase = measureEvents(collectWriteScenesEvents(writeScenesPayload, 8, false), writeScenesRawBytes);
const wsCoal = measureEvents(collectWriteScenesEvents(writeScenesPayload, 8, true), writeScenesRawBytes);
printComparison("write_scenes (5 scenes x 10 beats, 8-char chunks)", wsBase, wsCoal);

const ws4Base = measureEvents(collectFourWorkerWriteScenesEvents(writeScenesPayload, 8, false), writeScenesRawBytes * 4);
const ws4Coal = measureEvents(collectFourWorkerWriteScenesEvents(writeScenesPayload, 8, true), writeScenesRawBytes * 4);
printComparison("write_scenes x4 concurrent workers (interleaved 8-char chunks)", ws4Base, ws4Coal);

const answerText = buildAnswerText(1980);
const answerRawBytes = encoder.encode(answerText).byteLength;
const ansBase = measureEvents(collectAnswerEvents(answerText, 4, false), answerRawBytes);
const ansCoal = measureEvents(collectAnswerEvents(answerText, 4, true), answerRawBytes);
printComparison("answer (1,980 chars, 4-char chunks)", ansBase, ansCoal);

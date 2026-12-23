import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import { formatHistoryTime, historyMatch, type HistoryItem } from "../src/lib/history";

function baselineHistoryMatch(item: HistoryItem, query: string): boolean {
  if (!query) return true;
  const match = (text?: string) => text?.toLowerCase().includes(query);
  if (item.time && match(new Date(item.time).toLocaleString("zh-CN"))) return true;
  if ("changes" in item) {
    return Boolean(
      match(item.title) ||
      match(item.author === "user" ? "我 手动 用户" : "助手 AI") ||
      item.changes.some(change => match(change.path) || match(change.before) || match(change.after)),
    );
  }
  return Boolean(
    match(item.request) ||
    match(item.scope) ||
    match(item.reply) ||
    match(item.excerpt) ||
    match(item.replacement) ||
    item.actions?.some(action => match(action.desc) || match(action.detail)),
  );
}

describe("formatHistoryTime and historyMatch", () => {
  it("matches Date.prototype.toLocaleString('zh-CN', { hour12: false }) across all 24 hours including midnight", () => {
    const sampleDates: Date[] = [];
    for (let hour = 0; hour < 24; hour++) {
      sampleDates.push(new Date(2026, 0, 5, hour, 7, 9));
      sampleDates.push(new Date(2026, 11, 31, hour, 59, 59));
    }
    sampleDates.push(new Date(2024, 1, 29, 0, 0, 0));

    for (const date of sampleDates) {
      const expected = date.toLocaleString("zh-CN", { hour12: false });
      assert.equal(formatHistoryTime(date), expected);
      assert.equal(formatHistoryTime(date.getTime()), expected);
      assert.equal(formatHistoryTime(date), date.toLocaleString("zh-CN"));
    }
  });

  it("handles invalid timestamps safely without throwing", () => {
    assert.equal(formatHistoryTime(Number.NaN), "Invalid Date");
    assert.equal(formatHistoryTime(Number.POSITIVE_INFINITY), "Invalid Date");
    assert.equal(formatHistoryTime(1e20), "Invalid Date");
    assert.equal(formatHistoryTime(new Date(Number.NaN)), "Invalid Date");
  });

  it("preserves exact historyMatch parity across empty, Chinese, English, mixed, and date/time queries", () => {
    const midnight = new Date(2026, 0, 5, 0, 7, 9).getTime();
    const evening = new Date(2026, 11, 23, 21, 34, 56).getTime();

    const items: HistoryItem[] = [
      {
        scope: "第1章 风雪夜",
        time: midnight,
        request: "把林冲推门这段写得更紧张",
        reply: "已增强山神庙外的风雪声效与节奏。",
        excerpt: "风雪拍打着庙门。",
        replacement: "狂风卷着碎雪砸在庙门上。",
        actions: [{ desc: "修改第1场动作", detail: "scene-1/beat-0", ok: true }],
      },
      {
        scope: "全书",
        time: evening,
        request: "Check pacing in Act 2",
        reply: "Scene transitions are tight.",
        actions: [{ desc: "Review scenes", detail: "All good", ok: true }],
      },
      {
        author: "user",
        time: midnight,
        title: "手动润色对白",
        changes: [{ path: "场景 1 / 对白", before: "你好", after: "今夜必有一战。" }],
      },
      {
        author: "assistant",
        time: evening,
        title: "补充场景标题",
        changes: [{ path: "scene.title", before: "旧标题", after: "山神庙夜战" }],
      },
      {
        scope: "无时间记录",
        request: "测试无时间戳条目",
        reply: "正常返回",
      },
    ];

    const queries = [
      "",
      "林冲",
      "山神庙",
      "风雪",
      "第1章",
      "scene-1",
      "pacing",
      "act 2",
      "手动",
      "助手",
      "ai",
      "2026",
      "2026/1/5",
      "2026/12/23",
      "00:07",
      "00:07:09",
      "21:34",
      "/",
      ":",
      " ",
      "不存在的关键词",
      "1999/01/01",
    ];

    for (const item of items) {
      for (const query of queries) {
        assert.equal(
          Boolean(historyMatch(item, query)),
          baselineHistoryMatch(item, query),
          `mismatch for query=${JSON.stringify(query)}`,
        );
      }
    }
  });

  it("skips timestamp formatting for non-timestamp queries", () => {
    const item: HistoryItem = {
      scope: "第1章",
      time: new Date(2026, 11, 23, 8, 50, 53).getTime(),
      request: "润色人物对白",
      reply: "已完成润色",
    };

    const descriptor = Object.getOwnPropertyDescriptor(Intl.DateTimeFormat.prototype, "format");
    assert.ok(descriptor?.get);
    const originalGetter = descriptor.get;
    let formatCalls = 0;
    Object.defineProperty(Intl.DateTimeFormat.prototype, "format", {
      configurable: true,
      get() {
        const bound = originalGetter.call(this);
        return (date?: Date | number) => {
          formatCalls++;
          return bound(date);
        };
      },
    });
    try {
      assert.equal(Boolean(historyMatch(item, "对白")), true);
      assert.equal(Boolean(historyMatch(item, "english")), false);
      assert.equal(Boolean(historyMatch(item, "第1章")), true);
      assert.equal(formatCalls, 0);

      assert.equal(Boolean(historyMatch(item, "2026/12/23")), true);
      assert.equal(formatCalls, 1);
    } finally {
      Object.defineProperty(Intl.DateTimeFormat.prototype, "format", descriptor);
    }
  });

  it("formats 300 timestamps in under 1.0 ms median", () => {
    const base = new Date(2026, 0, 1, 0, 0, 0).getTime();
    const timestamps = Array.from({ length: 300 }, (_, i) => base + i * 61_000);

    // Warm up JIT / ICU cache
    for (let w = 0; w < 5; w++) {
      for (const ts of timestamps) formatHistoryTime(ts);
    }

    const runs: number[] = [];
    for (let r = 0; r < 25; r++) {
      const start = performance.now();
      for (const ts of timestamps) {
        formatHistoryTime(ts);
      }
      runs.push(performance.now() - start);
    }
    runs.sort((a, b) => a - b);
    const medianMs = runs[Math.floor(runs.length / 2)];
    assert.ok(medianMs < 1.0, `expected 300-row formatHistoryTime median < 1.0 ms, got ${medianMs.toFixed(3)} ms`);
  });
});

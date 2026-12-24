import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  attachSelectionListeners,
  buildChapterSourceIndex,
  isSameBubble,
  lookupSourceRange,
  sourceRange,
  type SelectionBubble,
} from "../src/components/direct-edit";
import { parseManuscript, paragraphs, type Manuscript } from "../src/lib/manuscript";
import type { AgentTarget } from "../src/types/api";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Reference copy of the pre-optimization O(manuscript_length) sourceRange scan for exact parity verification.
function baselineSourceRange(
  raw: string,
  book: Manuscript,
  chapter: number,
  range: Range,
  prose: Element,
) {
  const current = book.chapters[chapter - 1];
  if (!current) return;
  const prefix = range.cloneRange();
  prefix.selectNodeContents(prose);
  prefix.setEnd(range.startContainer, range.startOffset);
  const skip = prefix.toString().replace(/\s/g, "").length;
  const length = range.toString().replace(/\s/g, "").length;
  if (!length) return;
  let base = 0;
  for (const c of book.chapters) {
    base = raw.indexOf(c.content, base);
    if (base < 0) return;
    if (c === current) break;
    base += c.content.length;
  }
  let count = 0;
  let start = 0;
  for (let i = 0; i < current.content.length; i++) {
    if (/\s/.test(current.content[i])) continue;
    if (count === skip) start = i;
    if (++count === skip + length) {
      const excerpt = current.content.slice(start, i + 1);
      if (excerpt.replace(/\s/g, "") === range.toString().replace(/\s/g, "")) {
        return { start: base + start, excerpt };
      }
      return;
    }
  }
}

interface FakeTextNode {
  text: string;
}

function createFakeProseDom(lines: string[]) {
  const nodes: FakeTextNode[] = lines.map((text) => ({ text }));
  const prose = {
    childNodes: nodes,
    contains(node: unknown) {
      return nodes.includes(node as FakeTextNode);
    },
  } as unknown as Element;

  function makeRange(
    startNodeIdx: number,
    startOffset: number,
    endNodeIdx: number,
    endOffset: number,
    endOutside = false,
  ): Range {
    const outsideNode = { text: "下一篇" };
    const state = {
      startContainer: nodes[startNodeIdx] as unknown as Node,
      startOffset,
      endContainer: (endOutside ? outsideNode : nodes[endNodeIdx]) as unknown as Node,
      endOffset: endOutside ? 3 : endOffset,
      selectAllPrefix: false,
    };

    function computeText(): string {
      if (state.selectAllPrefix) {
        const endIdx = nodes.indexOf(state.endContainer as unknown as FakeTextNode);
        if (endIdx < 0) return nodes.map((n) => n.text).join("");
        let out = "";
        for (let i = 0; i < endIdx; i++) out += nodes[i].text;
        out += nodes[endIdx].text.slice(0, state.endOffset);
        return out;
      }
      const sIdx = nodes.indexOf(state.startContainer as unknown as FakeTextNode);
      const eIdx = nodes.indexOf(state.endContainer as unknown as FakeTextNode);
      if (sIdx < 0) return "";
      if (eIdx < 0) {
        // Clamped to prose.childNodes.length or outside prose
        let out = nodes[sIdx].text.slice(state.startOffset);
        for (let i = sIdx + 1; i < nodes.length; i++) out += nodes[i].text;
        return state.endContainer === (prose as unknown as Node) ? out : out + outsideNode.text;
      }
      if (sIdx === eIdx) return nodes[sIdx].text.slice(state.startOffset, state.endOffset);
      let out = nodes[sIdx].text.slice(state.startOffset);
      for (let i = sIdx + 1; i < eIdx; i++) out += nodes[i].text;
      out += nodes[eIdx].text.slice(0, state.endOffset);
      return out;
    }

    const range = {
      get startContainer() {
        return state.startContainer;
      },
      get startOffset() {
        return state.startOffset;
      },
      get endContainer() {
        return state.endContainer;
      },
      get endOffset() {
        return state.endOffset;
      },
      cloneRange() {
        return createCloned({ ...state });
      },
      selectNodeContents(target: Node) {
        if (target === (prose as unknown as Node)) {
          state.selectAllPrefix = true;
        }
      },
      setEnd(container: Node, offset: number) {
        state.endContainer = container;
        state.endOffset = offset;
      },
      toString() {
        return computeText();
      },
    };

    function createCloned(clonedState: typeof state): Range {
      const cloned = {
        get startContainer() {
          return clonedState.startContainer;
        },
        get startOffset() {
          return clonedState.startOffset;
        },
        get endContainer() {
          return clonedState.endContainer;
        },
        get endOffset() {
          return clonedState.endOffset;
        },
        cloneRange() {
          return createCloned({ ...clonedState });
        },
        selectNodeContents(target: Node) {
          if (target === (prose as unknown as Node)) {
            clonedState.selectAllPrefix = true;
          }
        },
        setEnd(container: Node, offset: number) {
          clonedState.endContainer = container;
          clonedState.endOffset = offset;
        },
        toString() {
          const prev = { ...state };
          Object.assign(state, clonedState);
          const result = computeText();
          Object.assign(state, prev);
          return result;
        },
      };
      return cloned as unknown as Range;
    }

    return range as unknown as Range;
  }

  return { prose, nodes, makeRange };
}

function createEventHarness() {
  type ListenerEntry = {
    type: string;
    listener: EventListenerOrEventListenerObject;
    capture: boolean;
  };
  const docListeners: ListenerEntry[] = [];
  const winListeners: ListenerEntry[] = [];
  const stats = {
    docAdds: 0,
    docRemoves: 0,
    winAdds: 0,
    winRemoves: 0,
    rafRequested: 0,
    rafCancelled: 0,
  };

  let nextRafId = 1;
  const rafQueue = new Map<number, FrameRequestCallback>();
  let dialogOpen = false;

  const doc = {
    addEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) {
      stats.docAdds++;
      docListeners.push({ type, listener, capture: Boolean(typeof options === "boolean" ? options : options?.capture) });
    },
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) {
      stats.docRemoves++;
      const capture = Boolean(typeof options === "boolean" ? options : options?.capture);
      const idx = docListeners.findIndex((e) => e.type === type && e.listener === listener && e.capture === capture);
      if (idx >= 0) docListeners.splice(idx, 1);
    },
    querySelector(selector: string) {
      if (selector === '[role="dialog"]') return dialogOpen ? ({} as Element) : null;
      return null;
    },
  } as unknown as Document;

  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) {
      stats.winAdds++;
      winListeners.push({ type, listener, capture: Boolean(typeof options === "boolean" ? options : options?.capture) });
    },
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) {
      stats.winRemoves++;
      const capture = Boolean(typeof options === "boolean" ? options : options?.capture);
      const idx = winListeners.findIndex((e) => e.type === type && e.listener === listener && e.capture === capture);
      if (idx >= 0) winListeners.splice(idx, 1);
    },
    requestAnimationFrame(cb: FrameRequestCallback) {
      stats.rafRequested++;
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id: number) {
      if (rafQueue.delete(id)) {
        stats.rafCancelled++;
      }
    },
  } as unknown as Window;

  function dispatchDoc(type: string, event: Record<string, unknown> = {}) {
    for (const entry of [...docListeners]) {
      if (entry.type === type && typeof entry.listener === "function") {
        entry.listener(event as unknown as Event);
      }
    }
  }

  function dispatchWin(type: string, event: Record<string, unknown> = {}) {
    for (const entry of [...winListeners]) {
      if (entry.type === type && typeof entry.listener === "function") {
        entry.listener(event as unknown as Event);
      }
    }
  }

  function flushAnimationFrame() {
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of entries) {
      cb(16);
    }
  }

  return {
    doc,
    win,
    stats,
    docListeners,
    winListeners,
    rafQueue,
    setDialogOpen: (open: boolean) => {
      dialogOpen = open;
    },
    dispatchDoc,
    dispatchWin,
    flushAnimationFrame,
  };
}

describe("SelectionAction cached chapter index and coalescing", () => {
  describe("O(1) indexed sourceRange parity", () => {
    it("matches baseline sourceRange across multi-chapter manuscripts, whitespace reflow, and triple-click end-of-chapter ranges", () => {
      const raw = [
        "# 雾港回声",
        "",
        "第一章 初入雾港",
        "　　林舟站在码头边，\n海风吹过他的衣领。",
        "",
        "　　“有人在吗？”\t他轻声问道。",
        "",
        "第二章 旧仓库",
        "铁门缓缓打开，\r\n里面一片漆黑。",
        "",
        "远处的汽笛声   再次响起，\n回荡在雾港上空。",
        "",
        "第三章 尾声",
        "黎明前的薄雾散去，\n码头恢复了平静。",
      ].join("\n");

      const book = parseManuscript(raw);
      assert.equal(book.chapters.length, 3);

      for (let chapterNum = 1; chapterNum <= book.chapters.length; chapterNum++) {
        const chapter = book.chapters[chapterNum - 1];
        const lines = paragraphs(chapter.content);
        const { prose, nodes, makeRange } = createFakeProseDom(lines);
        const index = buildChapterSourceIndex(raw, book, chapterNum);
        assert.ok(index, `expected chapter index for chapter ${chapterNum}`);

        // Single-paragraph selection
        const r1 = makeRange(0, 1, 0, Math.min(6, nodes[0].text.length));
        assert.deepEqual(
          sourceRange(index, r1, prose),
          baselineSourceRange(raw, book, chapterNum, r1, prose),
        );

        // Cross-paragraph selection with reflowed whitespace
        if (nodes.length > 1) {
          const rCross = makeRange(0, 2, nodes.length - 1, Math.min(4, nodes[nodes.length - 1].text.length));
          const indexed = sourceRange(index, rCross, prose);
          const baseline = baselineSourceRange(raw, book, chapterNum, rCross, prose);
          assert.ok(indexed);
          assert.deepEqual(indexed, baseline);
          assert.equal(raw.slice(indexed.start, indexed.start + indexed.excerpt.length), indexed.excerpt);
        }

        // Triple-click end-of-chapter range extending outside prose, clamped like SelectionAction does
        const lastIdx = nodes.length - 1;
        const rTriple = makeRange(lastIdx, 0, lastIdx, nodes[lastIdx].text.length, true);
        if (!prose.contains(rTriple.endContainer)) {
          rTriple.setEnd(prose, prose.childNodes.length);
        }
        const tripleIndexed = sourceRange(index, rTriple, prose);
        const tripleBaseline = baselineSourceRange(raw, book, chapterNum, rTriple, prose);
        assert.ok(tripleIndexed);
        assert.deepEqual(tripleIndexed, tripleBaseline);

        // Single character selection
        const rSingle = makeRange(0, 0, 0, 1);
        assert.deepEqual(
          sourceRange(index, rSingle, prose),
          baselineSourceRange(raw, book, chapterNum, rSingle, prose),
        );
      }
    });

    it("supports AI-segmented chapters constructed by slicing manuscript.chapters[0].content", () => {
      const raw =
        "第一段：林舟推开木门，屋内空无一人。\n\n第二段：桌上留着一张泛黄的船票，写着明日凌晨。\n\n第三段：他收起船票，转身走入夜雾。";
      const parsed = parseManuscript(raw);
      assert.equal(parsed.indexed, false);
      const fullContent = parsed.chapters[0].content;

      const cut1 = fullContent.indexOf("第二段");
      const cut2 = fullContent.indexOf("第三段");
      const aiSegmentedBook: Manuscript = {
        ...parsed,
        indexed: true,
        chapters: [
          { index: 1, title: "AI分章一", start: 0, end: cut1, content: fullContent.slice(0, cut1).trim() },
          { index: 2, title: "AI分章二", start: cut1, end: cut2, content: fullContent.slice(cut1, cut2).trim() },
          { index: 3, title: "AI分章三", start: cut2, end: fullContent.length, content: fullContent.slice(cut2).trim() },
        ],
      };

      for (let ch = 1; ch <= 3; ch++) {
        const lines = paragraphs(aiSegmentedBook.chapters[ch - 1].content);
        const { prose, nodes, makeRange } = createFakeProseDom(lines);
        const index = buildChapterSourceIndex(raw, aiSegmentedBook, ch);
        assert.ok(index);
        const range = makeRange(0, 2, 0, Math.min(10, nodes[0].text.length));
        const indexed = sourceRange(index, range, prose);
        const baseline = baselineSourceRange(raw, aiSegmentedBook, ch, range, prose);
        assert.ok(indexed);
        assert.deepEqual(indexed, baseline);
        assert.equal(raw.slice(indexed.start, indexed.start + indexed.excerpt.length), indexed.excerpt);
      }
    });

    it("returns undefined for empty selections, mismatched text, and invalid chapter indices", () => {
      const raw = "第一章 测试\n正文内容在这里。";
      const book = parseManuscript(raw);
      assert.equal(buildChapterSourceIndex(raw, book, 0), null);
      assert.equal(buildChapterSourceIndex(raw, book, 99), null);

      const index = buildChapterSourceIndex(raw, book, 1);
      assert.ok(index);
      assert.equal(lookupSourceRange(index, 0, ""), undefined);
      assert.equal(lookupSourceRange(index, -1, "正文"), undefined);
      assert.equal(lookupSourceRange(index, 0, "不匹配"), undefined);
      assert.equal(lookupSourceRange(index, 999, "正"), undefined);
    });
  });

  describe("Listener stability, rAF coalescing, drag deferral, and Cmd/Ctrl+K", () => {
    const scope: AgentTarget = { kind: "source", label: "第一章" };

    it("does not include bubble in SelectionAction useEffect dependency array", () => {
      const source = fs.readFileSync(
        path.join(repoRoot, "src/components/direct-edit.tsx"),
        "utf8",
      );
      const effectBlock = source.slice(source.indexOf("export const SelectionAction"));
      assert.match(effectBlock, /useMemo\(\(\) => buildChapterSourceIndex\(raw, book, chapter\), \[raw, book, chapter\]\)/);
      const depMatch = effectBlock.match(/useEffect\([\s\S]*?\}, \[([^\]]+)\]\);/);
      assert.ok(depMatch, "expected useEffect dependency array in SelectionAction");
      assert.doesNotMatch(depMatch[1], /\bbubble\b/, "useEffect dependencies must not include bubble");
    });

    it("coalesces multiple selectionchange/select ticks within one frame with zero listener churn and skips identical bubble updates", () => {
      const harness = createEventHarness();
      let currentBubble: SelectionBubble | undefined;
      let stateUpdateCount = 0;
      let measureCount = 0;
      let nextMeasure: SelectionBubble | undefined = {
        left: 200,
        top: 120,
        target: { kind: "source", label: "原文选段 · 第一章", excerpt: "林舟", start: 10 },
      };

      const cleanup = attachSelectionListeners({
        doc: harness.doc,
        win: harness.win,
        chapterIndex: null,
        scope,
        aim: () => {},
        getBubble: () => currentBubble,
        setBubble: (next) => {
          if (isSameBubble(currentBubble, next)) return;
          currentBubble = next;
          stateUpdateCount++;
        },
        measure: () => {
          measureCount++;
          return nextMeasure ? { ...nextMeasure, target: { ...nextMeasure.target } } : undefined;
        },
      });

      const initialDocAdds = harness.stats.docAdds;
      const initialWinAdds = harness.stats.winAdds;

      // Fire 20 rapid selectionchange/select events in the same animation frame
      for (let i = 0; i < 10; i++) {
        harness.dispatchDoc("selectionchange");
        harness.dispatchDoc("select");
      }

      assert.equal(harness.stats.rafRequested, 1, "should schedule only 1 rAF per frame");
      assert.equal(measureCount, 0, "should not measure synchronously before rAF");

      harness.flushAnimationFrame();
      assert.equal(measureCount, 1);
      assert.equal(stateUpdateCount, 1);
      assert.equal(currentBubble?.target.excerpt, "林舟");

      // Fire another frame with identical selection coordinates and target -> should skip state update
      harness.dispatchDoc("selectionchange");
      harness.flushAnimationFrame();
      assert.equal(measureCount, 2);
      assert.equal(stateUpdateCount, 1, "identical bubble should not trigger state update");

      // Zero listener churn during all selection updates
      assert.equal(harness.stats.docAdds, initialDocAdds);
      assert.equal(harness.stats.docRemoves, 0);
      assert.equal(harness.stats.winAdds, initialWinAdds);
      assert.equal(harness.stats.winRemoves, 0);

      cleanup();
      assert.equal(harness.stats.docRemoves, initialDocAdds);
      assert.equal(harness.stats.winRemoves, initialWinAdds);
    });

    it("defers bubble measurement during a pointer drag inside main and computes once on pointerup", () => {
      const harness = createEventHarness();
      let currentBubble: SelectionBubble | undefined;
      let measureCount = 0;
      const measured: SelectionBubble = {
        left: 300,
        top: 150,
        target: { kind: "source", label: "原文选段 · 第一章", excerpt: "雾港码头", start: 20 },
      };

      const cleanup = attachSelectionListeners({
        doc: harness.doc,
        win: harness.win,
        chapterIndex: null,
        scope,
        aim: () => {},
        getBubble: () => currentBubble,
        setBubble: (next) => {
          currentBubble = next;
        },
        measure: () => {
          measureCount++;
          return measured;
        },
      });

      const mainTarget = { closest: (sel: string) => (sel === "main" ? {} : null) };
      harness.dispatchDoc("pointerdown", { button: 0, target: mainTarget });

      // Simulate 50 high-frequency selectionchange ticks while dragging
      for (let i = 0; i < 50; i++) {
        harness.dispatchDoc("selectionchange");
      }
      assert.equal(harness.stats.rafRequested, 0, "should not schedule rAF while dragging");
      assert.equal(measureCount, 0, "should not measure while dragging");

      // Releasing pointer computes once immediately
      harness.dispatchWin("pointerup");
      assert.equal(measureCount, 1);
      assert.equal(currentBubble?.target.excerpt, "雾港码头");

      // Right-click or pointerdown outside main should not suppress selectionchange
      harness.dispatchDoc("pointerdown", { button: 2, target: mainTarget });
      harness.dispatchDoc("selectionchange");
      assert.equal(harness.stats.rafRequested, 1);
      harness.flushAnimationFrame();
      assert.equal(measureCount, 2);

      // pointercancel resets dragging safely
      harness.dispatchDoc("pointerdown", { button: 0, target: mainTarget });
      harness.dispatchWin("pointercancel");
      harness.dispatchDoc("selectionchange");
      assert.equal(harness.stats.rafRequested, 2);
      harness.flushAnimationFrame();
      assert.equal(measureCount, 3);

      cleanup();
    });

    it("resolves pending selection synchronously on Cmd/Ctrl+K and cancels queued rAF on scroll, resize, Escape, and cleanup", () => {
      const harness = createEventHarness();
      let currentBubble: SelectionBubble | undefined;
      const aimed: AgentTarget[] = [];
      let liveSelection: SelectionBubble | undefined = {
        left: 240,
        top: 100,
        target: { kind: "source", label: "原文选段 · 第一章", excerpt: "新鲜选段", start: 42 },
      };

      const cleanup = attachSelectionListeners({
        doc: harness.doc,
        win: harness.win,
        chapterIndex: null,
        scope,
        aim: (target) => aimed.push(target),
        getBubble: () => currentBubble,
        setBubble: (next) => {
          currentBubble = next;
        },
        measure: () => liveSelection,
      });

      // Selection changed, rAF queued but NOT yet flushed
      harness.dispatchDoc("selectionchange");
      assert.equal(harness.rafQueue.size, 1);
      assert.equal(currentBubble, undefined);

      // User presses Cmd+K immediately -> resolves synchronously without waiting for rAF
      let prevented = false;
      harness.dispatchDoc("keydown", {
        key: "k",
        metaKey: true,
        ctrlKey: false,
        isComposing: false,
        preventDefault: () => {
          prevented = true;
        },
      });
      assert.equal(prevented, true);
      assert.equal(harness.rafQueue.size, 0, "Cmd+K should cancel pending rAF");
      assert.equal(aimed.length, 1);
      assert.equal(aimed[0].excerpt, "新鲜选段");
      assert.equal(currentBubble, undefined);

      // Verify scroll cancels queued rAF
      harness.dispatchDoc("selectionchange");
      assert.equal(harness.rafQueue.size, 1);
      harness.dispatchDoc("scroll");
      assert.equal(harness.rafQueue.size, 0);

      // Verify resize cancels queued rAF
      harness.dispatchDoc("selectionchange");
      assert.equal(harness.rafQueue.size, 1);
      harness.dispatchWin("resize");
      assert.equal(harness.rafQueue.size, 0);

      // Verify Escape cancels queued rAF
      harness.dispatchDoc("selectionchange");
      assert.equal(harness.rafQueue.size, 1);
      harness.dispatchDoc("keydown", { key: "Escape" });
      assert.equal(harness.rafQueue.size, 0);

      // Verify dialog blocks Cmd+K
      harness.setDialogOpen(true);
      harness.dispatchDoc("keydown", {
        key: "k",
        ctrlKey: true,
        metaKey: false,
        isComposing: false,
        preventDefault: () => {},
      });
      assert.equal(aimed.length, 1);
      harness.setDialogOpen(false);

      // Verify cleanup cancels queued rAF
      liveSelection = undefined;
      harness.dispatchDoc("selectionchange");
      assert.equal(harness.rafQueue.size, 1);
      cleanup();
      assert.equal(harness.rafQueue.size, 0);
    });
  });

  describe("200-chapter manuscript benchmark", () => {
    it("achieves O(1) lookup latency under 0.05 ms/call on a 200-chapter (~1M char) manuscript", () => {
      // Construct a 200-chapter manuscript (~5,050 chars per chapter => ~1,012,000 chars total)
      const paragraphUnit =
        "　　林舟站在雾港的石阶上，望着远方缓缓驶入航道的铁壳船，海风带着咸涩的水汽掠过他的肩头，灯塔在浓雾中闪烁着微弱而坚定的光芒。\n";
      const chapterBody = paragraphUnit.repeat(80); // ~5,060 chars per chapter => ~1,012,000 chars total
      const parts: string[] = ["# 雾港长卷"];
      for (let i = 1; i <= 200; i++) {
        parts.push(`\n\n第${i}章 潮声第${i}节\n${chapterBody}`);
      }
      const raw = parts.join("");
      assert.ok(raw.length > 1_000_000, `expected >1M chars, got ${raw.length}`);

      const book = parseManuscript(raw);
      assert.equal(book.chapters.length, 200);

      const chapterNum = 200;
      const lines = paragraphs(book.chapters[chapterNum - 1].content);
      const { prose, nodes, makeRange } = createFakeProseDom(lines);
      const midLine = Math.floor(nodes.length / 2);
      const range = makeRange(midLine, 5, midLine, 25);

      const index = buildChapterSourceIndex(raw, book, chapterNum);
      assert.ok(index);

      // Verify exact parity on chapter 200
      const expected = baselineSourceRange(raw, book, chapterNum, range, prose);
      const actual = sourceRange(index, range, prose);
      assert.ok(expected);
      assert.deepEqual(actual, expected);

      // Warm up JIT
      for (let i = 0; i < 20; i++) {
        baselineSourceRange(raw, book, chapterNum, range, prose);
        sourceRange(index, range, prose);
      }

      const baselineIterations = 50;
      const t0 = performance.now();
      for (let i = 0; i < baselineIterations; i++) {
        baselineSourceRange(raw, book, chapterNum, range, prose);
      }
      const baselineMsPerCall = (performance.now() - t0) / baselineIterations;

      const indexedIterations = 1000;
      const t1 = performance.now();
      for (let i = 0; i < indexedIterations; i++) {
        sourceRange(index, range, prose);
      }
      const indexedMsPerCall = (performance.now() - t1) / indexedIterations;

      // Pure lookup latency (without fake DOM range stringification)
      const selectedNoWs = range.toString().replace(/\s/g, "");
      const prefix = range.cloneRange();
      prefix.selectNodeContents(prose);
      prefix.setEnd(range.startContainer, range.startOffset);
      const skip = prefix.toString().replace(/\s/g, "").length;

      const lookupIterations = 10_000;
      const t2 = performance.now();
      for (let i = 0; i < lookupIterations; i++) {
        lookupSourceRange(index, skip, selectedNoWs);
      }
      const lookupMsPerCall = (performance.now() - t2) / lookupIterations;

      console.log(
        `[bench] 200ch (${raw.length} chars): baseline=${baselineMsPerCall.toFixed(4)} ms/call, ` +
          `indexed sourceRange=${indexedMsPerCall.toFixed(4)} ms/call, ` +
          `lookupSourceRange=${lookupMsPerCall.toFixed(6)} ms/call`,
      );

      assert.ok(
        indexedMsPerCall < 0.05,
        `expected indexed sourceRange < 0.05 ms/call, got ${indexedMsPerCall.toFixed(4)} ms/call`,
      );
      assert.ok(
        indexedMsPerCall < baselineMsPerCall / 10,
        `expected >10x speedup over baseline (${baselineMsPerCall.toFixed(4)} ms -> ${indexedMsPerCall.toFixed(4)} ms)`,
      );
    });
  });
});

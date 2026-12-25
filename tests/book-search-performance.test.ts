import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createBookSearchClient,
  filterChapters,
  findHighlightRange,
  getSearchCorpus,
  loadSimplifier,
  resolveBookSearchState,
  searchable,
  type BookSearchWorkerLike,
  type BookSearchWorkerRequest,
  type BookSearchWorkerResponse,
} from "../src/lib/book-search";
import { handleBookSearchWorkerRequest } from "../src/lib/book-search.worker";
import { paragraphs, parseManuscript } from "../src/lib/manuscript";
import type { SourceChapterInput } from "../src/types/api";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

class MockBookSearchWorker implements BookSearchWorkerLike {
  readonly messages: BookSearchWorkerRequest[] = [];
  terminated = false;
  private messageListeners = new Set<(event: { data?: BookSearchWorkerResponse }) => void>();
  private errorListeners = new Set<(event: { data?: BookSearchWorkerResponse }) => void>();
  private onPostMessage?: (
    message: BookSearchWorkerRequest,
    worker: MockBookSearchWorker,
  ) => void;

  constructor(
    onPostMessage?: (message: BookSearchWorkerRequest, worker: MockBookSearchWorker) => void,
  ) {
    this.onPostMessage = onPostMessage;
  }

  postMessage(message: BookSearchWorkerRequest): void {
    this.messages.push(message);
    this.onPostMessage?.(message, this);
  }

  emitMessage(data: BookSearchWorkerResponse): void {
    for (const listener of this.messageListeners) {
      listener({ data });
    }
  }

  emitError(): void {
    for (const listener of this.errorListeners) {
      listener({});
    }
  }

  terminate(): void {
    this.terminated = true;
  }

  addEventListener(
    type: "message" | "error",
    listener: (event: { data?: BookSearchWorkerResponse }) => void,
  ): void {
    if (type === "message") this.messageListeners.add(listener);
    else this.errorListeners.add(listener);
  }

  removeEventListener(
    type: "message" | "error",
    listener: (event: { data?: BookSearchWorkerResponse }) => void,
  ): void {
    if (type === "message") this.messageListeners.delete(listener);
    else this.errorListeners.delete(listener);
  }
}

describe("BookReader OpenCC worker and search caching", () => {
  describe("Raw corpus WeakMap caching in getSearchCorpus", () => {
    it("returns the cached array reference on repeated getSearchCorpus(chapters, null) calls without rebuilding", () => {
      const chapters: SourceChapterInput[] = [
        { index: 1, title: "第一章 牢獄之災", content: "許七安幽幽醒來，望見牢房鐵窗。" },
        { index: 2, title: "第二章 稅銀案", content: "京兆府衙門前聚集了不少百姓。" },
      ];

      const first = getSearchCorpus(chapters, null);
      const second = getSearchCorpus(chapters, null);
      assert.strictEqual(first, second, "Expected raw corpus array reference to be cached");

      // Distinct chapters array gets its own cached corpus
      const cloned = chapters.slice();
      const third = getSearchCorpus(cloned, null);
      assert.notStrictEqual(third, first);
      assert.deepEqual(third, first);
      assert.strictEqual(getSearchCorpus(cloned, null), third);
    });

    it("keeps raw corpus cache isolated from OpenCC simplifier corpus cache", async () => {
      const simplify = await loadSimplifier();
      const chapters: SourceChapterInput[] = [
        { index: 1, title: "第一章 牢獄之災", content: "許七安幽幽醒來。" },
      ];

      const rawCorpus = getSearchCorpus(chapters, null);
      const simplifiedCorpus = getSearchCorpus(chapters, simplify);

      assert.notStrictEqual(rawCorpus, simplifiedCorpus);
      assert.equal(filterChapters(chapters, rawCorpus, searchable("许七安", null)).length, 0);
      assert.deepEqual(
        filterChapters(chapters, simplifiedCorpus, searchable("许七安", simplify)).map((c) => c.index),
        [1],
      );
      // Repeated raw lookup still returns cached raw corpus
      assert.strictEqual(getSearchCorpus(chapters, null), rawCorpus);
    });
  });

  describe("Worker equivalence with synchronous OpenCC search", () => {
    it("produces identical filterChapters results and findHighlightRange offsets across Traditional and Simplified fixtures", async () => {
      const realSimplify = await loadSimplifier();
      const rawNovel = fs.readFileSync(path.join(repoRoot, "test/da-feng-da-geng-ren.md"), "utf8");
      const simplifiedBook = parseManuscript(rawNovel);

      const traditionalChapters: SourceChapterInput[] = [
        {
          index: 1,
          title: "第一章 牢獄之災",
          content: "\u3000\u3000許七安幽幽醒來，只見牢房陰暗潮濕。\n\n\u3000\u3000稅銀案牽連甚廣，京兆府上下人心惶惶。",
        },
        {
          index: 2,
          title: "第二章 雲鹿書院",
          content: "\u3000\u3000張慎與李慕白論道，談及儒家體系與氣運之爭。",
        },
        {
          index: 3,
          title: "第三章 打更人衙門",
          content: "\u3000\u3000魏淵立於浩氣樓頂，俯瞰長安萬家燈火。",
        },
      ];

      const worker = new MockBookSearchWorker((request, mock) => {
        void handleBookSearchWorkerRequest(request, () => Promise.resolve(realSimplify)).then(
          (response) => {
            mock.emitMessage(response);
          },
        );
      });

      const client = createBookSearchClient({ createWorker: () => worker });

      // 1. Simplified Chinese query against Traditional Chinese manuscript
      const tradCorpusWorker = await client.indexCorpus(traditionalChapters);
      assert.ok(tradCorpusWorker !== null);
      const tradCorpusSync = getSearchCorpus(traditionalChapters, realSimplify);
      assert.deepEqual(tradCorpusWorker, tradCorpusSync);

      // Second call hits WeakMap cache without posting another worker message
      const messagesBeforeCacheHit = worker.messages.length;
      const tradCorpusCached = await client.indexCorpus(traditionalChapters);
      assert.strictEqual(tradCorpusCached, tradCorpusWorker);
      assert.equal(worker.messages.length, messagesBeforeCacheHit);

      for (const query of ["许七安", "税银案", "云鹿书院", "長安", "  牢 狱  "]) {
        const workerTerm = await client.normalizeQuery(query);
        const syncTerm = searchable(query, realSimplify);
        assert.equal(workerTerm, syncTerm);
        assert.ok(workerTerm !== null);

        const workerFiltered = filterChapters(traditionalChapters, tradCorpusWorker, workerTerm);
        const syncFiltered = filterChapters(traditionalChapters, tradCorpusSync, syncTerm);
        assert.deepEqual(
          workerFiltered.map((c) => c.index),
          syncFiltered.map((c) => c.index),
        );

        // Verify cached paragraph highlights match synchronous searchable + findHighlightRange
        for (const chapter of traditionalChapters) {
          const lines = paragraphs(chapter.content ?? "");
          const workerLines = await client.normalizeChapterLines(chapter, lines);
          assert.ok(workerLines !== null);

          for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const workerStart: number = workerLines[i].indexOf(workerTerm);
            const syncStart: number = searchable(line, realSimplify).indexOf(syncTerm);
            assert.equal(workerStart, syncStart);
            if (workerStart >= 0) {
              assert.deepEqual(
                findHighlightRange(line, workerStart, workerTerm.length),
                findHighlightRange(line, syncStart, syncTerm.length),
              );
            }
          }
        }
      }

      // 2. Traditional Chinese query against Simplified Chinese novel fixture (da-feng-da-geng-ren.md)
      const novelCorpusWorker = await client.indexCorpus(simplifiedBook.chapters);
      assert.ok(novelCorpusWorker !== null);
      const novelCorpusSync = getSearchCorpus(simplifiedBook.chapters, realSimplify);
      assert.deepEqual(novelCorpusWorker, novelCorpusSync);

      const tradQueryTerm = await client.normalizeQuery("許七安");
      const syncQueryTerm = searchable("許七安", realSimplify);
      assert.equal(tradQueryTerm, syncQueryTerm);
      assert.ok(tradQueryTerm !== null);
      assert.deepEqual(
        filterChapters(simplifiedBook.chapters, novelCorpusWorker, tradQueryTerm).map((c) => c.index),
        filterChapters(simplifiedBook.chapters, novelCorpusSync, syncQueryTerm).map((c) => c.index),
      );

      client.dispose();
      assert.equal(worker.terminated, true);
    });
  });

  describe("Stale worker response handling and lifecycle", () => {
    it("ignores stale worker responses from a superseded manuscript ID and does not cache them", async () => {
      const worker = new MockBookSearchWorker();
      const client = createBookSearchClient({ createWorker: () => worker });

      const manuscriptA: SourceChapterInput[] = [
        { index: 1, title: "第一章 舊稿", content: "舊稿正文。" },
      ];
      const manuscriptB: SourceChapterInput[] = [
        { index: 1, title: "第一章 新稿", content: "新稿正文。" },
      ];

      const promiseA = client.indexCorpus(manuscriptA);
      const promiseB = client.indexCorpus(manuscriptB);

      assert.equal(worker.messages.length, 2);
      const reqA = worker.messages[0];
      const reqB = worker.messages[1];
      assert.ok(reqB.requestId > reqA.requestId, "Request IDs must be strictly monotonic");

      // Out-of-order response: stale manuscriptA arrives after manuscriptB was requested
      worker.emitMessage({
        type: "index-corpus",
        requestId: reqA.requestId,
        corpus: ["第一章旧稿旧稿正文。"],
      });

      // Stale request resolves to null and is NOT cached
      assert.equal(await promiseA, null);
      assert.equal(client.getCachedCorpus(manuscriptA), null);

      // Current manuscriptB response arrives and is accepted & cached
      worker.emitMessage({
        type: "index-corpus",
        requestId: reqB.requestId,
        corpus: ["第一章新稿新稿正文。"],
      });

      const resultB = await promiseB;
      assert.deepEqual(resultB, ["第一章新稿新稿正文。"]);
      assert.strictEqual(client.getCachedCorpus(manuscriptB), resultB);

      client.dispose();
    });

    it("cancels pending requests and terminates worker on dispose()", async () => {
      const worker = new MockBookSearchWorker();
      const client = createBookSearchClient({ createWorker: () => worker });

      const chapters: SourceChapterInput[] = [
        { index: 1, title: "第一章", content: "測試內容。" },
      ];
      const pendingCorpus = client.indexCorpus(chapters);
      const pendingQuery = client.normalizeQuery("測試");

      client.dispose();
      assert.equal(worker.terminated, true);
      assert.equal(await pendingCorpus, null);
      assert.equal(await pendingQuery, null);

      // Late messages after dispose are ignored
      worker.emitMessage({
        type: "index-corpus",
        requestId: worker.messages[0].requestId,
        corpus: ["第一章测试内容。"],
      });
      assert.equal(client.getCachedCorpus(chapters), null);
    });
  });

  describe("Graceful fallback when Worker is unavailable or fails", () => {
    it("falls back to chunked async conversion when typeof Worker === 'undefined'", async () => {
      assert.equal(typeof Worker, "undefined");
      const realSimplify = await loadSimplifier();
      const chapters: SourceChapterInput[] = Array.from({ length: 40 }, (_, idx) => ({
        index: idx + 1,
        title: `第${idx + 1}章 牢獄風雲`,
        content: `許七安在長安城中查案，第${idx + 1}段記錄。`.repeat(20),
      }));

      let yieldCount = 0;
      const client = createBookSearchClient({
        loadFallbackSimplifier: () => Promise.resolve(realSimplify),
        fallbackChunkBudgetMs: 0, // Force yielding between chunks to verify async chunking
        yieldToMain: async () => {
          yieldCount++;
          await new Promise((resolve) => setTimeout(resolve, 0));
        },
      });

      const corpus = await client.indexCorpus(chapters);
      assert.ok(corpus !== null);
      assert.ok(yieldCount > 0, "Expected chunked fallback to yield to the event loop");
      assert.deepEqual(corpus, getSearchCorpus(chapters, realSimplify));

      const term = await client.normalizeQuery("許七安");
      assert.equal(term, "许七安");
      assert.equal(filterChapters(chapters, corpus, term).length, chapters.length);

      const lines = paragraphs(chapters[0].content ?? "");
      const normalizedLines = await client.normalizeChapterLines(chapters[0], lines);
      assert.deepEqual(
        normalizedLines,
        lines.map((line) => searchable(line, realSimplify)),
      );

      client.dispose();
    });

    it("falls back seamlessly when worker construction throws or worker emits an error event", async () => {
      const realSimplify = await loadSimplifier();
      const chapters: SourceChapterInput[] = [
        { index: 1, title: "第一章 牢獄", content: "許七安醒來。" },
      ];

      // 1. Worker constructor throws
      const clientThrow = createBookSearchClient({
        createWorker: () => {
          throw new Error("CSP blocked worker");
        },
        loadFallbackSimplifier: () => Promise.resolve(realSimplify),
      });
      const corpusAfterThrow = await clientThrow.indexCorpus(chapters);
      assert.deepEqual(corpusAfterThrow, getSearchCorpus(chapters, realSimplify));
      clientThrow.dispose();

      // 2. Worker emits runtime error event while request is in flight
      const failingWorker = new MockBookSearchWorker();
      const clientRuntimeError = createBookSearchClient({
        createWorker: () => failingWorker,
        loadFallbackSimplifier: () => Promise.resolve(realSimplify),
      });
      const pending = clientRuntimeError.indexCorpus(chapters);
      failingWorker.emitError();

      const recoveredCorpus = await pending;
      assert.equal(failingWorker.terminated, true);
      assert.deepEqual(recoveredCorpus, getSearchCorpus(chapters, realSimplify));
      clientRuntimeError.dispose();
    });
  });

  describe("Synchronous fallback gating and pending-state resolution", () => {
    it("skips synchronous corpus and line normalization while the active worker is initializing", () => {
      const chapters: SourceChapterInput[] = [
        { index: 1, title: "第一章 牢獄之災", content: "許七安幽幽醒來，望見牢房鐵窗。" },
      ];
      const lines = paragraphs(chapters[0].content ?? "");
      let syncCorpusCalls = 0;
      let syncLineCalls = 0;

      const initialState = resolveBookSearchState({
        searching: true,
        workerAvailable: true,
        workerFailed: false,
        hasSimplifiedCorpus: false,
        hasSimplifiedLines: false,
        hasSimplifiedTerm: false,
        hasSettledSimplifiedTerm: false,
      });

      assert.equal(initialState.workerFallbackActive, false);
      assert.equal(initialState.useSyncCorpusFallback, false);
      assert.equal(initialState.useSyncLinesFallback, false);
      assert.equal(initialState.corpusReady, false);
      assert.equal(initialState.linesReady, false);
      assert.equal(initialState.searchPending, true);

      const rawCorpus = initialState.useSyncCorpusFallback
        ? (syncCorpusCalls++, getSearchCorpus(chapters, null))
        : null;
      const rawNormalizedLines = initialState.useSyncLinesFallback
        ? (syncLineCalls++, lines.map((line) => searchable(line, null)))
        : null;
      assert.equal(rawCorpus, null);
      assert.equal(rawNormalizedLines, null);
      assert.equal(syncCorpusCalls, 0);
      assert.equal(syncLineCalls, 0);

      // Still pending when only corpus settled (lines/term not yet ready)
      const partialState = resolveBookSearchState({
        searching: true,
        workerAvailable: true,
        workerFailed: false,
        hasSimplifiedCorpus: true,
        hasSimplifiedLines: false,
        hasSimplifiedTerm: true,
        hasSettledSimplifiedTerm: true,
      });
      assert.equal(partialState.useSyncCorpusFallback, false);
      assert.equal(partialState.useSyncLinesFallback, false);
      assert.equal(partialState.corpusReady, true);
      assert.equal(partialState.linesReady, false);
      assert.equal(partialState.searchPending, true);

      // Settled once corpus, lines, and term are ready
      const readyState = resolveBookSearchState({
        searching: true,
        workerAvailable: true,
        workerFailed: false,
        hasSimplifiedCorpus: true,
        hasSimplifiedLines: true,
        hasSimplifiedTerm: true,
        hasSettledSimplifiedTerm: true,
      });
      assert.equal(readyState.useSyncCorpusFallback, false);
      assert.equal(readyState.useSyncLinesFallback, false);
      assert.equal(readyState.corpusReady, true);
      assert.equal(readyState.linesReady, true);
      assert.equal(readyState.searchPending, false);
      assert.equal(readyState.queryNormalizationPending, false);

      // Follow-up keystroke while previous settled term is still available
      const followUpQueryState = resolveBookSearchState({
        searching: true,
        workerAvailable: true,
        workerFailed: false,
        hasSimplifiedCorpus: true,
        hasSimplifiedLines: true,
        hasSimplifiedTerm: false,
        hasSettledSimplifiedTerm: true,
      });
      assert.equal(followUpQueryState.useSyncCorpusFallback, false);
      assert.equal(followUpQueryState.useSyncLinesFallback, false);
      assert.equal(followUpQueryState.searchPending, false);
      assert.equal(followUpQueryState.queryNormalizationPending, true);
    });

    it("enables synchronous fallback when the worker fails on a non-cancelled request", () => {
      const failedState = resolveBookSearchState({
        searching: true,
        workerAvailable: true,
        workerFailed: true,
        hasSimplifiedCorpus: false,
        hasSimplifiedLines: false,
        hasSimplifiedTerm: false,
        hasSettledSimplifiedTerm: false,
      });

      assert.equal(failedState.workerFallbackActive, true);
      assert.equal(failedState.useSyncCorpusFallback, true);
      assert.equal(failedState.useSyncLinesFallback, true);
      assert.equal(failedState.searchPending, false);

      // When not searching, synchronous fallback stays off even if worker failed
      const idleFailedState = resolveBookSearchState({
        searching: false,
        workerAvailable: true,
        workerFailed: true,
        hasSimplifiedCorpus: false,
        hasSimplifiedLines: false,
        hasSimplifiedTerm: false,
        hasSettledSimplifiedTerm: false,
      });
      assert.equal(idleFailedState.useSyncCorpusFallback, false);
      assert.equal(idleFailedState.useSyncLinesFallback, false);
      assert.equal(idleFailedState.searchPending, false);
    });

    it("enables synchronous fallback when Worker is unavailable until async fallback settles", () => {
      const missingWorkerState = resolveBookSearchState({
        searching: true,
        workerAvailable: false,
        workerFailed: false,
        hasSimplifiedCorpus: false,
        hasSimplifiedLines: false,
        hasSimplifiedTerm: false,
        hasSettledSimplifiedTerm: false,
      });

      assert.equal(missingWorkerState.workerFallbackActive, true);
      assert.equal(missingWorkerState.useSyncCorpusFallback, true);
      assert.equal(missingWorkerState.useSyncLinesFallback, true);
      assert.equal(missingWorkerState.searchPending, false);

      // Once chunked async OpenCC fallback finishes, synchronous fallback turns off
      const settledMissingWorkerState = resolveBookSearchState({
        searching: true,
        workerAvailable: false,
        workerFailed: false,
        hasSimplifiedCorpus: true,
        hasSimplifiedLines: true,
        hasSimplifiedTerm: true,
        hasSettledSimplifiedTerm: true,
      });
      assert.equal(settledMissingWorkerState.useSyncCorpusFallback, false);
      assert.equal(settledMissingWorkerState.useSyncLinesFallback, false);
      assert.equal(settledMissingWorkerState.corpusReady, true);
      assert.equal(settledMissingWorkerState.linesReady, true);
      assert.equal(settledMissingWorkerState.searchPending, false);
    });
  });

  describe("Architecture & CSP guardrails", () => {
    it("instantiates a same-origin static worker URL and avoids main-thread loadSimplifier in BookReader", () => {
      const bookSearchSource = fs.readFileSync(
        path.join(repoRoot, "src/lib/book-search.ts"),
        "utf8",
      );
      const bookReaderSource = fs.readFileSync(
        path.join(repoRoot, "src/components/book-reader.tsx"),
        "utf8",
      );

      assert.match(
        bookSearchSource,
        /new Worker\(new URL\("\.\/book-search\.worker\.ts",\s*import\.meta\.url\)\)/,
        "Worker must use static new URL('./book-search.worker.ts', import.meta.url) for CSP compatibility",
      );
      assert.doesNotMatch(
        bookReaderSource,
        /\bloadSimplifier\b/,
        "BookReader must not initialize OpenCC via loadSimplifier on the main thread",
      );
      assert.match(
        bookReaderSource,
        /function chapterText\(line: string, normalizedLine: string \| undefined, term: string\)/,
        "chapterText must consume pre-normalized paragraph lines instead of calling searchable per keystroke",
      );
    });

    it("gates synchronous getSearchCorpus and rawNormalizedLines behind resolveBookSearchState and pre-warms worker indexing", () => {
      const bookReaderSource = fs.readFileSync(
        path.join(repoRoot, "src/components/book-reader.tsx"),
        "utf8",
      );

      assert.match(
        bookReaderSource,
        /resolveBookSearchState\(/,
        "BookReader must resolve fallback gating and searchPending through resolveBookSearchState",
      );
      assert.match(
        bookReaderSource,
        /searchState\.useSyncCorpusFallback \? getSearchCorpus\(book\.chapters, null\) : null/,
        "BookReader must gate getSearchCorpus(book.chapters, null) on searchState.useSyncCorpusFallback",
      );
      assert.match(
        bookReaderSource,
        /searchState\.useSyncLinesFallback \? lines\.map\(\(line\) => searchable\(line, null\)\) : null/,
        "BookReader must gate rawNormalizedLines on searchState.useSyncLinesFallback",
      );
      assert.doesNotMatch(
        bookReaderSource,
        /searching && !\(simplifiedCorpus && settledSimplifiedTerm\) \? getSearchCorpus/,
        "BookReader must not unconditionally call getSearchCorpus while worker initialization is in flight",
      );
      assert.match(
        bookReaderSource,
        /!searchPending && visible\.length/,
        "Directory must skip Enter-key navigation while searchPending is true",
      );
      assert.match(
        bookReaderSource,
        /searchState\.queryNormalizationPending \|\| searchState\.searchPending/,
        "Scroll effect must not reset scrollTop while searchPending is true",
      );
      assert.match(
        bookReaderSource,
        /requestIdleCallback/,
        "BookReader must schedule idle pre-warming for worker corpus indexing",
      );
      assert.match(
        bookReaderSource,
        /onFocus=\{onSearchFocus\}/,
        "Directory search input must trigger corpus pre-warming on focus",
      );
    });
  });
});

import type { SourceChapterInput } from "../types/api";

export type Simplifier = (text: string) => string;

interface OpenCCModule {
  Converter: (options: { from: "tw"; to: "cn" }) => Simplifier;
}

export interface SimplifierLoader {
  getCached: () => Simplifier | null;
  load: () => Promise<Simplifier>;
}

export function createSimplifierLoader(
  importer: () => Promise<OpenCCModule> = () => import("opencc-js/t2cn"),
): SimplifierLoader {
  let cached: Simplifier | null = null;
  let pending: Promise<Simplifier> | null = null;

  return {
    getCached: () => cached,
    load: () => {
      if (cached) return Promise.resolve(cached);
      if (!pending) {
        pending = importer()
          .then(({ Converter }) => {
            cached = Converter({ from: "tw", to: "cn" });
            return cached;
          })
          .catch((error) => {
            pending = null;
            throw error;
          });
      }
      return pending;
    },
  };
}

const defaultLoader = createSimplifierLoader();

export const getCachedSimplifier = defaultLoader.getCached;
export const loadSimplifier = defaultLoader.load;

export function searchable(text: string, simplify?: Simplifier | null): string {
  return (simplify ? simplify(text) : text).toLowerCase().replace(/\s/g, "");
}

const rawCorpusCache = new WeakMap<SourceChapterInput[], string[]>();
const corpusCache = new WeakMap<Simplifier, WeakMap<SourceChapterInput[], string[]>>();

export function getSearchCorpus(chapters: SourceChapterInput[], simplify: Simplifier | null): string[] {
  if (!simplify) {
    let corpus = rawCorpusCache.get(chapters);
    if (!corpus) {
      corpus = chapters.map((chapter) => searchable(chapter.title + (chapter.content ?? ""), null));
      rawCorpusCache.set(chapters, corpus);
    }
    return corpus;
  }
  let byChapters = corpusCache.get(simplify);
  if (!byChapters) {
    byChapters = new WeakMap();
    corpusCache.set(simplify, byChapters);
  }
  let corpus = byChapters.get(chapters);
  if (!corpus) {
    corpus = chapters.map((chapter) => searchable(chapter.title + (chapter.content ?? ""), simplify));
    byChapters.set(chapters, corpus);
  }
  return corpus;
}

export function filterChapters(chapters: SourceChapterInput[], corpus: string[], term: string): SourceChapterInput[] {
  return chapters.filter((_, i) => corpus[i].includes(term));
}

export interface BookSearchStateInput {
  searching: boolean;
  workerAvailable: boolean;
  workerFailed: boolean;
  hasSimplifiedCorpus: boolean;
  hasSimplifiedLines: boolean;
  hasSimplifiedTerm: boolean;
  hasSettledSimplifiedTerm: boolean;
}

export interface BookSearchState {
  workerFallbackActive: boolean;
  useSyncCorpusFallback: boolean;
  useSyncLinesFallback: boolean;
  corpusReady: boolean;
  linesReady: boolean;
  searchPending: boolean;
  queryNormalizationPending: boolean;
}

export function resolveBookSearchState(input: BookSearchStateInput): BookSearchState {
  const workerFallbackActive = !input.workerAvailable || input.workerFailed;
  const corpusReady = input.hasSimplifiedCorpus && input.hasSettledSimplifiedTerm;
  const linesReady = input.hasSimplifiedLines && input.hasSettledSimplifiedTerm;
  const useSyncCorpusFallback = input.searching && workerFallbackActive && !corpusReady;
  const useSyncLinesFallback = input.searching && workerFallbackActive && !linesReady;
  const searchPending =
    input.searching &&
    !workerFallbackActive &&
    !(input.hasSimplifiedCorpus && input.hasSimplifiedLines && input.hasSettledSimplifiedTerm);
  const queryNormalizationPending =
    input.searching &&
    (input.hasSimplifiedCorpus || input.hasSimplifiedLines) &&
    !input.hasSimplifiedTerm;

  return {
    workerFallbackActive,
    useSyncCorpusFallback,
    useSyncLinesFallback,
    corpusReady,
    linesReady,
    searchPending,
    queryNormalizationPending,
  };
}

export function isWhitespaceCode(code: number): boolean {
  return (
    code === 0x20 ||
    (code >= 0x09 && code <= 0x0d) ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

export function findHighlightRange(line: string, start: number, length: number): [number, number] | null {
  if (start < 0 || length <= 0) return null;
  const end = start + length - 1;
  let count = 0;
  let a = -1;
  for (let i = 0; i < line.length; i++) {
    if (isWhitespaceCode(line.charCodeAt(i))) continue;
    if (count === start) a = i;
    if (count === end) return [a, i];
    count++;
  }
  return null;
}

export interface BookSearchChapterPayload {
  title: string;
  content: string;
}

export type BookSearchWorkerRequest =
  | {
      type: "index-corpus";
      requestId: number;
      chapters: BookSearchChapterPayload[];
    }
  | {
      type: "normalize-query";
      requestId: number;
      query: string;
    }
  | {
      type: "normalize-lines";
      requestId: number;
      lines: string[];
    };

export type BookSearchWorkerResponse =
  | {
      type: "index-corpus";
      requestId: number;
      corpus: string[];
    }
  | {
      type: "normalize-query";
      requestId: number;
      term: string;
    }
  | {
      type: "normalize-lines";
      requestId: number;
      lines: string[];
    }
  | {
      type: "error";
      requestId: number;
      message: string;
    };

export interface BookSearchWorkerLike {
  postMessage: (message: BookSearchWorkerRequest) => void;
  terminate: () => void;
  addEventListener: (
    type: "message" | "error",
    listener: (event: { data?: BookSearchWorkerResponse }) => void,
  ) => void;
  removeEventListener?: (
    type: "message" | "error",
    listener: (event: { data?: BookSearchWorkerResponse }) => void,
  ) => void;
}

export interface BookSearchClientOptions {
  createWorker?: () => BookSearchWorkerLike;
  loadFallbackSimplifier?: () => Promise<Simplifier>;
  corpusCache?: WeakMap<SourceChapterInput[], string[]>;
  chapterLinesCache?: WeakMap<SourceChapterInput, string[]>;
  queryCache?: Map<string, string>;
  fallbackChunkBudgetMs?: number;
  yieldToMain?: () => Promise<void>;
}

export interface BookSearchClient {
  getCachedCorpus: (chapters: SourceChapterInput[]) => string[] | null;
  getCachedChapterLines: (chapter: SourceChapterInput) => string[] | null;
  getCachedQuery: (query: string) => string | null;
  indexCorpus: (chapters: SourceChapterInput[]) => Promise<string[] | null>;
  normalizeChapterLines: (chapter: SourceChapterInput, lines: string[]) => Promise<string[] | null>;
  normalizeQuery: (query: string) => Promise<string | null>;
  dispose: () => void;
}

export const sharedSimplifiedCorpusCache = new WeakMap<SourceChapterInput[], string[]>();
export const sharedSimplifiedChapterLinesCache = new WeakMap<SourceChapterInput, string[]>();
export const sharedSimplifiedQueryCache = new Map<string, string>();

const MAX_QUERY_CACHE_SIZE = 64;
const DEFAULT_FALLBACK_CHUNK_BUDGET_MS = 6;

function defaultYieldToMain(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

function createDefaultBookSearchWorker(): BookSearchWorkerLike {
  return new Worker(new URL("./book-search.worker.ts", import.meta.url)) as unknown as BookSearchWorkerLike;
}

type PendingEntry =
  | {
      kind: "corpus";
      chapters: SourceChapterInput[];
      resolve: (value: string[] | null) => void;
    }
  | {
      kind: "lines";
      chapter: SourceChapterInput;
      lines: string[];
      resolve: (value: string[] | null) => void;
    }
  | {
      kind: "query";
      query: string;
      resolve: (value: string | null) => void;
    };

export function createBookSearchClient(options: BookSearchClientOptions = {}): BookSearchClient {
  const simplifiedCorpusCache = options.corpusCache ?? new WeakMap<SourceChapterInput[], string[]>();
  const simplifiedChapterLinesCache =
    options.chapterLinesCache ?? new WeakMap<SourceChapterInput, string[]>();
  const queryCache = options.queryCache ?? new Map<string, string>();
  const loadFallback = options.loadFallbackSimplifier ?? loadSimplifier;
  const chunkBudgetMs = options.fallbackChunkBudgetMs ?? DEFAULT_FALLBACK_CHUNK_BUDGET_MS;
  const yieldToMain = options.yieldToMain ?? defaultYieldToMain;

  let worker: BookSearchWorkerLike | null = null;
  let workerUnavailable = false;
  let disposed = false;
  let nextRequestId = 0;

  const latestRequestId = {
    corpus: 0,
    lines: 0,
    query: 0,
  };

  const pending = new Map<number, PendingEntry>();

  function cacheQuery(query: string, term: string): void {
    if (queryCache.size >= MAX_QUERY_CACHE_SIZE && !queryCache.has(query)) {
      const oldestKey = queryCache.keys().next().value;
      if (oldestKey !== undefined) queryCache.delete(oldestKey);
    }
    queryCache.set(query, term);
  }

  function supersedeKind(kind: PendingEntry["kind"]): number {
    const requestId = ++nextRequestId;
    latestRequestId[kind] = requestId;
    for (const [id, entry] of pending) {
      if (entry.kind === kind) {
        pending.delete(id);
        entry.resolve(null);
      }
    }
    return requestId;
  }

  function isCurrent(kind: PendingEntry["kind"], requestId: number): boolean {
    return !disposed && latestRequestId[kind] === requestId;
  }

  async function runFallbackCorpus(
    chapters: SourceChapterInput[],
    requestId: number,
  ): Promise<string[] | null> {
    try {
      const simplify = await loadFallback();
      if (!isCurrent("corpus", requestId)) return null;

      const corpus = new Array<string>(chapters.length);
      let chunkStart = performance.now();
      for (let i = 0; i < chapters.length; i++) {
        const chapter = chapters[i];
        corpus[i] = searchable(chapter.title + (chapter.content ?? ""), simplify);
        if (i + 1 < chapters.length && performance.now() - chunkStart >= chunkBudgetMs) {
          await yieldToMain();
          if (!isCurrent("corpus", requestId)) return null;
          chunkStart = performance.now();
        }
      }
      if (!isCurrent("corpus", requestId)) return null;
      simplifiedCorpusCache.set(chapters, corpus);
      return corpus;
    } catch {
      return null;
    }
  }

  async function runFallbackLines(
    chapter: SourceChapterInput,
    lines: string[],
    requestId: number,
  ): Promise<string[] | null> {
    try {
      const simplify = await loadFallback();
      if (!isCurrent("lines", requestId)) return null;

      const normalized = new Array<string>(lines.length);
      let chunkStart = performance.now();
      for (let i = 0; i < lines.length; i++) {
        normalized[i] = searchable(lines[i], simplify);
        if (i + 1 < lines.length && performance.now() - chunkStart >= chunkBudgetMs) {
          await yieldToMain();
          if (!isCurrent("lines", requestId)) return null;
          chunkStart = performance.now();
        }
      }
      if (!isCurrent("lines", requestId)) return null;
      simplifiedChapterLinesCache.set(chapter, normalized);
      return normalized;
    } catch {
      return null;
    }
  }

  async function runFallbackQuery(query: string, requestId: number): Promise<string | null> {
    try {
      const simplify = await loadFallback();
      if (!isCurrent("query", requestId)) return null;
      const term = searchable(query, simplify);
      cacheQuery(query, term);
      return term;
    } catch {
      return null;
    }
  }

  function handleWorkerMessage(event: { data?: BookSearchWorkerResponse }): void {
    if (disposed || !event.data) return;
    const response = event.data;
    const entry = pending.get(response.requestId);
    if (!entry) return;
    pending.delete(response.requestId);

    if (!isCurrent(entry.kind, response.requestId)) {
      entry.resolve(null);
      return;
    }

    if (response.type === "error") {
      void fallbackForEntry(entry, response.requestId);
      return;
    }

    if (entry.kind === "corpus" && response.type === "index-corpus") {
      simplifiedCorpusCache.set(entry.chapters, response.corpus);
      entry.resolve(response.corpus);
      return;
    }

    if (entry.kind === "lines" && response.type === "normalize-lines") {
      simplifiedChapterLinesCache.set(entry.chapter, response.lines);
      entry.resolve(response.lines);
      return;
    }

    if (entry.kind === "query" && response.type === "normalize-query") {
      cacheQuery(entry.query, response.term);
      entry.resolve(response.term);
      return;
    }

    entry.resolve(null);
  }

  async function fallbackForEntry(entry: PendingEntry, requestId: number): Promise<void> {
    if (entry.kind === "corpus") {
      entry.resolve(await runFallbackCorpus(entry.chapters, requestId));
    } else if (entry.kind === "lines") {
      entry.resolve(await runFallbackLines(entry.chapter, entry.lines, requestId));
    } else {
      entry.resolve(await runFallbackQuery(entry.query, requestId));
    }
  }

  function handleWorkerError(): void {
    workerUnavailable = true;
    const failedWorker = worker;
    worker = null;
    if (failedWorker) {
      failedWorker.removeEventListener?.("message", handleWorkerMessage);
      failedWorker.removeEventListener?.("error", handleWorkerError);
      try {
        failedWorker.terminate();
      } catch {
        // Ignore termination errors on failed worker
      }
    }

    if (disposed) return;
    const inflight = Array.from(pending.entries());
    pending.clear();
    for (const [requestId, entry] of inflight) {
      if (!isCurrent(entry.kind, requestId)) {
        entry.resolve(null);
      } else {
        void fallbackForEntry(entry, requestId);
      }
    }
  }

  function ensureWorker(): BookSearchWorkerLike | null {
    if (disposed || workerUnavailable) return null;
    if (worker) return worker;

    if (!options.createWorker && typeof Worker === "undefined") {
      workerUnavailable = true;
      return null;
    }

    try {
      const created = options.createWorker
        ? options.createWorker()
        : createDefaultBookSearchWorker();
      created.addEventListener("message", handleWorkerMessage);
      created.addEventListener("error", handleWorkerError);
      worker = created;
      return worker;
    } catch {
      workerUnavailable = true;
      return null;
    }
  }

  return {
    getCachedCorpus: (chapters) => simplifiedCorpusCache.get(chapters) ?? null,
    getCachedChapterLines: (chapter) => simplifiedChapterLinesCache.get(chapter) ?? null,
    getCachedQuery: (query) => queryCache.get(query) ?? null,

    indexCorpus: (chapters) => {
      if (disposed) return Promise.resolve(null);
      const cached = simplifiedCorpusCache.get(chapters);
      if (cached) {
        supersedeKind("corpus");
        return Promise.resolve(cached);
      }
      const requestId = supersedeKind("corpus");
      const activeWorker = ensureWorker();
      if (!activeWorker) {
        return runFallbackCorpus(chapters, requestId);
      }

      return new Promise<string[] | null>((resolve) => {
        pending.set(requestId, { kind: "corpus", chapters, resolve });
        try {
          activeWorker.postMessage({
            type: "index-corpus",
            requestId,
            chapters: chapters.map((chapter) => ({
              title: chapter.title,
              content: chapter.content ?? "",
            })),
          });
        } catch {
          handleWorkerError();
        }
      });
    },

    normalizeChapterLines: (chapter, lines) => {
      if (disposed) return Promise.resolve(null);
      const cached = simplifiedChapterLinesCache.get(chapter);
      if (cached) {
        supersedeKind("lines");
        return Promise.resolve(cached);
      }
      const requestId = supersedeKind("lines");
      const activeWorker = ensureWorker();
      if (!activeWorker) {
        return runFallbackLines(chapter, lines, requestId);
      }

      return new Promise<string[] | null>((resolve) => {
        pending.set(requestId, { kind: "lines", chapter, lines, resolve });
        try {
          activeWorker.postMessage({
            type: "normalize-lines",
            requestId,
            lines,
          });
        } catch {
          handleWorkerError();
        }
      });
    },

    normalizeQuery: (query) => {
      if (disposed) return Promise.resolve(null);
      const cached = queryCache.get(query);
      if (cached !== undefined) {
        supersedeKind("query");
        return Promise.resolve(cached);
      }
      const requestId = supersedeKind("query");
      const activeWorker = ensureWorker();
      if (!activeWorker) {
        return runFallbackQuery(query, requestId);
      }

      return new Promise<string | null>((resolve) => {
        pending.set(requestId, { kind: "query", query, resolve });
        try {
          activeWorker.postMessage({
            type: "normalize-query",
            requestId,
            query,
          });
        } catch {
          handleWorkerError();
        }
      });
    },

    dispose: () => {
      disposed = true;
      for (const entry of pending.values()) {
        entry.resolve(null);
      }
      pending.clear();
      if (worker) {
        worker.removeEventListener?.("message", handleWorkerMessage);
        worker.removeEventListener?.("error", handleWorkerError);
        try {
          worker.terminate();
        } catch {
          // Ignore worker termination errors
        }
        worker = null;
      }
    },
  };
}

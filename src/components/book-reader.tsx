"use client";

import "@fontsource-variable/noto-serif-sc";
import Image from "next/image";
import { memo, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@appica/ui-react/button";
import { Drawer, DrawerContent, DrawerTitle } from "@appica/ui-react/drawer";
import { Input } from "@appica/ui-react/input";
import { TooltipProvider } from "@appica/ui-react/tooltip";
import { Loader } from "./dots-loader";
import { DirectEdit, useDirection } from "./direct-edit";
import { ScrollRegion, StatusIcon, StatusRegion } from "./a11y-primitives";
import { Popover, PopoverContent, PopoverTrigger } from "@appica/ui-react/popover";
import { ArrowRight, Check, ChevronLeft, ChevronRight, List, Search, TextSize, X } from "@appica/icons-react";
import {
  createBookSearchClient,
  filterChapters,
  findHighlightRange,
  getSearchCorpus,
  resolveBookSearchState,
  searchable,
  sharedSimplifiedChapterLinesCache,
  sharedSimplifiedCorpusCache,
  sharedSimplifiedQueryCache,
  type BookSearchClient,
} from "../lib/book-search";
import { chapterHeading, paragraphs, type Manuscript } from "../lib/manuscript";
import { useFocusRestoration } from "../lib/use-focus-restoration";
import type { SourceChapterInput } from "../types/api";

interface BookReaderProps {
  book: Manuscript;
  title: string;
  author: string;
  index: number;
  onIndex: (index: number) => void;
  covered: Set<number>;
  reviews: Map<number, string | null | undefined>;
  quote: string;
}

function Directory({ visible, searching, searchPending, totalCount, index, onPick, covered, reviews, query, onQuery, onSearchFocus }: {
  reviews: BookReaderProps["reviews"];
  visible: SourceChapterInput[];
  searching: boolean;
  searchPending: boolean;
  totalCount: number;
  index: number;
  onPick: (index: number) => void;
  covered: Set<number>;
  query: string;
  onQuery: (text: string) => void;
  onSearchFocus: () => void;
}) {
  const { reading } = useDirection();
  const active = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const { queueRestore } = useFocusRestoration();
  useEffect(() => { active.current?.scrollIntoView({ block: "nearest" }); }, [index, visible]);
  return <nav className="directory" aria-label="章节目录">
    <div className="flex items-baseline justify-between px-2">
      <h2 className="font-semibold text-foreground-intense">目录</h2>
      <StatusRegion as="span" className="text-xs tabular-nums text-foreground-muted">{searchPending ? "正在索引…" : searching ? `找到 ${visible.length} 篇` : `共 ${totalCount} 篇`}</StatusRegion>
    </div>
    <Input ref={searchInputRef} aria-label="搜索回目或正文" className="book-search" inputSize="sm" value={query} onChange={event => onQuery(event.target.value)}
      onFocus={onSearchFocus}
      startSlot={<Search />} endSlot={query ? <Button size="icon-sm" variant="ghost" aria-label="清除搜索" onClick={() => { queueRestore([searchInputRef]); onQuery(""); }}><X /></Button> : undefined}
      onKeyDown={event => { if (!event.nativeEvent.isComposing && event.key === "Enter" && !searchPending && visible.length) onPick(visible[0].index); }}
      placeholder="搜索回目或正文…" />
    <div className="chapter-list">
      {visible.map(chapter => {
        const { number, name } = chapterHeading(chapter.title);
        const selected = index === chapter.index;
        return <button type="button" key={chapter.index} ref={selected ? active : null} aria-current={selected ? "page" : undefined}
          className="chapter-entry" data-working={reading.has(chapter.index) || undefined} onClick={() => onPick(chapter.index)}>
          <span className="flex items-center justify-between gap-2">
            {number && <span className="chapter-label">{number}</span>}
            {reading.has(chapter.index) ? (
              <span className="ms-auto inline-flex items-center">
                <Loader variant="dots" currentColor className="text-xl" />
                <span className="sr-only">正在查阅</span>
              </span>
            )
              : covered.has(chapter.index) && <StatusIcon icon={Check} label="已有剧本" className="ms-auto" iconClassName="size-3.5 text-success-emphasis" />}
            {reviews.has(chapter.index) && <span className="ms-auto text-xs text-warning-emphasis">待核对</span>}
          </span>
          <span className="line-clamp-2">{name}</span>
        </button>;
      })}
      <StatusRegion as="p" className="p-4 text-sm text-foreground-muted">{!searchPending && !visible.length ? "未找到相符的文字" : null}</StatusRegion>
    </div>
  </nav>;
}

function chapterText(line: string, normalizedLine: string | undefined, term: string) {
  if (!term || !normalizedLine) return line;
  const start = normalizedLine.indexOf(term);
  if (start < 0) return line;
  const range = findHighlightRange(line, start, term.length);
  if (!range) return line;
  const [a, b] = range;
  return <>{line.slice(0, a)}<mark>{line.slice(a, b + 1)}</mark>{line.slice(b + 1)}</>;
}

export const BookReader = memo(function BookReader({ book, title, author, index, onIndex, covered, reviews, quote }: BookReaderProps) {
  const [drawer, setDrawer] = useState(false);
  const [query, setQuery] = useState(quote);
  const [font, setFont] = useState(18);
  const [indexedCorpus, setIndexedCorpus] = useState<{ chapters: SourceChapterInput[]; corpus: string[] } | null>(null);
  const [normalizedQueryState, setNormalizedQueryState] = useState<{ query: string; term: string } | null>(null);
  const [normalizedLinesState, setNormalizedLinesState] = useState<{ chapter: SourceChapterInput; lines: string[] } | null>(null);
  const [prewarmChapters, setPrewarmChapters] = useState<SourceChapterInput[] | null>(null);
  const [corpusFailedChapters, setCorpusFailedChapters] = useState<SourceChapterInput[] | null>(null);
  const [linesFailedChapter, setLinesFailedChapter] = useState<SourceChapterInput | null>(null);
  const [queryFailure, setQueryFailure] = useState<{ chapters: SourceChapterInput[]; query: string } | null>(null);
  const searchClientRef = useRef<BookSearchClient | null>(null);
  const article = useRef<HTMLDivElement>(null);
  const prevIndexRef = useRef(index);
  const current = book.chapters[index - 1] ?? book.chapters[0];
  const heading = chapterHeading(current.title);
  const deferredQuery = useDeferredValue(query);
  const rawTerm = useMemo(() => searchable(deferredQuery, null), [deferredQuery]);
  const hasQuery = Boolean(query.replace(/\s/g, ""));
  const searching = Boolean(rawTerm);
  const shouldIndexCorpus = hasQuery || prewarmChapters === book.chapters;
  const lines = useMemo(() => paragraphs(current.content), [current]);

  function getSearchClient(): BookSearchClient {
    if (!searchClientRef.current) {
      searchClientRef.current = createBookSearchClient({
        corpusCache: sharedSimplifiedCorpusCache,
        chapterLinesCache: sharedSimplifiedChapterLinesCache,
        queryCache: sharedSimplifiedQueryCache,
      });
    }
    return searchClientRef.current;
  }

  function prewarmCorpus() {
    if (sharedSimplifiedCorpusCache.has(book.chapters)) return;
    setPrewarmChapters((prev) => (prev === book.chapters ? prev : book.chapters));
  }

  useEffect(() => () => {
    searchClientRef.current?.dispose();
    searchClientRef.current = null;
  }, []);

  useEffect(() => {
    if (shouldIndexCorpus || sharedSimplifiedCorpusCache.has(book.chapters)) return;
    if (typeof window === "undefined") return;
    const win = window as Window & {
      requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    if (typeof win.requestIdleCallback === "function") {
      const handle = win.requestIdleCallback(() => {
        setPrewarmChapters(book.chapters);
      }, { timeout: 2000 });
      return () => {
        win.cancelIdleCallback?.(handle);
      };
    }
    const timer = window.setTimeout(() => {
      setPrewarmChapters(book.chapters);
    }, 200);
    return () => {
      window.clearTimeout(timer);
    };
  }, [book.chapters, shouldIndexCorpus]);

  useEffect(() => {
    if (!shouldIndexCorpus) return;
    const cached = sharedSimplifiedCorpusCache.get(book.chapters);
    if (cached) {
      setIndexedCorpus({ chapters: book.chapters, corpus: cached });
      setCorpusFailedChapters(null);
      return;
    }
    let cancelled = false;
    void getSearchClient().indexCorpus(book.chapters).then((corpus) => {
      if (cancelled) return;
      if (corpus) {
        setIndexedCorpus({ chapters: book.chapters, corpus });
        setCorpusFailedChapters(null);
      } else {
        setCorpusFailedChapters(book.chapters);
      }
    });
    return () => { cancelled = true; };
  }, [book.chapters, shouldIndexCorpus]);

  useEffect(() => {
    if (!searching) return;
    const cached = sharedSimplifiedQueryCache.get(deferredQuery);
    if (cached !== undefined) {
      setNormalizedQueryState({ query: deferredQuery, term: cached });
      setQueryFailure(null);
      return;
    }
    let cancelled = false;
    void getSearchClient().normalizeQuery(deferredQuery).then((term) => {
      if (cancelled) return;
      if (term !== null) {
        setNormalizedQueryState({ query: deferredQuery, term });
        setQueryFailure(null);
      } else {
        setQueryFailure({ chapters: book.chapters, query: deferredQuery });
      }
    });
    return () => { cancelled = true; };
  }, [book.chapters, deferredQuery, searching]);

  useEffect(() => {
    if (!hasQuery) return;
    const cached = sharedSimplifiedChapterLinesCache.get(current);
    if (cached) {
      setNormalizedLinesState({ chapter: current, lines: cached });
      setLinesFailedChapter(null);
      return;
    }
    let cancelled = false;
    void getSearchClient().normalizeChapterLines(current, lines).then((normalized) => {
      if (cancelled) return;
      if (normalized) {
        setNormalizedLinesState({ chapter: current, lines: normalized });
        setLinesFailedChapter(null);
      } else {
        setLinesFailedChapter(current);
      }
    });
    return () => { cancelled = true; };
  }, [current, lines, hasQuery]);

  const simplifiedCorpus =
    indexedCorpus?.chapters === book.chapters
      ? indexedCorpus.corpus
      : sharedSimplifiedCorpusCache.get(book.chapters) ?? null;
  const simplifiedLines =
    normalizedLinesState?.chapter === current
      ? normalizedLinesState.lines
      : sharedSimplifiedChapterLinesCache.get(current) ?? null;
  const cachedQueryTerm = sharedSimplifiedQueryCache.get(deferredQuery);
  const simplifiedTerm =
    normalizedQueryState?.query === deferredQuery
      ? normalizedQueryState.term
      : cachedQueryTerm !== undefined
        ? cachedQueryTerm
        : null;
  const settledSimplifiedTerm = simplifiedTerm ?? (searching ? normalizedQueryState?.term ?? null : null);
  const workerAvailable = typeof Worker !== "undefined";
  const workerFailed =
    corpusFailedChapters === book.chapters ||
    linesFailedChapter === current ||
    (searching && queryFailure?.chapters === book.chapters && queryFailure.query === deferredQuery);
  const searchState = resolveBookSearchState({
    searching,
    workerAvailable,
    workerFailed,
    hasSimplifiedCorpus: Boolean(simplifiedCorpus),
    hasSimplifiedLines: Boolean(simplifiedLines),
    hasSimplifiedTerm: simplifiedTerm !== null,
    hasSettledSimplifiedTerm: Boolean(settledSimplifiedTerm),
  });

  const rawCorpus = useMemo(
    () => (searchState.useSyncCorpusFallback ? getSearchCorpus(book.chapters, null) : null),
    [book.chapters, searchState.useSyncCorpusFallback],
  );
  const corpus = searchState.corpusReady ? simplifiedCorpus : rawCorpus;
  const corpusTerm = searchState.corpusReady ? settledSimplifiedTerm ?? rawTerm : rawTerm;
  const visible = useMemo(
    () => (searching && corpus ? filterChapters(book.chapters, corpus, corpusTerm) : book.chapters),
    [book.chapters, corpus, corpusTerm, searching],
  );

  const rawNormalizedLines = useMemo(
    () => (searchState.useSyncLinesFallback ? lines.map((line) => searchable(line, null)) : null),
    [lines, searchState.useSyncLinesFallback],
  );
  const activeNormalizedLines = searchState.linesReady ? simplifiedLines : rawNormalizedLines;
  const highlightTerm = searchState.linesReady ? settledSimplifiedTerm ?? rawTerm : rawTerm;
  const hasSimplifiedHighlights = searchState.linesReady;

  const content = useMemo(
    () => lines.map((line, i) => <p key={i}>{chapterText(line, activeNormalizedLines?.[i], highlightTerm)}</p>),
    [activeNormalizedLines, highlightTerm, lines],
  );
  const multiple = book.chapters.length > 1;
  useEffect(() => {
    const el = article.current;
    const chapterChanged = prevIndexRef.current !== index;
    prevIndexRef.current = index;
    if (!el) return;
    if (!chapterChanged && (searchState.queryNormalizationPending || searchState.searchPending)) return;
    const match = el.querySelector("mark");
    if (match) match.scrollIntoView({ block: "center" });
    else el.scrollTop = 0;
  }, [index, highlightTerm, hasSimplifiedHighlights, searchState.queryNormalizationPending, searchState.searchPending]);
  function pick(next: number) {
    onIndex(next);
    setDrawer(false);
  }
  const directory = <Directory visible={visible} searching={searching} searchPending={searchState.searchPending} totalCount={book.chapters.length} index={index} onPick={pick} covered={covered} reviews={reviews} query={query} onQuery={setQuery} onSearchFocus={prewarmCorpus} />;
  return <TooltipProvider delay={300}><div className="reading-room">
    <aside className="book-sidebar" aria-label="章节目录侧栏">{directory}</aside>
    <Drawer side="left" open={drawer} onOpenChange={setDrawer}>
      <DrawerContent className="w-[min(90vw,22rem)]" closeLabel="关闭目录"><DrawerTitle className="sr-only">目录</DrawerTitle>{drawer && directory}</DrawerContent>
    </Drawer>
    <div className="reader">
      <ScrollRegion className="reader-scroll" ref={article} label="本章原文">
        <div className="book-cover" data-surface="dark">
          <Image src="/coast.webp" fill alt="" unoptimized loading="eager" className="object-cover" />
          <div className="relative">
            <div className="flex items-center gap-2">
              <p className="book-type line-clamp-2 text-balance">{title}</p>
              <DirectEdit compact label="让助手修改作品信息" target={{ kind: "project", label: `作品信息 · ${title}` }} />
            </div>
            <div className="byline">{author && <span className="max-w-48 truncate">{author}</span>}<span>{book.words.toLocaleString("zh-CN")} 字</span></div>
          </div>
        </div>
        <article className="book-type chapter-page" key={current.index} style={{ fontSize: `${(font / 16).toFixed(3)}rem` }}>
          <header>
            {heading.number && <p className="section-number">{heading.number}</p>}
            <h1>{heading.name.split(/[\s　]+/).map((x, i) => <span key={i}>{x}</span>)}</h1>
          </header>
          {reviews.has(index) && <aside className="chapter-review" aria-label="本章待核对说明"><strong>待核对</strong>{reviews.get(index)}</aside>}
          <div className="reading-text">{content}</div>
          {index < book.chapters.length && <Button variant="ghost" className="mt-8" onClick={() => pick(index + 1)}>下一篇 <ArrowRight data-icon="end" /></Button>}
        </article>
      </ScrollRegion>
      <div className="reader-dock">
        <div className="flex items-center gap-1">
          <Button aria-label="打开目录" className="lg:hidden" size="icon-sm" variant="ghost" onClick={() => setDrawer(true)}><List /></Button>
          {multiple && <>
            <Button aria-label="上一篇" size="icon-sm" variant="ghost" onClick={() => pick(index - 1)} disabled={index === 1}><ChevronLeft /></Button>
            <span className="tabular-nums text-xs text-foreground-muted">{index} / {book.chapters.length}</span>
            <Button aria-label="下一篇" size="icon-sm" variant="ghost" onClick={() => pick(index + 1)} disabled={index === book.chapters.length}><ChevronRight /></Button>
          </>}
          <Popover>
            <PopoverTrigger render={<Button aria-label="正文字号" title="正文字号" variant="ghost" size="icon-sm" />}><TextSize /></PopoverTrigger>
            <PopoverContent className="flex-row items-center justify-between">
              <Button aria-label="减小字号" disabled={font <= 14} onClick={() => setFont(font - 2)} variant="ghost">−</Button>
              <StatusRegion as="span" srPrefix="正文字号 " className="text-sm tabular-nums">{font}</StatusRegion>
              <Button aria-label="增大字号" disabled={font >= 32} onClick={() => setFont(font + 2)} variant="ghost">＋</Button>
            </PopoverContent>
          </Popover>
        </div>
        <span className="truncate text-xs text-foreground-muted">{covered.size} 篇已改编{reviews.size > 0 ? ` · ${reviews.size} 篇待核对` : ""}</span>
      </div>
    </div>
  </div></TooltipProvider>;
});

"use client";

import Image from "next/image";
import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@appica/ui-react/button";
import { Drawer, DrawerContent, DrawerTitle } from "@appica/ui-react/drawer";
import { Input } from "@appica/ui-react/input";
import { Loader } from "@appica/ui-react/loader";
import { DirectEdit, useDirection } from "./direct-edit";
import { StatusIcon, StatusRegion } from "./a11y-primitives";
import { Popover, PopoverContent, PopoverTrigger } from "@appica/ui-react/popover";
import { ArrowRight, Check, ChevronLeft, ChevronRight, List, Search, TextSize, X } from "@appica/icons-react";
import { Converter } from "opencc-js/t2cn";
import { chapterHeading, paragraphs, type Manuscript } from "../lib/manuscript";
import type { SourceChapterInput } from "../types/api";

const simplify = Converter({ from: "tw", to: "cn" });
function searchable(text: string) {
  return simplify(text).toLowerCase().replace(/\s/g, "");
}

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

function Directory({ chapters, index, onPick, covered, reviews, query, onQuery }: {
  reviews: BookReaderProps["reviews"];
  chapters: SourceChapterInput[];
  index: number;
  onPick: (index: number) => void;
  covered: Set<number>;
  query: string;
  onQuery: (text: string) => void;
}) {
  const { reading } = useDirection();
  const needle = searchable(useDeferredValue(query));
  const active = useRef<HTMLButtonElement>(null);
  const searching = Boolean(needle);
  const corpus = useMemo(() => searching ? chapters.map(c => searchable(c.title + c.content)) : [], [chapters, searching]);
  const visible = useMemo(() => searching ? chapters.filter((_, i) => corpus[i].includes(needle)) : chapters, [chapters, corpus, needle, searching]);
  useEffect(() => { active.current?.scrollIntoView({ block: "nearest" }); }, [index, visible]);
  return <nav className="directory" aria-label="章节目录">
    <div className="flex items-baseline justify-between px-2">
      <h2 className="font-semibold text-foreground-intense">目录</h2>
      <StatusRegion as="span" className="text-xs tabular-nums text-foreground-muted">{searching ? `找到 ${visible.length} 篇` : `共 ${chapters.length} 篇`}</StatusRegion>
    </div>
    <Input aria-label="搜索回目或正文" className="book-search" inputSize="sm" value={query} onChange={event => onQuery(event.target.value)}
      startSlot={<Search />} endSlot={query ? <Button size="icon-sm" variant="ghost" aria-label="清除搜索" onClick={() => onQuery("")}><X /></Button> : undefined}
      onKeyDown={event => { if (!event.nativeEvent.isComposing && event.key === "Enter" && visible.length) onPick(visible[0].index); }}
      placeholder="搜索回目或正文…" />
    <div className="chapter-list">
      {visible.map(chapter => {
        const { number, name } = chapterHeading(chapter.title);
        const selected = index === chapter.index;
        return <button type="button" key={chapter.index} ref={selected ? active : null} aria-current={selected ? "page" : undefined}
          className="chapter-entry" data-working={reading.has(chapter.index) || undefined} onClick={() => onPick(chapter.index)}>
          <span className="flex items-center justify-between gap-2">
            {number && <span className="chapter-label">{number}</span>}
            {reading.has(chapter.index) ? <Loader variant="dots" aria-label="正在查阅" currentColor className="ms-auto text-xl" />
              : covered.has(chapter.index) && <StatusIcon icon={Check} label="已有剧本" className="ms-auto" iconClassName="size-3.5 text-success-emphasis" />}
            {reviews.has(chapter.index) && <span className="ms-auto text-xs text-warning-emphasis">待核对</span>}
          </span>
          <span className="line-clamp-2">{name}</span>
        </button>;
      })}
      <StatusRegion as="p" className="p-4 text-sm text-foreground-muted">{!visible.length ? "未找到相符的文字" : null}</StatusRegion>
    </div>
  </nav>;
}

function chapterText(line: string, term: string) {
  if (!term) return line;
  const text = searchable(line);
  const start = text.indexOf(term);
  if (start < 0) return line;
  const match = Array.from(line.matchAll(/\S/g));
  const a = match[start]?.index;
  const b = match[start + term.length - 1]?.index;
  if (a === undefined || b === undefined) return line;
  return <>{line.slice(0, a)}<mark>{line.slice(a, b + 1)}</mark>{line.slice(b + 1)}</>;
}

export function BookReader({ book, title, author, index, onIndex, covered, reviews, quote }: BookReaderProps) {
  const [drawer, setDrawer] = useState(false);
  const [query, setQuery] = useState(quote);
  const [font, setFont] = useState(18);
  const article = useRef<HTMLDivElement>(null);
  const current = book.chapters[index - 1] ?? book.chapters[0];
  const heading = chapterHeading(current.title);
  const term = searchable(useDeferredValue(query));
  const lines = useMemo(() => paragraphs(current.content), [current]);
  const content = useMemo(() => lines.map((line, i) => <p key={i}>{chapterText(line, term)}</p>), [lines, term]);
  const multiple = book.chapters.length > 1;
  useEffect(() => {
    const el = article.current;
    if (!el) return;
    const match = el.querySelector("mark");
    if (match) match.scrollIntoView({ block: "center" });
    else el.scrollTop = 0;
  }, [index, term]);
  function pick(next: number) {
    onIndex(next);
    setDrawer(false);
  }
  const directory = <Directory chapters={book.chapters} index={index} onPick={pick} covered={covered} reviews={reviews} query={query} onQuery={setQuery} />;
  return <div className="reading-room">
    <aside className="book-sidebar">{directory}</aside>
    <Drawer side="left" open={drawer} onOpenChange={setDrawer}>
      <DrawerContent className="w-[min(90vw,22rem)]" closeLabel="关闭目录"><DrawerTitle className="sr-only">目录</DrawerTitle>{drawer && directory}</DrawerContent>
    </Drawer>
    <div className="reader">
      <div className="reader-scroll" ref={article}>
        <div className="book-cover">
          <Image src="/coast.webp" fill alt="" unoptimized loading="eager" className="object-cover" />
          <div className="relative">
            <div className="flex items-center gap-2">
              <p className="book-type line-clamp-2 text-balance">{title}</p>
              <DirectEdit compact label="让助手修改作品信息" target={{ kind: "project", label: `作品信息 · ${title}` }} />
            </div>
            <div className="byline">{author && <span className="max-w-48 truncate">{author}</span>}<span>{book.words.toLocaleString("zh-CN")} 字</span></div>
          </div>
        </div>
        <article className="book-type chapter-page" key={current.index} style={{ fontSize: font }}>
          <header>
            {heading.number && <p className="section-number">{heading.number}</p>}
            <h1>{heading.name.split(/[\s　]+/).map((x, i) => <span key={i}>{x}</span>)}</h1>
          </header>
          {reviews.has(index) && <aside className="chapter-review"><strong>待核对</strong>{reviews.get(index)}</aside>}
          <div className="reading-text" tabIndex={0} aria-label="本章原文">{content}</div>
          {index < book.chapters.length && <Button variant="ghost" className="mt-8" onClick={() => pick(index + 1)}>下一篇 <ArrowRight data-icon="end" /></Button>}
        </article>
      </div>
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
              <span className="text-sm tabular-nums">{font}</span>
              <Button aria-label="增大字号" disabled={font >= 32} onClick={() => setFont(font + 2)} variant="ghost">＋</Button>
            </PopoverContent>
          </Popover>
        </div>
        <span className="truncate text-xs text-foreground-muted">{covered.size} 篇已改编{reviews.size > 0 ? ` · ${reviews.size} 篇待核对` : ""}</span>
      </div>
    </div>
  </div>;
}

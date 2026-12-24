"use client";

import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@appica/ui-react/button";
import { Sparkles } from "@appica/icons-react";
import { Tooltip, TooltipTrigger, TooltipContent } from "@appica/ui-react/tooltip";
import type { AgentTarget } from "../types/api";
import type { Manuscript } from "../lib/manuscript";
import { DirectionContext, useDirection } from "./direction-context";

export { DirectionContext, useDirection };

export function DirectEdit({
  target,
  label,
  compact,
  className,
  buttonRef,
  tabIndex,
  onFocus,
  onKeyDown,
}: {
  target: AgentTarget;
  label: string;
  compact?: boolean;
  className?: string;
  buttonRef?: (node: HTMLButtonElement | null) => void;
  tabIndex?: number;
  onFocus?: () => void;
  onKeyDown?: (event: React.KeyboardEvent<HTMLButtonElement>) => void;
}) {
  const { aim, running } = useDirection();
  const button = <Button ref={buttonRef} type="button" aria-label={label} size={compact ? "icon-sm" : "sm"} variant="ghost"
    className={className ? `direct-action ${className}` : "direct-action"} disabled={running} tabIndex={tabIndex} onFocus={onFocus} onKeyDown={onKeyDown}
    onClick={event => { event.stopPropagation(); aim(target); }}>
    <Sparkles />{!compact && <span>{label}</span>}
  </Button>;
  return compact ? <Tooltip><TooltipTrigger render={button} /><TooltipContent>{label}</TooltipContent></Tooltip> : button;
}

interface SelectionProps {
  raw: string;
  book: Manuscript;
  chapter: number;
  scope: AgentTarget;
}

export interface ChapterSourceIndex {
  content: string;
  base: number;
  nonWhitespaceOffsets: Int32Array;
}

export interface SelectionBubble {
  left: number;
  top: number;
  target: AgentTarget;
}

const WHITESPACE_CHAR = /\s/;

export function buildChapterSourceIndex(
  raw: string,
  book: Manuscript,
  chapter: number,
): ChapterSourceIndex | null {
  const current = book.chapters[chapter - 1];
  if (!current) return null;
  let base = 0;
  for (const c of book.chapters) {
    base = raw.indexOf(c.content, base);
    if (base < 0) return null;
    if (c === current) break;
    base += c.content.length;
  }
  const content = current.content;
  const offsets = new Int32Array(content.length);
  let count = 0;
  for (let i = 0; i < content.length; i++) {
    if (!WHITESPACE_CHAR.test(content[i])) {
      offsets[count++] = i;
    }
  }
  return {
    content,
    base,
    nonWhitespaceOffsets: count === content.length ? offsets : offsets.slice(0, count),
  };
}

export function lookupSourceRange(
  chapterIndex: ChapterSourceIndex | null,
  skip: number,
  selectedNoWhitespace: string,
): { start: number; excerpt: string } | undefined {
  if (!chapterIndex) return;
  const length = selectedNoWhitespace.length;
  if (!length) return;
  const endIndex = skip + length - 1;
  if (skip < 0 || endIndex >= chapterIndex.nonWhitespaceOffsets.length) return;
  const start = chapterIndex.nonWhitespaceOffsets[skip];
  const end = chapterIndex.nonWhitespaceOffsets[endIndex];
  const excerpt = chapterIndex.content.slice(start, end + 1);
  if (excerpt.replace(/\s/g, "") === selectedNoWhitespace) {
    return { start: chapterIndex.base + start, excerpt };
  }
}

// Translate a DOM selection in reflowed prose back to the matching occurrence in the imported file.
export function sourceRange(
  chapterIndex: ChapterSourceIndex | null,
  range: Range,
  prose: Element,
) {
  if (!chapterIndex) return;
  const selectedNoWhitespace = range.toString().replace(/\s/g, "");
  if (!selectedNoWhitespace.length) return;
  const prefix = range.cloneRange();
  prefix.selectNodeContents(prose);
  prefix.setEnd(range.startContainer, range.startOffset);
  const skip = prefix.toString().replace(/\s/g, "").length;
  return lookupSourceRange(chapterIndex, skip, selectedNoWhitespace);
}

export function isSameBubble(a: SelectionBubble | undefined, b: SelectionBubble | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.left === b.left &&
    a.top === b.top &&
    a.target.kind === b.target.kind &&
    a.target.label === b.target.label &&
    a.target.id === b.target.id &&
    a.target.beat === b.target.beat &&
    a.target.property === b.target.property &&
    a.target.excerpt === b.target.excerpt &&
    a.target.start === b.target.start
  );
}

export interface SelectionControllerOptions {
  doc: Document;
  win: Window;
  chapterIndex: ChapterSourceIndex | null;
  scope: AgentTarget;
  aim: (target: AgentTarget) => void;
  getBubble: () => SelectionBubble | undefined;
  setBubble: (next: SelectionBubble | undefined) => void;
  measure?: () => SelectionBubble | undefined;
}

export function measureSelectionBubble(
  doc: Document,
  win: Window,
  chapterIndex: ChapterSourceIndex | null,
  scope: AgentTarget,
): SelectionBubble | undefined {
  const el = doc.activeElement;
  let rect: DOMRect;
  let target: AgentTarget;
  const isTextInput =
    (typeof HTMLTextAreaElement !== "undefined" && el instanceof HTMLTextAreaElement) ||
    (typeof HTMLInputElement !== "undefined" && el instanceof HTMLInputElement);
  if (isTextInput && el.closest("main") && el.selectionStart != null && el.selectionEnd !== el.selectionStart) {
    const excerpt = el.value.slice(el.selectionStart, el.selectionEnd ?? undefined);
    const index = el.closest<HTMLElement>("[data-beat]")?.dataset.beat;
    const label = el.labels?.[0]?.textContent || el.getAttribute("aria-label") || scope.label;
    rect = el.getBoundingClientRect();
    target = { ...scope, label, excerpt, start: el.selectionStart };
    if (index !== undefined) target = { ...target, kind: "beat", beat: Number(index), label: `片段 ${Number(index) + 1}` };
  } else {
    const selection = doc.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed || !selection.toString().trim()) return undefined;
    const range = selection.getRangeAt(0).cloneRange();
    const node = range.startContainer;
    const parent = node instanceof Element ? node : node.parentElement;
    if (!parent?.closest("main")) return undefined;
    const prose = parent.closest(".reading-text");
    // Triple-clicking the final paragraph can include the next navigation control in the DOM range.
    if (prose && !prose.contains(range.endContainer)) range.setEnd(prose, prose.childNodes.length);
    rect = range.getBoundingClientRect();
    target = { ...scope, excerpt: selection.toString().trim() };
    const index = parent.closest<HTMLElement>("[data-beat]")?.dataset.beat;
    if (prose) {
      const source = sourceRange(chapterIndex, range, prose);
      if (!source) return undefined;
      target = { ...target, ...source, kind: "source", label: `原文选段 · ${scope.label}` };
    } else if (index !== undefined) {
      target = { ...target, kind: "beat", beat: Number(index), label: `片段 ${Number(index) + 1} · ${scope.label}` };
    } else if (parent.closest(".book-cover")) {
      target = { ...target, kind: "project", label: "作品信息" };
    }
  }
  if (!rect.width || !target.excerpt?.trim()) return undefined;
  return {
    left: Math.max(8, Math.min(win.innerWidth - 140, rect.left + rect.width / 2 - 60)),
    top: Math.max(8, rect.top < 55 ? Math.min(win.innerHeight - 50, rect.bottom + 6) : rect.top - 44),
    target,
  };
}

export function attachSelectionListeners({
  doc,
  win,
  chapterIndex,
  scope,
  aim,
  getBubble,
  setBubble,
  measure,
}: SelectionControllerOptions) {
  let rafId: number | null = null;
  let dragging = false;

  const measureCurrent = measure ?? (() => measureSelectionBubble(doc, win, chapterIndex, scope));

  const cancelScheduled = () => {
    if (rafId !== null) {
      win.cancelAnimationFrame(rafId);
      rafId = null;
    }
  };

  const clear = () => {
    cancelScheduled();
    setBubble(undefined);
  };

  const show = () => {
    setBubble(measureCurrent());
  };

  const scheduleShow = () => {
    if (dragging) return;
    if (rafId !== null) return;
    rafId = win.requestAnimationFrame(() => {
      rafId = null;
      show();
    });
  };

  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0) return;
    const rawTarget = event.target;
    const targetEl =
      rawTarget && typeof (rawTarget as Element).closest === "function"
        ? (rawTarget as Element)
        : (rawTarget as Node | null)?.parentElement;
    if (!targetEl?.closest("main")) return;
    clear();
    dragging = true;
  };

  const finishDrag = (immediate: boolean) => {
    if (!dragging) return;
    dragging = false;
    cancelScheduled();
    if (immediate) show();
    else scheduleShow();
  };

  const onPointerUp = () => finishDrag(true);

  const onPointerCancel = () => finishDrag(false);

  const onWindowBlur = () => finishDrag(false);

  const onPointerMove = (event: PointerEvent) => {
    if (dragging && typeof event.buttons === "number" && (event.buttons & 1) === 0) {
      finishDrag(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") clear();
    if (
      event.key.toLowerCase() === "k" &&
      (event.ctrlKey || event.metaKey) &&
      !event.isComposing &&
      !doc.querySelector('[role="dialog"]')
    ) {
      event.preventDefault();
      let target = getBubble()?.target;
      if (rafId !== null || dragging || !target) {
        cancelScheduled();
        dragging = false;
        target = measureCurrent()?.target;
      }
      aim(target ?? scope);
      clear();
    }
  };

  doc.addEventListener("selectionchange", scheduleShow);
  doc.addEventListener("select", scheduleShow);
  doc.addEventListener("pointerdown", onPointerDown);
  doc.addEventListener("keydown", onKeyDown);
  doc.addEventListener("scroll", clear, true);
  win.addEventListener("pointerup", onPointerUp);
  win.addEventListener("pointercancel", onPointerCancel);
  win.addEventListener("pointermove", onPointerMove);
  win.addEventListener("blur", onWindowBlur);
  win.addEventListener("resize", clear);

  return () => {
    cancelScheduled();
    dragging = false;
    doc.removeEventListener("selectionchange", scheduleShow);
    doc.removeEventListener("select", scheduleShow);
    doc.removeEventListener("pointerdown", onPointerDown);
    doc.removeEventListener("keydown", onKeyDown);
    doc.removeEventListener("scroll", clear, true);
    win.removeEventListener("pointerup", onPointerUp);
    win.removeEventListener("pointercancel", onPointerCancel);
    win.removeEventListener("pointermove", onPointerMove);
    win.removeEventListener("blur", onWindowBlur);
    win.removeEventListener("resize", clear);
  };
}

export const SelectionAction = memo(function SelectionAction({ raw, book, chapter, scope }: SelectionProps) {
  const { aim, running } = useDirection();
  const [bubble, setBubbleState] = useState<SelectionBubble>();
  const bubbleRef = useRef<SelectionBubble | undefined>(undefined);
  const chapterIndex = useMemo(() => buildChapterSourceIndex(raw, book, chapter), [raw, book, chapter]);

  useEffect(() => {
    const updateBubble = (next: SelectionBubble | undefined) => {
      if (isSameBubble(bubbleRef.current, next)) return;
      bubbleRef.current = next;
      setBubbleState(next);
    };
    if (running) {
      updateBubble(undefined);
      return;
    }
    return attachSelectionListeners({
      doc: document,
      win: window,
      chapterIndex,
      scope,
      aim,
      getBubble: () => bubbleRef.current,
      setBubble: updateBubble,
    });
  }, [book, chapter, raw, chapterIndex, scope, aim, running]);

  if (!bubble || running) return null;
  return <Button className="selection-action" size="sm" type="button" style={{ left: bubble.left, top: bubble.top }}
    onPointerDown={e => e.preventDefault()} onClick={() => { aim(bubble.target); bubbleRef.current = undefined; setBubbleState(undefined); }}>
    <Sparkles data-icon="start" />交给助手
  </Button>;
});

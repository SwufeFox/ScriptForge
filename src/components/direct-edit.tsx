"use client";

import { createContext, memo, useContext, useEffect, useState } from "react";
import { Button } from "@appica/ui-react/button";
import { Sparkles } from "@appica/icons-react";
import { Tooltip, TooltipTrigger, TooltipContent } from "@appica/ui-react/tooltip";
import type { AgentTarget } from "../types/api";
import type { Manuscript } from "../lib/manuscript";
import type { LiveOutput } from "../features/workspace/live-output";

interface Direction {
  aim: (target: AgentTarget) => void;
  target?: AgentTarget;
  running: boolean;
  reading: Set<number>;
  live: LiveOutput;
}

export const DirectionContext = createContext<Direction | null>(null);
export function useDirection() {
  const value = useContext(DirectionContext);
  if (!value) throw new Error("缺少工作区上下文");
  return value;
}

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

// Translate a DOM selection in reflowed prose back to the matching occurrence in the imported file.
function sourceRange(raw: string, book: Manuscript, chapter: number, range: Range, prose: Element) {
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
      if (excerpt.replace(/\s/g, "") === range.toString().replace(/\s/g, "")) return { start: base + start, excerpt };
      return;
    }
  }
}

export const SelectionAction = memo(function SelectionAction({ raw, book, chapter, scope }: SelectionProps) {
  const { aim, running } = useDirection();
  const [bubble, setBubble] = useState<{ left: number; top: number; target: AgentTarget }>();
  useEffect(() => {
    if (running) { setBubble(undefined); return; }
    const clear = () => setBubble(undefined);
    function show() {
      const el = document.activeElement;
      let rect: DOMRect;
      let target: AgentTarget;
      if ((el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) && el.closest("main") && el.selectionStart != null && el.selectionEnd !== el.selectionStart) {
        const excerpt = el.value.slice(el.selectionStart, el.selectionEnd ?? undefined);
        const index = el.closest<HTMLElement>("[data-beat]")?.dataset.beat;
        const label = el.labels?.[0]?.textContent || el.getAttribute("aria-label") || scope.label;
        rect = el.getBoundingClientRect();
        target = { ...scope, label, excerpt, start: el.selectionStart };
        if (index !== undefined) target = { ...target, kind: "beat", beat: Number(index), label: `片段 ${Number(index) + 1}` };
      } else {
        const selection = document.getSelection();
        if (!selection?.rangeCount || selection.isCollapsed || !selection.toString().trim()) return clear();
        const range = selection.getRangeAt(0).cloneRange();
        const node = range.startContainer;
        const parent = node instanceof Element ? node : node.parentElement;
        if (!parent?.closest("main")) return clear();
        const prose = parent.closest(".reading-text");
        // Triple-clicking the final paragraph can include the next navigation control in the DOM range.
        if (prose && !prose.contains(range.endContainer)) range.setEnd(prose, prose.childNodes.length);
        rect = range.getBoundingClientRect();
        target = { ...scope, excerpt: selection.toString().trim() };
        const index = parent.closest<HTMLElement>("[data-beat]")?.dataset.beat;
        if (prose) {
          const source = sourceRange(raw, book, chapter, range, prose);
          if (!source) return clear();
          target = { ...target, ...source, kind: "source", label: `原文选段 · ${scope.label}` };
        } else if (index !== undefined) {
          target = { ...target, kind: "beat", beat: Number(index), label: `片段 ${Number(index) + 1} · ${scope.label}` };
        } else if (parent.closest(".book-cover")) {
          target = { ...target, kind: "project", label: "作品信息" };
        }
      }
      if (!rect.width || !target.excerpt?.trim()) return clear();
      setBubble({ left: Math.max(8, Math.min(innerWidth - 140, rect.left + rect.width / 2 - 60)), top: Math.max(8, rect.top < 55 ? Math.min(innerHeight - 50, rect.bottom + 6) : rect.top - 44), target });
    }
    function key(event: KeyboardEvent) {
      if (event.key === "Escape") clear();
      if (event.key.toLowerCase() === "k" && (event.ctrlKey || event.metaKey) && !event.isComposing && !document.querySelector('[role="dialog"]')) {
        event.preventDefault();
        aim(bubble?.target ?? scope);
        clear();
      }
    }
    document.addEventListener("selectionchange", show);
    document.addEventListener("select", show);
    document.addEventListener("keydown", key);
    document.addEventListener("scroll", clear, true);
    window.addEventListener("resize", clear);
    return () => {
      document.removeEventListener("selectionchange", show);
      document.removeEventListener("select", show);
      document.removeEventListener("keydown", key);
      document.removeEventListener("scroll", clear, true);
      window.removeEventListener("resize", clear);
    };
  }, [book, chapter, raw, scope, aim, bubble, running]);
  if (!bubble || running) return null;
  return <Button className="selection-action" size="sm" type="button" style={{ left: bubble.left, top: bubble.top }}
    onPointerDown={e => e.preventDefault()} onClick={() => { aim(bubble.target); setBubble(undefined); }}>
    <Sparkles data-icon="start" />交给助手
  </Button>;
});

"use client";

import dynamic from "next/dynamic";
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { Button } from "@appica/ui-react/button";
import { Dots, Download, FolderOpen, Lock, Message } from "@appica/icons-react";
import { buildAccessibleLabel, StatusRegion } from "./a11y-primitives";
import type { StudioTab } from "./result-panel";

interface OverflowMenuFallbackHandlers {
  fallbackRef: (node: HTMLButtonElement | null) => void;
  onPointerEnter: () => void;
  onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  onFocus: () => void;
  onBlur: (event: FocusEvent<HTMLButtonElement>) => void;
  onClick: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
}

const OverflowMenuFallbackContext = createContext<OverflowMenuFallbackHandlers | null>(null);

function OverflowMenuFallbackButton() {
  const handlers = useContext(OverflowMenuFallbackContext);
  return (
    <Button
      ref={handlers?.fallbackRef}
      type="button"
      size="icon-sm"
      variant="ghost"
      aria-label="更多"
      title="更多"
      aria-haspopup="menu"
      aria-expanded={false}
      onPointerEnter={handlers?.onPointerEnter}
      onPointerDown={handlers?.onPointerDown}
      onFocus={handlers?.onFocus}
      onBlur={handlers?.onBlur}
      onClick={handlers?.onClick}
      onKeyDown={handlers?.onKeyDown}
    >
      <Dots />
    </Button>
  );
}

const StudioOverflowMenu = dynamic(
  () => import("./studio-overflow-menu").then((m) => m.StudioOverflowMenu),
  { loading: () => <OverflowMenuFallbackButton /> },
);

interface StudioHeaderProps {
  title: string;
  active: StudioTab;
  hasSource: boolean;
  hasScript: boolean;
  hasOriginal: boolean;
  running: boolean;
  saved: "idle" | "saved" | "failed";
  onTab: (tab: StudioTab) => void;
  onOpen: () => void;
  onExport: () => void;
  onNew: () => void;
  onReset: () => void;
  onSettings: () => void;
  onSource: () => void;
  authenticated: boolean | null;
  onAuth: () => void;
  historyOpen: boolean;
  historyPanelId: string;
  historyButtonRef?: RefObject<HTMLButtonElement | null>;
  onHistory: () => void;
  onChapter?: () => void;
  onBook?: () => void;
  onLinked?: () => void;
  resuming: boolean;
}

export const StudioHeader = memo(function StudioHeader({ title, active, hasSource, hasScript, hasOriginal, running, saved, onTab, onNew, onOpen, onExport, onReset, onSettings, onSource,
  authenticated, onAuth, historyOpen, historyPanelId, historyButtonRef, onHistory, onChapter, onBook, onLinked, resuming }: StudioHeaderProps) {
  const [menuRequested, setMenuRequested] = useState(false);
  const [menuLoaded, setMenuLoaded] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuOpenRef = useRef(false);
  menuOpenRef.current = menuOpen;
  const restoreFocusRef = useRef(false);
  const openedByPointerDownRef = useRef(false);
  const fallbackNodeRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!menuRequested || menuLoaded) return;

    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        restoreFocusRef.current = false;
        openedByPointerDownRef.current = false;
        setMenuOpen(false);
      }
    };
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && fallbackNodeRef.current?.contains(target)) {
        return;
      }
      restoreFocusRef.current = false;
      openedByPointerDownRef.current = false;
      setMenuOpen(false);
    };

    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("pointerdown", handlePointerDown, true);
    };
  }, [menuRequested, menuLoaded]);

  const handleFallbackRef = useCallback((node: HTMLButtonElement | null) => {
    fallbackNodeRef.current = node;
    if (node && restoreFocusRef.current && document.activeElement !== node) {
      node.focus();
    }
  }, []);

  const handleTriggerRef = useCallback((node: HTMLButtonElement | null) => {
    if (!node) return;
    openedByPointerDownRef.current = false;
    setMenuLoaded(true);
    if (restoreFocusRef.current && !menuOpenRef.current) {
      restoreFocusRef.current = false;
      node.focus();
    }
  }, []);

  const handleFallbackPointerEnter = useCallback(() => {
    setMenuRequested(true);
  }, []);

  const handleFallbackPointerDown = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    openedByPointerDownRef.current = true;
    setMenuRequested(true);
    setMenuOpen((prev) => !prev);
  }, []);

  const handleFallbackFocus = useCallback(() => {
    restoreFocusRef.current = true;
    setMenuRequested(true);
  }, []);

  const handleFallbackBlur = useCallback((event: FocusEvent<HTMLButtonElement>) => {
    if (event.relatedTarget && event.relatedTarget !== fallbackNodeRef.current) {
      restoreFocusRef.current = false;
    }
  }, []);

  const handleFallbackClick = useCallback(() => {
    if (openedByPointerDownRef.current) {
      openedByPointerDownRef.current = false;
      return;
    }
    setMenuRequested(true);
    setMenuOpen((prev) => !prev);
  }, []);

  const handleFallbackKeyDown = useCallback((event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      restoreFocusRef.current = true;
      setMenuRequested(true);
      setMenuOpen(true);
    }
  }, []);

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    if (nextOpen) {
      restoreFocusRef.current = false;
    }
    setMenuOpen(nextOpen);
  }, []);

  const fallbackHandlers = useMemo<OverflowMenuFallbackHandlers>(() => ({
    fallbackRef: handleFallbackRef,
    onPointerEnter: handleFallbackPointerEnter,
    onPointerDown: handleFallbackPointerDown,
    onFocus: handleFallbackFocus,
    onBlur: handleFallbackBlur,
    onClick: handleFallbackClick,
    onKeyDown: handleFallbackKeyDown,
  }), [
    handleFallbackRef,
    handleFallbackPointerEnter,
    handleFallbackPointerDown,
    handleFallbackFocus,
    handleFallbackBlur,
    handleFallbackClick,
    handleFallbackKeyDown,
  ]);

  return <header className="studio-bar">
    <div className="flex min-w-0 items-center gap-3">
      <span className="wordmark" translate="no">
        <svg aria-hidden="true" fill="currentColor" viewBox="0 0 40 34" width="36" height="32">
          <path d="M1 12 25 1h12l-9 6H17L1 15zM1 17l17-8h12L13 20H1zm2 5h13L39 10v8L15 33H3l14-9H3z" />
        </svg>
        <span className={title ? "sr-only xl:not-sr-only" : ""}>ScriptForge</span>
      </span>
      {title && <span className="truncate border-s border-border-strong ps-3 text-sm font-medium" title={title}>{title}</span>}
    </div>
    {hasScript && <div className="studio-tabs">
      <nav aria-label="工作区视图" className="flex w-fit items-center justify-center gap-0.5 rounded-sm bg-background-muted p-0.5">
        {([
          ...(hasSource ? [{ value: "source" as const, label: "原文" }] : []),
          { value: "script" as const, label: "剧本" },
          { value: "graph" as const, label: "关系图谱" },
          { value: "text" as const, label: "文本" },
        ]).map((item) => {
          const isActive = active === item.value;
          return (
            <Button
              key={item.value}
              type="button"
              size="sm"
              variant="ghost"
              aria-current={isActive ? "page" : undefined}
              onClick={() => onTab(item.value)}
              className={
                isActive
                  ? "px-3.5 bg-background text-foreground-intense shadow-xs hover:before:bg-transparent"
                  : "px-3.5 text-foreground-strong hover:text-foreground-intense hover:before:bg-background-subtle"
              }
            >
              {item.label}
            </Button>
          );
        })}
      </nav>
    </div>}
    <div className="studio-actions">
      {saved === "failed" && <span role="alert" className="text-xs text-error-emphasis">未保存</span>}
      <StatusRegion as="span" className="sr-only xl:not-sr-only xl:me-2 xl:text-xs xl:text-foreground-muted">
        {saved === "saved" ? "已保存" : null}
      </StatusRegion>
      {authenticated === false && <Button aria-label={buildAccessibleLabel("验证口令")} title="验证访问口令" disabled={running} onClick={onAuth} size="sm" variant="soft"><Lock /><span className="hidden sm:inline">验证口令</span></Button>}
      {title && <Button ref={historyButtonRef} aria-label={buildAccessibleLabel("历史", "历史对话与改动")} title="历史对话与改动" aria-controls={historyPanelId} aria-expanded={historyOpen} onClick={onHistory} size="sm" variant={historyOpen ? "soft" : "ghost"}><Message /><span className="hidden lg:inline">历史</span></Button>}
      <Button className="open-file" aria-label={buildAccessibleLabel(title ? "打开" : "打开文件", "打开文件")} title="打开小说或剧本" disabled={running} onClick={onOpen} size="sm" variant="ghost"><FolderOpen /><span className={title ? "hidden sm:inline" : ""}>{title ? "打开" : "打开文件"}</span></Button>
      {hasScript && <Button aria-label={buildAccessibleLabel("导出")} title="导出剧本" disabled={running} onClick={onExport} size="sm" variant="outline"><Download /><span className="hidden sm:inline">导出</span></Button>}
      <OverflowMenuFallbackContext.Provider value={fallbackHandlers}>
        {menuRequested ? (
          <StudioOverflowMenu
            open={menuOpen}
            onOpenChange={handleOpenChange}
            triggerRef={handleTriggerRef}
            hasSource={hasSource}
            hasScript={hasScript}
            hasOriginal={hasOriginal}
            running={running}
            authenticated={authenticated}
            resuming={resuming}
            onNew={onNew}
            onReset={onReset}
            onSettings={onSettings}
            onSource={onSource}
            onAuth={onAuth}
            onChapter={onChapter}
            onBook={onBook}
            onLinked={onLinked}
          />
        ) : (
          <OverflowMenuFallbackButton />
        )}
      </OverflowMenuFallbackContext.Provider>
    </div>
  </header>;
});

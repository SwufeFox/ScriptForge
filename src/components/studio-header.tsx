"use client";

import { memo, type RefObject } from "react";
import { Button } from "@appica/ui-react/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@appica/ui-react/dropdown-menu";
import { useTheme } from "@appica/ui-react/hooks/use-theme";
import { AdjustmentsHorizontal, Book, Dots, Download, Edit, FileDiff, FolderOpen, Key, Lock, Message, Moon, Plus, Refresh, Sun } from "@appica/icons-react";
import { buildAccessibleLabel, StatusRegion } from "./a11y-primitives";
import type { StudioTab } from "./result-panel";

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
  const { resolvedTheme, setTheme } = useTheme();
  const dark = resolvedTheme === "dark";
  return <header className="studio-bar">
    <div className="flex min-w-0 items-center gap-3">
      <span className="wordmark" translate="no" aria-label="ScriptForge">
        <svg aria-hidden="true" fill="currentColor" viewBox="0 0 40 34" width="36" height="32">
          <path d="M1 12 25 1h12l-9 6H17L1 15zM1 17l17-8h12L13 20H1zm2 5h13L39 10v8L15 33H3l14-9H3z" />
        </svg>
        <span className={title ? "hidden xl:inline" : ""}>ScriptForge</span>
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
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button size="icon-sm" variant="ghost" aria-label="更多" title="更多" />}><Dots /></DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {onLinked && <DropdownMenuItem onClick={onLinked}><FileDiff />查看本章剧本</DropdownMenuItem>}
          {onChapter && <DropdownMenuItem disabled={running} onClick={onChapter}><Book />改编本章</DropdownMenuItem>}
          {onBook && <DropdownMenuItem disabled={running} onClick={onBook}><Book />{resuming ? "继续改编全书" : "改编全书"}</DropdownMenuItem>}
          {(onLinked || onChapter || onBook) && <DropdownMenuSeparator />}
          <DropdownMenuItem disabled={running} onClick={onSettings}><AdjustmentsHorizontal />改编设定</DropdownMenuItem>
          {(hasScript || hasSource) && <DropdownMenuItem disabled={running} onClick={onSource}><Edit />{hasSource ? "编辑原文" : "补充原文"}</DropdownMenuItem>}
          {hasOriginal && <DropdownMenuItem disabled={running} onClick={onReset}><Refresh />恢复初稿</DropdownMenuItem>}
          <DropdownMenuItem disabled={running} onClick={onAuth}><Key />{authenticated ? "访问凭证（已验证）" : "验证访问口令"}</DropdownMenuItem>
          <DropdownMenuItem onClick={() => setTheme(dark ? "light" : "dark")}>{dark ? <Sun /> : <Moon />}{dark ? "浅色模式" : "深色模式"}</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={running} onClick={onNew}><Plus />新建作品</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  </header>;
});

"use client";

import type { Ref } from "react";
import { Button } from "@appica/ui-react/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@appica/ui-react/dropdown-menu";
import { useTheme } from "@appica/ui-react/hooks/use-theme";
import {
  AdjustmentsHorizontal,
  Book,
  Dots,
  Edit,
  FileDiff,
  Key,
  Moon,
  Plus,
  Refresh,
  Sun,
} from "@appica/icons-react";

export interface StudioOverflowMenuProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef?: Ref<HTMLButtonElement>;
  hasSource: boolean;
  hasScript: boolean;
  hasOriginal: boolean;
  running: boolean;
  authenticated: boolean | null;
  resuming: boolean;
  onNew: () => void;
  onReset: () => void;
  onSettings: () => void;
  onSource: () => void;
  onAuth: () => void;
  onChapter?: () => void;
  onBook?: () => void;
  onLinked?: () => void;
}

export function StudioOverflowMenu({
  open,
  onOpenChange,
  triggerRef,
  hasSource,
  hasScript,
  hasOriginal,
  running,
  authenticated,
  resuming,
  onNew,
  onReset,
  onSettings,
  onSource,
  onAuth,
  onChapter,
  onBook,
  onLinked,
}: StudioOverflowMenuProps) {
  const { resolvedTheme, setTheme } = useTheme();
  const dark = resolvedTheme === "dark";

  return (
    <DropdownMenu open={open} onOpenChange={(nextOpen) => onOpenChange(nextOpen)}>
      <DropdownMenuTrigger
        render={
          <Button
            ref={triggerRef}
            size="icon-sm"
            variant="ghost"
            aria-label="更多"
            title="更多"
          />
        }
      >
        <Dots />
      </DropdownMenuTrigger>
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
  );
}

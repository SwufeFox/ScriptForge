"use client";

import { memo, useEffect, useId, useState } from "react";
import { Button } from "@appica/ui-react/button";
import { Textarea } from "@appica/ui-react/textarea";
import { PlayerPause } from "@appica/icons-react";
import { ToggleButton } from "@/components/a11y-primitives";
import { CinemaWallpaper } from "@/components/cinema-wallpaper";
import { useDebouncedDraft, type DraftController } from "../lib/use-debounced-draft";

const MOTION_PREF_KEY = "scriptforge.intake-motion";

interface IntakeStageProps {
  ready: boolean;
  text: string;
  onText: (value: string) => void;
  onRead: (value: string) => void;
  draftController?: DraftController;
  onEdit?: () => void;
}

export const IntakeStage = memo(function IntakeStage({
  ready,
  text,
  onText,
  onRead,
  draftController,
  onEdit,
}: IntakeStageProps) {
  const hintId = useId();
  const [userPaused, setUserPaused] = useState(false);
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(false);
  const intakeDraft = useDebouncedDraft(text, onText, { controller: draftController });

  useEffect(() => {
    try {
      if (window.localStorage.getItem(MOTION_PREF_KEY) === "paused") {
        setUserPaused(true);
      }
    } catch {
      // Ignore storage errors (e.g. private browsing) and fall back to in-memory state.
    }

    const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    const syncMotion = () => setPrefersReducedMotion(motionQuery.matches);
    syncMotion();
    motionQuery.addEventListener("change", syncMotion);
    return () => motionQuery.removeEventListener("change", syncMotion);
  }, []);

  const effectivePaused = prefersReducedMotion || userPaused;
  const canSubmit = ready && Boolean(intakeDraft.value.trim());

  const toggleMotion = () => {
    if (prefersReducedMotion) return;
    setUserPaused(prev => {
      const next = !prev;
      try {
        window.localStorage.setItem(MOTION_PREF_KEY, next ? "paused" : "playing");
      } catch {
        // Ignore storage errors and keep in-memory state.
      }
      return next;
    });
  };

  return <>
    <CinemaWallpaper paused={effectivePaused} />
    <h1 className="cinema-title book-type">从小说到剧本。</h1>
    <footer className="agent-dock" aria-busy={!ready}>
      <div className="agent-column">
        <form className="agent-composer" onSubmit={event => {
          event.preventDefault();
          if (!canSubmit) return;
          const latest = intakeDraft.value;
          intakeDraft.flush();
          onRead(latest);
        }}>
          <div className="flex items-end gap-2">
            <Textarea aria-describedby={hintId} aria-keyshortcuts="Enter" aria-label="小说原文" rows={1} className="field-sizing-content min-w-0 flex-1"
              autoComplete="off" name="manuscript" disabled={!ready} value={intakeDraft.value}
              onChange={event => {
                onEdit?.();
                intakeDraft.onChange(event.target.value);
              }}
              onBlur={intakeDraft.flush}
              onKeyDown={event => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }} placeholder={ready ? "粘贴小说原文，或将文件拖入画面…" : "正在打开工作区…"} />
            <Button type="submit" size="sm" disabled={!canSubmit} className="intake-submit shrink-0">开始阅读</Button>
          </div>
          <div className="intake-meta">
            <p id={hintId} className="intake-hint">点击“开始阅读”或按 Enter 提交，Shift + Enter 换行</p>
            <ToggleButton
              pressed={effectivePaused}
              size="sm"
              variant="ghost"
              className="intake-motion-toggle shrink-0"
              disabled={prefersReducedMotion}
              title={prefersReducedMotion ? "系统已开启减弱动态效果，背景动画已暂停" : effectivePaused ? "背景动画已暂停，再次点击恢复" : "暂停背景动画"}
              onClick={toggleMotion}>
              <PlayerPause data-icon="start" />
              <span>{prefersReducedMotion ? "已随系统暂停动画" : "暂停背景动画"}</span>
            </ToggleButton>
          </div>
        </form>
      </div>
    </footer>
  </>;
});

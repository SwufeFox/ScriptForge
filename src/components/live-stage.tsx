"use client";

import { memo, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { Button } from "@appica/ui-react/button";
import { ArrowBackUp } from "@appica/icons-react";
import { ScrollRegion } from "./a11y-primitives";
import { useFocusRestoration } from "../lib/use-focus-restoration";
import type { LiveOutput } from "../features/workspace/live-output";
import type { SourceChapter } from "../types/screenplay";
import type { BeatPreview } from "../types/api";

const LiveBeat = memo(function LiveBeat({ beat }: { beat: BeatPreview }) {
  return <div data-live-beat={beat.type ?? ""}>
    {beat.speaker && <strong className="block text-sm text-foreground-intense">{beat.speaker}</strong>}
    <p className={beat.type === "dialogue" ? "book-type script-copy text-foreground-intense" : "text-sm leading-7"}>{beat.content}</p>
  </div>;
});

export function LiveStage({ live, chapters, children }: { live: LiveOutput; chapters: SourceChapter[]; children: ReactNode }) {
  const { scenes, following } = useSyncExternalStore(live.subscribe, live.getSnapshot, live.getSnapshot);
  const mainRef = useRef<HTMLElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const { queueRestore } = useFocusRestoration();
  const tail = useRef(true);
  const lastTop = useRef(0);
  const destination = useRef(0);
  const writing = following && scenes !== undefined && scenes.some(scene => scene.title || scene.summary || scene.beats.length);
  useLayoutEffect(() => {
    if (!writing) {
      tail.current = true;
      lastTop.current = 0;
      destination.current = 0;
      return;
    }
    const el = viewport.current;
    if (!el || !tail.current) return;
    const bottom = el.scrollHeight - el.clientHeight;
    if (bottom === destination.current || bottom <= el.scrollTop + 1) return;
    const jump = !destination.current && bottom > el.clientHeight;
    destination.current = bottom;
    el.scrollTo({ top: bottom, behavior: jump || window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  }, [writing, scenes]);

  return (
    <main ref={mainRef} id="main-content" tabIndex={-1} className="flex min-h-0 min-w-0 flex-1 flex-col focus:outline-none">
      <div className={writing ? "hidden" : "flex min-h-0 min-w-0 flex-1 flex-col"} hidden={writing}>
        {children}
      </div>
      {writing && <section className="live-stage" aria-label="剧本实时预览" aria-busy="true">
        <header>
          <span className="live-indicator" aria-hidden="true" />
          <h1>正在起草</h1>
          <Button variant="ghost" size="sm" className="ms-auto" onClick={() => { queueRestore([mainRef]); live.follow(false); }}><ArrowBackUp />返回工作区</Button>
        </header>
        <ScrollRegion className="live-scroll" label="正在起草的剧本内容" ref={viewport} onScroll={event => {
          const el = event.currentTarget;
          if (el.scrollTop < lastTop.current - 1) tail.current = false;
          else if (el.scrollHeight - el.scrollTop - el.clientHeight < 12) tail.current = true;
          lastTop.current = el.scrollTop;
        }}>
          {scenes.map((scene, index) => <article key={index} className="live-scene">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-foreground-muted">
              {scene.chapter && <span className="text-[var(--print)]">{chapters[scene.chapter - 1]?.title}</span>}
              {scene.location && <span>{scene.location}</span>}{scene.time && <span>{scene.time}</span>}
            </div>
            {scene.title && <h2 className="book-type text-2xl font-semibold text-foreground-intense sm:text-3xl">{scene.title}</h2>}
            {scene.summary && <p className="text-sm leading-7">{scene.summary}</p>}
            {scene.objective && <p className="text-xs leading-6 text-foreground-muted">戏剧目标　{scene.objective}</p>}
            {scene.beats.map((beat, i) => beat.content && <LiveBeat key={i} beat={beat} />)}
          </article>)}
        </ScrollRegion>
      </section>}
    </main>
  );
}

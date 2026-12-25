"use client";

import "@fontsource-variable/noto-serif-sc";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { BorderBeam } from "@appica/ui-react/border-beam";
import { Button } from "@appica/ui-react/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@appica/ui-react/collapsible";
import { GradientGlow } from "@appica/ui-react/gradient-glow";
import { Input } from "@appica/ui-react/input";
import { Loader } from "./dots-loader";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@appica/ui-react/tabs";
import { Textarea } from "@appica/ui-react/textarea";
import { ArrowBackUp, ArrowRight, ArrowUp, ChevronRight, FileDiff, PlayerStopFilled, Quote, X } from "@appica/icons-react";
import { ScrollRegion, StatusRegion } from "./a11y-primitives";
import type { AgentTarget, Revision } from "../types/api";
import type { ConversationTurn } from "../features/workspace/storage";
import type { ScreenplayDocument } from "../types/screenplay";
import type { AgentRequest } from "../features/workspace/agent";
import type { LiveOutput } from "../features/workspace/live-output";
import { formatHistoryTime, historyMatch } from "../lib/history";

interface AgentPanelProps {
  conversation: ConversationTurn[];
  revisions: Revision[];
  open: boolean;
  setOpen: (value: boolean) => void;
  historyPanelId: string;
  historyButtonRef: RefObject<HTMLButtonElement | null>;
  doc: ScreenplayDocument | null;
  scope: string;
  pinned?: AgentTarget;
  unpin: () => void;
  focusRequest: number;
  status: string;
  stream: { id: number; text: string }[];
  live: LiveOutput;
  undoTurn?: number;
  undo: () => void;
  stop: () => void;
  inspect: (id: string) => void;
  submit: (request: AgentRequest) => boolean;
  resetKey: number;
}

function Activity({ status, stream, live, pinned }: Pick<AgentPanelProps, "status" | "stream" | "live" | "pinned">) {
  const { description, scenes, following, edit, answer } = useSyncExternalStore(live.subscribe, live.getSnapshot, live.getSnapshot);
  const output = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const line = answer || edit?.text;
  const scene = scenes?.at(-1);
  useLayoutEffect(() => {
    if (!line) follow.current = true;
    if (output.current && follow.current) output.current.scrollTop = output.current.scrollHeight;
  }, [line]);
  return <div className="activity-strip">
    {line ? <ScrollRegion className="live-text" ref={output} label={answer ? "助手正在回答" : "修改预览"} onScroll={event => {
      const el = event.currentTarget;
      follow.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 24;
    }}>
      {!answer && edit?.label && <span className="mb-1 block truncate text-xs text-foreground-muted">{edit.label}</span>}
      <p>{line}</p>
    </ScrollRegion> : !scene && <div className="activity-window" aria-hidden="true">
      <div className="activity-scroll">
        {stream.slice(-4).map(({ id, text }) => <div key={id} className="truncate">{text}</div>)}
      </div>
    </div>}
    <div className="live-status" role="status">
      <Loader variant="dots" currentColor className="shrink-0 text-2xl" />
      <span className="min-w-0 truncate">{description || status}</span>
      {scene && !following ? <Button size="sm" variant="ghost" className="ms-auto shrink-0" onClick={() => live.follow(true)}>查看起草 <ArrowRight /></Button>
        : pinned && !line && <span className="agent-context ms-auto max-w-[42%] shrink-0" title={pinned.label}>{pinned.label}</span>}
    </div>
  </div>;
}

function Timestamp({ time }: { time?: number }) {
  if (!time) return null;
  const date = new Date(time);
  if (Number.isNaN(date.getTime())) return null;
  return <time dateTime={date.toISOString()} className="text-xs tabular-nums text-foreground-muted">{formatHistoryTime(date)}</time>;
}

function RunningTurnOutput({ live, status, onUpdate }: { live: LiveOutput; status: string; onUpdate: () => void }) {
  const { answer, description, edit } = useSyncExternalStore(live.subscribe, live.getSnapshot, live.getSnapshot);
  useEffect(() => {
    onUpdate();
  }, [answer, description, edit, onUpdate]);
  return <p>{answer || edit?.text || description || status}</p>;
}

function Changes({ revision, searching }: { revision: Revision; searching: boolean }) {
  return <Collapsible className="changes" defaultOpen={searching}>
    <CollapsibleTrigger><FileDiff className="size-4 shrink-0" /><span className="truncate">{revision.changes[0].path}</span>
      <span className="ms-auto shrink-0">{revision.changes.length} 处</span><ChevronRight className="size-4 shrink-0 transition-transform motion-reduce:transition-none" /></CollapsibleTrigger>
    <CollapsibleContent>{revision.changes.map((change, index) => <div key={index} className="agent-revision space-y-1 border-t border-border-muted p-3 text-sm">
      <p className="font-sans text-xs text-foreground-muted">{change.path}</p>
      {change.before !== undefined && <del>{change.before || "（空）"}</del>}
      {change.after !== undefined && <ins>{change.after || "（空）"}</ins>}
    </div>)}</CollapsibleContent>
  </Collapsible>;
}

interface HistoryProps extends AgentPanelProps {
  historyRef: RefObject<HTMLElement | null>;
  onDismiss: () => void;
  onReedit: (request: string) => void;
}

function History({ conversation, revisions, doc, live, status, setOpen, historyPanelId, historyRef, onDismiss, onReedit, undoTurn, undo, inspect }: HistoryProps) {
  const [tab, setTab] = useState(!conversation.length && revisions.length ? "changes" : "conversation");
  const [query, setQuery] = useState("");
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const search = query.trim().toLowerCase();
  const turns = useMemo(
    () => conversation.flatMap((item, i) => historyMatch(item, search) ? [{ item, i }] : []),
    [conversation, search],
  );
  const edits = useMemo(
    () => revisions.flatMap((item, i) => historyMatch(item, search) ? [{ item, i }] : []),
    [revisions, search],
  );
  const scenes = useMemo(
    () => new Map(tab === "conversation" ? doc?.scenes.map(scene => [scene.id, scene]) : undefined),
    [tab, doc?.scenes],
  );
  const scrollToBottom = useCallback(() => {
    if (log.current && follow.current) log.current.scrollTop = log.current.scrollHeight;
  }, []);
  useEffect(() => {
    scrollToBottom();
  }, [tab, search, conversation, revisions, scrollToBottom]);
  return <section ref={historyRef} id={historyPanelId} role="dialog" aria-modal="false" aria-label="历史对话与改动" tabIndex={-1} className="agent-history sf-animate-in">
    <Tabs className="flex min-h-0 flex-1 flex-col gap-0" size="sm" value={tab} onValueChange={value => { follow.current = true; setTab(String(value)); }} variant="pill">
      <div className="flex shrink-0 items-center gap-2 border-b border-border-muted p-2">
        <TabsList aria-label="历史类型"><TabsTrigger value="conversation">对话{search && ` ${turns.length}`}</TabsTrigger><TabsTrigger value="changes">修改{search && ` ${edits.length}`}</TabsTrigger></TabsList>
        <Input type="search" aria-label="搜索历史" placeholder="搜索历史" value={query} onChange={event => { follow.current = true; setQuery(event.target.value); }} className="ms-auto h-8 min-w-0 max-w-60" />
        <Button variant="ghost" size="icon-sm" aria-label="收起对话" onClick={onDismiss}><X /></Button>
      </div>
      <TabsContent value="conversation" className="flex min-h-0 flex-1 flex-col">
        <ScrollRegion className="agent-log flex-1" ref={tab === "conversation" ? log : undefined} role="log" label="对话记录" onScroll={event => {
          const el = event.currentTarget;
          follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 48;
        }}>
          <StatusRegion as="p" className="m-auto text-foreground-muted">{!turns.length ? (search ? "没有匹配的记录" : "还没有对话") : null}</StatusRegion>
          {turns.map(({ item: turn, i }) => <section className="exchange" key={i}>
            <div className="agent-request"><span>{turn.scope}{turn.time && <> · <Timestamp time={turn.time} /></>}</span>{turn.excerpt && <ScrollRegion as="blockquote" label="引用原文">{turn.excerpt}</ScrollRegion>}<p>{turn.request}</p></div>
            {turn.actions.length > 0 && <Collapsible className="agent-steps" defaultOpen={!!search} key={String(!!search)}>
              <CollapsibleTrigger><ChevronRight className="size-3.5 shrink-0 transition-transform motion-reduce:transition-none" />{turn.actions.length} 项操作</CollapsibleTrigger>
              <CollapsibleContent><ol>{turn.actions.map((action, index) => <li key={index} data-failed={!action.ok || undefined}>
                <span>{action.desc}{action.count && <span className="ms-1 text-xs text-foreground-muted">×{action.count}</span>}</span>
                {action.detail && action.detail !== action.desc && <small>{action.detail}</small>}
              </li>)}</ol></CollapsibleContent>
            </Collapsible>}
            {turn.reply && <p className={turn.state === "failed" ? "text-error-emphasis" : ""}>{turn.reply}</p>}
            {turn.state === "running" && <RunningTurnOutput live={live} status={status} onUpdate={scrollToBottom} />}
            {turn.state === "reverted" && <p className="text-xs text-foreground-muted">已撤回本次改动</p>}
            {turn.replacement !== undefined && <div className="agent-revision"><del>{turn.excerpt}</del><ins>{turn.replacement || "已删除"}</ins></div>}
            {turn.sceneIds.length > 0 && turn.state !== "reverted" && doc && <Collapsible className="changes">
              <CollapsibleTrigger><FileDiff className="size-4" />涉及 {turn.sceneIds.length} 场戏 <ChevronRight className="ms-auto size-4 transition-transform motion-reduce:transition-none" /></CollapsibleTrigger>
              <CollapsibleContent>{turn.sceneIds.map(id => {
                const scene = scenes.get(id);
                return scene ? <button type="button" key={id} onClick={() => { setOpen(false); inspect(id); }}><span className="truncate">{scene.title}</span><ArrowRight className="size-3.5 shrink-0" /></button> : <span key={id} className="block p-2 text-foreground-muted">场景已移除</span>;
              })}</CollapsibleContent>
            </Collapsible>}
            {!status && i === undoTurn && <Button className="self-start" size="sm" variant="ghost" onClick={undo}><ArrowBackUp />撤回本次改动</Button>}
            {!status && (turn.state === "failed" || turn.state === "stopped") && turn.mode !== "adapt" && <Button className="self-start" variant="ghost" size="sm" onClick={() => onReedit(turn.request)}>重新编辑</Button>}
          </section>)}
        </ScrollRegion>
      </TabsContent>
      <TabsContent value="changes" className="flex min-h-0 flex-1 flex-col">
        <ScrollRegion className="agent-log flex-1" ref={tab === "changes" ? log : undefined} role="log" label="修改记录" onScroll={event => {
          const el = event.currentTarget;
          follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 48;
        }}>
          <StatusRegion as="p" className="m-auto text-foreground-muted">{!edits.length ? (search ? "没有匹配的记录" : "还没有修改") : null}</StatusRegion>
          {edits.map(({ item, i }) => <section className="exchange" key={`edit-${i}-${!!search}`}>
            <div className="flex items-baseline gap-2"><strong className="text-foreground-intense">{item.author === "user" ? "我" : "助手"}</strong><Timestamp time={item.time} /></div>
            <p>{item.title}</p><Changes revision={item} searching={!!search} />
          </section>)}
        </ScrollRegion>
      </TabsContent>
    </Tabs>
  </section>;
}

export const AgentPanel = memo(function AgentPanel(props: AgentPanelProps) {
  const { conversation, open, setOpen, historyButtonRef, scope, pinned, unpin, focusRequest, status, stream, live, stop, submit, resetKey } = props;
  const [prompt, setPrompt] = useState("");
  const dockRef = useRef<HTMLElement>(null);
  const historyRef = useRef<HTMLElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const running = Boolean(status);
  const latest = conversation.at(-1);
  const wasRunning = useRef(false);
  const wasOpen = useRef(false);
  const autoOpenedRef = useRef(false);
  const dismissHistory = useCallback(() => {
    setOpen(false);
    historyButtonRef.current?.focus({ preventScroll: true });
  }, [setOpen, historyButtonRef]);
  const reedit = useCallback((request: string) => {
    setPrompt(request);
    setOpen(false);
    box.current?.focus({ preventScroll: true });
  }, [setOpen]);
  useEffect(() => {
    if (!resetKey) return;
    setPrompt("");
  }, [resetKey]);
  useEffect(() => {
    if (!focusRequest) return;
    setOpen(false);
    box.current?.focus({ preventScroll: true });
  }, [focusRequest, setOpen]);
  useEffect(() => {
    if (wasRunning.current && !running && (latest?.state === "failed" || latest?.mode === "ask")) {
      autoOpenedRef.current = true;
      setOpen(true);
    }
    wasRunning.current = running;
  }, [running, latest, setOpen]);
  useEffect(() => {
    if (!wasOpen.current && open) {
      const autoOpened = autoOpenedRef.current;
      autoOpenedRef.current = false;
      if (!autoOpened || document.activeElement !== box.current) {
        historyRef.current?.focus({ preventScroll: true });
      }
    }
    wasOpen.current = open;
  }, [open]);
  useEffect(() => {
    if (!open) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      dismissHistory();
    }
    function onFocusIn(event: FocusEvent) {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (dockRef.current?.contains(target)) return;
      if (historyButtonRef.current?.contains(target)) return;
      setOpen(false);
    }
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("focusin", onFocusIn);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("focusin", onFocusIn);
    };
  }, [open, dismissHistory, setOpen, historyButtonRef]);
  return <footer ref={dockRef} className="agent-dock" aria-label="编剧助手" data-running={running || undefined}
    onKeyDown={event => {
      if (event.key === "Escape" && !open && pinned) {
        event.preventDefault();
        event.stopPropagation();
        unpin();
      }
    }}>
    <div className="agent-column">
      {open && <History {...props} historyRef={historyRef} onDismiss={dismissHistory} onReedit={reedit} />}
      {running && !open && <Activity status={status} stream={stream} live={live} pinned={pinned} />}
      {pinned && !running && <div className="agent-anchor" data-pinned>
        <Quote className="size-3.5 shrink-0" /><span className="agent-context" title={scope}>{scope}</span>
        <Button className="ms-auto" aria-label="取消引用" type="button" size="icon-sm" variant="ghost" onClick={unpin}><X /></Button>
      </div>}
      {pinned?.excerpt && !running && <ScrollRegion as="blockquote" className="agent-excerpt" label="已引用原文">{pinned.excerpt}</ScrollRegion>}
      <GradientGlow reveal={running} blur="md" from="var(--chart-1)" via="var(--chart-4)" to="var(--print)" className="composer-glow rounded-2xl">
        <BorderBeam className="rounded-2xl" reveal={running} color="var(--chart-4)" length={27} thickness={2} speed={3}>
          <form className="agent-composer" onSubmit={event => {
            event.preventDefault();
            const instruction = prompt.trim();
            if (!running && instruction && submit({ kind: "auto", instruction })) setPrompt("");
          }}>
            <div className="flex items-end gap-1">
              <Textarea aria-label="发给编剧助手" ref={box} className="field-sizing-content min-w-0 flex-1" name="prompt" rows={1} value={prompt}
                autoComplete="off" onChange={event => setPrompt(event.target.value)}
                placeholder={running ? "可以先写下下一条要求…" : pinned ? "这里想怎么改？" : "提问、改编，或选中文字交给助手…"}
                onKeyDown={event => {
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault(); event.currentTarget.form?.requestSubmit();
                  }
                }} />
              {running ? <Button key="stop" size="icon-sm" type="button" aria-label="停止" title="停止" onClick={stop}><PlayerStopFilled /></Button>
                : prompt.trim() && <Button key="send" type="submit" size="icon-sm" aria-label="发送" title="发送"><ArrowUp /></Button>}
            </div>
          </form>
        </BorderBeam>
      </GradientGlow>
    </div>
  </footer>;
});

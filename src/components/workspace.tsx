"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@appica/ui-react/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@appica/ui-react/dialog";
import { BookUpload, X } from "@appica/icons-react";
import { useAgent, type AgentRequest } from "../features/workspace/agent";
import { blankWorkspaceFormValues, draftFromScript, type WorkspaceFormValues } from "../features/workspace/form";
import { mapDraftToGenerateRequest } from "../features/workspace/mapper";
import { recordChange } from "../features/workspace/revisions";
import { createWorkspaceSaver, readWorkspace, type Snapshot } from "../features/workspace/storage";
import { downloadTextFile } from "../lib/download";
import { getErrorMessage } from "../lib/format";
import { screenplayToToml, tomlToScreenplay } from "../lib/formats";
import { parseManuscript } from "../lib/manuscript";
import type { ScreenplayDocument } from "../types/screenplay";
import type { AgentTarget } from "../types/api";
import { DirectionContext, SelectionAction } from "./direct-edit";
import { AgentPanel } from "./agent-panel";
import { IntakeStage } from "./intake-stage";
import { LiveStage } from "./live-stage";
import { StudioHeader } from "./studio-header";
import type { StudioTab } from "./result-panel";

const BookReader = dynamic(() => import("./book-reader").then(m => m.BookReader), { loading: () => <p className="m-auto" role="status">正在排版…</p> });
const ResultPanel = dynamic(() => import("./result-panel").then(m => m.ResultPanel));
const SourceDrawer = dynamic(() => import("./source-drawer").then(m => m.SourceDrawer));
const HISTORY_PANEL_ID = "agent-history-panel";
const initial: Snapshot = {
  draft: blankWorkspaceFormValues, document: null, original: null, rawEdit: null,
  chapter: 1, scene: null, reading: false, conversation: [], revisions: [], undo: null,
};

export function Workspace() {
  const [data, setData] = useState(initial);
  const { draft, document: script, original, rawEdit, chapter, scene, conversation } = data;
  const [view, setView] = useState<StudioTab>("source");
  const [dialog, setDialog] = useState<"source" | "settings" | null>(null);
  const [confirm, setConfirm] = useState<{ label: string; run: () => void } | null>(null);
  const [ready, setReady] = useState(false);
  const [saved, setSaved] = useState<"idle" | "saved" | "failed">("idle");
  const [error, setError] = useState("");
  const [textError, setTextError] = useState("");
  const [promptReset, setPromptReset] = useState(0);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [quote, setQuote] = useState("");
  const [pin, setPin] = useState<AgentTarget>();
  const [graph, setGraph] = useState<AgentTarget>();
  const [focusRequest, setFocusRequest] = useState(0);
  const aim = useCallback((target: AgentTarget) => {
    setPin(target);
    setFocusRequest(value => value + 1);
  }, []);
  const [dragging, setDragging] = useState(false);
  const mountedRef = useRef(true);
  const wasRunning = useRef(false);
  const [saver] = useState(() => createWorkspaceSaver({
    onStatus: status => {
      if (mountedRef.current) setSaved(status);
    },
  }));
  const files = useRef<HTMLInputElement>(null);
  const historyButtonRef = useRef<HTMLButtonElement>(null);
  const showScene = useCallback((id: string) => {
    setView("script");
    setData(prev => ({ ...prev, scene: id, reading: false }));
  }, []);
  const { run, status, touched, reading, stream, live, stop } = useAgent(setData, showScene);
  const running = Boolean(status);
  const writing = running && conversation.at(-1)?.mode !== "ask";
  const manuscript = useMemo(() => parseManuscript(draft.rawText), [draft.rawText]);
  const chapters = script?.source.chapters;
  const book = useMemo(() => {
    const raw = manuscript.chapters[0]?.content;
    if (manuscript.indexed || !raw || !chapters?.length || !chapters.every(c => c.start != null && c.end != null && c.end <= raw.length)) return manuscript;
    return { ...manuscript, indexed: true, chapters: chapters.map(c => ({ ...c, content: raw.slice(c.start, c.end).trim() })) };
  }, [manuscript, chapters]);
  const hasSource = book.chapters.length > 0 && (data.reading || Boolean(script));
  const active = hasSource || Boolean(script);
  const title = draft.title.trim() || book.title || script?.source.title || "未命名作品";
  const covered = useMemo(() => new Set(script?.scenes.flatMap(s => s.source_chapters)), [script?.scenes]);
  const reviews = useMemo(() => new Map(chapters?.filter(c => c.adaptation === null && !covered.has(c.index)).map(c => [c.index, c.review_note])), [chapters, covered]);
  const unprocessed = book.chapters.filter(c => !covered.has(c.index) && !reviews.has(c.index)).length;
  const linked = view === "source" && script?.scenes.find(s => s.source_chapters.includes(chapter));
  const selected = script?.scenes.find(s => s.id === scene) ?? script?.scenes[0];
  const sourceLabel = book.chapters[chapter - 1]?.title ?? title;
  const selectedId = selected?.id;
  const selectedTitle = selected?.title;
  const context = useMemo<AgentTarget>(() => (
    view === "source" ? { kind: "source", label: sourceLabel }
      : view === "script" && selectedId !== undefined ? { kind: "scene", id: selectedId, label: `场景 · ${selectedTitle ?? ""}` }
      : view === "graph" ? graph ?? { kind: "project", label: "关系图谱" }
      : { kind: "text", label: "整份剧本" }
  ), [view, sourceLabel, selectedId, selectedTitle, graph]);
  const target = pin ?? context;
  const direction = useMemo(
    () => ({ aim, target, running, reading, live }),
    [aim, target, running, reading, live],
  );
  const text = useMemo(
    () => (view === "text" && script ? rawEdit ?? screenplayToToml(script) : ""),
    [view, rawEdit, script],
  );

  useEffect(() => {
    let mounted = true;
    readWorkspace().then(stored => {
      if (!mounted || !stored) return;
      setData(stored);
      if (!stored.reading && stored.document) setView("script");
      if (stored.rawEdit != null) {
        try { tomlToScreenplay(stored.rawEdit); }
        catch (e) { setTextError(getErrorMessage(e)); setView("text"); }
      }
    }).catch(() => { if (mounted) setSaved("failed"); })
      .finally(() => { if (mounted) setReady(true); });
    return () => { mounted = false; };
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const onPageHide = () => { void saver.flush(); };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      mountedRef.current = false;
      window.removeEventListener("pagehide", onPageHide);
      saver.dispose();
    };
  }, [saver]);

  useEffect(() => {
    const stopped = wasRunning.current && !running;
    wasRunning.current = running;
    if (!ready || (data === initial && !saver.hasSaved())) return;
    saver.schedule(data, { streaming: running });
    if (stopped) void saver.flush();
  }, [data, ready, running, saver]);

  const navigate = useCallback((next: StudioTab) => {
    live.follow(false);
    if (textError && next !== "text") { setError("请先修正剧本文本中的错误，或恢复初稿。"); return; }
    setError("");
    setQuote("");
    setPin(undefined);
    if (next !== "graph") setGraph(undefined);
    setView(next);
    setData(prev => ({ ...prev, reading: next === "source" }));
  }, [live, textError]);

  const replace = useCallback((next: Snapshot) => {
    setData(next);
    setError("");
    setTextError("");
    setPromptReset(value => value + 1);
    setPin(undefined);
    setGraph(undefined);
    setQuote("");
    setHistoryOpen(false);
    setView(next.reading || !next.document ? "source" : "script");
    live.follow(false);
    setDialog(null);
    setConfirm(null);
  }, [live]);

  const loadFile = useCallback(async (file: File) => {
    try {
      const scriptFile = /\.toml$/i.test(file.name);
      if (!scriptFile && !/\.(txt|md)$/i.test(file.name) && file.type !== "text/plain") throw new Error("请选择小说文本或导出的剧本文件。");
      const text = await file.text();
      if (!text.trim()) throw new Error("文件是空的，请换一份原文。");
      if (scriptFile) {
        const doc = tomlToScreenplay(text);
        replace({ ...initial, draft: draftFromScript(doc), document: doc, original: doc, rawEdit: text, scene: doc.scenes[0]?.id ?? null });
      } else {
        const source = parseManuscript(text);
        if (!source.words) throw new Error("没有找到小说正文。");
        const draft = { ...blankWorkspaceFormValues, rawText: text, title: source.title || file.name.replace(/\.[^.]+$/, ""), author: source.author };
        replace({ ...initial, draft, reading: true });
      }
    } catch (e) {
      setError(/\.toml$/i.test(file.name) ? `无法打开「${file.name}」，请检查剧本文件是否完整。` : getErrorMessage(e));
    }
  }, [replace]);

  const importFiles = useCallback((list: FileList) => {
    if (!ready || running) { setError("请等待当前操作结束，或先停止任务。"); return; }
    if (list.length !== 1) { setError("请拖入一份小说原文或剧本文件。"); return; }
    const file = list[0];
    if (script || draft.rawText.trim()) setConfirm({ label: `打开「${file.name}」并替换当前作品`, run: () => void loadFile(file) });
    else void loadFile(file);
  }, [ready, running, draft.rawText, script, loadFile]);

  useEffect(() => {
    let depth = 0;
    function enter(e: DragEvent) {
      if (!e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault(); depth++; setDragging(true);
    }
    function over(e: DragEvent) {
      if (!e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault(); e.dataTransfer.dropEffect = "copy";
    }
    function leave(e: DragEvent) {
      if (!e.dataTransfer?.types.includes("Files")) return;
      if (--depth <= 0) { depth = 0; setDragging(false); }
    }
    function drop(e: DragEvent) {
      if (!e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault(); depth = 0; setDragging(false); importFiles(e.dataTransfer.files);
    }
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragover", over);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragover", over);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop);
    };
  }, [importFiles]);

  const edit = useCallback((title: string, patch: Partial<Snapshot>) => {
    const time = Date.now();
    setData(prev => recordChange(prev, { ...prev, ...patch, undo: null }, { author: "user", title, time }));
  }, []);

  function changeDraft(next: WorkspaceFormValues) {
    setDialog(null);
    if (textError) { setError("请先修正剧本文本中的错误。"); return; }
    const changed = next.rawText !== draft.rawText;
    const nextBook = changed ? parseManuscript(next.rawText) : book;
    if (changed && !nextBook.words) { setError("没有找到小说正文。"); return; }
    if (changed && script && script.source.chapters.length !== nextBook.chapters.length) {
      setConfirm({ label: "章节数量已变化，更新原文并清除旧剧本", run: () => {
        edit("重新划分原文", { draft: next, chapter: 1, reading: true, document: null, original: null, scene: null, rawEdit: null });
        navigate("source");
      } });
      return;
    }
    setError("");
    setPin(undefined);
    const { source, adaptation } = mapDraftToGenerateRequest(next, nextBook);
    const document = script ? { ...script, source: { ...script.source, title: source.title, author: source.author || undefined },
      adaptation: { ...adaptation, audience: adaptation.audience || undefined, notes: adaptation.notes.length || script.adaptation.notes ? adaptation.notes : undefined } } : null;
    if (changed && document) {
      const texts = nextBook.chapters.map(c => c.content.replace(/\s/g, ""));
      document.source.chapters = document.source.chapters.map(({ start, end, ...c }, i) => ({ ...c, title: nextBook.chapters[i].title }));
      document.scenes = document.scenes.map(s => s.evidence && !texts[s.evidence.chapter_index - 1]?.includes(s.evidence.quote.replace(/\s/g, ""))
        ? { ...s, evidence: null } : s);
    }
    edit(changed ? "编辑原文" : "修改改编设定", { draft: next, document, chapter: Math.min(chapter, nextBook.chapters.length) || 1, rawEdit: null });
  }

  const submit = useCallback((request: AgentRequest): boolean => {
    if (running) return false;
    if (textError) { setError("请先修正剧本文本中的错误。"); return false; }
    const payload = mapDraftToGenerateRequest(draft, book);
    if (view === "source" && request.kind === "adapt") void import("./result-panel");
    const whole = request.kind === "adapt" && !request.chapter;
    const focus = request.kind === "adapt" ? request.chapter : view === "source" ? chapter : undefined;
    payload.context = {
      chapter: focus, scene: request.kind !== "adapt" && (target.kind === "beat" || target.kind === "scene") ? target.id : undefined,
      target: request.kind === "adapt" ? undefined : target,
      conversation, revisions: data.revisions,
    };
    setHistoryOpen(false);
    setError("");
    const scope = request.kind === "adapt" ? whole ? title : context.label : target.label;
    void run(data, payload, request, scope).then(done => { if (done) setPin(undefined); });
    return true;
  }, [running, textError, draft, book, view, chapter, target, conversation, data, title, context.label, run]);

  const inspect = useCallback((id?: string) => {
    if (textError) { setError("请先修正剧本文本中的错误。"); return; }
    navigate("script");
    if (id) setData(prev => ({ ...prev, scene: id }));
  }, [textError, navigate]);

  const readChapter = useCallback((index: number, quote = "") => {
    if (textError) { setError("请先修正剧本文本中的错误。"); return; }
    navigate("source");
    setQuote(quote);
    setData(prev => ({ ...prev, chapter: book.chapters[index - 1] ? index : 1 }));
  }, [textError, navigate, book.chapters]);

  const undo = useCallback(() => {
    const before = data.undo;
    if (!before || running) return;
    const { document, original, rawEdit, turn } = before;
    setPin(undefined);
    setGraph(undefined);
    const reading = !document || view === "source";
    if (reading) setView("source");
    edit("撤回助手改动", { document, original, rawEdit, reading, draft: before.draft ?? draft,
      scene: document?.scenes.find(s => s.id === scene)?.id ?? document?.scenes[0]?.id ?? null,
      conversation: conversation.map((t, i) => i === turn ? { ...t, state: "reverted" } : t),
    });
    setHistoryOpen(false);
  }, [data.undo, running, view, edit, draft, scene, conversation]);

  const updateText = useCallback((value: string) => {
    setPin(undefined);
    try {
      const next = tomlToScreenplay(value);
      edit("编辑剧本文本", { document: next, draft: draftFromScript(next, draft.rawText), rawEdit: value });
      setTextError(""); setError("");
    } catch (e) {
      edit("编辑剧本文本", { rawEdit: value });
      setTextError(getErrorMessage(e));
    }
  }, [edit, draft.rawText]);

  const changeScript = useCallback((document: ScreenplayDocument) => {
    if (writing) { setError("助手正在写入剧本。请先停止任务再手动修改。"); return; }
    setPin(undefined);
    if (reviews.size) {
      const linked = new Set(document.scenes.flatMap(s => s.source_chapters));
      document = { ...document, source: { ...document.source, chapters: document.source.chapters.map(c => {
        if (c.adaptation !== null || !linked.has(c.index)) return c;
        const { adaptation, review_note, ...resolved } = c;
        return resolved;
      }) } };
    }
    edit(view === "graph" ? "编辑关系图谱" : "编辑场景", { document, rawEdit: null });
  }, [writing, reviews, edit, view]);

  const exportScript = useCallback(() => {
    if (textError) { setError("请先修正剧本文本中的错误。"); return; }
    if (script) downloadTextFile(`${script.source.title.replace(/[\\/:*?"<>|]+/g, "-") || "剧本"}.toml`, rawEdit ?? screenplayToToml(script));
  }, [textError, script, rawEdit]);

  const unpin = useCallback(() => setPin(undefined), []);
  const open = useCallback(() => files.current?.click(), []);
  const handleNew = useCallback(() => {
    setConfirm({ label: "清空当前作品并新建", run: () => replace({ ...initial }) });
  }, [replace]);
  const handleHistory = useCallback(() => setHistoryOpen(value => !value), []);
  const canAdaptChapter = hasSource && book.indexed && view === "source" && !linked && (book.chapters.length > 1 || reviews.has(chapter));
  const handleAdaptChapter = useMemo(
    () => (canAdaptChapter ? () => { submit({ kind: "adapt", chapter }); } : undefined),
    [canAdaptChapter, submit, chapter],
  );
  const canAdaptBook = hasSource && unprocessed > 0;
  const handleAdaptBook = useMemo(
    () => (canAdaptBook ? () => { submit({ kind: "adapt" }); } : undefined),
    [canAdaptBook, submit],
  );
  const linkedId = linked ? linked.id : undefined;
  const handleLinked = useMemo(
    () => (linkedId ? () => inspect(linkedId) : undefined),
    [linkedId, inspect],
  );
  const handleReset = useCallback(() => {
    if (original) setConfirm({ label: "恢复初稿", run: () => {
      edit("恢复初稿", { draft: draftFromScript(original, draft.rawText), document: original, rawEdit: null, reading: false, scene: original.scenes[0]?.id ?? null });
      setTextError(""); setError(""); setPin(undefined); setGraph(undefined); setView("script");
    } });
  }, [original, edit, draft.rawText]);
  const handleSettings = useCallback(() => setDialog("settings"), []);
  const handleSource = useCallback(() => setDialog("source"), []);
  const handleChapterIndex = useCallback((nextChapter: number) => {
    live.follow(false);
    setPin(undefined);
    setData(prev => ({ ...prev, chapter: nextChapter }));
  }, [live]);
  const handleGraph = useCallback((next?: AgentTarget) => {
    setPin(undefined);
    setGraph(next);
  }, []);
  const handleSelectScene = useCallback((nextScene: string | null) => {
    live.follow(false);
    setPin(undefined);
    setData(prev => ({ ...prev, scene: nextScene }));
  }, [live]);

  const panel = <AgentPanel conversation={conversation} revisions={data.revisions} doc={script} stream={stream} live={live}
    scope={target.label} pinned={pin} unpin={unpin} focusRequest={focusRequest}
    status={status} submit={submit} open={historyOpen} setOpen={setHistoryOpen} historyPanelId={HISTORY_PANEL_ID}
    historyButtonRef={historyButtonRef} resetKey={promptReset}
    undoTurn={data.undo?.turn} undo={undo} stop={stop} inspect={inspect} />;
  return <DirectionContext.Provider value={direction}>
    <div className="studio-shell" data-busy={running || undefined} data-view={active ? view : "intake"}>
    <input hidden ref={files} type="file" accept=".txt,.md,.toml,text/plain" onChange={e => { if (e.target.files?.length) importFiles(e.target.files); e.target.value = ""; }} />
    <StudioHeader title={active ? title : ""} active={view} hasSource={hasSource} hasScript={Boolean(script)} hasOriginal={Boolean(original)}
      saved={saved} running={running} onTab={navigate} onExport={exportScript} onOpen={open}
      onNew={handleNew}
      historyOpen={historyOpen} historyPanelId={HISTORY_PANEL_ID} historyButtonRef={historyButtonRef}
      onHistory={handleHistory}
      onChapter={handleAdaptChapter}
      onBook={handleAdaptBook}
      onLinked={handleLinked} resuming={!!(covered.size || reviews.size)}
      onReset={handleReset}
      onSettings={handleSettings} onSource={handleSource} />
    {error && <div className="flex items-center justify-center gap-3 bg-error-subtle px-4 py-2 text-sm text-error-emphasis" role="alert">{error}<Button aria-label="关闭提示" size="icon-sm" onClick={() => setError("")} variant="ghost"><X /></Button></div>}
    <div className="workbench">
      <LiveStage live={live} chapters={book.chapters}>
        {!active ? <IntakeStage ready={ready} text={draft.rawText}
          onText={rawText => { setError(""); setData(prev => ({ ...prev, draft: { ...prev.draft, rawText } })); }}
          onRead={rawText => {
            const source = rawText === draft.rawText ? book : parseManuscript(rawText);
            if (!source.words) { setError("请先粘贴原文或打开小说文件。"); return; }
            setData(prev => ({ ...prev, draft: { ...prev.draft, rawText, title: draft.title || source.title, author: draft.author || source.author } }));
            navigate("source");
          }} />
        : view === "source" && hasSource ? <BookReader book={book} title={title} author={draft.author || book.author} index={chapter} quote={quote}
          reviews={reviews} covered={covered} onIndex={handleChapterIndex} />
        : script && <ResultPanel active={view} onTab={navigate} screenplay={script} selected={scene} chapter={chapter}
          onGraph={handleGraph} onSelect={handleSelectScene} onReadChapter={hasSource ? readChapter : undefined}
          text={text} textError={textError} onText={updateText} writing={writing} touched={touched} onChange={changeScript} />}
      </LiveStage>
      {active && <SelectionAction raw={draft.rawText} book={book} chapter={chapter} scope={context} />}
      {active && panel}
    </div>
    {dialog && <SourceDrawer draft={draft} mode={dialog} onClose={() => setDialog(null)} onSave={changeDraft} />}
    {confirm && <Dialog open onOpenChange={open => { if (!open) setConfirm(null); }}>
      <DialogContent className="max-w-sm" closeLabel="关闭">
        <DialogHeader><DialogTitle>{confirm.label}？</DialogTitle><DialogDescription>当前工作区的内容会被替换。需要保留时，请先导出剧本。</DialogDescription></DialogHeader>
        <DialogFooter><Button variant="ghost" onClick={() => setConfirm(null)}>取消</Button><Button onClick={() => { confirm.run(); setConfirm(null); }}>确定</Button></DialogFooter>
      </DialogContent>
    </Dialog>}
    {dragging && <div className="drop-cover" role="status"><BookUpload className="size-10" />松开以打开文件</div>}
    </div>
  </DirectionContext.Provider>;
}

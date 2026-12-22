"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "@appica/ui-react/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@appica/ui-react/dialog";
import { BookUpload, X } from "@appica/icons-react";
import { useAgent, type AgentRequest } from "../features/workspace/agent";
import { blankWorkspaceFormValues, draftFromScript, type WorkspaceFormValues } from "../features/workspace/form";
import { mapDraftToGenerateRequest } from "../features/workspace/mapper";
import { recordChange } from "../features/workspace/revisions";
import { readWorkspace, saveWorkspace, type Snapshot } from "../features/workspace/storage";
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
const RAW_TEXT_DEBOUNCE_MS = 250;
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
  const [pendingText, setPendingText] = useState<string | null>(null);
  const [prompt, setPrompt] = useState("");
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
  const lastSaved = useRef<Snapshot | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const dataRef = useRef<Snapshot>(data);
  const textErrorRef = useRef(textError);
  const pendingTextRef = useRef<string | null>(null);
  const textTimerRef = useRef<number | null>(null);
  const files = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    dataRef.current = data;
  }, [data]);

  useLayoutEffect(() => {
    textErrorRef.current = textError;
  }, [textError]);

  const cancelPendingText = useCallback(() => {
    if (textTimerRef.current !== null) {
      window.clearTimeout(textTimerRef.current);
      textTimerRef.current = null;
    }
    pendingTextRef.current = null;
    setPendingText(null);
  }, []);

  const flushPendingText = useCallback(() => {
    if (textTimerRef.current !== null) {
      window.clearTimeout(textTimerRef.current);
      textTimerRef.current = null;
    }
    const value = pendingTextRef.current;
    if (value === null) {
      return { snapshot: dataRef.current, textError: textErrorRef.current };
    }
    pendingTextRef.current = null;
    setPendingText(null);
    const current = dataRef.current;
    const time = Date.now();
    try {
      const parsed = tomlToScreenplay(value);
      const next = recordChange(
        current,
        { ...current, document: parsed, draft: draftFromScript(parsed, current.draft.rawText), rawEdit: value, undo: null },
        { author: "user", title: "编辑剧本文本", time },
      );
      dataRef.current = next;
      textErrorRef.current = "";
      setData(next);
      setTextError("");
      setError("");
      return { snapshot: next, textError: "" };
    } catch (e) {
      const message = getErrorMessage(e);
      const next = recordChange(
        current,
        { ...current, rawEdit: value, undo: null },
        { author: "user", title: "编辑剧本文本", time },
      );
      dataRef.current = next;
      textErrorRef.current = message;
      setData(next);
      setTextError(message);
      return { snapshot: next, textError: message };
    }
  }, []);

  useEffect(() => () => {
    if (textTimerRef.current !== null) {
      window.clearTimeout(textTimerRef.current);
      textTimerRef.current = null;
    }
  }, []);
  const { run, status, touched, reading, stream, live, stop } = useAgent(setData, id => {
    setView("script");
    setData(prev => ({ ...prev, scene: id, reading: false }));
  });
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
  const context: AgentTarget = view === "source" ? { kind: "source", label: book.chapters[chapter - 1]?.title ?? title }
    : view === "script" && selected ? { kind: "scene", id: selected.id, label: `场景 · ${selected.title}` }
    : view === "graph" ? graph ?? { kind: "project", label: "关系图谱" } : { kind: "text", label: "整份剧本" };
  const target = pin ?? context;

  useEffect(() => {
    let mounted = true;
    readWorkspace().then(stored => {
      if (!mounted || !stored) return;
      setData(stored);
      if (!stored.reading && stored.document) setView("script");
      if (stored.rawEdit != null) {
        try { tomlToScreenplay(stored.rawEdit); }
        catch (e) {
          const message = getErrorMessage(e);
          textErrorRef.current = message;
          setTextError(message);
          setView("text");
        }
      }
    }).catch(() => { if (mounted) setSaved("failed"); })
      .finally(() => { if (mounted) setReady(true); });
    return () => { mounted = false; };
  }, []);

  useEffect(() => {
    if (!ready || data === initial && !lastSaved.current) return;
    let active = true;
    const save = () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      void saveWorkspace(data, lastSaved.current).then(() => {
        lastSaved.current = data;
        if (active) setSaved("saved");
      }).catch(() => { if (active) setSaved("failed"); });
    };
    setSaved("idle");
    saveTimerRef.current = window.setTimeout(save, running ? 0 : 180);
    return () => {
      active = false;
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, [data, ready, running]);

  useEffect(() => {
    if (!ready) return;
    const onPageHide = () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      const { snapshot } = flushPendingText();
      if (snapshot === initial && !lastSaved.current) return;
      if (snapshot === lastSaved.current) return;
      void saveWorkspace(snapshot, lastSaved.current).then(() => {
        lastSaved.current = snapshot;
      });
    };
    window.addEventListener("pagehide", onPageHide);
    return () => { window.removeEventListener("pagehide", onPageHide); };
  }, [ready, flushPendingText]);

  function navigate(next: StudioTab) {
    const { textError: currentTextError } = flushPendingText();
    live.follow(false);
    if (currentTextError && next !== "text") { setError("请先修正剧本文本中的错误，或恢复初稿。"); return; }
    setError("");
    setQuote("");
    setPin(undefined);
    if (next !== "graph") setGraph(undefined);
    setView(next);
    setData(prev => ({ ...prev, reading: next === "source" }));
  }

  const replace = useCallback((next: Snapshot) => {
    cancelPendingText();
    textErrorRef.current = "";
    dataRef.current = next;
    setData(next);
    setError("");
    setTextError("");
    setPrompt("");
    setPin(undefined);
    setGraph(undefined);
    setQuote("");
    setHistoryOpen(false);
    setView(next.reading || !next.document ? "source" : "script");
    live.follow(false);
    setDialog(null);
    setConfirm(null);
  }, [live, cancelPendingText]);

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

  function edit(title: string, patch: Partial<Snapshot>) {
    const time = Date.now();
    setData(prev => recordChange(prev, { ...prev, ...patch, undo: null }, { author: "user", title, time }));
  }

  function changeDraft(next: WorkspaceFormValues) {
    const { snapshot, textError: currentTextError } = flushPendingText();
    setDialog(null);
    if (currentTextError) { setError("请先修正剧本文本中的错误。"); return; }
    const currentDraft = snapshot.draft;
    const currentScript = snapshot.document;
    const currentChapter = snapshot.chapter;
    const changed = next.rawText !== currentDraft.rawText;
    const nextBook = changed ? parseManuscript(next.rawText) : book;
    if (changed && !nextBook.words) { setError("没有找到小说正文。"); return; }
    if (changed && currentScript && currentScript.source.chapters.length !== nextBook.chapters.length) {
      setConfirm({ label: "章节数量已变化，更新原文并清除旧剧本", run: () => {
        edit("重新划分原文", { draft: next, chapter: 1, reading: true, document: null, original: null, scene: null, rawEdit: null });
        navigate("source");
      } });
      return;
    }
    setError("");
    setPin(undefined);
    const { source, adaptation } = mapDraftToGenerateRequest(next, nextBook);
    const document = currentScript ? { ...currentScript, source: { ...currentScript.source, title: source.title, author: source.author || undefined },
      adaptation: { ...adaptation, audience: adaptation.audience || undefined, notes: adaptation.notes.length || currentScript.adaptation.notes ? adaptation.notes : undefined } } : null;
    if (changed && document) {
      const texts = nextBook.chapters.map(c => c.content.replace(/\s/g, ""));
      document.source.chapters = document.source.chapters.map(({ start, end, ...c }, i) => ({ ...c, title: nextBook.chapters[i].title }));
      document.scenes = document.scenes.map(s => s.evidence && !texts[s.evidence.chapter_index - 1]?.includes(s.evidence.quote.replace(/\s/g, ""))
        ? { ...s, evidence: null } : s);
    }
    edit(changed ? "编辑原文" : "修改改编设定", { draft: next, document, chapter: Math.min(currentChapter, nextBook.chapters.length) || 1, rawEdit: null });
  }

  function submit(request: AgentRequest) {
    if (running) return;
    const { snapshot, textError: currentTextError } = flushPendingText();
    if (currentTextError) { setError("请先修正剧本文本中的错误。"); return; }
    const payload = mapDraftToGenerateRequest(snapshot.draft, book);
    if (view === "source" && request.kind === "adapt") void import("./result-panel");
    const whole = request.kind === "adapt" && !request.chapter;
    const focus = request.kind === "adapt" ? request.chapter : view === "source" ? snapshot.chapter : undefined;
    payload.context = {
      chapter: focus, scene: request.kind !== "adapt" && (target.kind === "beat" || target.kind === "scene") ? target.id : undefined,
      target: request.kind === "adapt" ? undefined : target,
      conversation: snapshot.conversation, revisions: snapshot.revisions,
    };
    setHistoryOpen(false);
    setError("");
    if (request.kind !== "adapt") setPrompt("");
    const currentTitle = snapshot.draft.title.trim() || book.title || snapshot.document?.source.title || "未命名作品";
    const scope = request.kind === "adapt" ? whole ? currentTitle : context.label : target.label;
    void run(snapshot, payload, request, scope).then(done => { if (done) setPin(undefined); });
  }

  function inspect(id?: string) {
    const { textError: currentTextError } = flushPendingText();
    if (currentTextError) { setError("请先修正剧本文本中的错误。"); return; }
    navigate("script");
    if (id) setData(prev => ({ ...prev, scene: id }));
  }

  function readChapter(index: number, quote = "") {
    const { textError: currentTextError } = flushPendingText();
    if (currentTextError) { setError("请先修正剧本文本中的错误。"); return; }
    navigate("source");
    setQuote(quote);
    setData(prev => ({ ...prev, chapter: book.chapters[index - 1] ? index : 1 }));
  }

  function undo() {
    const before = data.undo;
    if (!before || running) return;
    cancelPendingText();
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
  }

  function updateText(value: string) {
    setPin(undefined);
    setSaved("idle");
    pendingTextRef.current = value;
    setPendingText(value);
    if (textTimerRef.current !== null) window.clearTimeout(textTimerRef.current);
    textTimerRef.current = window.setTimeout(() => { flushPendingText(); }, RAW_TEXT_DEBOUNCE_MS);
  }

  function changeScript(document: ScreenplayDocument) {
    if (writing) { setError("助手正在写入剧本。请先停止任务再手动修改。"); return; }
    cancelPendingText();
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
  }

  function exportScript() {
    const { snapshot, textError: currentTextError } = flushPendingText();
    if (currentTextError) { setError("请先修正剧本文本中的错误。"); return; }
    if (snapshot.document) downloadTextFile(`${snapshot.document.source.title.replace(/[\\/:*?"<>|]+/g, "-") || "剧本"}.toml`, snapshot.rawEdit ?? screenplayToToml(snapshot.document));
  }

  const panel = <AgentPanel conversation={conversation} revisions={data.revisions} doc={script} stream={stream} live={live}
    scope={target.label} pinned={pin} unpin={() => setPin(undefined)} focusRequest={focusRequest}
    status={status} submit={submit} open={historyOpen} setOpen={setHistoryOpen} prompt={prompt} onPrompt={setPrompt}
    undoTurn={data.undo?.turn} undo={undo} stop={stop} inspect={inspect} />;
  const open = () => files.current?.click();
  return <DirectionContext.Provider value={{ aim, target, running, reading, live }}>
    <div className="studio-shell" data-busy={running || undefined} data-view={active ? view : "intake"}>
    <input hidden ref={files} type="file" accept=".txt,.md,.toml,text/plain" onChange={e => { if (e.target.files?.length) importFiles(e.target.files); e.target.value = ""; }} />
    <StudioHeader title={active ? title : ""} active={view} hasSource={hasSource} hasScript={Boolean(script)} hasOriginal={Boolean(original)}
      saved={saved} running={running} onTab={navigate} onExport={exportScript} onOpen={open}
      onNew={() => setConfirm({ label: "清空当前作品并新建", run: () => replace({ ...initial }) })}
      historyOpen={historyOpen} onHistory={() => setHistoryOpen(value => !value)}
      onChapter={hasSource && book.indexed && view === "source" && !linked && (book.chapters.length > 1 || reviews.has(chapter)) ? () => submit({ kind: "adapt", chapter }) : undefined}
      onBook={hasSource && unprocessed > 0 ? () => submit({ kind: "adapt" }) : undefined}
      onLinked={linked ? () => inspect(linked.id) : undefined} resuming={!!(covered.size || reviews.size)}
      onReset={() => { if (original) setConfirm({ label: "恢复初稿", run: () => {
        cancelPendingText();
        textErrorRef.current = "";
        edit("恢复初稿", { draft: draftFromScript(original, draft.rawText), document: original, rawEdit: null, reading: false, scene: original.scenes[0]?.id ?? null });
        setTextError(""); setError(""); setPin(undefined); setGraph(undefined); setView("script");
      } }); }}
      onSettings={() => setDialog("settings")} onSource={() => setDialog("source")} />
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
          reviews={reviews} covered={covered} onIndex={chapter => { live.follow(false); setPin(undefined); setData(prev => ({ ...prev, chapter })); }} />
        : script && <ResultPanel active={view} onTab={navigate} screenplay={script} selected={scene} chapter={chapter}
          onGraph={next => { setPin(undefined); setGraph(next); }} onSelect={scene => { live.follow(false); setPin(undefined); setData(prev => ({ ...prev, scene })); }} onReadChapter={hasSource ? readChapter : undefined}
          text={view === "text" ? pendingText ?? rawEdit ?? screenplayToToml(script) : ""} textError={textError} onText={updateText} onTextBlur={() => { flushPendingText(); }} writing={writing} touched={touched} onChange={changeScript} />}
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

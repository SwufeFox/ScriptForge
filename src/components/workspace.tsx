"use client";

import dynamic from "next/dynamic";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "@appica/ui-react/button";
import { BookUpload, X } from "@appica/icons-react";
import { useAgent, type AgentRequest } from "../features/workspace/agent";
import { blankWorkspaceFormValues, draftFromScript, type WorkspaceFormValues } from "../features/workspace/form";
import { mapDraftToGenerateRequest } from "../features/workspace/mapper";
import { recordChange } from "../features/workspace/revisions";
import { createWorkspaceSaver, readWorkspaceWithBaseline, restoreDraftFromUndo, sameDraftMeta, type Snapshot } from "../features/workspace/storage";
import { downloadTextFile } from "../lib/download";
import { getErrorMessage } from "../lib/format";
import { getAuthSession, isHttpError } from "../lib/http";
import { parseManuscript, resolveWorkspaceManuscript, type Manuscript } from "../lib/manuscript";
import { createDraftController } from "../lib/use-debounced-draft";
import { useFocusRestoration } from "../lib/use-focus-restoration";
import type { ScreenplayDocument } from "../types/screenplay";
import type { AgentTarget } from "../types/api";
import { StatusRegion } from "./a11y-primitives";
import { DirectionContext } from "./direction-context";
import { IntakeStage } from "./intake-stage";
import { LiveStage } from "./live-stage";
import { StudioHeader } from "./studio-header";
import type { StudioTab } from "./result-panel";

const BookReaderLoadingContext = createContext<((loading: boolean) => void) | null>(null);

function BookReaderLoadingFallback() {
  const setLoading = useContext(BookReaderLoadingContext);
  useEffect(() => {
    setLoading?.(true);
    return () => setLoading?.(false);
  }, [setLoading]);
  return <p className="m-auto">正在排版…</p>;
}

const AgentPanel = dynamic(() => import("./agent-panel").then(m => m.AgentPanel));
const AuthDialog = dynamic(() => import("./auth-dialog").then(m => m.AuthDialog));
const BookReader = dynamic(() => import("./book-reader").then(m => m.BookReader), { loading: () => <BookReaderLoadingFallback /> });
const ConfirmDialog = dynamic(() => import("./confirm-dialog").then(m => m.ConfirmDialog));
const ResultPanel = dynamic(() => import("./result-panel").then(m => m.ResultPanel));
const SelectionAction = dynamic(() => import("./direct-edit").then(m => m.SelectionAction));
const SourceDrawer = dynamic(() => import("./source-drawer").then(m => m.SourceDrawer));

type FormatsModule = typeof import("../lib/formats");
let cachedFormats: FormatsModule | null = null;
let pendingFormats: Promise<FormatsModule> | null = null;
function loadFormats(): Promise<FormatsModule> {
  if (cachedFormats) return Promise.resolve(cachedFormats);
  if (!pendingFormats) {
    pendingFormats = import("../lib/formats")
      .then(mod => {
        cachedFormats = mod;
        return mod;
      })
      .catch(error => {
        pendingFormats = null;
        throw error;
      });
  }
  return pendingFormats;
}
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
  const [confirmMounted, setConfirmMounted] = useState(false);
  const [lastConfirmLabel, setLastConfirmLabel] = useState("");
  const { queueRestore } = useFocusRestoration();
  const focusMainContent = useCallback(
    () => document.getElementById("main-content") as HTMLElement | null,
    [],
  );
  const openConfirm = useCallback((next: { label: string; run: () => void }) => {
    setConfirmMounted(true);
    setLastConfirmLabel(next.label);
    setConfirm(next);
  }, []);
  const queueConfirmCloseRestore = useCallback(() => {
    queueRestore(
      [
        () => {
          const activeEl = document.activeElement;
          if (
            activeEl instanceof HTMLElement &&
            activeEl !== document.body &&
            activeEl.isConnected &&
            !activeEl.closest('[role="dialog"]')
          ) {
            return activeEl;
          }
          return null;
        },
        focusMainContent,
      ],
      { deferFrames: 2 },
    );
  }, [queueRestore, focusMainContent]);
  const handleCancelConfirm = useCallback(() => {
    queueConfirmCloseRestore();
    setConfirm(null);
  }, [queueConfirmCloseRestore]);
  const handleConfirmAction = useCallback(() => {
    const action = confirm?.run;
    queueConfirmCloseRestore();
    setConfirm(null);
    action?.();
  }, [confirm, queueConfirmCloseRestore]);
  const [ready, setReady] = useState(false);
  const [bookReaderLoading, setBookReaderLoading] = useState(false);
  const [saved, setSaved] = useState<"idle" | "saved" | "failed">("idle");
  const [error, setError] = useState("");
  const [textError, setTextError] = useState("");
  const [authStatus, setAuthStatus] = useState<{ authenticated: boolean | null; configured: boolean }>({
    authenticated: null,
    configured: true,
  });
  const [authOpen, setAuthOpen] = useState(false);
  const [authReason, setAuthReason] = useState("");
  const [formats, setFormats] = useState<FormatsModule | null>(() => cachedFormats);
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
  const readyRef = useRef(ready);
  const [saver] = useState(() => createWorkspaceSaver({
    onStatus: status => {
      if (mountedRef.current) setSaved(status);
    },
  }));
  const [intakeDrafts] = useState(() => createDraftController());
  const [scriptDrafts] = useState(() => createDraftController());
  const dataRef = useRef<Snapshot>(data);
  const errorRef = useRef(error);
  const textErrorRef = useRef(textError);
  const workspaceEpochRef = useRef(0);
  const parsedManuscriptRef = useRef<{ rawText: string; manuscript: Manuscript } | null>(null);
  const files = useRef<HTMLInputElement>(null);
  const historyButtonRef = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    readyRef.current = ready;
  }, [ready]);

  useLayoutEffect(() => {
    dataRef.current = data;
  }, [data]);

  useLayoutEffect(() => {
    errorRef.current = error;
  }, [error]);

  useLayoutEffect(() => {
    textErrorRef.current = textError;
  }, [textError]);

  const clearError = useCallback(() => {
    if (!errorRef.current) return;
    errorRef.current = "";
    setError("");
  }, []);

  const commitText = useCallback((value: string) => {
    setPin(undefined);
    const commitEpoch = ++workspaceEpochRef.current;
    const applyCommit = (loadedFormats: FormatsModule) => {
      const current = dataRef.current;
      const previousText = current.rawEdit ?? (current.document ? loadedFormats.screenplayToToml(current.document) : undefined);
      const time = Date.now();
      try {
        const parsed = loadedFormats.tomlToScreenplay(value);
        const nextMetaDraft = draftFromScript(parsed, current.draft.rawText);
        const nextDraft = sameDraftMeta(nextMetaDraft, current.draft) ? current.draft : nextMetaDraft;
        const next = recordChange(
          current,
          { ...current, document: parsed, draft: nextDraft, rawEdit: value, undo: null },
          { author: "user", title: "编辑剧本文本", time },
          previousText,
        );
        dataRef.current = next;
        textErrorRef.current = "";
        setData(next);
        setTextError("");
        setError("");
      } catch (e) {
        const message = getErrorMessage(e);
        const next = recordChange(
          current,
          { ...current, rawEdit: value, undo: null },
          { author: "user", title: "编辑剧本文本", time },
          previousText,
        );
        dataRef.current = next;
        textErrorRef.current = message;
        setData(next);
        setTextError(message);
      }
    };
    if (cachedFormats) {
      applyCommit(cachedFormats);
      return;
    }
    void loadFormats().then(mod => {
      if (!mountedRef.current || workspaceEpochRef.current !== commitEpoch) return;
      setFormats(mod);
      applyCommit(mod);
    }).catch(e => {
      if (mountedRef.current && workspaceEpochRef.current === commitEpoch) {
        setError(getErrorMessage(e));
      }
    });
  }, []);

  const flushPendingText = useCallback(() => {
    intakeDrafts.flushAll();
    scriptDrafts.flushAll();
    return { snapshot: dataRef.current, textError: textErrorRef.current };
  }, [intakeDrafts, scriptDrafts]);

  const handleAgentError = useCallback((err: unknown) => {
    if (!isHttpError(err)) return;
    if (err.status === 401) {
      setAuthStatus(prev => ({ ...prev, authenticated: false }));
      setAuthReason(err.message);
      setAuthOpen(true);
      setError(err.message);
      return;
    }
    if (err.status === 403 || err.status === 415 || err.status === 429) {
      setError(err.message);
    }
  }, []);
  const showScene = useCallback((id: string) => {
    scriptDrafts.flushAll();
    setView("script");
    setData(prev => ({ ...prev, scene: id, reading: false }));
  }, [scriptDrafts]);
  const { run, status, touched, reading, stream, live, stop } = useAgent(setData, showScene, handleAgentError);
  const running = Boolean(status);
  const writing = running && conversation.at(-1)?.mode !== "ask";
  const shouldParseManuscript = data.reading || Boolean(script);
  const manuscript = useMemo(() => {
    if (!shouldParseManuscript) return resolveWorkspaceManuscript(draft.rawText, false);
    if (parsedManuscriptRef.current?.rawText === draft.rawText) {
      return parsedManuscriptRef.current.manuscript;
    }
    const parsed = resolveWorkspaceManuscript(draft.rawText, true);
    parsedManuscriptRef.current = { rawText: draft.rawText, manuscript: parsed };
    return parsed;
  }, [shouldParseManuscript, draft.rawText]);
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
  const reviewsRef = useRef(reviews);
  useLayoutEffect(() => {
    reviewsRef.current = reviews;
  }, [reviews]);
  const unprocessed = useMemo(
    () => book.chapters.filter(c => !covered.has(c.index) && !reviews.has(c.index)).length,
    [book.chapters, covered, reviews],
  );
  const linked = useMemo(
    () => (view === "source" ? script?.scenes.find(s => s.source_chapters.includes(chapter)) : undefined),
    [view, script?.scenes, chapter],
  );
  const selected = useMemo(
    () => script?.scenes.find(s => s.id === scene) ?? script?.scenes[0],
    [script?.scenes, scene],
  );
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
  const baseText = useMemo(
    () => (view === "text" && script ? rawEdit ?? (formats ? formats.screenplayToToml(script) : "") : ""),
    [view, rawEdit, script, formats],
  );

  useEffect(() => {
    if (view !== "text" || formats) return;
    let cancelled = false;
    void loadFormats().then(mod => {
      if (!cancelled) setFormats(mod);
    }).catch(e => {
      if (!cancelled) setError(getErrorMessage(e));
    });
    return () => { cancelled = true; };
  }, [view, formats]);

  useEffect(() => {
    let mounted = true;
    getAuthSession()
      .then(session => {
        if (!mounted) return;
        setAuthStatus({ authenticated: session.authenticated, configured: session.configured });
      })
      .catch(() => {
        // ignore transient network check failures on mount
      });
    return () => { mounted = false; };
  }, []);

  useEffect(() => {
    let mounted = true;
    readWorkspaceWithBaseline().then(async loaded => {
      if (!mounted || !loaded) return;
      const { snapshot: stored, baseline } = loaded;
      let initialTextError = "";
      if (stored.rawEdit != null) {
        try {
          const mod = await loadFormats();
          if (!mounted) return;
          setFormats(mod);
          try {
            mod.tomlToScreenplay(stored.rawEdit);
          } catch (e) {
            initialTextError = getErrorMessage(e);
          }
        } catch (e) {
          if (!mounted) return;
          const message = getErrorMessage(e);
          initialTextError = message;
          setError(message);
        }
      }
      if (!mounted) return;
      if (baseline) saver.hydrate(baseline);
      workspaceEpochRef.current += 1;
      textErrorRef.current = initialTextError;
      dataRef.current = stored;
      setData(stored);
      if (initialTextError) {
        setTextError(initialTextError);
        setView("text");
      } else if (!stored.reading && stored.document) {
        setView("script");
      }
    }).catch(() => { if (mounted) setSaved("failed"); })
      .finally(() => { if (mounted) setReady(true); });
    return () => { mounted = false; };
  }, [saver]);

  useEffect(() => {
    mountedRef.current = true;
    const onPageHide = () => {
      const { snapshot } = flushPendingText();
      if (readyRef.current && (snapshot !== initial || saver.hasSaved())) {
        saver.schedule(snapshot, { streaming: false });
      }
      void saver.flush();
    };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      mountedRef.current = false;
      window.removeEventListener("pagehide", onPageHide);
      saver.dispose();
    };
  }, [saver, flushPendingText]);

  useEffect(() => {
    const stopped = wasRunning.current && !running;
    wasRunning.current = running;
    if (!ready || (data === initial && !saver.hasSaved())) return;
    saver.schedule(data, { streaming: running });
    if (stopped) void saver.flush();
  }, [data, ready, running, saver]);

  const navigate = useCallback((next: StudioTab) => {
    const { textError: currentTextError } = flushPendingText();
    live.follow(false);
    if (currentTextError && next !== "text") { setError("请先修正剧本文本中的错误，或恢复初稿。"); return; }
    setError("");
    setQuote("");
    setPin(undefined);
    if (next !== "graph") setGraph(undefined);
    setView(next);
    setData(prev => ({ ...prev, reading: next === "source" }));
  }, [live, flushPendingText]);

  const replace = useCallback((next: Snapshot) => {
    workspaceEpochRef.current += 1;
    intakeDrafts.cancelAll();
    scriptDrafts.cancelAll();
    if (parsedManuscriptRef.current?.rawText !== next.draft.rawText) {
      parsedManuscriptRef.current = null;
    }
    textErrorRef.current = "";
    dataRef.current = next;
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
  }, [live, intakeDrafts, scriptDrafts]);

  const loadFile = useCallback(async (file: File) => {
    try {
      const scriptFile = /\.toml$/i.test(file.name);
      if (!scriptFile && !/\.(txt|md)$/i.test(file.name) && file.type !== "text/plain") throw new Error("请选择小说文本或导出的剧本文件。");
      const text = await file.text();
      if (!text.trim()) throw new Error("文件是空的，请换一份原文。");
      if (scriptFile) {
        const mod = await loadFormats();
        if (mountedRef.current) setFormats(mod);
        const doc = mod.tomlToScreenplay(text);
        replace({ ...initial, draft: draftFromScript(doc), document: doc, original: doc, rawEdit: text, scene: doc.scenes[0]?.id ?? null });
      } else {
        const source = parseManuscript(text);
        if (!source.words) throw new Error("没有找到小说正文。");
        parsedManuscriptRef.current = { rawText: text, manuscript: source };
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
    intakeDrafts.flushAll();
    if (script || dataRef.current.draft.rawText.trim()) setConfirm({ label: `打开「${file.name}」并替换当前作品`, run: () => void loadFile(file) });
    else void loadFile(file);
  }, [ready, running, script, intakeDrafts, loadFile]);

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

  const edit = useCallback((title: string, patch: Partial<Snapshot>, previousText?: string) => {
    workspaceEpochRef.current += 1;
    const time = Date.now();
    const current = dataRef.current;
    const next = recordChange(current, { ...current, ...patch, undo: null }, { author: "user", title, time }, previousText);
    dataRef.current = next;
    setData(next);
  }, []);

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

  const submit = useCallback((request: AgentRequest): boolean => {
    if (running) return false;
    const { snapshot, textError: currentTextError } = flushPendingText();
    if (currentTextError) { setError("请先修正剧本文本中的错误。"); return false; }
    if (view === "source" && request.kind === "adapt") void import("./result-panel");
    const whole = request.kind === "adapt" && !request.chapter;
    const focus = request.kind === "adapt" ? request.chapter : view === "source" ? snapshot.chapter : undefined;
    const activeSceneId = request.kind !== "adapt" && (target.kind === "beat" || target.kind === "scene") ? target.id : undefined;
    const effectiveTarget = request.kind === "adapt" ? undefined : target;
    const payload = mapDraftToGenerateRequest(snapshot.draft, book, {
      mode: request.kind,
      project: snapshot.document,
      chapter: focus,
      sceneId: activeSceneId,
      target: effectiveTarget,
      chapterIndexes: request.kind === "adapt" && request.chapter ? [request.chapter] : undefined,
      conversation: snapshot.conversation,
      revisions: snapshot.revisions,
    });
    setHistoryOpen(false);
    setError("");
    const currentTitle = snapshot.draft.title.trim() || book.title || snapshot.document?.source.title || "未命名作品";
    const scope = request.kind === "adapt" ? whole ? currentTitle : context.label : target.label;
    void run(snapshot, payload, request, scope, book).then(done => { if (done) setPin(undefined); });
    return true;
  }, [running, flushPendingText, book, view, target, context.label, run]);

  const inspect = useCallback((id?: string) => {
    const { textError: currentTextError } = flushPendingText();
    if (currentTextError) { setError("请先修正剧本文本中的错误。"); return; }
    navigate("script");
    if (id) setData(prev => ({ ...prev, scene: id }));
  }, [flushPendingText, navigate]);

  const readChapter = useCallback((index: number, quote = "") => {
    const { textError: currentTextError } = flushPendingText();
    if (currentTextError) { setError("请先修正剧本文本中的错误。"); return; }
    navigate("source");
    setQuote(quote);
    setData(prev => ({ ...prev, chapter: book.chapters[index - 1] ? index : 1 }));
  }, [flushPendingText, navigate, book.chapters]);

  const undo = useCallback(() => {
    const before = data.undo;
    if (!before || running) return;
    scriptDrafts.cancelAll();
    const { document, original, rawEdit, turn } = before;
    const previousText =
      rawEdit != null && dataRef.current.rawEdit == null && dataRef.current.document && cachedFormats
        ? cachedFormats.screenplayToToml(dataRef.current.document)
        : undefined;
    setPin(undefined);
    setGraph(undefined);
    const reading = !document || view === "source";
    if (reading) setView("source");
    edit("撤回助手改动", { document, original, rawEdit, reading, draft: restoreDraftFromUndo(draft, before),
      scene: document?.scenes.find(s => s.id === scene)?.id ?? document?.scenes[0]?.id ?? null,
      conversation: conversation.map((t, i) => i === turn ? { ...t, state: "reverted" } : t),
    }, previousText);
    setHistoryOpen(false);
  }, [data.undo, running, scriptDrafts, view, edit, draft, scene, conversation]);

  const changeScript = useCallback((document: ScreenplayDocument) => {
    if (writing) { setError("助手正在写入剧本。请先停止任务再手动修改。"); return; }
    setPin(undefined);
    if (reviewsRef.current.size) {
      const linked = new Set(document.scenes.flatMap(s => s.source_chapters));
      document = { ...document, source: { ...document.source, chapters: document.source.chapters.map(c => {
        if (c.adaptation !== null || !linked.has(c.index)) return c;
        const { adaptation, review_note, ...resolved } = c;
        return resolved;
      }) } };
    }
    edit(view === "graph" ? "编辑关系图谱" : "编辑场景", { document, rawEdit: null });
  }, [writing, edit, view]);

  const exportScript = useCallback(() => {
    const { snapshot, textError: currentTextError } = flushPendingText();
    if (currentTextError) { setError("请先修正剧本文本中的错误。"); return; }
    const doc = snapshot.document;
    if (!doc) return;
    const filename = `${doc.source.title.replace(/[\\/:*?"<>|]+/g, "-") || "剧本"}.toml`;
    if (snapshot.rawEdit != null) {
      downloadTextFile(filename, snapshot.rawEdit);
      return;
    }
    if (cachedFormats) {
      downloadTextFile(filename, cachedFormats.screenplayToToml(doc));
      return;
    }
    void loadFormats().then(mod => {
      if (!mountedRef.current) return;
      setFormats(mod);
      downloadTextFile(filename, mod.screenplayToToml(doc));
    }).catch(e => {
      if (mountedRef.current) setError(getErrorMessage(e));
    });
  }, [flushPendingText]);

  const unpin = useCallback(() => setPin(undefined), []);
  const open = useCallback(() => files.current?.click(), []);
  const handleNew = useCallback(() => {
    openConfirm({ label: "清空当前作品并新建", run: () => replace({ ...initial }) });
  }, [openConfirm, replace]);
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
    if (original) openConfirm({ label: "恢复初稿", run: () => {
      scriptDrafts.cancelAll();
      textErrorRef.current = "";
      const nextMetaDraft = draftFromScript(original, draft.rawText);
      const nextDraft = sameDraftMeta(nextMetaDraft, draft) ? draft : nextMetaDraft;
      edit("恢复初稿", { draft: nextDraft, document: original, rawEdit: null, reading: false, scene: original.scenes[0]?.id ?? null });
      setTextError(""); setError(""); setPin(undefined); setGraph(undefined); setView("script");
    } });
  }, [original, openConfirm, scriptDrafts, edit, draft]);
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
    scriptDrafts.flushAll();
    live.follow(false);
    setPin(undefined);
    setData(prev => ({ ...prev, scene: nextScene }));
  }, [live, scriptDrafts]);
  const handleIntakeText = useCallback((rawText: string) => {
    clearError();
    const current = dataRef.current;
    if (current.draft.rawText === rawText) return;
    const next: Snapshot = { ...current, draft: { ...current.draft, rawText } };
    dataRef.current = next;
    setData(next);
  }, [clearError]);
  const handleIntakeRead = useCallback((rawText: string) => {
    intakeDrafts.flushAll();
    clearError();
    const source = parseManuscript(rawText);
    if (!source.words) {
      errorRef.current = "请先粘贴原文或打开小说文件。";
      setError("请先粘贴原文或打开小说文件。");
      return;
    }
    parsedManuscriptRef.current = { rawText, manuscript: source };
    const current = dataRef.current;
    const next: Snapshot = {
      ...current,
      draft: {
        ...current.draft,
        rawText,
        title: current.draft.title || source.title,
        author: current.draft.author || source.author,
      },
    };
    dataRef.current = next;
    setData(next);
    navigate("source");
  }, [intakeDrafts, clearError, navigate]);
  const handleAuth = useCallback(() => {
    setAuthReason("");
    setAuthOpen(true);
  }, []);

  const workspaceStatus = dragging ? "松开以打开文件" : bookReaderLoading ? "正在排版…" : null;

  return <DirectionContext.Provider value={direction}>
    <BookReaderLoadingContext.Provider value={setBookReaderLoading}>
    <div className="studio-shell" data-busy={running || undefined} data-view={active ? view : "intake"} data-surface={!active ? "dark" : undefined}>
    <StatusRegion className="sr-only">{workspaceStatus}</StatusRegion>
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
      onSettings={handleSettings} onSource={handleSource}
      authenticated={authStatus.authenticated}
      onAuth={handleAuth} />
    {error && <div className="flex items-center justify-center gap-3 bg-error-subtle px-4 py-2 text-sm text-error-emphasis" role="alert">
      <span>{error}</span>
      {authStatus.authenticated === false && <Button size="sm" variant="outline" onClick={() => setAuthOpen(true)}>立即验证</Button>}
      <Button aria-label="关闭提示" size="icon-sm" onClick={() => { queueRestore([focusMainContent]); setError(""); }} variant="ghost"><X /></Button>
    </div>}
    <div className="workbench">
      <LiveStage live={live} chapters={book.chapters}>
        {!active ? <IntakeStage ready={ready} text={draft.rawText}
          draftController={intakeDrafts}
          onEdit={clearError}
          onText={handleIntakeText}
          onRead={handleIntakeRead} />
        : view === "source" && hasSource ? <BookReader book={book} title={title} author={draft.author || book.author} index={chapter} quote={quote}
          reviews={reviews} covered={covered} onIndex={handleChapterIndex} />
        : script && <ResultPanel active={view} onTab={navigate} screenplay={script} selected={scene} chapter={chapter}
          onGraph={handleGraph} onSelect={handleSelectScene} onReadChapter={hasSource ? readChapter : undefined}
          text={baseText} textError={textError} onText={commitText} writing={writing || (view === "text" && !formats)} touched={touched} onChange={changeScript} draftController={scriptDrafts} resetKey={promptReset} />}
      </LiveStage>
      {active && <SelectionAction raw={draft.rawText} book={book} chapter={chapter} scope={context} />}
      {active && <AgentPanel conversation={conversation} revisions={data.revisions} doc={script} stream={stream} live={live}
        scope={target.label} pinned={pin} unpin={unpin} focusRequest={focusRequest}
        status={status} submit={submit} open={historyOpen} setOpen={setHistoryOpen} historyPanelId={HISTORY_PANEL_ID}
        historyButtonRef={historyButtonRef} resetKey={promptReset}
        undoTurn={data.undo?.turn} undo={undo} stop={stop} inspect={inspect} />}
    </div>
    {dialog && <SourceDrawer draft={draft} mode={dialog} onClose={() => setDialog(null)} onSave={changeDraft} />}
    {authOpen && <AuthDialog
      authenticated={Boolean(authStatus.authenticated)}
      configured={authStatus.configured}
      reason={authReason}
      onClose={() => { setAuthOpen(false); setAuthReason(""); }}
      onAuthenticated={() => {
        setAuthStatus(prev => ({ ...prev, authenticated: true }));
        setAuthOpen(false);
        setAuthReason("");
        setError("");
      }}
      onSignedOut={() => {
        setAuthStatus(prev => ({ ...prev, authenticated: false }));
        setAuthOpen(false);
        setAuthReason("");
      }}
    />}
    {confirmMounted && (
      <ConfirmDialog
        open={Boolean(confirm)}
        label={confirm?.label ?? lastConfirmLabel}
        onCancel={handleCancelConfirm}
        onConfirm={handleConfirmAction}
      />
    )}
    {dragging && <div className="drop-cover"><BookUpload className="size-10" aria-hidden="true" />松开以打开文件</div>}
    </div>
    </BookReaderLoadingContext.Provider>
  </DirectionContext.Provider>;
}

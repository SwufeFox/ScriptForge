import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { getErrorMessage } from "../../lib/format";
import { isNeedSourceError, streamScreenplay } from "../../lib/http";
import type { AgentStreamEvent, GenerateRequest, ScreenplayMutation, StreamDoneResponse, TouchedTarget } from "../../types/api";
import type { Properties, ScreenplayDocument } from "../../types/screenplay";
import { parseManuscript, type Manuscript } from "../../lib/manuscript";
import { insertDraftScenes, withoutEntity } from "../../lib/screenplay-helpers";
import { draftFromScript } from "./form";
import { hydrateRequestChapters } from "./mapper";
import { recordChange } from "./revisions";
import { createLiveOutput } from "./live-output";
import { toDraftMeta, type AgentAction, type ConversationTurn, type Snapshot } from "./storage";

export type AgentRequest =
  | { kind: "adapt"; chapter?: number }
  | { kind: "auto"; instruction: string };

type DraftEvent = Extract<AgentStreamEvent, { type: "draft" }>;

function applyDraft(doc: ScreenplayDocument, event: DraftEvent): ScreenplayDocument {
  const { scenes, entities, relations } = event.changes;
  const written = new Set(scenes.flatMap(scene => scene.source_chapters));
  const updated = new Map(doc.entities.map(entity => [entity.id, entity]));
  for (const entity of entities) updated.set(entity.id, entity);
  const deferred = new Map(event.deferred.map(d => [d.index, d.reason]));
  const chapters = doc.source.chapters.map(chapter => {
    if (deferred.has(chapter.index)) return { ...chapter, adaptation: null, review_note: deferred.get(chapter.index) };
    if (!written.has(chapter.index) || chapter.adaptation !== null) return chapter;
    const { adaptation, review_note, ...resolved } = chapter;
    return resolved;
  });
  const ordered = scenes.length ? doc.scenes.slice() : doc.scenes;
  insertDraftScenes(ordered, scenes);
  return {
    ...doc, source: { ...doc.source, chapters }, scenes: ordered,
    entities: Array.from(updated.values()), relations: doc.relations.concat(relations),
  };
}

function initialDocument(payload: GenerateRequest): ScreenplayDocument {
  const { title, author, chapters } = payload.source;
  return {
    version: "1.0",
    source: {
      title: title.trim() || "未命名作品",
      ...(author ? { author } : {}),
      language: "zh-CN",
      chapter_count: chapters.length,
      chapters: chapters.map(({ content: _content, content_omitted: _omitted, ...chapter }) => chapter),
    },
    adaptation: {
      style: payload.adaptation.style.trim() || "标准剧本",
      ...(payload.adaptation.audience ? { audience: payload.adaptation.audience } : {}),
      notes: [...payload.adaptation.notes],
    },
    scenes: [],
    relations: [],
    entities: [],
  };
}

export function applyMutation(doc: ScreenplayDocument, mutation: ScreenplayMutation): ScreenplayDocument {
  switch (mutation.op) {
    case "set_chapters":
      return {
        ...doc,
        source: {
          ...doc.source,
          chapter_count: mutation.chapters.length,
          chapters: mutation.chapters,
        },
      };
    case "mark_unresolved": {
      let changed = false;
      const chapters = doc.source.chapters.map((chapter) => {
        if (chapter.index !== mutation.chapterIndex) return chapter;
        changed = true;
        const { review_note: _reviewNote, ...rest } = chapter;
        return mutation.reviewNote !== undefined
          ? { ...rest, adaptation: null, review_note: mutation.reviewNote }
          : { ...rest, adaptation: null };
      });
      return changed ? { ...doc, source: { ...doc.source, chapters } } : doc;
    }
    case "update_project": {
      const { author: _author, ...sourceRest } = doc.source;
      const source: ScreenplayDocument["source"] = {
        ...sourceRest,
        title: mutation.title,
        ...(mutation.author !== undefined ? { author: mutation.author } : {}),
      };
      return {
        ...doc,
        source,
        adaptation: mutation.adaptation,
      };
    }
    case "edit_beat": {
      const index = doc.scenes.findIndex((scene) => scene.id === mutation.sceneId);
      if (index < 0 || mutation.beatIndex < 0 || mutation.beatIndex >= doc.scenes[index].beats.length) return doc;
      const scene = doc.scenes[index];
      const beats = scene.beats.slice();
      beats[mutation.beatIndex] = mutation.beat;
      const scenes = doc.scenes.slice();
      scenes[index] = { ...scene, beats };
      return { ...doc, scenes };
    }
    case "set_property": {
      const updateProperties = (properties: Properties | undefined): Properties | undefined => {
        if (mutation.action === "delete") {
          if (!properties || !Object.prototype.hasOwnProperty.call(properties, mutation.key)) return properties;
          const next = { ...properties };
          delete next[mutation.key];
          return next;
        }
        return { ...(properties ?? {}), [mutation.key]: mutation.value ?? null };
      };
      if (mutation.targetKind === "entity") {
        const index = doc.entities.findIndex((entity) => entity.id === mutation.id);
        if (index < 0) return doc;
        const entity = doc.entities[index];
        const nextProperties = updateProperties(entity.properties);
        if (nextProperties === entity.properties) return doc;
        const entities = doc.entities.slice();
        entities[index] = { ...entity, properties: nextProperties ?? {} };
        return { ...doc, entities };
      }
      const index = doc.relations.findIndex((relation) => relation.id === mutation.id);
      if (index < 0) return doc;
      const relation = doc.relations[index];
      const nextProperties = updateProperties(relation.properties);
      if (nextProperties === relation.properties) return doc;
      const relations = doc.relations.slice();
      relations[index] = nextProperties === undefined ? { ...relation } : { ...relation, properties: nextProperties };
      return { ...doc, relations };
    }
    case "upsert_entity": {
      const index = doc.entities.findIndex((entity) => entity.id === mutation.entity.id);
      const entities = doc.entities.slice();
      if (index >= 0) entities[index] = mutation.entity;
      else entities.push(mutation.entity);
      return { ...doc, entities };
    }
    case "delete_entity": {
      const next = withoutEntity(doc, mutation.id);
      return {
        ...doc,
        entities: next.entities.length === doc.entities.length ? doc.entities : next.entities,
        relations: next.relations.length === doc.relations.length ? doc.relations : next.relations,
        scenes: next.scenes.every((scene, index) => scene === doc.scenes[index]) ? doc.scenes : next.scenes,
      };
    }
    case "upsert_relation": {
      const index = doc.relations.findIndex((relation) => relation.id === mutation.relation.id);
      const relations = doc.relations.slice();
      if (index >= 0) relations[index] = mutation.relation;
      else relations.push(mutation.relation);
      return { ...doc, relations };
    }
    case "delete_relation": {
      const relations = doc.relations.filter((relation) => relation.id !== mutation.id);
      return relations.length === doc.relations.length ? doc : { ...doc, relations };
    }
    case "upsert_scene": {
      const index = doc.scenes.findIndex((scene) => scene.id === mutation.scene.id);
      const scenes = doc.scenes.slice();
      if (index >= 0) scenes[index] = mutation.scene;
      else scenes.push(mutation.scene);
      const covered = new Set(mutation.scene.source_chapters);
      let chaptersChanged = false;
      const chapters = doc.source.chapters.map((chapter) => {
        if (!covered.has(chapter.index) || chapter.adaptation !== null) return chapter;
        chaptersChanged = true;
        const { adaptation: _adaptation, review_note: _reviewNote, ...resolved } = chapter;
        return resolved;
      });
      return {
        ...doc,
        ...(chaptersChanged ? { source: { ...doc.source, chapters } } : {}),
        scenes,
      };
    }
    case "delete_scene": {
      const scenes = doc.scenes.filter((scene) => scene.id !== mutation.id);
      return scenes.length === doc.scenes.length ? doc : { ...doc, scenes };
    }
  }
}

function changedScenes(before: ScreenplayDocument | null, after: ScreenplayDocument) {
  const previous = new Map(before?.scenes.map(scene => [scene.id, scene]));
  return after.scenes.filter(scene => {
    const old = previous.get(scene.id);
    return !old || (old !== scene && JSON.stringify(old) !== JSON.stringify(scene));
  }).map(scene => scene.id);
}

export async function runStreamWithHydration(
  initialPayload: GenerateRequest,
  options: {
    signal?: AbortSignal;
    onEvent?: (event: AgentStreamEvent) => void;
    book?: Manuscript;
    rawText?: string;
    project?: ScreenplayDocument | null;
    hasMutated: () => boolean;
    onRetry?: (nextPayload: GenerateRequest, chapterIndexes: number[] | "all") => void;
    streamFn?: typeof streamScreenplay;
  },
): Promise<{ result: StreamDoneResponse; payload: GenerateRequest; retried: boolean }> {
  const stream = options.streamFn ?? streamScreenplay;
  let activePayload = initialPayload;
  let retries = 0;

  while (true) {
    try {
      const result = await stream(activePayload, { signal: options.signal, onEvent: options.onEvent });
      return { result, payload: activePayload, retried: retries > 0 };
    } catch (error) {
      if (
        !options.signal?.aborted &&
        retries < 2 &&
        !options.hasMutated() &&
        isNeedSourceError(error)
      ) {
        const requestedHasOmitted =
          error.chapterIndexes === "all"
            ? activePayload.source.chapters.some((chapter) => chapter.content_omitted)
            : error.chapterIndexes.some((idx) =>
                activePayload.source.chapters.some((chapter) => chapter.index === idx && chapter.content_omitted),
              );
        const resolvedBook = requestedHasOmitted
          ? options.book ?? (options.rawText ? parseManuscript(options.rawText) : undefined)
          : undefined;
        if (resolvedBook) {
          const targetIndexes: number[] | "all" = retries === 0 ? error.chapterIndexes : "all";
          const hydrated = hydrateRequestChapters(
            activePayload,
            targetIndexes,
            resolvedBook,
            options.project ?? activePayload.project,
          );
          const didHydrate = hydrated.source.chapters.some(
            (chapter, index) => !chapter.content_omitted && activePayload.source.chapters[index]?.content_omitted,
          );
          if (didHydrate) {
            retries++;
            activePayload = hydrated;
            options.onRetry?.(activePayload, targetIndexes);
            continue;
          }
        }
      }
      throw error;
    }
  }
}

export function useAgent(
  setData: Dispatch<SetStateAction<Snapshot>>,
  showScene: (id: string) => void,
  onError?: (error: unknown) => void,
) {
  const controller = useRef<AbortController | null>(null);
  const [status, setStatus] = useState("");
  const [touched, setTouched] = useState<TouchedTarget>();
  const [reading, setReading] = useState(new Set<number>());
  const [stream, setStream] = useState<{ id: number; text: string }[]>([]);
  const [live] = useState(createLiveOutput);
  useEffect(() => () => {
    controller.current?.abort();
    live.clear();
  }, [live]);
  // Retire the live surface in the same paint as the selected, committed scene.
  useLayoutEffect(() => { if (!status) live.clear(); }, [live, status]);

  const run = useCallback(async (data: Snapshot, payload: GenerateRequest, request: AgentRequest, scope: string, book?: Manuscript) => {
    if (controller.current) return;
    const ctrl = new AbortController();
    controller.current = ctrl;
    const { document: originalDoc, original, rawEdit, conversation } = data;
    const turn = conversation.length;
    const undo: NonNullable<Snapshot["undo"]> = { document: originalDoc, original, rawEdit, turn };
    const target = payload.context?.target;
    const activeChapters = new Set<number>();
    if (payload.context?.chapter) activeChapters.add(payload.context.chapter);
    setReading(new Set(activeChapters));
    let updatedDraft = data.draft;
    let updatedText: string | null = null;
    let previousText: string | undefined;
    let operation = "";
    payload.mode = request.kind;
    if (originalDoc) payload.project = originalDoc;
    if (request.kind === "adapt") {
      if (request.chapter) payload.chapter_indexes = [request.chapter];
    } else payload.instruction = request.instruction;
    const message = request.kind !== "adapt" ? request.instruction : request.chapter ? "改编本章" : originalDoc ? "继续改编未处理的章节" : "改编为剧本初稿";
    let record: ConversationTurn = {
      time: Date.now(), request: message, scope, mode: request.kind, state: "running", reply: "", actions: [], sceneIds: [], excerpt: target?.excerpt,
    };
    let current: ScreenplayDocument | null = originalDoc;
    function publish(document?: ScreenplayDocument) {
      const nextConversation = [...conversation, record];
      const draft = updatedDraft;
      const text = updatedText;
      const origin = { author: "assistant" as const, time: Date.now(), title: operation || message, turn };
      setData(prev => {
        if (!document && draft === data.draft) return { ...prev, conversation: nextConversation };
        const scene = document?.scenes.find(s => s.id === prev.scene)?.id ?? document?.scenes[0]?.id ?? null;
        return recordChange(prev, { ...prev, draft, document: document ?? prev.document, original: original ?? document ?? null,
          scene, rawEdit: text, undo, conversation: nextConversation }, origin, previousText);
      });
    }
    function log(action: AgentAction) {
      const last = record.actions.at(-1);
      const repeated = last?.desc === action.desc && last.detail === action.detail && last.ok === action.ok;
      const actions = repeated ? [...record.actions.slice(0, -1), { ...last, count: (last.count ?? 1) + 1 }] : [...record.actions, action];
      record = { ...record, actions };
    }
    function finish(state: ConversationTurn["state"], reply: string) {
      const changed = current && current !== originalDoc ? current : undefined;
      record = { ...record, state, reply, sceneIds: changed ? changedScenes(originalDoc, changed) : [] };
      publish(changed);
    }
    setStream([]);
    live.start(target, payload.project, request.kind === "adapt" || target?.kind === "source" || target?.kind === "scene");
    function activity(text: string) {
      const line = text.replace(/\s+/g, " ").trim();
      if (line) setStream(prev => {
        const last = prev.at(-1);
        return last?.text === line ? prev : [...prev.slice(-3), { id: (last?.id ?? 0) + 1, text: line }];
      });
    }
    if (target?.kind === "source" && payload.context?.chapter) {
      const source = payload.source.chapters[payload.context.chapter - 1]?.content ?? payload.source.raw_text;
      if (source) activity(source.slice(0, 160));
    }
    setStatus(request.kind === "adapt" ? "正在阅读原文…" : "正在查阅…");
    publish();
    let activePayload = payload;
    let reviewed = 0;
    let latestScene: string | undefined;
    let hasMutated = false;
    function onEvent(event: AgentStreamEvent) {
      if (ctrl.signal.aborted) return;
      switch (event.type) {
        case "patch":
          live.push(event);
          break;
        case "tool_discard":
          live.complete(event.id);
          break;
        case "answer":
          if (request.kind === "auto") live.push(event);
          break;
        case "tool_start": {
          if (event.name === "start_writing" || event.name === "draft_chapters") { setStatus(event.desc || event.label); break; }
          const line = event.desc || [event.label, event.detail].filter(Boolean).join(" · ");
          if (event.name !== "finish") operation = line;
          activity(line);
          setStatus(line);
          break;
        }
        case "tool_end":
          live.complete(event.id, event.ok);
          if (event.ok && (event.name === "start_writing" || event.name === "draft_chapters" || event.name === "finish")) break;
          log({ desc: event.desc || event.label, detail: event.detail, ok: event.ok });
          if (event.detail) activity(event.detail);
          if (event.excerpt) activity(event.excerpt);
          if (!event.ok) setStatus("正在调整…");
          publish();
          break;
        case "reading":
          for (const index of event.chapters) {
            activeChapters.add(index);
            const c = activePayload.source.chapters[index - 1];
            if (c) {
              activity(c.title);
              if (c.content) activity(c.content.slice(0, 160));
            }
          }
          setReading(new Set(activeChapters));
          setStatus(`正在阅读 ${event.title}`);
          break;
        case "draft": {
          hasMutated = true;
          reviewed += event.deferred.length;
          current = applyDraft(current ?? initialDocument(activePayload), event);
          for (const scene of event.changes.scenes) for (const index of scene.source_chapters) activeChapters.delete(index);
          for (const { index } of event.deferred) activeChapters.delete(index);
          setReading(new Set(activeChapters));
          setStatus(`已处理 ${event.completed + reviewed} / ${event.total} 篇${reviewed ? `，其中 ${reviewed} 篇待核对` : ""}`);
          record = { ...record, sceneIds: record.sceneIds.concat(event.changes.scenes.map(s => s.id)) };
          const latest = event.changes.scenes.at(-1);
          setTouched({ kind: "scene", id: latest?.id });
          publish(current);
          if (latest) latestScene = latest.id;
          break;
        }
        case "mutation":
          hasMutated = true;
          current = applyMutation(current ?? initialDocument(activePayload), event.mutation);
          setTouched(event.touched);
          publish(current);
          if (event.touched?.kind === "scene" && event.touched.id) latestScene = event.touched.id;
          break;
        case "state":
          hasMutated = true;
          current = event.screenplay;
          setTouched(event.touched);
          publish(current);
          if (event.touched?.kind === "scene" && event.touched.id) latestScene = event.touched.id;
          break;
      }
    }
    try {
      const { result } = await runStreamWithHydration(activePayload, {
        signal: ctrl.signal,
        onEvent,
        book,
        rawText: data.draft.rawText,
        project: originalDoc,
        hasMutated: () => hasMutated,
        onRetry(nextPayload) {
          activePayload = nextPayload;
          reviewed = 0;
          latestScene = undefined;
          operation = "";
          activeChapters.clear();
          if (activePayload.context?.chapter) activeChapters.add(activePayload.context.chapter);
          setReading(new Set(activeChapters));
          setStream([]);
          setTouched(undefined);
          record = { ...record, actions: [], sceneIds: [] };
          live.start(target, activePayload.project, request.kind === "adapt" || target?.kind === "source" || target?.kind === "scene");
          setStatus("正在补充原文章节…");
          publish();
        },
      });
      await live.settle(ctrl.signal);
      ctrl.signal.throwIfAborted();
      const asking = result.readOnly;
      if (asking) record = { ...record, mode: "ask" };
      else {
        if (result.replacement !== undefined && target?.excerpt) {
          const source = target.kind === "source";
          const formats = source ? null : await import("../../lib/formats");
          if (!source) ctrl.signal.throwIfAborted();
          const text = source ? data.draft.rawText : rawEdit ?? (originalDoc && formats ? formats.screenplayToToml(originalDoc) : null);
          const start = target.start;
          if (!text || start == null || text.slice(start, start + target.excerpt.length) !== target.excerpt) {
            throw new Error("选段位置已变化，请重新选中文字。");
          }
          const value = text.slice(0, start) + result.replacement + text.slice(start + target.excerpt.length);
          if (source) {
            const book = parseManuscript(value);
            if (!book.words) throw new Error("替换后原文为空，已保留原稿。");
            updatedDraft = { ...data.draft, rawText: value };
            undo.rawText = data.draft.rawText;
            if (originalDoc) {
              const delta = result.replacement.length - target.excerpt.length;
              const index = payload.context?.chapter ?? 1;
              const chapters = originalDoc.source.chapters.map(c => {
                if (c.start == null || c.end == null || c.index < index) return c;
                return { ...c, start: c.index === index ? c.start : c.start + delta, end: c.end + delta };
              });
              if (book.indexed && book.chapters.length !== chapters.length) {
                updatedDraft = data.draft;
                delete undo.rawText;
                throw new Error("替换会改变章节划分，已保留原稿。请在编辑原文中调整目录。");
              }
              const body = (book.chapters[index - 1]?.content ?? value).replace(/\s/g, "");
              const scenes = originalDoc.scenes.map(s => s.evidence?.chapter_index === index && !body.includes(s.evidence.quote.replace(/\s/g, "")) ? { ...s, evidence: null } : s);
              current = { ...originalDoc, source: { ...originalDoc.source, chapters }, scenes };
            }
          } else {
            current = formats!.tomlToScreenplay(value);
            updatedText = value;
            previousText = text;
          }
          record = { ...record, replacement: result.replacement };
        } else if (result.screenplay) {
          current = result.screenplay;
        }
        if (current) {
          const metadata = draftFromScript(current, updatedDraft.rawText);
          if (metadata.title !== payload.source.title || metadata.author !== payload.source.author || metadata.style !== payload.adaptation.style ||
              metadata.audience !== payload.adaptation.audience || metadata.notesText !== payload.adaptation.notes.join("\n")) {
            undo.draftMeta = toDraftMeta(data.draft);
            updatedDraft = metadata;
          }
        }
      }
      finish("done", result.agent.summary || (asking ? "未找到相关信息。" : "已更新剧本。"));
      if (latestScene && live.getSnapshot().following) showScene(latestScene);
      return true;
    } catch (error) {
      if (ctrl.signal.aborted) finish("stopped", current !== originalDoc ? "已停止，保留了已写入的内容。" : "已停止，本次未写入内容。");
      else {
        finish("failed", getErrorMessage(error));
        onError?.(error);
      }
    } finally {
      controller.current = null;
      setStatus("");
      setReading(new Set());
      setStream([]);
      setTouched(undefined);
    }
  }, [setData, showScene, live, onError]);
  const stop = useCallback(() => { controller.current?.abort(); }, []);
  return { run, status, touched, reading, stream, live, stop };
}

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { getErrorMessage } from "../../lib/format";
import { streamScreenplay } from "../../lib/http";
import type { AgentStreamEvent, GenerateRequest, TouchedTarget } from "../../types/api";
import type { ScreenplayDocument } from "../../types/screenplay";
import { screenplayToToml, tomlToScreenplay } from "../../lib/formats";
import { parseManuscript } from "../../lib/manuscript";
import { insertDraftScenes } from "../../lib/screenplay-helpers";
import { draftFromScript } from "./form";
import { recordChange } from "./revisions";
import { createLiveOutput } from "./live-output";
import type { AgentAction, ConversationTurn, Snapshot } from "./storage";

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

function changedScenes(before: ScreenplayDocument | null, after: ScreenplayDocument) {
  const previous = new Map(before?.scenes.map(scene => [scene.id, scene]));
  return after.scenes.filter(scene => {
    const old = previous.get(scene.id);
    return !old || (old !== scene && JSON.stringify(old) !== JSON.stringify(scene));
  }).map(scene => scene.id);
}

export function useAgent(setData: Dispatch<SetStateAction<Snapshot>>, showScene: (id: string) => void) {
  const controller = useRef<AbortController | null>(null);
  const [status, setStatus] = useState("");
  const [touched, setTouched] = useState<TouchedTarget>();
  const [reading, setReading] = useState(new Set<number>());
  const [stream, setStream] = useState<{ id: number; text: string }[]>([]);
  const [live] = useState(createLiveOutput);
  useEffect(() => () => controller.current?.abort(), []);
  // Retire the live surface in the same paint as the selected, committed scene.
  useLayoutEffect(() => { if (!status) live.clear(); }, [live, status]);

  const run = useCallback(async (data: Snapshot, payload: GenerateRequest, request: AgentRequest, scope: string) => {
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
          scene, rawEdit: text, undo, conversation: nextConversation }, origin);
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
    let reviewed = 0;
    let latestScene: string | undefined;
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
            const c = payload.source.chapters[index - 1];
            activity(c.title);
            activity(c.content.slice(0, 160));
          }
          setReading(new Set(activeChapters));
          setStatus(`正在阅读 ${event.title}`);
          break;
        case "draft": {
          reviewed += event.deferred.length;
          const { title, author, chapters } = payload.source;
          current = applyDraft(current ?? {
            version: "1.0", source: { title, author, language: "zh-CN", chapter_count: chapters.length,
              chapters: chapters.map(({ content, ...chapter }) => chapter) },
            adaptation: payload.adaptation, scenes: [], relations: [], entities: [],
          }, event);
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
        case "state":
          current = event.screenplay;
          setTouched(event.touched);
          publish(current);
          if (event.touched?.kind === "scene" && event.touched.id) latestScene = event.touched.id;
          break;
      }
    }
    try {
      const result = await streamScreenplay(payload, { signal: ctrl.signal, onEvent });
      await live.settle(ctrl.signal);
      ctrl.signal.throwIfAborted();
      const asking = result.readOnly;
      if (asking) record = { ...record, mode: "ask" };
      else {
        if (result.replacement !== undefined && target?.excerpt) {
          const source = target.kind === "source";
          const text = source ? data.draft.rawText : rawEdit ?? (originalDoc && screenplayToToml(originalDoc));
          const start = target.start;
          if (!text || start == null || text.slice(start, start + target.excerpt.length) !== target.excerpt) {
            throw new Error("选段位置已变化，请重新选中文字。");
          }
          const value = text.slice(0, start) + result.replacement + text.slice(start + target.excerpt.length);
          if (source) {
            const book = parseManuscript(value);
            if (!book.words) throw new Error("替换后原文为空，已保留原稿。");
            updatedDraft = { ...data.draft, rawText: value };
            undo.draft = data.draft;
            if (originalDoc) {
              const delta = result.replacement.length - target.excerpt.length;
              const index = payload.context?.chapter ?? 1;
              const chapters = originalDoc.source.chapters.map(c => {
                if (c.start == null || c.end == null || c.index < index) return c;
                return { ...c, start: c.index === index ? c.start : c.start + delta, end: c.end + delta };
              });
              if (book.indexed && book.chapters.length !== chapters.length) {
                updatedDraft = data.draft;
                throw new Error("替换会改变章节划分，已保留原稿。请在编辑原文中调整目录。");
              }
              const body = (book.chapters[index - 1]?.content ?? value).replace(/\s/g, "");
              const scenes = originalDoc.scenes.map(s => s.evidence?.chapter_index === index && !body.includes(s.evidence.quote.replace(/\s/g, "")) ? { ...s, evidence: null } : s);
              current = { ...originalDoc, source: { ...originalDoc.source, chapters }, scenes };
            }
          } else {
            current = tomlToScreenplay(value);
            updatedText = value;
          }
          record = { ...record, replacement: result.replacement };
        } else current = result.screenplay;
        if (current) {
          const metadata = draftFromScript(current, updatedDraft.rawText);
          if (metadata.title !== payload.source.title || metadata.author !== payload.source.author || metadata.style !== payload.adaptation.style ||
              metadata.audience !== payload.adaptation.audience || metadata.notesText !== payload.adaptation.notes.join("\n")) {
            undo.draft = data.draft;
            updatedDraft = metadata;
          }
        }
      }
      finish("done", result.agent.summary || (asking ? "未找到相关信息。" : "已更新剧本。"));
      if (latestScene && live.getSnapshot().following) showScene(latestScene);
      return true;
    } catch (error) {
      if (ctrl.signal.aborted) finish("stopped", current !== originalDoc ? "已停止，保留了已写入的内容。" : "已停止，本次未写入内容。");
      else finish("failed", getErrorMessage(error));
    } finally {
      controller.current = null;
      setStatus("");
      setReading(new Set());
      setStream([]);
      setTouched(undefined);
    }
  }, [setData, showScene, live]);
  const stop = useCallback(() => { controller.current?.abort(); }, []);
  return { run, status, touched, reading, stream, live, stop };
}

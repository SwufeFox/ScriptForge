import type { AgentTarget, GenerateRequest, Revision, SourceChapterInput } from "../../types/api";
import type { ScreenplayDocument, SourceChapter } from "../../types/screenplay";
import type { Manuscript, ManuscriptChapter } from "../../lib/manuscript";
import type { WorkspaceFormValues } from "./form";
import type { ConversationTurn } from "./storage";

export const DEFAULT_HISTORY_WINDOW = {
  maxConversation: 20,
  maxRevisions: 50,
  maxBytes: 32 * 1024,
} as const;

const HARD_MAX_CONTEXT_CONVERSATION = 100;
const HARD_MAX_CONTEXT_REVISIONS = 200;

export type RequestConversationItem = NonNullable<GenerateRequest["context"]>["conversation"][number];

export interface HistoryBoundsOptions {
  maxConversation?: number;
  maxRevisions?: number;
  maxBytes?: number;
}

export interface MapGenerateRequestOptions {
  mode?: GenerateRequest["mode"];
  project?: ScreenplayDocument | null;
  chapter?: number;
  sceneId?: string;
  target?: AgentTarget;
  chapterIndexes?: number[];
  conversation?: (ConversationTurn | RequestConversationItem)[];
  revisions?: Revision[];
  includeAllChapters?: boolean;
  includeChapterIndexes?: number[];
  historyLimits?: HistoryBoundsOptions;
}

const utf8Encoder = new TextEncoder();

function jsonByteLength(value: unknown): number {
  return utf8Encoder.encode(JSON.stringify(value)).byteLength;
}

function toRequestConversationItem(item: ConversationTurn | RequestConversationItem): RequestConversationItem {
  return {
    request: item.request,
    reply: item.reply,
    ...(item.scope !== undefined ? { scope: item.scope } : {}),
    ...(item.state !== undefined ? { state: item.state } : {}),
    ...(item.time !== undefined ? { time: item.time } : {}),
    ...(item.excerpt !== undefined ? { excerpt: item.excerpt } : {}),
    ...(item.replacement !== undefined ? { replacement: item.replacement } : {}),
    ...(item.actions !== undefined
      ? {
          actions: item.actions.map((action) => ({
            desc: action.desc,
            ...(action.detail !== undefined ? { detail: action.detail } : {}),
            ok: action.ok,
          })),
        }
      : {}),
  };
}

export function boundHistory(
  conversation: (ConversationTurn | RequestConversationItem)[] = [],
  revisions: Revision[] = [],
  options: HistoryBoundsOptions = {},
): { conversation: RequestConversationItem[]; revisions: Revision[] } {
  const maxConversation = Math.max(
    0,
    Math.min(options.maxConversation ?? DEFAULT_HISTORY_WINDOW.maxConversation, HARD_MAX_CONTEXT_CONVERSATION),
  );
  const maxRevisions = Math.max(
    0,
    Math.min(options.maxRevisions ?? DEFAULT_HISTORY_WINDOW.maxRevisions, HARD_MAX_CONTEXT_REVISIONS),
  );
  const maxBytes = Math.max(0, options.maxBytes ?? DEFAULT_HISTORY_WINDOW.maxBytes);

  const boundedConv = maxConversation > 0 ? conversation.slice(-maxConversation).map(toRequestConversationItem) : [];
  const boundedRev = maxRevisions > 0 ? revisions.slice(-maxRevisions) : [];

  const convSizes = boundedConv.map((item) => jsonByteLength(item) + 1);
  const revSizes = boundedRev.map((item) => jsonByteLength(item) + 1);
  let totalBytes =
    4 +
    convSizes.reduce((sum, size) => sum + size, 0) +
    revSizes.reduce((sum, size) => sum + size, 0);

  let convStart = 0;
  let revStart = 0;
  while (totalBytes > maxBytes && (convStart < boundedConv.length || revStart < boundedRev.length)) {
    const hasConv = convStart < boundedConv.length;
    const hasRev = revStart < boundedRev.length;
    if (hasConv && hasRev) {
      const convTime = boundedConv[convStart]?.time ?? 0;
      const revTime = boundedRev[revStart]?.time ?? 0;
      if (convTime < revTime) {
        totalBytes -= convSizes[convStart++];
      } else {
        totalBytes -= revSizes[revStart++];
      }
    } else if (hasRev) {
      totalBytes -= revSizes[revStart++];
    } else {
      totalBytes -= convSizes[convStart++];
    }
  }

  return {
    conversation: boundedConv.slice(convStart),
    revisions: boundedRev.slice(revStart),
  };
}

function mergeChapterMetadata(chapter: ManuscriptChapter, saved?: SourceChapter): ManuscriptChapter {
  if (!saved) return chapter;
  return {
    ...chapter,
    ...(saved.start !== undefined && chapter.start === undefined ? { start: saved.start } : {}),
    ...(saved.end !== undefined && chapter.end === undefined ? { end: saved.end } : {}),
    ...(saved.adaptation === null ? { adaptation: null } : {}),
    ...(saved.review_note !== undefined ? { review_note: saved.review_note } : {}),
    ...(saved.summary !== undefined ? { summary: saved.summary } : {}),
  };
}

export function resolveManuscriptChapters(
  book: Manuscript,
  project?: ScreenplayDocument | null,
): { chapters: ManuscriptChapter[]; rawText?: string } {
  const savedChapters = Array.isArray(project?.source?.chapters) ? project.source.chapters : [];
  if (book.indexed) {
    const savedByIndex = new Map(savedChapters.map((c) => [c.index, c]));
    return {
      chapters: book.chapters.map((chapter) => mergeChapterMetadata(chapter, savedByIndex.get(chapter.index))),
    };
  }

  const raw = book.chapters[0]?.content;
  const canSliceClientSide = Boolean(
    raw &&
      savedChapters.length > 0 &&
      savedChapters.every(
        (c) =>
          typeof c.start === "number" &&
          typeof c.end === "number" &&
          c.start >= 0 &&
          c.start < c.end &&
          c.end <= raw.length,
      ),
  );
  if (canSliceClientSide && raw) {
    return {
      chapters: savedChapters.map((chapter, idx) => ({
        ...chapter,
        index: idx + 1,
        content: raw.slice(chapter.start, chapter.end).trim(),
      })),
    };
  }

  return {
    chapters: [],
    rawText: raw,
  };
}

function toStubChapter(chapter: ManuscriptChapter): SourceChapterInput {
  const { content: _content, ...metadata } = chapter;
  return {
    ...metadata,
    content_omitted: true,
  };
}

function resolveIncludedChapters(
  chapters: ManuscriptChapter[],
  options?: MapGenerateRequestOptions,
): Set<number> | "all" {
  if (!options || !options.mode || options.includeAllChapters) {
    return "all";
  }

  const included = new Set<number>(options.includeChapterIndexes ?? []);
  const { mode, project, chapter, sceneId, target, chapterIndexes } = options;

  if (mode === "adapt") {
    if (chapterIndexes && chapterIndexes.length > 0) {
      for (const index of chapterIndexes) included.add(index);
      return included;
    }
    const covered = new Set(project?.scenes.flatMap((s) => s.source_chapters) ?? []);
    for (const ch of chapters) {
      if (!covered.has(ch.index) && ch.adaptation !== null) {
        included.add(ch.index);
      }
    }
    return included;
  }

  const isFocusedAuto = mode === "auto" && Boolean(target && target.kind !== "project");
  if (mode === "edit" || isFocusedAuto) {
    if (chapter !== undefined) included.add(chapter);
    const activeSceneId = sceneId ?? (target?.kind === "scene" || target?.kind === "beat" ? target.id : undefined);
    const activeScene = activeSceneId ? project?.scenes.find((s) => s.id === activeSceneId) : undefined;
    if (activeScene) {
      for (const idx of activeScene.source_chapters) included.add(idx);
    }
    return included;
  }

  // Unscoped ask or auto turns: include active chapter (and active scene chapters if focused) on first attempt.
  if (chapter !== undefined) included.add(chapter);
  const activeSceneId = sceneId ?? (target?.kind === "scene" || target?.kind === "beat" ? target.id : undefined);
  const activeScene = activeSceneId ? project?.scenes.find((s) => s.id === activeSceneId) : undefined;
  if (activeScene) {
    for (const idx of activeScene.source_chapters) included.add(idx);
  }
  return included;
}

export function hydrateRequestChapters(
  payload: GenerateRequest,
  chapterIndexes: number[] | "all",
  book: Manuscript,
  project?: ScreenplayDocument | null,
): GenerateRequest {
  const { chapters: fullChapters } = resolveManuscriptChapters(book, project ?? payload.project);
  if (!fullChapters.length || !payload.source.chapters.length) return payload;
  const fullByIndex = new Map(fullChapters.map((c) => [c.index, c.content]));
  const requested = chapterIndexes === "all" ? null : new Set(chapterIndexes);

  const hydratedChapters: SourceChapterInput[] = payload.source.chapters.map((chapter) => {
    if (requested && !requested.has(chapter.index)) return chapter;
    const content = fullByIndex.get(chapter.index);
    if (content === undefined) return chapter;
    const { content_omitted: _omitted, ...rest } = chapter;
    return { ...rest, content };
  });

  return {
    ...payload,
    source: {
      ...payload.source,
      chapters: hydratedChapters,
    },
  };
}

export function mapDraftToGenerateRequest(
  draft: WorkspaceFormValues,
  book: Manuscript,
  options?: MapGenerateRequestOptions,
): GenerateRequest {
  const { chapters: resolvedChapters, rawText } = resolveManuscriptChapters(book, options?.project);
  const included = resolveIncludedChapters(resolvedChapters, options);
  const chapters: SourceChapterInput[] = resolvedChapters.map((chapter) =>
    included === "all" || included.has(chapter.index) ? { ...chapter } : toStubChapter(chapter),
  );

  const request: GenerateRequest = {
    source: {
      title: draft.title.trim() || book.title || "未命名作品",
      author: draft.author.trim() || book.author,
      chapters,
      raw_text: chapters.length > 0 ? undefined : rawText,
    },
    adaptation: {
      style: draft.style.trim() || "标准剧本",
      audience: draft.audience.trim(),
      notes: draft.notesText.split(/\r?\n/).map((note) => note.trim()).filter(Boolean),
    },
  };

  if (options?.mode) {
    request.mode = options.mode;
  }
  if (options?.chapterIndexes?.length) {
    request.chapter_indexes = [...options.chapterIndexes];
  }
  if (
    options &&
    (options.conversation !== undefined ||
      options.revisions !== undefined ||
      options.chapter !== undefined ||
      options.sceneId !== undefined ||
      options.target !== undefined)
  ) {
    const history = boundHistory(options.conversation ?? [], options.revisions ?? [], options.historyLimits);
    request.context = {
      chapter: options.chapter,
      scene: options.sceneId,
      target: options.target,
      conversation: history.conversation,
      revisions: history.revisions,
    };
  }

  return request;
}

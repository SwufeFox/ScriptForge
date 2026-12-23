import type {
  JsonValue,
  ScreenplayBeat,
  ScreenplayDocument,
  ScreenplayEntity,
  ScreenplayRelation,
  ScreenplayScene,
  SourceChapter,
} from "./screenplay";

export interface SourceChapterInput extends SourceChapter {
  content?: string;
  content_omitted?: boolean;
}

export type AgentTarget = {
  kind: "source" | "scene" | "beat" | "entity" | "relation" | "text" | "project";
  label: string;
  id?: string;
  beat?: number;
  property?: string;
  excerpt?: string;
  start?: number;
};

export interface RevisionChange {
  path: string;
  before?: string;
  after?: string;
}

export interface Revision {
  author: "user" | "assistant";
  time: number;
  title: string;
  turn?: number;
  changes: RevisionChange[];
}

export interface GenerateRequest {
  source: {
    title: string;
    author: string;
    chapters: SourceChapterInput[];
    raw_text?: string;
  };
  adaptation: {
    style: string;
    audience: string;
    notes: string[];
  };
  project?: ScreenplayDocument;
  instruction?: string;
  mode?: "ask" | "edit" | "adapt" | "auto";
  context?: {
    chapter?: number;
    scene?: string;
    target?: AgentTarget;
    conversation: {
      request: string; reply: string; scope?: string; state?: string; time?: number;
      excerpt?: string; replacement?: string; actions?: { desc: string; detail?: string; ok: boolean }[];
    }[];
    revisions?: Revision[];
  };
  chapter_indexes?: number[];
}

export interface AgentTrace {
  turns: number;
  toolCalls: number;
  summary: string;
}

export interface GenerateResponse {
  screenplay: ScreenplayDocument;
  agent: AgentTrace;
  replacement?: string;
  readOnly?: boolean;
}

export interface StreamDoneResponse {
  screenplay?: ScreenplayDocument;
  agent: AgentTrace;
  replacement?: string;
  readOnly?: boolean;
}

export interface TouchedTarget {
  kind: "chapter" | "entity" | "relation" | "scene";
  id?: string;
}

export interface ScenePreview {
  chapter?: number;
  title?: string;
  location?: string;
  locationId?: string;
  time?: string;
  summary?: string;
  objective?: string;
}

export interface BeatPreview {
  type?: string;
  speaker?: string;
  speakerId?: string;
  content?: string;
}

export type ComponentPatch =
  | { component: "activity"; description: string; append?: true }
  | { component: "scene"; index: number; fields: ScenePreview; append?: true }
  | { component: "beat"; scene: number; index: number; fields: BeatPreview; append?: true }
  | { component: "edit"; field: "title" | "beat" | "property" | "selection" | "entity" | "relation" | "project" | "chapter" | "summary"; text: string; objectId?: string; append?: true };

export type ScreenplayMutation =
  | { op: "set_chapters"; chapters: SourceChapter[] }
  | { op: "mark_unresolved"; chapterIndex: number; reviewNote?: string | null }
  | { op: "update_project"; title: string; author?: string; adaptation: ScreenplayDocument["adaptation"] }
  | { op: "edit_beat"; sceneId: string; beatIndex: number; beat: ScreenplayBeat }
  | { op: "set_property"; targetKind: "entity" | "relation"; id: string; key: string; action: "set" | "delete"; value?: JsonValue }
  | { op: "upsert_entity"; entity: ScreenplayEntity }
  | { op: "delete_entity"; id: string }
  | { op: "upsert_relation"; relation: ScreenplayRelation }
  | { op: "delete_relation"; id: string }
  | { op: "upsert_scene"; scene: ScreenplayScene }
  | { op: "delete_scene"; id: string };

export type AgentStreamEvent =
  | { type: "patch"; id: string; patch: ComponentPatch }
  | { type: "tool_discard"; id: string }
  | { type: "answer"; delta: string }
  | { type: "turn"; turn: number }
  | { type: "reading"; chapters: number[]; title: string }
  | { type: "draft"; changes: Pick<ScreenplayDocument, "entities" | "relations" | "scenes">; deferred: { index: number; reason?: string | null }[]; completed: number; total: number }
  | { type: "tool_start"; id: string; turn: number; name: string; label: string; detail?: string; desc?: string }
  | { type: "tool_end"; id: string; turn: number; name: string; label: string; ok: boolean; detail?: string; desc?: string; excerpt?: string }
  | { type: "mutation"; mutation: ScreenplayMutation; touched?: TouchedTarget }
  | { type: "state"; screenplay: ScreenplayDocument; touched?: TouchedTarget }
  | { type: "need_source"; chapter_indexes: number[] | "all"; reason?: string }
  | { type: "done"; response: StreamDoneResponse }
  | { type: "error"; message: string };

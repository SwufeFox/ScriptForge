import type {
  BeatType,
  InteriorExterior,
  JsonValue,
  Properties,
  ScreenplayDocument,
  ScreenplayEntity,
  ScreenplayScene,
} from "../types/screenplay";

export const BEAT_TYPES: BeatType[] = ["action", "dialogue", "transition", "note"];
export const INT_EXT_OPTIONS: InteriorExterior[] = ["INT", "EXT", "INT/EXT"];

export const BEAT_TYPE_LABEL: Record<BeatType, string> = {
  action: "动作",
  dialogue: "对白",
  transition: "转场",
  note: "备注",
};

export interface TypeVisualStyle {
  cssColor: string;
  dotClass: string;
  chipClass: string;
}

const TYPE_STYLES: TypeVisualStyle[] = [
  {
    cssColor: "var(--color-chart-1)",
    dotClass: "bg-chart-1",
    chipClass: "border-border bg-background text-foreground",
  },
  {
    cssColor: "var(--color-chart-2)",
    dotClass: "bg-chart-2",
    chipClass: "border-border bg-background text-foreground",
  },
  {
    cssColor: "var(--color-chart-3)",
    dotClass: "bg-chart-3",
    chipClass: "border-border bg-background text-foreground",
  },
  {
    cssColor: "var(--color-chart-4)",
    dotClass: "bg-chart-4",
    chipClass: "border-border bg-background text-foreground",
  },
  {
    cssColor: "var(--color-chart-5)",
    dotClass: "bg-chart-5",
    chipClass: "border-border bg-background text-foreground",
  },
];

function hashEntityTypeStyle(type: string): TypeVisualStyle {
  let hash = 0;
  for (let i = 0; i < type.length; i++) {
    hash = (hash * 31 + type.charCodeAt(i)) | 0;
  }
  return TYPE_STYLES[Math.abs(hash) % TYPE_STYLES.length];
}

export interface EntityPreviewIndex {
  entitiesById: Map<string, ScreenplayEntity>;
  typeStylesByType: Map<string, TypeVisualStyle>;
}

export function createEntityPreviewIndex(entities: ScreenplayEntity[]): EntityPreviewIndex {
  const entitiesById = new Map<string, ScreenplayEntity>();
  const typeStylesByType = new Map<string, TypeVisualStyle>();
  let uniqueTypeCount = 0;

  for (const entity of entities) {
    if (!entitiesById.has(entity.id)) {
      entitiesById.set(entity.id, entity);
    }
    const trimmedType = entity.type.trim();
    if (trimmedType && !typeStylesByType.has(trimmedType)) {
      typeStylesByType.set(trimmedType, TYPE_STYLES[uniqueTypeCount % TYPE_STYLES.length]);
      uniqueTypeCount++;
    }
  }

  return { entitiesById, typeStylesByType };
}

export function getIndexedEntityTypeStyle(type: string, index: EntityPreviewIndex): TypeVisualStyle {
  const direct = index.typeStylesByType.get(type);
  if (direct) return direct;
  const trimmed = type.trim();
  if (trimmed) {
    const style = index.typeStylesByType.get(trimmed);
    if (style) return style;
  }
  return hashEntityTypeStyle(type);
}

export function getIndexedEntityLabel(
  source: EntityPreviewIndex | ReadonlyMap<string, ScreenplayEntity>,
  entityId?: string | null,
): string {
  if (!entityId) return "";
  const entitiesById = "entitiesById" in source ? source.entitiesById : source;
  const found = entitiesById.get(entityId);
  return found ? found.name || found.id : entityId;
}

export function getEntityTypeStyle(type: string, allTypes: string[]): TypeVisualStyle {
  const unique = Array.from(new Set(allTypes.map((item) => item.trim()).filter(Boolean)));
  const index = unique.indexOf(type.trim());
  if (index >= 0) {
    return TYPE_STYLES[index % TYPE_STYLES.length];
  }
  return hashEntityTypeStyle(type);
}

export function nextId(prefix: string, existing: string[], width = 0): string {
  const taken = new Set(existing);
  let index = existing.length + 1;
  while (true) {
    const suffix = width > 0 ? String(index).padStart(width, "0") : String(index);
    const candidate = `${prefix}_${suffix}`;
    if (!taken.has(candidate)) {
      return candidate;
    }
    index++;
  }
}

export function parseChapterList(raw: string): number[] {
  return raw
    .split(/[,，\s]+/)
    .map((part) => Number.parseInt(part.trim(), 10))
    .filter((value) => Number.isInteger(value) && value > 0);
}

export type ChapterListValidationResult =
  | { ok: true; chapters: number[] }
  | { ok: false; error: string };

const CHAPTER_LIST_ERROR = "请输入正整数章节号，用逗号或空格分隔（如 1, 2）";

export function validateChapterList(raw: string): ChapterListValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, chapters: [] };
  }

  const tokens = trimmed.split(/[,，\s]+/).filter(Boolean);
  if (tokens.length === 0) {
    return { ok: false, error: CHAPTER_LIST_ERROR };
  }

  const chapters: number[] = [];
  for (const token of tokens) {
    if (!/^[1-9]\d*$/.test(token)) {
      return { ok: false, error: CHAPTER_LIST_ERROR };
    }
    const parsed = Number.parseInt(token, 10);
    if (!Number.isSafeInteger(parsed)) {
      return { ok: false, error: CHAPTER_LIST_ERROR };
    }
    chapters.push(parsed);
  }

  return { ok: true, chapters };
}

export function propertyText(value: JsonValue): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    return value.join("、");
  }
  return JSON.stringify(value);
}

export function parsePropertyInput(raw: string): JsonValue {
  const trimmed = raw.trim();
  if (trimmed === "null") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return raw;
}

export function nextPropertyKey(properties: Properties): string {
  let index = Object.keys(properties).length + 1;
  while (Object.prototype.hasOwnProperty.call(properties, `prop_${index}`)) {
    index++;
  }
  return `prop_${index}`;
}

// Workers can finish out of order. Insert new scenes without reordering the writer's existing scenes.
export function insertDraftScenes(existing: ScreenplayScene[], incoming: ScreenplayScene[]) {
  for (const scene of incoming) {
    const index = scene.source_chapters[0];
    let at = existing.length;
    while (at > 0 && existing[at - 1].source_chapters[0] > index) at--;
    existing.splice(at, 0, scene);
  }
}

export function withoutEntity(project: Pick<ScreenplayDocument, "entities" | "relations" | "scenes">, id: string) {
  return {
    entities: project.entities.filter(e => e.id !== id),
    relations: project.relations.filter(r => r.from !== id && r.to !== id),
    scenes: project.scenes.map(scene => {
      const location = scene.slugline.location_id === id;
      const speaker = scene.beats.some(beat => beat.entity_id === id);
      if (!location && !speaker) return scene;
      return {
        ...scene,
        slugline: location ? { ...scene.slugline, location_id: null } : scene.slugline,
        beats: speaker ? scene.beats.map(beat => beat.entity_id === id ? { ...beat, entity_id: null } : beat) : scene.beats,
      };
    }),
  };
}

export function getEntityAppearingScenes(screenplay: ScreenplayDocument, entityId: string) {
  return screenplay.scenes.filter(
    (scene) =>
      scene.slugline.location_id === entityId ||
      scene.beats.some((beat) => beat.entity_id === entityId),
  );
}

export function getEntityRelations(screenplay: ScreenplayDocument, entityId: string) {
  return screenplay.relations.filter((rel) => rel.from === entityId || rel.to === entityId);
}

export function getEntityLabel(entities: ScreenplayEntity[], entityId?: string | null): string {
  if (!entityId) return "";
  const found = entities.find((item) => item.id === entityId);
  return found ? found.name || found.id : entityId;
}

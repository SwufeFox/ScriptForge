import type { Revision, RevisionChange } from "../../types/api";
import type { Snapshot } from "./storage";

const labels: Record<string, string> = {
  title: "标题", author: "作者", style: "风格", audience: "受众", notesText: "补充要求", beats: "片段", content: "内容",
  entity_id: "说话者", location_id: "地点", time: "时间", interior_exterior: "内外景", slugline: "场景信息", objective: "戏剧目标",
  summary: "摘要", properties: "属性", name: "名称", type: "类型", source_chapters: "来源章节", adaptation: "改编", review_note: "核对说明",
  from: "起点", to: "终点", evidence: "出处", notes: "备注", emotion: "情绪", open_questions: "待定线索", adaptation_reason: "改编意图",
};

function display(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") return value === "null" || value === "" ? JSON.stringify(value) : value;
  if (Array.isArray(value)) return value.map(v => display(v)).join("\n") || "[]";
  if (value && typeof value === "object") return Object.entries(value)
    .filter(([, v]) => v !== undefined).map(([k, v]) => `${labels[k] ?? k}　${display(v)}`).join("\n") || "{}";
  return String(value);
}

function compare(before: unknown, after: unknown, path: string, changes: RevisionChange[]) {
  if (before === after) return;
  if (before && after && typeof before === "object" && typeof after === "object" && Array.isArray(before) === Array.isArray(after)) {
    const a = before as Record<string, unknown>;
    const b = after as Record<string, unknown>;
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const name = Array.isArray(before) ? String(Number(key) + 1) : labels[key] ?? key;
      compare(a[key], b[key], `${path} / ${name}`, changes);
    }
    return;
  }
  changes.push({ path, before: display(before), after: display(after) });
}

// Store only the differing span, even for a full manuscript edit.
function textEdit(a: string, b: string, label: string, changes: RevisionChange[]) {
  if (a === b) return;
  let start = 0, suffix = 0;
  while (start < a.length && a[start] === b[start]) start++;
  while (suffix < Math.min(a.length, b.length) - start && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  changes.push({ path: `${label} / 字符 ${start + 1}`, before: a.slice(start, a.length - suffix), after: b.slice(start, b.length - suffix) });
}

export function recordChange(
  previous: Snapshot,
  next: Snapshot,
  origin: Pick<Revision, "author" | "title" | "time" | "turn">,
  previousText?: string,
): Snapshot {
  const changes: RevisionChange[] = [];
  const a = previous.document;
  const b = next.document;
  if (previous.draft !== next.draft) {
    const { rawText: oldText, ...oldSettings } = previous.draft;
    const { rawText, ...settings } = next.draft;
    if (oldText && rawText) textEdit(oldText, rawText, "原文", changes);
    else if (oldText !== rawText) changes.push({ path: "原文", before: `${oldText.length} 字符`, after: `${rawText.length} 字符` });
    if (!a || !b) compare(oldSettings, settings, "作品", changes);
  }
  if (a !== b) {
    for (const [key, label] of [["scenes", "场景"], ["entities", "实体"], ["relations", "关系"]] as const) {
      if (a?.[key] === b?.[key]) continue;
      const old = new Map((a?.[key] ?? []).map(item => [item.id, item]));
      const current = new Map((b?.[key] ?? []).map(item => [item.id, item]));
      for (const id of new Set([...old.keys(), ...current.keys()])) {
        const left = old.get(id), right = current.get(id);
        if (left === right) continue;
        const item = left ?? right!;
        const name = "title" in item ? item.title : "name" in item ? item.name : item.type;
        compare(left, right, `${label} · ${name} [${id}]`, changes);
      }
      if (key === "scenes" && old.size === current.size && old.size && b?.scenes.every(scene => old.has(scene.id))) {
        const before = [...old.keys()], after = [...current.keys()];
        if (before.some((id, i) => id !== after[i])) changes.push({ path: "场次顺序", before: before.join(" → "), after: after.join(" → ") });
      }
    }
    if (a && b) {
      compare(a.source, b.source, "原作", changes);
      compare(a.adaptation, b.adaptation, "改编设定", changes);
    } else {
      for (const c of (a ?? b)?.source.chapters ?? []) {
        if (c.adaptation === null) compare(a ? c : undefined, b ? c : undefined, `待核对 · ${c.title}`, changes);
      }
    }
  }
  if (!changes.length && a && next.rawEdit != null && previous.rawEdit !== next.rawEdit) {
    const baseline = previous.rawEdit ?? previousText;
    if (baseline !== undefined) {
      textEdit(baseline, next.rawEdit, "剧本文本", changes);
    }
  }
  if (!changes.length) return next;
  const revisions = previous.revisions;
  const last = revisions.at(-1);
  const first = changes[0];
  const prior = last?.changes[0];
  // A continuous text input is one editing gesture. Never merge tool executions, deletes or undo events.
  const field = (path: string) => path.slice(path.lastIndexOf("[") + 1);
  if (origin.author === "user" && last?.author === "user" && origin.title === last.title && origin.time - last.time < 1200 &&
      changes.length === 1 && last.changes.length === 1 && prior && field(prior.path) === field(first.path) && prior.after === first.before &&
      prior.before !== undefined && first.after !== undefined && first.path.includes(" / ") && !first.path.startsWith("原文 /")) {
    if (prior.before === first.after) return { ...next, revisions: revisions.slice(0, -1) };
    const merged = { ...last, time: origin.time, changes: [{ ...prior, after: first.after }] };
    return { ...next, revisions: [...revisions.slice(0, -1), merged] };
  }
  return { ...next, revisions: [...revisions, { ...origin, changes }] };
}

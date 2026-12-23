import type { AgentStreamEvent, AgentTarget, BeatPreview, ComponentPatch, ScenePreview } from "../../types/api";
import type { ScreenplayDocument } from "../../types/screenplay";

interface PreviewScene extends ScenePreview {
  beats: BeatPreview[];
}

interface Output {
  following: boolean;
  answer: string;
  description?: string;
  scenes?: PreviewScene[];
  edit?: { label: string; text: string; field: Extract<ComponentPatch, { component: "edit" }>["field"]; id?: string; beat?: number; property?: string };
}

type Preview = Pick<Output, "scenes" | "edit"> & { answer?: string };
type Patch = Exclude<ComponentPatch, { component: "activity" }>;
type Piece = { text: string; offset: number; show: (text: string) => void };
interface Writer {
  preview: Preview;
  pieces: Map<string, Piece>;
  received: Map<string, string>;
  remaining: number;
  committed: boolean;
}

function resolveText(writer: Writer, key: string, value: string, append?: true): string {
  const full = append ? (writer.received.get(key) ?? "") + value : value;
  writer.received.set(key, full);
  return full;
}

function applyPatch(call: Preview, patch: Exclude<ComponentPatch, { component: "activity" }>, target?: AgentTarget, doc?: ScreenplayDocument) {
  if (patch.component === "edit") {
    const label = patch.field === "title" ? "场景标题" : patch.field === "chapter" ? "整理目录" : target?.label ?? "";
    call.edit = { label, text: patch.text, field: patch.field, id: patch.objectId ?? target?.id, property: target?.property, beat: target?.beat };
    return;
  }
  const index = patch.component === "scene" ? patch.index : patch.scene;
  const scenes = call.scenes?.slice() ?? [];
  const scene = scenes[index] ?? { beats: [] };
  const entity = (id: string) => doc?.entities.find(e => e.id === id)?.name;
  if (patch.component === "scene") {
    const next = { ...scene, ...patch.fields };
    if (patch.fields.locationId) next.location = entity(patch.fields.locationId);
    scenes[index] = next;
  } else {
    const beats = scene.beats.slice();
    const next = { ...beats[patch.index], ...patch.fields };
    if (patch.fields.speakerId) next.speaker = entity(patch.fields.speakerId);
    beats[patch.index] = next;
    scenes[index] = { ...scene, beats };
  }
  call.scenes = scenes;
  call.edit = undefined;
}

// Patches contain the latest value of a field. Coalesce its prefixes, preserving the
// order in which fields first appeared, including when one packet contains several beats.
function stage(writer: Writer, key: string, current: string, text: string, show: Piece["show"]) {
  const previous = writer.pieces.get(key);
  const offset = text.startsWith(current) ? current.length : 0;
  if (previous) writer.remaining -= previous.text.length - previous.offset;
  writer.remaining += text.length - offset;
  writer.pieces.set(key, { text, offset, show });
}

function reveal(writer: Writer, budget: number) {
  for (const [key, piece] of writer.pieces) {
    const { text, offset } = piece;
    let end = Math.min(text.length, offset + budget);
    if (end < text.length && end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1])) end++;
    if (end === offset && end < text.length) break;
    piece.show(text.slice(0, end));
    writer.remaining -= end - offset;
    budget = Math.max(0, budget - (end - offset));
    piece.offset = end;
    if (end < text.length) break;
    writer.pieces.delete(key);
  }
}

// Only live surfaces subscribe. Committed changes go straight to the document and
// history. Playback can lag behind a burst without delaying or mutating those writes.
export function createLiveOutput() {
  const listeners = new Set<() => void>();
  const calls = new Map<string, Writer>();
  const descriptions = new Map<string, string>();
  let output: Output = { following: false, answer: "" };
  let target: AgentTarget | undefined;
  let doc: ScreenplayDocument | undefined;
  let frame: number | undefined;
  const charsPerSecond = 34;
  const catchUpMs = 3000;
  const restMs = 360;
  let previous = 0, credit = 0, lastPaint = 0, deadline = 0;
  let settled: (() => void) | undefined;
  const foreground = () => calls.values().next().value;
  let reduced: MediaQueryList | undefined;
  const motion = () => reduced && !reduced.matches && !document.hidden;

  function publish(next: Output) {
    output = next;
    for (const listener of listeners) listener();
  }
  function paint() {
    const id = calls.keys().next().value;
    publish({ following: output.following, answer: "", description: id ? descriptions.get(id) : undefined, ...foreground()?.preview });
  }
  function schedule() {
    if (frame === undefined) frame = requestAnimationFrame(tick);
  }
  function tick(now: number) {
    frame = undefined;
    const writer = foreground();
    if (!writer) { settled?.(); return; }
    if (writer.pieces.size) {
      // Use elapsed time, not packet or display frequency. Catch up on bursts and
      // bound the tail when the response has already finished.
      const windowMs = deadline ? Math.max(1, deadline - now) : catchUpMs;
      const rate = Math.max(charsPerSecond, writer.remaining * 1000 / windowMs);
      credit += previous ? Math.min(64, now - previous) * rate / 1000 : 1;
      previous = now;
      const count = Math.floor(credit);
      if (count > 0) {
        credit -= count;
        reveal(writer, deadline && now >= deadline ? Infinity : count);
        lastPaint = now;
        paint();
      }
      if (writer.pieces.size) { schedule(); return; }
    }
    if (now - lastPaint < restMs && (settled || (writer.committed && calls.size > 1))) { schedule(); return; }
    if (writer.committed && calls.size > 1) {
      remove(calls.keys().next().value!);
      return;
    }
    if (settled) settled();
  }
  function remove(id: string) {
    const active = calls.keys().next().value === id;
    calls.delete(id);
    descriptions.delete(id);
    if (!active) return;
    previous = credit = 0;
    if (foreground()?.pieces.size) schedule();
    else {
      paint();
      if (settled) schedule();
    }
  }
  function enqueue(writer: Writer, patch: Patch) {
    const preview = writer.preview;
    const apply = (part: Patch) => applyPatch(preview, part, target, doc);
    if (patch.component === "edit") {
      const full = resolveText(writer, `edit:${patch.field}`, patch.text, patch.append);
      const current = preview.edit?.field === patch.field ? preview.edit.text : "";
      stage(writer, patch.field, current, full, text => apply({ component: "edit", field: patch.field, text, objectId: patch.objectId }));
    } else if (patch.component === "beat") {
      const { scene, index, fields, append } = patch;
      const { content, ...meta } = fields;
      const key = `${scene}:${index}`;
      for (const [field, value] of Object.entries(meta)) {
        if (value === undefined) continue;
        const resolved = typeof value === "string" ? resolveText(writer, `beat:${key}:${field}`, value, append) : value;
        stage(writer, `${key}:${field}`, "", "", () => apply({ component: "beat", scene, index, fields: { [field]: resolved } }));
      }
      if (content !== undefined) {
        const full = resolveText(writer, `beat:${key}:content`, content, append);
        stage(writer, key, preview.scenes?.[scene]?.beats[index]?.content ?? "", full,
          text => apply({ component: "beat", scene, index, fields: { content: text } }));
      }
    } else {
      const { index, fields, append } = patch;
      for (const [key, value] of Object.entries(fields)) {
        if (value === undefined) continue;
        const resolved = typeof value === "string" ? resolveText(writer, `scene:${index}:${key}`, value, append) : value;
        if (key === "title" || key === "summary" || key === "objective") {
          stage(writer, `${index}:${key}`, preview.scenes?.[index]?.[key] ?? "", resolved as string,
            text => apply({ component: "scene", index, fields: { [key]: text } }));
        } else {
          stage(writer, `${index}:${key}`, "", "", () => apply({ component: "scene", index, fields: { [key]: resolved } }));
        }
      }
    }
  }
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => output,
    getEdit: () => output.edit,
    follow(following: boolean) {
      if (following !== output.following) publish({ ...output, following });
      if (!following) settled?.();
    },
    start(scope: AgentTarget | undefined, project: ScreenplayDocument | undefined, follow: boolean) {
      target = scope;
      doc = project;
      reduced = typeof window === "undefined" ? undefined : window.matchMedia("(prefers-reduced-motion: reduce)");
      publish({ answer: "", following: follow });
    },
    push(event: Extract<AgentStreamEvent, { type: "patch" | "answer" }>) {
      if (event.type === "patch" && event.patch.component === "activity") {
        const next = event.patch.append
          ? (descriptions.get(event.id) ?? "") + event.patch.description
          : event.patch.description;
        descriptions.set(event.id, next);
        if (!calls.size || calls.keys().next().value === event.id) publish({ ...output, description: next });
        return;
      }
      const id = event.type === "answer" ? "" : event.id;
      if (id && calls.has("")) remove("");
      if (!id && calls.size && !calls.has("")) return;
      let writer = calls.get(id);
      if (!writer) {
        writer = { preview: {}, pieces: new Map(), received: new Map(), remaining: 0, committed: false };
        calls.set(id, writer);
      }
      if (event.type === "answer") {
        const preview = writer.preview;
        const full = writer.pieces.get("answer")?.text ?? preview.answer ?? "";
        stage(writer, "answer", preview.answer ?? "", full + event.delta, text => { preview.answer = text; });
      } else if (event.patch.component !== "activity") enqueue(writer, event.patch);
      if (!motion() || writer !== foreground()) {
        reveal(writer, Infinity);
        if (writer === foreground()) paint();
        else if (foreground()?.committed) schedule();
      } else if (!previous && frame === undefined) tick(performance.now());
      else schedule();
    },
    complete(id: string, committed = false) {
      const writer = calls.get(id);
      if (writer && writer === foreground() && committed && motion()) {
        writer.committed = true;
        schedule();
      } else if (writer) remove(id);
      else {
        descriptions.delete(id);
        if (calls.has("")) remove("");
        else if (!calls.size && output.description) publish({ following: output.following, answer: "" });
      }
    },
    settle(signal: AbortSignal) {
      const writer = foreground();
      if (!writer || !motion() || signal.aborted || (!output.following && writer.preview.scenes)) return;
      deadline = performance.now() + catchUpMs - restMs;
      return new Promise<void>(resolve => {
        const finish = () => {
          signal.removeEventListener("abort", finish);
          document.removeEventListener("visibilitychange", finish);
          settled = undefined;
          resolve();
        };
        settled = finish;
        signal.addEventListener("abort", finish, { once: true });
        document.addEventListener("visibilitychange", finish, { once: true });
        schedule();
      });
    },
    clear() {
      settled?.();
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
      previous = credit = lastPaint = deadline = 0;
      target = undefined;
      doc = undefined;
      calls.clear();
      descriptions.clear();
      publish({ following: false, answer: "" });
    },
  };
}

export type LiveOutput = ReturnType<typeof createLiveOutput>;

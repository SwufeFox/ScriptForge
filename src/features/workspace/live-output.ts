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
interface RevealBatch {
  scenesCloned: boolean;
  clonedScenes: Set<number>;
  clonedBeats: Set<number>;
  clonedBeatItems: Map<number, Set<number>>;
}
type Piece = { text: string; offset: number; show: (text: string, batch?: RevealBatch) => void };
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

function applyPatch(
  call: Preview,
  patch: Exclude<ComponentPatch, { component: "activity" }>,
  target: AgentTarget | undefined,
  entityNames: ReadonlyMap<string, string>,
  batch?: RevealBatch,
) {
  if (patch.component === "edit") {
    const label = patch.field === "title" ? "场景标题" : patch.field === "chapter" ? "整理目录" : target?.label ?? "";
    call.edit = { label, text: patch.text, field: patch.field, id: patch.objectId ?? target?.id, property: target?.property, beat: target?.beat };
    return;
  }
  const index = patch.component === "scene" ? patch.index : patch.scene;
  if (!batch) {
    const scenes = call.scenes?.slice() ?? [];
    const scene = scenes[index] ?? { beats: [] };
    if (patch.component === "scene") {
      const next = { ...scene, ...patch.fields };
      if (patch.fields.locationId) next.location = entityNames.get(patch.fields.locationId);
      scenes[index] = next;
    } else {
      const beats = scene.beats.slice();
      const next = { ...beats[patch.index], ...patch.fields };
      if (patch.fields.speakerId) next.speaker = entityNames.get(patch.fields.speakerId);
      beats[patch.index] = next;
      scenes[index] = { ...scene, beats };
    }
    call.scenes = scenes;
    call.edit = undefined;
    return;
  }
  if (!batch.scenesCloned) {
    call.scenes = call.scenes?.slice() ?? [];
    batch.scenesCloned = true;
  }
  const scenes = call.scenes!;
  if (!batch.clonedScenes.has(index)) {
    const existing = scenes[index];
    scenes[index] = existing ? { ...existing } : { beats: [] };
    batch.clonedScenes.add(index);
    if (!existing) batch.clonedBeats.add(index);
  }
  const scene = scenes[index];
  if (patch.component === "scene") {
    Object.assign(scene, patch.fields);
    if (patch.fields.locationId) scene.location = entityNames.get(patch.fields.locationId);
  } else {
    if (!batch.clonedBeats.has(index)) {
      scene.beats = scene.beats.slice();
      batch.clonedBeats.add(index);
    }
    let clonedBeatsForScene = batch.clonedBeatItems.get(index);
    if (!clonedBeatsForScene) {
      clonedBeatsForScene = new Set();
      batch.clonedBeatItems.set(index, clonedBeatsForScene);
    }
    if (!clonedBeatsForScene.has(patch.index)) {
      scene.beats[patch.index] = { ...scene.beats[patch.index], ...patch.fields };
      clonedBeatsForScene.add(patch.index);
    } else {
      Object.assign(scene.beats[patch.index], patch.fields);
    }
    if (patch.fields.speakerId) scene.beats[patch.index].speaker = entityNames.get(patch.fields.speakerId);
  }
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
  const batch: RevealBatch | undefined = writer.pieces.size > 1
    ? { scenesCloned: false, clonedScenes: new Set(), clonedBeats: new Set(), clonedBeatItems: new Map() }
    : undefined;
  for (const [key, piece] of writer.pieces) {
    const { text, offset } = piece;
    let end = Math.min(text.length, offset + budget);
    if (end < text.length && end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1])) end++;
    if (end === offset && end < text.length) break;
    piece.show(text.slice(0, end), batch);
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
  const entityNames = new Map<string, string>();
  let output: Output = { following: false, answer: "" };
  let target: AgentTarget | undefined;
  let frame: number | undefined;
  let flushFrame: number | undefined;
  let pendingFlush = false;
  let pendingDescription: string | undefined;
  let listeningVisibility = false;
  const charsPerSecond = 34;
  const catchUpMs = 3000;
  const restMs = 360;
  let previous = 0, credit = 0, lastPaint = 0, deadline = 0;
  let settled: (() => void) | undefined;
  const foreground = () => calls.values().next().value;
  let reduced: MediaQueryList | undefined;
  const motion = () => reduced && !reduced.matches && !document.hidden;
  const canScheduleFrame = () => typeof requestAnimationFrame === "function";

  function publish(next: Output) {
    output = next;
    for (const listener of listeners) listener();
  }
  function paint() {
    const id = calls.keys().next().value;
    publish({ following: output.following, answer: "", description: id ? descriptions.get(id) : undefined, ...foreground()?.preview });
  }
  function cancelFlush() {
    if (flushFrame !== undefined && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(flushFrame);
    }
    flushFrame = undefined;
    pendingFlush = false;
    pendingDescription = undefined;
  }
  function flushForeground() {
    const desc = pendingDescription;
    cancelFlush();
    const writer = foreground();
    if (writer) {
      if (writer.pieces.size) reveal(writer, Infinity);
      paint();
    } else if (desc !== undefined) {
      publish({ ...output, description: desc });
    }
  }
  function scheduleFlush() {
    pendingFlush = true;
    if (typeof document !== "undefined" && document.hidden) return;
    if (flushFrame === undefined) {
      flushFrame = requestAnimationFrame(() => {
        flushFrame = undefined;
        flushForeground();
      });
    }
  }
  function onVisibilityChange() {
    if (typeof document !== "undefined" && !document.hidden && pendingFlush) {
      flushForeground();
    }
  }
  function attachVisibility() {
    if (!listeningVisibility && typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", onVisibilityChange);
      listeningVisibility = true;
    }
  }
  function detachVisibility() {
    if (listeningVisibility && typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      listeningVisibility = false;
    }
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
    cancelFlush();
    previous = credit = 0;
    const next = foreground();
    if (next?.pieces.size) reveal(next, Infinity);
    paint();
    if (settled) schedule();
  }
  function enqueue(writer: Writer, patch: Patch) {
    const preview = writer.preview;
    const apply = (part: Patch, batch?: RevealBatch) => applyPatch(preview, part, target, entityNames, batch);
    if (patch.component === "edit") {
      const full = resolveText(writer, `edit:${patch.field}`, patch.text, patch.append);
      const current = preview.edit?.field === patch.field ? preview.edit.text : "";
      stage(writer, patch.field, current, full, (text, batch) => apply({ component: "edit", field: patch.field, text, objectId: patch.objectId }, batch));
    } else if (patch.component === "beat") {
      const { scene, index, fields, append } = patch;
      const { content, ...meta } = fields;
      const key = `${scene}:${index}`;
      for (const [field, value] of Object.entries(meta)) {
        if (value === undefined) continue;
        const resolved = typeof value === "string" ? resolveText(writer, `beat:${key}:${field}`, value, append) : value;
        stage(writer, `${key}:${field}`, "", "", (_text, batch) => apply({ component: "beat", scene, index, fields: { [field]: resolved } }, batch));
      }
      if (content !== undefined) {
        const full = resolveText(writer, `beat:${key}:content`, content, append);
        stage(writer, key, preview.scenes?.[scene]?.beats[index]?.content ?? "", full,
          (text, batch) => apply({ component: "beat", scene, index, fields: { content: text } }, batch));
      }
    } else {
      const { index, fields, append } = patch;
      for (const [key, value] of Object.entries(fields)) {
        if (value === undefined) continue;
        const resolved = typeof value === "string" ? resolveText(writer, `scene:${index}:${key}`, value, append) : value;
        if (key === "title" || key === "summary" || key === "objective") {
          stage(writer, `${index}:${key}`, preview.scenes?.[index]?.[key] ?? "", resolved as string,
            (text, batch) => apply({ component: "scene", index, fields: { [key]: text } }, batch));
        } else {
          stage(writer, `${index}:${key}`, "", "", (_text, batch) => apply({ component: "scene", index, fields: { [key]: resolved } }, batch));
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
      settled?.();
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
      cancelFlush();
      detachVisibility();
      previous = credit = lastPaint = deadline = 0;
      calls.clear();
      descriptions.clear();
      target = scope;
      entityNames.clear();
      if (project) {
        for (const entity of project.entities) {
          if (!entityNames.has(entity.id)) entityNames.set(entity.id, entity.name);
        }
      }
      reduced = typeof window === "undefined" ? undefined : window.matchMedia("(prefers-reduced-motion: reduce)");
      attachVisibility();
      publish({ answer: "", following: follow });
    },
    push(event: Extract<AgentStreamEvent, { type: "patch" | "answer" }>) {
      if (event.type === "patch" && event.patch.component === "activity") {
        const next = event.patch.append
          ? (descriptions.get(event.id) ?? "") + event.patch.description
          : event.patch.description;
        descriptions.set(event.id, next);
        if (!calls.size || calls.keys().next().value === event.id) {
          if (!motion() && canScheduleFrame()) {
            pendingDescription = next;
            scheduleFlush();
          } else {
            publish({ ...output, description: next });
          }
        }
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
      if (writer !== foreground()) {
        if (foreground()?.committed) schedule();
      } else if (!motion()) {
        if (canScheduleFrame()) scheduleFlush();
        else {
          reveal(writer, Infinity);
          paint();
        }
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
        else if (!calls.size && (output.description || pendingDescription !== undefined)) {
          cancelFlush();
          publish({ following: output.following, answer: "" });
        } else if (pendingFlush) {
          flushForeground();
        }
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
      cancelFlush();
      detachVisibility();
      previous = credit = lastPaint = deadline = 0;
      target = undefined;
      entityNames.clear();
      calls.clear();
      descriptions.clear();
      publish({ following: false, answer: "" });
    },
  };
}

export type LiveOutput = ReturnType<typeof createLiveOutput>;

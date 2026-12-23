import type { AgentStreamEvent, BeatPreview, ComponentPatch, ScenePreview } from "../types/api";

type Fields = Record<string, unknown>;
const object = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown) => typeof value === "string" ? value : undefined;

const JSON_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

type ObjectFrame = {
  kind: "object";
  target: Fields;
  expect: "key_or_end" | "key" | "colon" | "value" | "comma_or_end";
  key: string;
};

type ArrayFrame = {
  kind: "array";
  target: unknown[];
  expect: "value_or_end" | "value" | "comma_or_end";
};

type Frame = ObjectFrame | ArrayFrame;

function isWhitespace(code: number) {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isHexDigit(code: number) {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66);
}

function setField(target: Fields, key: string, value: unknown) {
  if (key === "__proto__") {
    Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
  } else {
    target[key] = value;
  }
}

function createIncrementalObjectParser() {
  let status: "before_root" | "parsing" | "done" | "error" = "before_root";
  let mode: "structural" | "string" | "primitive" = "structural";
  let root: Fields | undefined;
  const stack: Frame[] = [];

  let strRole: "key" | "value" = "key";
  let strValue = "";
  let strEscape: "none" | "backslash" | "unicode" = "none";
  let strUnicode = "";
  let strArrayIndex = -1;

  let primBuf = "";

  function assignStringValue() {
    const frame = stack[stack.length - 1];
    if (frame.kind === "object") setField(frame.target, frame.key, strValue);
    else frame.target[strArrayIndex] = strValue;
  }

  function commitPrimitive(): boolean {
    let value: unknown;
    if (primBuf === "true") value = true;
    else if (primBuf === "false") value = false;
    else if (primBuf === "null") value = null;
    else if (JSON_NUMBER_RE.test(primBuf)) value = Number(primBuf);
    else return false;

    const frame = stack[stack.length - 1];
    if (frame.kind === "object") setField(frame.target, frame.key, value);
    else frame.target.push(value);
    frame.expect = "comma_or_end";
    primBuf = "";
    mode = "structural";
    return true;
  }

  function startValue(frame: Frame, ch: string, code: number): boolean {
    if (ch === '"') {
      strRole = "value";
      strValue = "";
      strEscape = "none";
      strUnicode = "";
      if (frame.kind === "object") {
        setField(frame.target, frame.key, "");
      } else {
        strArrayIndex = frame.target.length;
        frame.target.push("");
      }
      mode = "string";
      return true;
    }
    if (ch === "{") {
      const child: Fields = {};
      if (frame.kind === "object") setField(frame.target, frame.key, child);
      else frame.target.push(child);
      frame.expect = "comma_or_end";
      stack.push({ kind: "object", target: child, expect: "key_or_end", key: "" });
      return true;
    }
    if (ch === "[") {
      const child: unknown[] = [];
      if (frame.kind === "object") setField(frame.target, frame.key, child);
      else frame.target.push(child);
      frame.expect = "comma_or_end";
      stack.push({ kind: "array", target: child, expect: "value_or_end" });
      return true;
    }
    if (ch === "-" || (code >= 0x30 && code <= 0x39) || ch === "t" || ch === "f" || ch === "n") {
      primBuf = ch;
      mode = "primitive";
      return true;
    }
    return false;
  }

  function feed(delta: string): Fields | undefined {
    if (status === "error" || status === "done") return undefined;
    const len = delta.length;
    let i = 0;

    while (i < len) {
      if (status === "before_root") {
        const code = delta.charCodeAt(i);
        if (isWhitespace(code)) { i++; continue; }
        if (code === 0x7b /* { */) {
          root = {};
          stack.push({ kind: "object", target: root, expect: "key_or_end", key: "" });
          status = "parsing";
          i++;
          continue;
        }
        status = "error";
        return undefined;
      }

      if (status === "done") {
        // Root object already closed; ignore trailing whitespace and halt on trailing garbage.
        if (isWhitespace(delta.charCodeAt(i))) { i++; continue; }
        status = "error";
        return root;
      }

      if (mode === "string") {
        if (strEscape === "backslash") {
          const ch = delta[i++];
          switch (ch) {
            case '"': strValue += '"'; break;
            case "\\": strValue += "\\"; break;
            case "/": strValue += "/"; break;
            case "b": strValue += "\b"; break;
            case "f": strValue += "\f"; break;
            case "n": strValue += "\n"; break;
            case "r": strValue += "\r"; break;
            case "t": strValue += "\t"; break;
            case "u":
              strEscape = "unicode";
              strUnicode = "";
              continue;
            default:
              status = "error";
              return undefined;
          }
          strEscape = "none";
          continue;
        }

        if (strEscape === "unicode") {
          const code = delta.charCodeAt(i);
          if (!isHexDigit(code)) {
            status = "error";
            return undefined;
          }
          strUnicode += delta[i++];
          if (strUnicode.length === 4) {
            strValue += String.fromCharCode(parseInt(strUnicode, 16));
            strUnicode = "";
            strEscape = "none";
          }
          continue;
        }

        // Fast-path scan for a run of unescaped characters.
        const start = i;
        while (i < len) {
          const code = delta.charCodeAt(i);
          if (code === 0x22 /* " */ || code === 0x5c /* \ */ || code < 0x20) break;
          i++;
        }
        if (i > start) strValue += delta.slice(start, i);
        if (i >= len) break;

        const code = delta.charCodeAt(i);
        if (code === 0x22 /* " */) {
          i++;
          const frame = stack[stack.length - 1];
          if (strRole === "key") {
            (frame as ObjectFrame).key = strValue;
            frame.expect = "colon";
          } else {
            assignStringValue();
            frame.expect = "comma_or_end";
          }
          mode = "structural";
        } else if (code === 0x5c /* \ */) {
          i++;
          strEscape = "backslash";
        } else {
          status = "error";
          return undefined;
        }
        continue;
      }

      if (mode === "primitive") {
        const start = i;
        while (i < len) {
          const code = delta.charCodeAt(i);
          if (isWhitespace(code) || code === 0x2c /* , */ || code === 0x7d /* } */ || code === 0x5d /* ] */) break;
          i++;
        }
        if (i > start) primBuf += delta.slice(start, i);
        if (i >= len) break;
        if (!commitPrimitive()) {
          status = "error";
          return undefined;
        }
        // Re-process delimiter delta[i] in structural mode.
        continue;
      }

      // Structural mode
      const code = delta.charCodeAt(i);
      if (isWhitespace(code)) { i++; continue; }
      const ch = delta[i++];
      const frame = stack[stack.length - 1];

      if (frame.kind === "object") {
        if (frame.expect === "key_or_end") {
          if (ch === "}") {
            stack.pop();
            if (stack.length === 0) status = "done";
          } else if (ch === '"') {
            strRole = "key";
            strValue = "";
            strEscape = "none";
            strUnicode = "";
            mode = "string";
          } else {
            status = "error";
            return undefined;
          }
        } else if (frame.expect === "key") {
          if (ch === '"') {
            strRole = "key";
            strValue = "";
            strEscape = "none";
            strUnicode = "";
            mode = "string";
          } else {
            status = "error";
            return undefined;
          }
        } else if (frame.expect === "colon") {
          if (ch === ":") {
            frame.expect = "value";
          } else {
            status = "error";
            return undefined;
          }
        } else if (frame.expect === "value") {
          if (!startValue(frame, ch, code)) {
            status = "error";
            return undefined;
          }
        } else {
          // comma_or_end
          if (ch === ",") {
            frame.expect = "key";
          } else if (ch === "}") {
            stack.pop();
            if (stack.length === 0) status = "done";
          } else {
            status = "error";
            return undefined;
          }
        }
      } else {
        if (frame.expect === "value_or_end") {
          if (ch === "]") {
            stack.pop();
          } else if (!startValue(frame, ch, code)) {
            status = "error";
            return undefined;
          }
        } else if (frame.expect === "value") {
          if (!startValue(frame, ch, code)) {
            status = "error";
            return undefined;
          }
        } else {
          // comma_or_end
          if (ch === ",") {
            frame.expect = "value";
          } else if (ch === "]") {
            stack.pop();
          } else {
            status = "error";
            return undefined;
          }
        }
      }
    }

    if (mode === "string" && strRole === "value" && stack.length > 0) {
      assignStringValue();
    }
    return root;
  }

  return { feed };
}

function changed<T extends object>(previous: T, next: T) {
  let patch: Partial<T> | undefined;
  for (const key in next) {
    if (next[key] === undefined || next[key] === previous[key]) continue;
    patch ??= {};
    patch[key] = next[key];
  }
  return patch;
}

function diffFields<T extends object>(previous: T, next: T): { full: Partial<T>; patch: Partial<T>; append: boolean } | undefined {
  let full: Partial<T> | undefined;
  let delta: Partial<T> | undefined;
  let hasAppend = false;
  let hasReplacement = false;

  for (const key in next) {
    const nextVal = next[key];
    const prevVal = previous[key];
    if (nextVal === undefined || nextVal === prevVal) continue;
    full ??= {};
    delta ??= {};
    full[key] = nextVal;
    if (typeof nextVal === "string" && typeof prevVal === "string" && prevVal.length > 0) {
      if (nextVal.startsWith(prevVal)) {
        hasAppend = true;
        delta[key] = nextVal.slice(prevVal.length) as T[Extract<keyof T, string>];
      } else {
        hasReplacement = true;
        delta[key] = nextVal;
      }
    } else {
      delta[key] = nextVal;
    }
  }

  if (!full || !delta) return undefined;
  if (hasAppend && !hasReplacement) {
    return { full, patch: delta, append: true };
  }
  return { full, patch: full, append: false };
}

function editPreview(name: string, fields: Fields): Extract<ComponentPatch, { component: "edit" }> | undefined {
  const edit = (field: Extract<ComponentPatch, { component: "edit" }>["field"], value: unknown) => {
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return;
    return { component: "edit" as const, field, text: String(value), objectId: text(fields.id) };
  };
  switch (name) {
    case "replace_selection": return edit("selection", fields.text);
    case "edit_beat": return edit("beat", fields.content);
    case "upsert_scene": return fields.title ? edit("title", fields.title) : edit("summary", fields.summary || fields.objective);
    case "set_property": return edit("property", fields.action === "mark_unknown" || fields.value === null ? "未知" : fields.action === "delete" ? "删除属性" : fields.value);
    case "upsert_relation": return edit("relation", fields.type);
    case "upsert_entity": return edit("entity", fields.name);
    case "update_project": return edit("project", fields.title || fields.author || fields.style || fields.audience);
    case "set_chapters": return edit("chapter", Array.isArray(fields.chapters) ? fields.chapters.at(-1)?.title : undefined);
  }
}

// Each call has a private parser. Only public display fields leave the server, never partial JSON or reasoning.
export function componentStream(id: string, name: string, send: (event: AgentStreamEvent) => void) {
  let hasData = false;
  let description = "";
  let lastEdit: ReturnType<typeof editPreview>;
  const parser = createIncrementalObjectParser();
  const scenes: { fields: ScenePreview; beats: BeatPreview[] }[] = [];
  function emit(patch: ComponentPatch) { send({ type: "patch", id, patch }); }

  function scenePatch(scene: Fields, index: number) {
    const saved = scenes[index] ??= { fields: {}, beats: [] };
    const slug = object(scene.slugline) ? scene.slugline : scene;
    const chapter = Array.isArray(scene.source_chapters) ? scene.source_chapters[0] : undefined;
    const diff = diffFields(saved.fields, {
      chapter: typeof chapter === "number" ? chapter : undefined, title: text(scene.title),
      location: text(slug.location), locationId: text(slug.location_id), time: text(slug.time),
      summary: text(scene.summary), objective: text(scene.objective),
    });
    if (diff) {
      Object.assign(saved.fields, diff.full);
      emit(diff.append
        ? { component: "scene", index, fields: diff.patch, append: true }
        : { component: "scene", index, fields: diff.patch });
    }
    if (!Array.isArray(scene.beats)) return;
    // The previous tail may still be growing. Earlier array entries are already complete.
    for (let i = Math.max(0, saved.beats.length - 1); i < scene.beats.length; i++) {
      const beat = scene.beats[i];
      if (!object(beat)) continue;
      const previous = saved.beats[i] ??= {};
      const beatDiff = diffFields(previous, { type: text(beat.type), speaker: text(beat.speaker), speakerId: text(beat.entity_id), content: text(beat.content) });
      if (!beatDiff) continue;
      Object.assign(previous, beatDiff.full);
      emit(beatDiff.append
        ? { component: "beat", scene: index, index: i, fields: beatDiff.patch, append: true }
        : { component: "beat", scene: index, index: i, fields: beatDiff.patch });
    }
  }

  function push(delta: string) {
    if (!delta) return;
    hasData = true;
    const fields = parser.feed(delta);
    if (!fields) return;
    if (typeof fields.desc === "string" && fields.desc !== description) {
      const nextDesc = fields.desc;
      if (description.length > 0 && nextDesc.startsWith(description)) {
        const suffix = nextDesc.slice(description.length);
        description = nextDesc;
        emit({ component: "activity", description: suffix, append: true });
      } else {
        description = nextDesc;
        emit({ component: "activity", description });
      }
    }
    if (fields.lookup !== undefined) return;
    if (name === "write_scenes" && Array.isArray(fields.scenes)) {
      for (let i = Math.max(0, scenes.length - 1); i < fields.scenes.length; i++) {
        const scene = fields.scenes[i];
        if (object(scene)) scenePatch(scene, i);
      }
    } else if (name === "upsert_scene" && Array.isArray(fields.beats)) {
      scenePatch(fields, 0);
    } else {
      const edit = editPreview(name, fields);
      if (edit && edit.text && (!lastEdit || changed(lastEdit, edit))) {
        const prevEdit = lastEdit;
        lastEdit = edit;
        if (prevEdit && prevEdit.field === edit.field && prevEdit.text.length > 0 && edit.text.startsWith(prevEdit.text)) {
          emit({ ...edit, text: edit.text.slice(prevEdit.text.length), append: true });
        } else {
          emit(edit);
        }
      }
    }
  }

  return { id, push, discard() { if (hasData) send({ type: "tool_discard", id }); } };
}

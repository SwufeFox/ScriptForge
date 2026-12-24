import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { blankWorkspaceFormValues } from "../src/features/workspace/form";
import { createWorkspaceSaver, type Snapshot } from "../src/features/workspace/storage";
import {
  EMPTY_MANUSCRIPT,
  parseManuscript,
  resolveWorkspaceManuscript,
} from "../src/lib/manuscript";
import {
  createDebouncedDraftSession,
  createDraftController,
  DRAFT_DEBOUNCE_MS,
} from "../src/lib/use-debounced-draft";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function buildLargeNovel(chapters: number, targetChars: number): string {
  const header = "# 沧海长歌\n\n";
  const perChapter = Math.max(200, Math.floor((targetChars - header.length) / chapters));
  const paragraph = "夜色低垂，雾港的灯塔在海面上划出一道苍白的光束，潮水拍打着防波堤，发出低沉而持续的回响。\n";
  const parts: string[] = [header];
  for (let i = 1; i <= chapters; i++) {
    const title = `第${i}章 风起雾港\n`;
    const bodyTarget = Math.max(paragraph.length, perChapter - title.length);
    const repeats = Math.ceil(bodyTarget / paragraph.length);
    parts.push(title, paragraph.repeat(repeats).slice(0, bodyTarget), "\n\n");
  }
  return parts.join("");
}

function makeInitialSnapshot(rawText = ""): Snapshot {
  return {
    draft: { ...blankWorkspaceFormValues, rawText },
    document: null,
    original: null,
    rawEdit: null,
    chapter: 1,
    scene: null,
    reading: false,
    conversation: [],
    revisions: [],
    undo: null,
  };
}

describe("Intake draft buffering and gated manuscript parsing", () => {
  describe("Gated parseManuscript", () => {
    it("skips parseManuscript completely and returns static EMPTY_MANUSCRIPT while intake is active", () => {
      const novel = buildLargeNovel(200, 977_000);
      assert.ok(novel.length >= 900_000, `expected >= 900k chars, got ${novel.length}`);

      let parseCalls = 0;
      const trackedParse = (text: string) => {
        parseCalls++;
        return parseManuscript(text);
      };

      // Simulate 25 consecutive keystrokes while reading=false and script=null
      let current = novel;
      const t0 = performance.now();
      for (let i = 0; i < 25; i++) {
        current += String.fromCharCode(65 + (i % 26));
        const result = resolveWorkspaceManuscript(current, false, trackedParse);
        assert.strictEqual(result, EMPTY_MANUSCRIPT);
      }
      const elapsedMs = performance.now() - t0;

      assert.equal(parseCalls, 0);
      assert.ok(
        elapsedMs < 50,
        `expected 25 gated intake updates to complete in < 50 ms, took ${elapsedMs.toFixed(2)} ms`,
      );
    });

    it("parses identically to parseManuscript once reading or script becomes active", () => {
      const novel = buildLargeNovel(200, 587_000);
      let parseCalls = 0;
      const trackedParse = (text: string) => {
        parseCalls++;
        return parseManuscript(text);
      };

      const gatedResult = resolveWorkspaceManuscript(novel, true, trackedParse);
      const directResult = parseManuscript(novel);

      assert.equal(parseCalls, 1);
      assert.deepEqual(gatedResult, directResult);
      assert.equal(gatedResult.title, "沧海长歌");
      assert.equal(gatedResult.indexed, true);
      assert.equal(gatedResult.chapters.length, 200);
      assert.ok(gatedResult.words > 500_000);
    });
  });

  describe("Intake debounced draft lifecycle", () => {
    it("buffers 25 consecutive keystrokes on a ~1.0M-char novel with zero root commits and zero parses during the burst", async () => {
      const novel = buildLargeNovel(200, 977_000);
      const controller = createDraftController();
      let workspaceRawText = "";
      let workspaceRenders = 0;
      let parseCalls = 0;
      const localDraft: { current: string | null } = { current: null };

      const session = createDebouncedDraftSession({
        getCommittedValue: () => workspaceRawText,
        onCommit: (next) => {
          workspaceRawText = next;
          workspaceRenders++;
          resolveWorkspaceManuscript(workspaceRawText, false, (text) => {
            parseCalls++;
            return parseManuscript(text);
          });
        },
        onPendingChange: (pending) => {
          localDraft.current = pending;
        },
        delayMs: DRAFT_DEBOUNCE_MS,
      });

      const unregister = controller.register({
        flush: () => session.flush(),
        cancel: () => session.cancel(),
      });

      // Paste the 1.0M-char novel and type 25 consecutive characters
      let current = novel;
      const t0 = performance.now();
      session.setValue(current);
      for (let i = 0; i < 25; i++) {
        current += "字";
        session.setValue(current);
      }
      const burstMs = performance.now() - t0;

      assert.equal(workspaceRenders, 0);
      assert.equal(parseCalls, 0);
      assert.equal(localDraft.current, current);
      assert.equal(Boolean((localDraft.current ?? workspaceRawText).trim()), true);
      assert.ok(
        burstMs < 50,
        `expected paste + 25 buffered keystrokes to take < 50 ms, took ${burstMs.toFixed(2)} ms`,
      );

      // Submit flushes immediately and parses once
      const latest = localDraft.current ?? workspaceRawText;
      session.flush();
      const submitted = parseManuscript(latest);
      parseCalls++;

      assert.equal(workspaceRenders, 1);
      assert.equal(workspaceRawText, current);
      assert.equal(parseCalls, 1);
      assert.equal(submitted.chapters.length, 200);
      assert.equal(submitted.title, "沧海长歌");

      // Wait past debounce window to ensure no duplicate commit occurs
      await new Promise((resolve) => setTimeout(resolve, DRAFT_DEBOUNCE_MS + 60));
      assert.equal(workspaceRenders, 1);

      unregister();
      session.dispose();
    });

    it("flushes synchronously on blur and pagehide and persists through WorkspaceSaver.flush()", async () => {
      const controller = createDraftController();
      const writes: Snapshot[] = [];
      const saver = createWorkspaceSaver({
        write: async (next) => {
          writes.push(next);
        },
      });

      let snapshot = makeInitialSnapshot("");
      const session = createDebouncedDraftSession({
        getCommittedValue: () => snapshot.draft.rawText,
        onCommit: (next) => {
          snapshot = { ...snapshot, draft: { ...snapshot.draft, rawText: next } };
        },
        delayMs: DRAFT_DEBOUNCE_MS,
      });

      const unregister = controller.register({
        flush: () => session.flush(),
        cancel: () => session.cancel(),
      });

      // Typing without waiting for debounce, then triggering pagehide
      session.setValue("# 雾港\n第一章 开端\n海风吹过码头。");
      assert.equal(snapshot.draft.rawText, "");

      // Simulate Workspace onPageHide: flushAll -> schedule -> saver.flush()
      controller.flushAll();
      saver.schedule(snapshot, { streaming: false });
      await saver.flush();

      assert.equal(snapshot.draft.rawText, "# 雾港\n第一章 开端\n海风吹过码头。");
      assert.equal(writes.length, 1);
      assert.equal(writes[0].draft.rawText, "# 雾港\n第一章 开端\n海风吹过码头。");

      // Simulate blur flush on subsequent edit
      session.setValue("# 雾港\n第一章 开端\n海风吹过码头，汽笛响起。");
      session.flush();
      assert.equal(snapshot.draft.rawText, "# 雾港\n第一章 开端\n海风吹过码头，汽笛响起。");

      unregister();
      session.dispose();
      saver.dispose();
    });

    it("flushes before importFiles checks draft.rawText and cancels pending timers on replace or unmount", async () => {
      const controller = createDraftController();
      const commits: string[] = [];
      let committed = "";

      const session = createDebouncedDraftSession({
        getCommittedValue: () => committed,
        onCommit: (next) => {
          committed = next;
          commits.push(next);
        },
        delayMs: DRAFT_DEBOUNCE_MS,
      });

      const unregister = controller.register({
        flush: () => session.flush(),
        cancel: () => session.cancel(),
      });

      // User types unsaved intake text, then drops a file before debounce expires
      session.setValue("未提交的草稿正文");
      assert.equal(committed, "");

      // importFiles calls controller.flushAll() before inspecting rawText.trim()
      controller.flushAll();
      assert.equal(Boolean(committed.trim()), true);
      assert.deepEqual(commits, ["未提交的草稿正文"]);

      // User edits again, then confirms replacement (replace calls controller.cancelAll())
      session.setValue("即将被替换的旧文本");
      assert.equal(session.hasPending(), true);
      controller.cancelAll();
      assert.equal(session.hasPending(), false);

      await new Promise((resolve) => setTimeout(resolve, DRAFT_DEBOUNCE_MS + 60));
      assert.deepEqual(commits, ["未提交的草稿正文"]);

      // Unmount (dispose) cancels pending timers without committing stale text
      session.setValue("卸载前的残留文本");
      assert.equal(session.hasPending(), true);
      session.dispose();

      await new Promise((resolve) => setTimeout(resolve, DRAFT_DEBOUNCE_MS + 60));
      assert.deepEqual(commits, ["未提交的草稿正文"]);

      unregister();
    });
  });

  describe("Component wiring regression guards", () => {
    it("gates parseManuscript and wires intakeDrafts in workspace.tsx", () => {
      const source = fs.readFileSync(
        path.join(repoRoot, "src/components/workspace.tsx"),
        "utf8",
      );

      assert.doesNotMatch(
        source,
        /useMemo\(\(\)\s*=>\s*parseManuscript\(draft\.rawText\)/,
        "Workspace must not unconditionally run parseManuscript on every draft.rawText change",
      );
      assert.match(source, /const shouldParseManuscript = data\.reading \|\| Boolean\(script\);/);
      assert.match(source, /const \[intakeDrafts\] = useState\(\(\) => createDraftController\(\)\);/);
      assert.match(source, /intakeDrafts\.flushAll\(\);/);
      assert.match(source, /intakeDrafts\.cancelAll\(\);/);
      assert.match(source, /const handleIntakeText = useCallback\(/);
      assert.match(source, /const handleIntakeRead = useCallback\(/);
      assert.match(source, /draftController=\{intakeDrafts\}/);
      assert.match(source, /onText=\{handleIntakeText\}/);
      assert.match(source, /onRead=\{handleIntakeRead\}/);
    });

    it("buffers Textarea with useDebouncedDraft and flushes on blur/submit in intake-stage.tsx", () => {
      const source = fs.readFileSync(
        path.join(repoRoot, "src/components/intake-stage.tsx"),
        "utf8",
      );

      assert.match(source, /useDebouncedDraft\(text,\s*onText,\s*\{\s*controller:\s*draftController\s*\}\)/);
      assert.match(source, /onBlur=\{intakeDraft\.flush\}/);
      assert.match(source, /intakeDraft\.flush\(\);/);
      assert.match(source, /Boolean\(intakeDraft\.value\.trim\(\)\)/);
      assert.match(source, /export const IntakeStage = memo\(/);
    });

    it("wraps CinemaWallpaper in React.memo in cinema-wallpaper.tsx", () => {
      const source = fs.readFileSync(
        path.join(repoRoot, "src/components/cinema-wallpaper.tsx"),
        "utf8",
      );

      assert.match(source, /export const CinemaWallpaper = memo\(/);
    });
  });
});

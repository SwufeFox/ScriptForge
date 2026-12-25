import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { blankWorkspaceFormValues } from "../src/features/workspace/form";
import { recordChange } from "../src/features/workspace/revisions";
import type { Snapshot } from "../src/features/workspace/storage";
import { screenplayToToml, tomlToScreenplay } from "../src/lib/formats";
import type { ScreenplayDocument } from "../src/types/screenplay";

const ROOT = process.cwd();

function readSource(relativePath: string): string {
  return fs.readFileSync(path.join(ROOT, relativePath), "utf8");
}

function getStaticImportSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  const staticImportRe = /^\s*import\s+(?!type\b)[\s\S]*?\s+from\s+["']([^"']+)["']/gm;
  let match: RegExpExecArray | null;
  while ((match = staticImportRe.exec(source)) !== null) {
    specifiers.push(match[1]);
  }
  const sideEffectImportRe = /^\s*import\s+["']([^"']+)["']/gm;
  while ((match = sideEffectImportRe.exec(source)) !== null) {
    specifiers.push(match[1]);
  }
  return specifiers;
}

function makeSampleDocument(): ScreenplayDocument {
  return {
    version: "1.0",
    source: {
      title: "雾港回声",
      author: "测试作者",
      language: "zh-CN",
      chapter_count: 1,
      chapters: [{ index: 1, title: "第一章 雾港", adaptation: null, review_note: "@note" }],
    },
    adaptation: {
      style: "电影剧本",
      notes: ["保持紧凑"],
    },
    entities: [
      { id: "char_lin", type: "character", name: "林舟", properties: { tag: "@null", empty: null } },
    ],
    relations: [],
    scenes: [
      {
        id: "sc_1",
        title: "码头初遇",
        source_chapters: [1],
        slugline: {
          interior_exterior: "EXT",
          location_id: null,
          time: "清晨",
        },
        summary: "大雾弥漫。",
        beats: [{ type: "action", content: "林舟站在码头边。" }],
      },
    ],
  };
}

function makeSnapshot(doc: ScreenplayDocument, rawEdit: string | null = null): Snapshot {
  return {
    draft: { ...blankWorkspaceFormValues, title: doc.source.title, rawText: "第一章 雾港\n大雾弥漫。" },
    document: doc,
    original: doc,
    rawEdit,
    chapter: 1,
    scene: doc.scenes[0]?.id ?? null,
    reading: false,
    conversation: [],
    revisions: [],
    undo: null,
  };
}

describe("Eager bundle boundaries", () => {
  it("keeps toast, tooltip, dialog, dropdown-menu, direct-edit, formats.ts, and Noto Serif SC out of eager module static imports", () => {
    const eagerFiles = [
      "app/layout.tsx",
      "src/components/providers.tsx",
      "src/components/studio-header.tsx",
      "src/components/workspace.tsx",
      "src/components/direction-context.tsx",
      "src/features/workspace/agent.ts",
      "src/features/workspace/revisions.ts",
      "src/features/workspace/storage.ts",
    ];
    const forbidden = [
      "@appica/ui-react/toast",
      "@appica/ui-react/tooltip",
      "@appica/ui-react/dialog",
      "@appica/ui-react/dropdown-menu",
      "@fontsource-variable/noto-serif-sc",
      "./direct-edit",
      "../lib/formats",
      "../../lib/formats",
    ];

    for (const file of eagerFiles) {
      const imports = getStaticImportSpecifiers(readSource(file));
      for (const spec of forbidden) {
        assert.equal(
          imports.includes(spec),
          false,
          `${file} must not statically import ${spec} (found: ${imports.join(", ")})`,
        );
      }
    }
  });

  it("defers Noto Serif SC to lazy studio views and keeps book-type off IntakeStage", () => {
    const intakeStage = readSource("src/components/intake-stage.tsx");
    assert.doesNotMatch(intakeStage, /\bbook-type\b/);

    const lazyFontEntries = [
      "src/components/book-reader.tsx",
      "src/components/result-panel.tsx",
      "src/components/agent-panel.tsx",
    ];
    for (const file of lazyFontEntries) {
      const imports = getStaticImportSpecifiers(readSource(file));
      assert.equal(
        imports.includes("@fontsource-variable/noto-serif-sc"),
        true,
        `${file} must import @fontsource-variable/noto-serif-sc (found: ${imports.join(", ")})`,
      );
    }
  });

  it("keeps ThemeProvider in providers.tsx and mounts TooltipProvider(delay=300) at lazy stage boundaries", () => {
    const providers = readSource("src/components/providers.tsx");
    assert.match(providers, /ThemeProvider/);
    assert.doesNotMatch(providers, /ToastProvider|Toaster|TooltipProvider/);

    const bookReader = readSource("src/components/book-reader.tsx");
    const resultPanel = readSource("src/components/result-panel.tsx");
    assert.match(bookReader, /<TooltipProvider\s+delay=\{300\}>/);
    assert.match(resultPanel, /<TooltipProvider\s+delay=\{300\}>/);
  });

  it("preserves ConfirmDialog accessibility attributes in confirm-dialog.tsx", () => {
    const confirmDialog = readSource("src/components/confirm-dialog.tsx");
    assert.match(confirmDialog, /closeLabel="关闭"/);
    assert.match(confirmDialog, /className="max-w-sm"/);
    assert.match(confirmDialog, /取消/);
    assert.match(confirmDialog, /确定/);
  });

  it("defers StudioHeader overflow menu to studio-overflow-menu.tsx with accessible fallback attributes", () => {
    const studioHeader = readSource("src/components/studio-header.tsx");
    assert.match(studioHeader, /dynamic\(/);
    assert.match(studioHeader, /import\(["']\.\/studio-overflow-menu["']\)/);
    assert.match(studioHeader, /aria-label="更多"/);
    assert.match(studioHeader, /aria-haspopup="menu"/);
    assert.match(studioHeader, /aria-expanded=\{false\}/);

    const overflowMenu = readSource("src/components/studio-overflow-menu.tsx");
    const overflowImports = getStaticImportSpecifiers(overflowMenu);
    assert.equal(overflowImports.includes("@appica/ui-react/dropdown-menu"), true);
    assert.equal(overflowImports.includes("@appica/ui-react/hooks/use-theme"), true);
  });
});

describe("Deferred TOML formats and synchronous revision diffing", () => {
  it("preserves @null and @@ escaping round-trips and validation errors in formats.ts", () => {
    const doc = makeSampleDocument();
    const toml = screenplayToToml(doc);
    assert.match(toml, /null_encoding\s*=\s*"@null"/);

    const parsed = tomlToScreenplay(toml);
    assert.equal(parsed.source.chapters[0].adaptation, null);
    assert.equal(parsed.source.chapters[0].review_note, "@note");
    assert.equal(parsed.entities[0].properties?.tag, "@null");
    assert.equal(parsed.entities[0].properties?.empty, null);

    assert.throws(
      () => tomlToScreenplay('title = "missing fields"'),
      /剧本缺少原作信息、改编设定或剧本数据。/,
    );
    assert.throws(
      () =>
        tomlToScreenplay(`
entities = [{ type = "character" }]
relations = []
scenes = []
[source]
title = "test"
chapters = []
[adaptation]
style = "电影"
`),
      /请检查场景、人物或地点的格式。/,
    );
  });

  it("diffs raw TOML edits synchronously using the caller-provided previousText baseline", () => {
    const doc = makeSampleDocument();
    const baselineToml = screenplayToToml(doc);
    const editedToml = `${baselineToml}\n# 注释\n`;
    const prev = makeSnapshot(doc, null);
    const next = { ...prev, rawEdit: editedToml };

    const recorded = recordChange(
      prev,
      next,
      { author: "user", title: "编辑剧本文本", time: 1000 },
      baselineToml,
    );

    assert.equal(recorded.revisions.length, 1);
    assert.equal(recorded.revisions[0].changes.length, 1);
    assert.match(recorded.revisions[0].changes[0].path, /^剧本文本 \/ 字符 /);
    assert.equal(recorded.revisions[0].changes[0].before, "");
    assert.equal(recorded.revisions[0].changes[0].after, "\n# 注释\n");

    const editedAgain = `${baselineToml}\n# 备注\n`;
    const nextAgain = recordChange(
      recorded,
      { ...recorded, rawEdit: editedAgain },
      { author: "user", title: "编辑剧本文本", time: 2500 },
      baselineToml,
    );
    assert.equal(nextAgain.revisions.length, 2);
    assert.equal(nextAgain.revisions[1].changes[0].before, "注释");
    assert.equal(nextAgain.revisions[1].changes[0].after, "备注");
  });
});

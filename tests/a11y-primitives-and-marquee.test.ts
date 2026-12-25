import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AccessibleScrollArea, StatusRegion, ToggleButton } from "../src/components/a11y-primitives";
import { DirectionContext } from "../src/components/direction-context";
import { IntakeStage } from "../src/components/intake-stage";
import { ScriptStudio } from "../src/components/script-studio";
import { createLiveOutput } from "../src/features/workspace/live-output";
import type { ScreenplayDocument } from "../src/types/screenplay";

const ROOT = process.cwd();

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(ROOT, relativePath), "utf8");
}

function makeSampleScreenplay(): ScreenplayDocument {
  return {
    version: "1.0",
    source: {
      title: "雾港回声",
      author: "测试作者",
      language: "zh-CN",
      chapter_count: 1,
      chapters: [{ index: 1, title: "第一章 雾港" }],
    },
    adaptation: { style: "悬疑" },
    entities: [
      { id: "e1", name: "林默", type: "character", properties: {} },
      { id: "e2", name: "雾港码头", type: "location", properties: {} },
    ],
    relations: [
      { id: "r1", from: "e1", to: "e2", type: "前往" },
    ],
    scenes: [
      {
        id: "sc_1",
        title: "码头初遇",
        source_chapters: [1],
        slugline: {
          interior_exterior: "EXT",
          location_id: "e2",
          time: "清晨",
        },
        summary: "大雾弥漫。",
        beats: [{ type: "action", content: "林默站在码头边。" }],
      },
    ],
  };
}

describe("AccessibleScrollArea primitive", () => {
  it("renders role=region and aria-label on the scroll-area viewport by default", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        AccessibleScrollArea,
        { label: "场次列表", className: "h-40" },
        React.createElement("div", null, "内容"),
      ),
    );
    assert.match(html, /data-slot="scroll-area-viewport"[^>]*role="region"/);
    assert.match(html, /data-slot="scroll-area-viewport"[^>]*aria-label="场次列表"/);
  });

  it("supports role=log and forwards additional viewportProps without losing ARIA attributes", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        AccessibleScrollArea,
        {
          label: "活动日志",
          role: "log",
          viewportProps: { className: "custom-vp" },
        },
        React.createElement("div", null, "日志条目"),
      ),
    );
    assert.match(html, /data-slot="scroll-area-viewport"[^>]*role="log"/);
    assert.match(html, /data-slot="scroll-area-viewport"[^>]*aria-label="活动日志"/);
    assert.match(html, /custom-vp/);
  });
});

describe("ScriptStudio and StoryGraph AccessibleScrollArea adoption", () => {
  it("renders ScriptStudio scroll viewports with role=region and non-empty aria-label", () => {
    const noop = () => {};
    const live = createLiveOutput();
    const html = renderToStaticMarkup(
      React.createElement(
        DirectionContext.Provider,
        {
          value: {
            aim: noop,
            running: false,
            reading: new Set<number>(),
            live,
          },
        },
        React.createElement(ScriptStudio, {
          screenplay: makeSampleScreenplay(),
          onChange: noop,
          selectedSceneId: "sc_1",
          onSelectScene: noop,
          onInspectEntity: noop,
          chapter: 1,
        }),
      ),
    );

    assert.match(html, /data-slot="scroll-area-viewport"[^>]*role="region"[^>]*aria-label="场次列表"/);
    assert.match(html, /data-slot="scroll-area-viewport"[^>]*role="region"[^>]*aria-label="剧本成稿"/);

    const source = readRepoFile("src/components/script-studio.tsx");
    assert.doesNotMatch(source, /<ScrollArea\b/);
    assert.match(source, /<AccessibleScrollArea[^>]*label="场次列表"/);
    assert.match(source, /<AccessibleScrollArea[^>]*label="场景结构"/);
    assert.match(source, /<AccessibleScrollArea[^>]*label="剧本成稿"/);
  });

  it("replaces all four StoryGraph ScrollAreas with labeled AccessibleScrollAreas", () => {
    const source = readRepoFile("src/components/story-graph.tsx");
    assert.doesNotMatch(source, /<ScrollArea\b/);
    assert.match(source, /<AccessibleScrollArea[^>]*label="实体列表"/);
    assert.match(source, /<AccessibleScrollArea[^>]*label="关系列表"/);
    assert.match(source, /<AccessibleScrollArea[^>]*label="实体详情"/);
    assert.match(source, /<AccessibleScrollArea[^>]*label="关系详情"/);
  });
});

describe("IntakeStage motion ToggleButton", () => {
  it("uses ToggleButton with aria-pressed and static label 暂停背景动画", () => {
    const noop = () => {};
    const html = renderToStaticMarkup(
      React.createElement(IntakeStage, {
        ready: true,
        text: "",
        onText: noop,
        onRead: noop,
      }),
    );

    assert.match(html, /class="[^"]*intake-motion-toggle[^"]*"/);
    assert.match(html, /aria-pressed="false"/);
    assert.match(html, /<span>暂停背景动画<\/span>/);
    assert.doesNotMatch(html, /恢复背景动画/);

    const source = readRepoFile("src/components/intake-stage.tsx");
    assert.match(source, /<ToggleButton[\s\S]*?pressed=\{effectivePaused\}/);
    assert.doesNotMatch(source, /恢复背景动画/);

    // Verify ToggleButton renders aria-pressed="true" when pressed
    const pressedHtml = renderToStaticMarkup(
      React.createElement(ToggleButton, { pressed: true, variant: "ghost" }, "暂停背景动画"),
    );
    assert.match(pressedHtml, /aria-pressed="true"/);
    assert.match(pressedHtml, /暂停背景动画/);
  });
});

describe("Workspace persistent StatusRegion", () => {
  it("mounts a persistent StatusRegion and removes conditional role=status from fallback and drop-cover", () => {
    const source = readRepoFile("src/components/workspace.tsx");
    assert.match(source, /<StatusRegion\s+className="sr-only">\{workspaceStatus\}<\/StatusRegion>/);
    assert.doesNotMatch(source, /className="drop-cover"[^>]*role="status"/);
    assert.doesNotMatch(source, /role="status"[^>]*className="drop-cover"/);
    assert.doesNotMatch(source, /<p className="m-auto" role="status">正在排版…<\/p>/);

    // Verify StatusRegion stays mounted in the DOM when empty and announces updates when populated
    const emptyHtml = renderToStaticMarkup(
      React.createElement(StatusRegion, { className: "sr-only" }, null),
    );
    assert.match(emptyHtml, /role="status"/);
    assert.match(emptyHtml, /aria-live="polite"/);
    assert.match(emptyHtml, /aria-atomic="true"/);

    const activeHtml = renderToStaticMarkup(
      React.createElement(StatusRegion, { className: "sr-only" }, "松开以打开文件"),
    );
    assert.match(activeHtml, /role="status"/);
    assert.match(activeHtml, /松开以打开文件/);
  });
});

describe("Activity feed marquee removal (WCAG 2.2 SC 2.2.2)", () => {
  it("removes pan-line infinite marquee and uses static truncation with reduced-motion-gated feed-up", () => {
    const css = readRepoFile("app/globals.css");
    assert.doesNotMatch(css, /@keyframes\s+pan-line/);
    assert.doesNotMatch(css, /\bpan-line\b/);
    assert.doesNotMatch(css, /\.activity-window\s*\{\s*container-type:\s*inline-size/);
    assert.doesNotMatch(css, /\.activity-scroll\s+div\s*\{[^}]*width:\s*max-content/);
    assert.match(css, /\.activity-scroll\s+div\s*\{[^}]*text-overflow:\s*ellipsis/);
    assert.match(css, /\.activity-scroll\s+div\s*\{\s*animation:\s*feed-up\s+\.35s\s+ease-out;\s*\}/);

    const agentPanel = readRepoFile("src/components/agent-panel.tsx");
    assert.match(agentPanel, /stream\.slice\(-4\)\.map\(\(\{\s*id,\s*text\s*\}\)\s*=>\s*<div key=\{id\} className="truncate">\{text\}<\/div>\)/);
  });
});

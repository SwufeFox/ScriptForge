import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ThemeProvider } from "@appica/ui-react/providers/theme-provider";
import {
  buildAccessibleLabel,
  hasLabelInName,
  normalizeAccessibleText,
} from "../src/components/a11y-primitives";
import { StudioHeader } from "../src/components/studio-header";
import { StoryGraph } from "../src/components/story-graph";
import { DirectionContext } from "../src/components/direct-edit";
import type { ScreenplayDocument } from "../src/types/screenplay";

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'");
}

function getAttr(tag: string, attrName: string): string | null {
  const match = new RegExp(`\\b${attrName}="([^"]*)"`, "i").exec(tag);
  return match ? decodeHtmlEntities(match[1]) : null;
}

function stripTags(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  );
}

function extractElementsByTag(
  html: string,
  tagName: "button" | "g",
): Array<{ openTag: string; innerHtml: string }> {
  const results: Array<{ openTag: string; innerHtml: string }> = [];
  const openRe = new RegExp(`<${tagName}\\b[^>]*>`, "gi");
  let match: RegExpExecArray | null;
  while ((match = openRe.exec(html)) !== null) {
    const openTag = match[0];
    if (openTag.endsWith("/>")) {
      results.push({ openTag, innerHtml: "" });
      continue;
    }
    let depth = 1;
    let cursor = openRe.lastIndex;
    const tokenRe = new RegExp(`<(\\/?)${tagName}\\b[^>]*>`, "gi");
    tokenRe.lastIndex = cursor;
    let tok: RegExpExecArray | null;
    while ((tok = tokenRe.exec(html)) !== null) {
      if (tok[1] === "/") {
        depth -= 1;
        if (depth === 0) {
          results.push({
            openTag,
            innerHtml: html.slice(cursor, tok.index),
          });
          break;
        }
      } else if (!tok[0].endsWith("/>")) {
        depth += 1;
      }
    }
  }
  return results;
}

function extractSvgTextLabels(innerHtml: string): string[] {
  const labels: string[] = [];
  const textRe = /<text\b[^>]*>([\s\S]*?)<\/text>/gi;
  let match: RegExpExecArray | null;
  while ((match = textRe.exec(innerHtml)) !== null) {
    const cleaned = normalizeAccessibleText(decodeHtmlEntities(match[1].replace(/<[^>]+>/g, "")));
    if (cleaned) {
      labels.push(cleaned);
    }
  }
  return labels;
}

function extractElementsById(html: string): Map<string, string> {
  const map = new Map<string, string>();
  const re = /<([a-z0-9]+)\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/\1>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    const id = decodeHtmlEntities(match[2]);
    const text = normalizeAccessibleText(decodeHtmlEntities(match[3].replace(/<[^>]+>/g, " ")));
    map.set(id, text);
  }
  return map;
}

describe("a11y-primitives accessible naming helpers", () => {
  it("normalizes ASCII and full-width whitespace consistently", () => {
    assert.equal(normalizeAccessibleText("  验证\u3000口令 \n "), "验证 口令");
    assert.equal(normalizeAccessibleText("  Verify   token  "), "Verify token");
  });

  it("follows W3C Technique G211 for exact visible label matches (Chinese and Latin)", () => {
    assert.equal(buildAccessibleLabel("验证口令"), "验证口令");
    assert.equal(buildAccessibleLabel("导出"), "导出");
    assert.equal(buildAccessibleLabel("  Verify token  "), "Verify token");
    assert.equal(buildAccessibleLabel(["林默", "character"]), "林默 character");
    assert.equal(buildAccessibleLabel(["林默", "", null, undefined]), "林默");
    assert.equal(buildAccessibleLabel("验证口令", "验证口令"), "验证口令");
    assert.equal(buildAccessibleLabel("Verify Token", "verify token"), "Verify Token");
  });

  it("follows W3C Technique G208 when appending trailing context", () => {
    assert.equal(buildAccessibleLabel("历史", "历史对话与改动"), "历史对话与改动");
    assert.equal(buildAccessibleLabel("打开", "打开文件"), "打开文件");
    assert.equal(buildAccessibleLabel("打开文件", "打开文件"), "打开文件");
    assert.equal(buildAccessibleLabel("Save", "Save draft"), "Save draft");
    assert.equal(buildAccessibleLabel("Save", "draft"), "Save draft");
    // Preserves Latin word boundaries instead of treating "Saved" as starting with "Save"
    assert.equal(buildAccessibleLabel("Save", "Saved"), "Save Saved");
  });

  it("normalizes Common Failure F96 patterns by keeping visible text intact at the start", () => {
    // Chinese split-word F96 pattern ("验证访问口令" inserts "访问" inside "验证口令")
    const normalizedZh = buildAccessibleLabel("验证口令", "验证访问口令");
    assert.equal(normalizedZh.startsWith("验证口令"), true);
    assert.equal(hasLabelInName("验证口令", normalizedZh), true);

    // Chinese + Latin SVG node split F96 pattern
    const normalizedNode = buildAccessibleLabel(["林默", "character"], "类型：character，2 条关系");
    assert.equal(normalizedNode.startsWith("林默 character"), true);
    assert.equal(hasLabelInName(["林默", "character"], normalizedNode), true);

    // Latin split-word and omitted-label F96 patterns
    const normalizedEnSplit = buildAccessibleLabel("Verify token", "Verify access token");
    assert.equal(normalizedEnSplit.startsWith("Verify token"), true);
    assert.equal(hasLabelInName("Verify token", normalizedEnSplit), true);

    const normalizedEnOmitted = buildAccessibleLabel("Submit", "Send form");
    assert.equal(normalizedEnOmitted.startsWith("Submit"), true);
    assert.equal(hasLabelInName("Submit", normalizedEnOmitted), true);
  });

  it("rejects Common Failure F96 patterns in hasLabelInName across Chinese and Latin strings", () => {
    // Failing F96 cases
    assert.equal(hasLabelInName("验证口令", "验证访问口令"), false);
    assert.equal(hasLabelInName(["林默", "character"], "林默，类型：character，2 条关系"), false);
    assert.equal(hasLabelInName(["林默", "character"], "character 林默"), false);
    assert.equal(hasLabelInName("Verify token", "Verify access token"), false);
    assert.equal(hasLabelInName("Submit form", "Send"), false);
    assert.equal(hasLabelInName("导出", ""), false);

    // Passing WCAG 2.2 SC 2.5.3 cases
    assert.equal(hasLabelInName("验证口令", "验证口令"), true);
    assert.equal(hasLabelInName("历史", "历史对话与改动"), true);
    assert.equal(hasLabelInName("打开", "打开文件"), true);
    assert.equal(hasLabelInName(["林默", "character"], "林默 character"), true);
    assert.equal(hasLabelInName("Verify token", "verify token (settings)"), true);
  });
});

describe("label-content-name-mismatch regression checks on rendered views", () => {
  it("renders StudioHeader buttons without label-content-name-mismatch violations", () => {
    const noop = () => {};
    const html = renderToStaticMarkup(
      React.createElement(
        ThemeProvider,
        { defaultTheme: "light", enableSystem: false },
        React.createElement(StudioHeader, {
          title: "雾港回声",
          active: "graph",
          hasSource: true,
          hasScript: true,
          hasOriginal: true,
          running: false,
          saved: "saved",
          onTab: noop,
          onOpen: noop,
          onExport: noop,
          onNew: noop,
          onReset: noop,
          onSettings: noop,
          onSource: noop,
          authenticated: false,
          onAuth: noop,
          historyOpen: false,
          historyPanelId: "history-panel",
          onHistory: noop,
          resuming: false,
        }),
      ),
    );

    const buttons = extractElementsByTag(html, "button");
    assert.ok(buttons.length > 0, "expected StudioHeader to render buttons");

    let checkedAuthButton = false;
    for (const btn of buttons) {
      const ariaLabel = getAttr(btn.openTag, "aria-label");
      const visibleText = normalizeAccessibleText(stripTags(btn.innerHtml));
      if (ariaLabel && visibleText) {
        assert.equal(
          hasLabelInName(visibleText, ariaLabel),
          true,
          `Button visible text "${visibleText}" must be contained in aria-label "${ariaLabel}"`,
        );
        assert.equal(
          ariaLabel.toLowerCase().startsWith(visibleText.toLowerCase()),
          true,
          `Button aria-label "${ariaLabel}" should start with visible text "${visibleText}"`,
        );
      }
      if (visibleText === "验证口令") {
        checkedAuthButton = true;
        assert.equal(ariaLabel, "验证口令");
        assert.equal(getAttr(btn.openTag, "title"), "验证访问口令");
      }
    }
    assert.equal(checkedAuthButton, true, "expected unauthenticated 验证口令 button to be rendered");
  });

  it("renders StoryGraph SVG entity nodes with Label-in-Name aria-label and aria-describedby descriptions", () => {
    const screenplay: ScreenplayDocument = {
      version: "1.0",
      source: {
        title: "雾港回声",
        language: "zh-CN",
        chapter_count: 1,
        chapters: [{ index: 1, title: "第一章" }],
      },
      adaptation: { style: "悬疑" },
      entities: [
        { id: "e1", name: "林默", type: "character", properties: {} },
        { id: "e2", name: "雾港码头", type: "location", properties: {} },
        { id: "e3", name: "Alice", type: "", properties: {} },
      ],
      relations: [
        { id: "r1", from: "e1", to: "e2", type: "前往" },
      ],
      scenes: [],
    };
    const noop = () => {};
    const html = renderToStaticMarkup(
      React.createElement(
        DirectionContext.Provider,
        {
          value: {
            aim: noop,
            running: false,
            reading: new Set<number>(),
            live: { mode: "idle", text: "" } as unknown as Parameters<typeof DirectionContext.Provider>[0]["value"] extends infer V ? V extends { live: infer L } ? L : never : never,
          },
        },
        React.createElement(StoryGraph, {
          screenplay,
          onChange: noop,
          selectedEntityId: null,
          selectedRelationId: null,
          onSelectEntity: noop,
          onSelectRelation: noop,
          onJumpToScene: noop,
        }),
      ),
    );

    const idTextMap = extractElementsById(html);
    const interactiveGroups = extractElementsByTag(html, "g").filter(
      (g) => getAttr(g.openTag, "role") === "button",
    );

    // 3 entity nodes + 1 relation edge = 4 interactive SVG groups
    const entityNodes = interactiveGroups.filter((g) => getAttr(g.openTag, "aria-describedby") !== null);
    assert.equal(entityNodes.length, 3, "expected all 3 entity nodes to render with aria-describedby");

    for (const node of entityNodes) {
      const ariaLabel = getAttr(node.openTag, "aria-label");
      const describedBy = getAttr(node.openTag, "aria-describedby");
      const visibleTexts = extractSvgTextLabels(node.innerHtml);

      assert.ok(ariaLabel, "entity node must have aria-label");
      assert.ok(visibleTexts.length > 0, "entity node must have visible <text> labels");
      assert.equal(
        hasLabelInName(visibleTexts, ariaLabel),
        true,
        `SVG node visible texts [${visibleTexts.join(", ")}] must be contained in aria-label "${ariaLabel}"`,
      );
      assert.equal(
        ariaLabel.startsWith(visibleTexts.join(" ")),
        true,
        `SVG node aria-label "${ariaLabel}" must start with visible texts "${visibleTexts.join(" ")}"`,
      );
      assert.equal(
        ariaLabel.includes("，类型："),
        false,
        `SVG node aria-label "${ariaLabel}" must not insert "，类型：" between visible texts`,
      );

      assert.ok(describedBy, "entity node must reference a description via aria-describedby");
      const description = idTextMap.get(describedBy);
      assert.ok(description, `expected element with id="${describedBy}" to exist in rendered DOM`);
      assert.match(description, /类型：/);
      assert.match(description, /\d+ 条关系/);
    }

    // Verify specific expected names and descriptions
    const linMoNode = entityNodes.find((n) => getAttr(n.openTag, "aria-label") === "林默 character");
    assert.ok(linMoNode, 'expected "林默 character" node');
    assert.equal(idTextMap.get(getAttr(linMoNode.openTag, "aria-describedby")!), "类型：character，1 条关系");

    const aliceNode = entityNodes.find((n) => getAttr(n.openTag, "aria-label") === "Alice");
    assert.ok(aliceNode, 'expected "Alice" node without empty trailing type');
    assert.equal(idTextMap.get(getAttr(aliceNode.openTag, "aria-describedby")!), "类型：实体，0 条关系");
  });
});

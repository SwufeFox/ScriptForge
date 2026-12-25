import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Chip } from "../src/components/chip";
import { Loader } from "../src/components/dots-loader";
import { ToggleChip } from "../src/components/toggle-chip";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const SOURCE_DIRS = ["src", "app"];
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
const FORBIDDEN_IMPORTS = [
  "@appica/ui-react/chip",
  "@appica/ui-react/loader",
  "motion/react",
];

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(fullPath));
    } else if (SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
      results.push(fullPath);
    }
  }
  return results;
}

describe("Local CSS primitives (Chip, ToggleChip, Loader) bundle and ARIA regression", () => {
  it("contains zero imports of @appica/ui-react/chip, @appica/ui-react/loader, or motion/react in src/ and app/", () => {
    const violations: string[] = [];
    for (const relDir of SOURCE_DIRS) {
      const absDir = path.join(REPO_ROOT, relDir);
      if (!fs.existsSync(absDir)) continue;
      for (const filePath of collectSourceFiles(absDir)) {
        const content = fs.readFileSync(filePath, "utf8");
        for (const forbidden of FORBIDDEN_IMPORTS) {
          if (content.includes(forbidden)) {
            violations.push(`${path.relative(REPO_ROOT, filePath)} imports "${forbidden}"`);
          }
        }
      }
    }
    assert.deepEqual(violations, []);
  });

  it("renders Loader decoratively by default and supports opt-in role=status with Chinese sr-only labels", () => {
    const defaultHtml = renderToStaticMarkup(React.createElement(Loader));
    assert.match(defaultHtml, /^<span[^>]*data-slot="loader"[^>]*aria-hidden="true"/);
    assert.doesNotMatch(defaultHtml, /\brole="status"/);
    assert.doesNotMatch(defaultHtml, /<span class="sr-only">/);
    assert.doesNotMatch(defaultHtml, /Loading/);
    assert.match(defaultHtml, /<svg[^>]*width="0\.8em"[^>]*height="0\.35em"[^>]*viewBox="0 0 28 12"[^>]*aria-hidden="true"/);
    assert.match(defaultHtml, /text-primary/);
    assert.doesNotMatch(defaultHtml, /text-current/);
    assert.doesNotMatch(defaultHtml, /\bvariant=/);
    assert.match(defaultHtml, /<circle[^>]*cx="4"[^>]*cy="6"[^>]*r="4"/);
    assert.match(defaultHtml, /<circle[^>]*cx="14"[^>]*cy="6"[^>]*r="4"/);
    assert.match(defaultHtml, /<circle[^>]*cx="24"[^>]*cy="6"[^>]*r="4"/);

    const statusDefaultHtml = renderToStaticMarkup(
      React.createElement(Loader, { role: "status" }),
    );
    const statusOuterTag = statusDefaultHtml.match(/^<span\b[^>]*>/)?.[0] ?? "";
    assert.match(statusOuterTag, /data-slot="loader"/);
    assert.match(statusOuterTag, /role="status"/);
    assert.doesNotMatch(statusOuterTag, /\baria-hidden=/);
    assert.doesNotMatch(statusOuterTag, /\baria-label=/);
    assert.match(statusDefaultHtml, /<span class="sr-only">加载中<\/span>/);

    const customHtml = renderToStaticMarkup(
      React.createElement(Loader, {
        role: "status",
        variant: "dots",
        currentColor: true,
        "aria-label": "正在查阅",
        className: "ms-auto text-xl",
      }),
    );
    const customOuterTag = customHtml.match(/^<span\b[^>]*>/)?.[0] ?? "";
    assert.match(customOuterTag, /data-slot="loader"/);
    assert.match(customOuterTag, /role="status"/);
    assert.match(customOuterTag, /class="[^"]*ms-auto text-xl"/);
    assert.doesNotMatch(customOuterTag, /\baria-hidden=/);
    assert.doesNotMatch(customOuterTag, /aria-label="正在查阅"/);
    assert.match(customHtml, /<span class="sr-only">正在查阅<\/span>/);
    assert.match(customHtml, /text-current/);
    assert.doesNotMatch(customHtml, /text-primary/);
  });

  it("renders Chip as a native button with data-slot=chip, exact size classes, and disabled focus attributes", () => {
    const smHtml = renderToStaticMarkup(
      React.createElement(Chip, { size: "sm", variant: "soft", title: "第一章" }, "第一章"),
    );
    assert.match(smHtml, /^<button\b/);
    assert.match(smHtml, /data-slot="chip"/);
    assert.match(smHtml, /type="button"/);
    assert.match(smHtml, /tabindex="0"/i);
    assert.match(smHtml, /title="第一章"/);
    assert.match(smHtml, /\bh-6\b/);
    assert.match(smHtml, /\bpx-2\b/);
    assert.doesNotMatch(smHtml, /\bh-10\b/);
    assert.doesNotMatch(smHtml, /\bpx-5\b/);

    const disabledHtml = renderToStaticMarkup(
      React.createElement(Chip, { disabled: true, size: "lg", variant: "outline" }, "禁用"),
    );
    assert.match(disabledHtml, /\bdisabled=""/);
    assert.match(disabledHtml, /data-disabled=""/);
    assert.match(disabledHtml, /aria-disabled="true"/);
    assert.match(disabledHtml, /tabindex="-1"/i);
    assert.match(disabledHtml, /\bh-10\b/);
  });

  it("renders ToggleChip with aria-pressed and primary/outline variants", () => {
    const pressedHtml = renderToStaticMarkup(
      React.createElement(ToggleChip, { pressed: true, size: "sm" }, "全部"),
    );
    assert.match(pressedHtml, /data-slot="chip"/);
    assert.match(pressedHtml, /aria-pressed="true"/);
    assert.match(pressedHtml, /bg-primary/);

    const unpressedHtml = renderToStaticMarkup(
      React.createElement(ToggleChip, { pressed: false, size: "sm" }, "角色"),
    );
    assert.match(unpressedHtml, /data-slot="chip"/);
    assert.match(unpressedHtml, /aria-pressed="false"/);
    assert.match(unpressedHtml, /bg-background/);
    assert.doesNotMatch(unpressedHtml, /bg-primary/);
  });
});

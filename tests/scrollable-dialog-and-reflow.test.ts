import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ScrollableDialogBody } from "../src/components/a11y-primitives";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

describe("ScrollableDialogBody primitive", () => {
  it("wraps @appica/ui-react DialogBody with scroll and flex constraints", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        ScrollableDialogBody,
        { className: "space-y-4", label: "改编设定表单" },
        React.createElement("p", null, "表单内容"),
      ),
    );

    assert.match(html, /data-slot="dialog-body"/);
    assert.match(html, /\bsf-scroll-region\b/);
    assert.match(html, /\bmin-h-0\b/);
    assert.match(html, /\bflex-1\b/);
    assert.match(html, /\boverflow-y-auto\b/);
    assert.match(html, /\boverscroll-contain\b/);
    assert.match(html, /\bspace-y-4\b/);
    assert.match(html, /aria-label="改编设定表单"/);
    assert.doesNotMatch(html, /\btabindex=/i);
  });

  it("exposes region role and tabIndex when explicitly focusable", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        ScrollableDialogBody,
        { label: "访问口令表单", tabIndex: 0 },
        React.createElement("p", null, "口令"),
      ),
    );

    assert.match(html, /\btabindex="0"/i);
    assert.match(html, /\brole="region"/);
    assert.match(html, /aria-label="访问口令表单"/);
  });
});

describe("SourceDrawer and AuthDialog scrollable dialog structure", () => {
  it("uses ScrollableDialogBody, responsive textarea min-height, and shrink-0 footer in SourceDrawer", () => {
    const source = fs.readFileSync(path.join(REPO_ROOT, "src/components/source-drawer.tsx"), "utf8");
    assert.match(source, /import\s*\{[^}]*ScrollableDialogBody[^}]*\}\s*from\s*["']\.\/a11y-primitives["']/);
    assert.doesNotMatch(source, /<DialogBody\b/);
    assert.match(source, /<ScrollableDialogBody\b[^>]*className="space-y-4"/);
    assert.match(source, /min-h-32\s+h-\[50dvh\]/);
    assert.match(source, /<DialogFooter\b[^>]*className="shrink-0"/);
  });

  it("uses ScrollableDialogBody, flex-col form, and shrink-0 footer in AuthDialog", () => {
    const source = fs.readFileSync(path.join(REPO_ROOT, "src/components/auth-dialog.tsx"), "utf8");
    assert.match(source, /import\s*\{[^}]*ScrollableDialogBody[^}]*\}\s*from\s*["']\.\/a11y-primitives["']/);
    assert.doesNotMatch(source, /<DialogBody\b/);
    assert.match(source, /<form\b[^>]*className="[^"]*\bflex\b[^"]*\bmin-h-0\b[^"]*\bflex-1\b[^"]*\bflex-col\b[^"]*"/);
    assert.match(source, /<ScrollableDialogBody\b[^>]*className="space-y-4"/);
    assert.match(source, /<DialogFooter\b[^>]*className="shrink-0"/);
  });
});

describe("Responsive shell reflow media query in app/globals.css", () => {
  it("unlocks .studio-shell height and relaxes fade masks and script overflow at max-height 420px or max-width 640px", () => {
    const css = fs.readFileSync(path.join(REPO_ROOT, "app/globals.css"), "utf8");

    // Desktop rules remain intact
    assert.match(css, /\.studio-shell\s*\{\s*height:\s*100dvh;\s*overflow:\s*clip;/);
    assert.match(css, /\.reader-scroll\s*\{[^}]*mask-image:\s*linear-gradient\(black calc\(100% - 3rem\),\s*transparent\)/);
    assert.match(css, /\.chapter-list\s*\{[^}]*mask-image:\s*linear-gradient\(black calc\(100% - 3rem\),transparent\)/);

    // Responsive reflow media query
    const mediaMatch = /@media\s*\(max-height:\s*420px\),\s*\(max-width:\s*640px\)\s*\{([\s\S]*?)\n\}/.exec(css);
    assert.ok(mediaMatch, "expected @media (max-height: 420px), (max-width: 640px) block in app/globals.css");
    const block = mediaMatch[1];

    assert.match(block, /\.studio-shell\s*\{[^}]*height:\s*auto;[^}]*min-height:\s*100dvh;[^}]*overflow-x:\s*clip;[^}]*overflow-y:\s*auto;/);
    assert.match(block, /\.reader-scroll\s*,\s*\.chapter-list\s*\{[^}]*mask-image:\s*none;/);
    assert.match(block, /\.studio-shell\[data-view=script\]\s+\.result-room\s*\{[^}]*overflow:\s*visible;/);
  });
});

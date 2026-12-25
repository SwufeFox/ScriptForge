import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import postcss from "postcss";
import tailwindcss from "@tailwindcss/postcss";
import { SkipLink } from "../src/components/skip-link";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const GLOBALS_PATH = path.join(REPO_ROOT, "app", "globals.css");

type Rgb = [number, number, number];

function parseOklch(expr: string): { l: number; c: number; h: number; a: number } {
  const match =
    /oklch\(\s*([0-9.]+%?)\s+([0-9.]+)\s+([0-9.]+)(?:\s*\/\s*([0-9.]+%?))?\s*\)/i.exec(expr);
  assert.ok(match, `Expected valid oklch(...) expression, got: ${expr}`);
  const l = match[1].endsWith("%") ? parseFloat(match[1]) / 100 : parseFloat(match[1]);
  const c = parseFloat(match[2]);
  const h = parseFloat(match[3]);
  const a = match[4]
    ? match[4].endsWith("%")
      ? parseFloat(match[4]) / 100
      : parseFloat(match[4])
    : 1;
  return { l, c, h, a };
}

function linearToSrgbChannel(v: number): number {
  const clamped = Math.max(0, Math.min(1, v));
  return clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
}

function srgbToLinearChannel(v: number): number {
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

function oklchToSrgb(l: number, c: number, h: number): Rgb {
  const rad = (h * Math.PI) / 180;
  const a = c * Math.cos(rad);
  const b = c * Math.sin(rad);
  const l_ = l + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = l - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = l - 0.0894841775 * a - 1.291485548 * b;
  const l3 = l_ * l_ * l_;
  const m3 = m_ * m_ * m_;
  const s3 = s_ * s_ * s_;
  const lr = +4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3;
  const lg = -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3;
  const lb = -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3;
  return [linearToSrgbChannel(lr), linearToSrgbChannel(lg), linearToSrgbChannel(lb)];
}

function compositeOver(fg: Rgb, alpha: number, bg: Rgb): Rgb {
  return [
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
  ];
}

function relativeLuminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map(srgbToLinearChannel);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(c1: Rgb, c2: Rgb): number {
  const l1 = relativeLuminance(c1);
  const l2 = relativeLuminance(c2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function extractCssBlock(css: string, selectorRegex: RegExp): string {
  const match = selectorRegex.exec(css);
  assert.ok(match, `Expected CSS block matching ${selectorRegex}`);
  const braceStart = css.indexOf("{", match.index);
  assert.ok(braceStart >= 0);
  let depth = 1;
  let i = braceStart + 1;
  while (i < css.length && depth > 0) {
    if (css[i] === "{") depth += 1;
    else if (css[i] === "}") depth -= 1;
    i += 1;
  }
  return css.slice(braceStart + 1, i - 1);
}

function extractToken(block: string, prop: string): string {
  const re = new RegExp(`${prop.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:\\s*([^;]+);`);
  const match = re.exec(block);
  assert.ok(match, `Expected token ${prop} in block:\n${block}`);
  return match[1].trim();
}

describe("Dark-surface semantic tokens and layered focus fixes", () => {
  const globalsCss = fs.readFileSync(GLOBALS_PATH, "utf8");

  it("defines [data-surface=\"dark\"] focus and translucent surface tokens with WCAG-compliant contrast", () => {
    const rootBlock = extractCssBlock(globalsCss, /:root\s*\{/);
    const darkSurfaceBlock = extractCssBlock(globalsCss, /\[data-surface=["']dark["']\]\s*\{/);

    const ink = parseOklch(extractToken(rootBlock, "--ink"));
    const screen = parseOklch(extractToken(rootBlock, "--screen"));
    const inkRgb = oklchToSrgb(ink.l, ink.c, ink.h);
    const screenRgb = oklchToSrgb(screen.l, screen.c, screen.h);

    for (const ringProp of ["--focus-ring", "--focus-ring-input", "--focus-ring-primary"]) {
      const ringColor = parseOklch(extractToken(darkSurfaceBlock, ringProp));
      const ringRgb = oklchToSrgb(ringColor.l, ringColor.c, ringColor.h);
      const ratio = contrastRatio(ringRgb, inkRgb);
      assert.ok(
        ratio >= 3,
        `Expected [data-surface="dark"] ${ringProp} contrast >= 3:1 against --ink, got ${ratio.toFixed(2)}:1`,
      );
    }

    const bgSubtle = parseOklch(extractToken(darkSurfaceBlock, "--background-subtle"));
    const bgMuted = parseOklch(extractToken(darkSurfaceBlock, "--background-muted"));
    const subtleOverInk = compositeOver(oklchToSrgb(bgSubtle.l, bgSubtle.c, bgSubtle.h), bgSubtle.a, inkRgb);
    const mutedOverInk = compositeOver(oklchToSrgb(bgMuted.l, bgMuted.c, bgMuted.h), bgMuted.a, inkRgb);

    const hoverRatio = contrastRatio(screenRgb, subtleOverInk);
    const restRatio = contrastRatio(screenRgb, mutedOverInk);
    assert.ok(
      hoverRatio >= 4.5,
      `Expected --screen on [data-surface="dark"] --background-subtle over --ink >= 4.5:1, got ${hoverRatio.toFixed(2)}:1`,
    );
    assert.ok(
      restRatio >= 4.5,
      `Expected --screen on [data-surface="dark"] --background-muted over --ink >= 4.5:1, got ${restRatio.toFixed(2)}:1`,
    );
  });

  it("layers .directory .book-search inside @layer components without box-shadow: none and preserves focus utilities", async () => {
    const componentsBlock = extractCssBlock(globalsCss, /@layer\s+components\s*\{/);
    assert.match(componentsBlock, /\.directory\s+\.book-search\s*\{/);
    assert.doesNotMatch(componentsBlock, /\.directory\s+\.book-search\s*\{[^}]*box-shadow\s*:\s*none/);
    assert.match(
      componentsBlock,
      /\.directory\s+\.book-search:focus-within\s*\{[^}]*outline\s*:\s*2px\s+solid\s+transparent/,
      "expected forced-colors transparent outline fallback on .directory .book-search:focus-within",
    );

    const unlayeredCss = globalsCss.replace(/@layer\s+components\s*\{[\s\S]*?\n\}/g, "");
    assert.doesNotMatch(
      unlayeredCss,
      /\.directory\s+\.book-search\b/,
      ".directory .book-search must not remain unlayered",
    );

    const tailwindPlugin = tailwindcss() as unknown as postcss.AcceptedPlugin;
    const compiled = (await postcss([tailwindPlugin]).process(globalsCss, { from: GLOBALS_PATH })).css;
    assert.match(
      compiled,
      /has-focus\\:ring-\\\[3px\\\]/,
      "compiled CSS must include @appica/ui-react Input focus ring utility",
    );
    assert.match(
      compiled,
      /has-focus\\:ring-ring-input/,
      "compiled CSS must include @appica/ui-react Input focus ring color utility",
    );
  });

  it("applies W3C Technique C40 two-color focus rings on SkipLink and .sf-scroll-region", () => {
    const skipLinkRule = extractCssBlock(globalsCss, /\.sf-skip-link:focus-visible\s*\{/);
    assert.match(skipLinkRule, /outline\s*:\s*2px\s+solid\s+var\(--screen\)/);
    assert.match(skipLinkRule, /box-shadow\s*:[^;]*var\(--ink\)/);

    const scrollRegionRule = extractCssBlock(globalsCss, /\.sf-scroll-region:focus-visible\s*\{/);
    assert.match(scrollRegionRule, /outline\s*:\s*2px\s+solid\s+var\(--screen\)/);
    assert.match(scrollRegionRule, /box-shadow\s*:\s*inset[^;]*var\(--ink\)/);
    assert.match(scrollRegionRule, /mask-image\s*:\s*none/);
  });

  it("replaces .activity-window opacity: .64 with --foreground-muted achieving >= 4.5:1 in light and dark modes", () => {
    const activityRule = extractCssBlock(globalsCss, /\.activity-window\s*\{/);
    assert.doesNotMatch(activityRule, /\bopacity\s*:/, ".activity-window must not reduce opacity");
    assert.match(activityRule, /color\s*:\s*var\(--foreground-muted\)/);

    const rootBlock = extractCssBlock(globalsCss, /:root\s*\{/);
    const darkBlock = extractCssBlock(globalsCss, /\.dark\s*\{/);

    const lightStudioRgb: Rgb = [1, 1, 1];
    const lightBinding = parseOklch(extractToken(rootBlock, "--binding"));
    const lightBindingRgb = oklchToSrgb(lightBinding.l, lightBinding.c, lightBinding.h);
    const lightMuted = parseOklch(extractToken(rootBlock, "--foreground-muted"));
    const lightMutedRgb = oklchToSrgb(lightMuted.l, lightMuted.c, lightMuted.h);

    assert.ok(contrastRatio(lightMutedRgb, lightStudioRgb) >= 4.5);
    assert.ok(contrastRatio(lightMutedRgb, lightBindingRgb) >= 4.5);

    const darkStudio = parseOklch(extractToken(darkBlock, "--studio"));
    const darkStudioRgb = oklchToSrgb(darkStudio.l, darkStudio.c, darkStudio.h);
    const darkBinding = parseOklch(extractToken(darkBlock, "--binding"));
    const darkBindingRgb = oklchToSrgb(darkBinding.l, darkBinding.c, darkBinding.h);
    const darkMuted = parseOklch(extractToken(darkBlock, "--foreground-muted"));
    const darkMutedRgb = oklchToSrgb(darkMuted.l, darkMuted.c, darkMuted.h);

    assert.ok(contrastRatio(darkMutedRgb, darkStudioRgb) >= 4.5);
    assert.ok(contrastRatio(darkMutedRgb, darkBindingRgb) >= 4.5);
  });

  it("renders sf-skip-link on SkipLink and applies data-surface=\"dark\" on intake .studio-shell and .book-cover", () => {
    const skipHtml = renderToStaticMarkup(React.createElement(SkipLink));
    assert.match(skipHtml, /class="[^"]*\bsf-skip-link\b/);
    assert.doesNotMatch(skipHtml, /focus-visible:ring-ring-input/);

    const workspaceSource = fs.readFileSync(
      path.join(REPO_ROOT, "src", "components", "workspace.tsx"),
      "utf8",
    );
    assert.match(
      workspaceSource,
      /<div[^>]*className="studio-shell"[^>]*data-view=\{active \? view : "intake"\}[^>]*data-surface=\{!active \? "dark" : undefined\}/,
      "intake .studio-shell must carry data-surface=\"dark\"",
    );

    const bookReaderSource = fs.readFileSync(
      path.join(REPO_ROOT, "src", "components", "book-reader.tsx"),
      "utf8",
    );
    assert.match(
      bookReaderSource,
      /<div[^>]*className="book-cover"[^>]*data-surface="dark"/,
      ".book-cover must carry data-surface=\"dark\"",
    );
    assert.match(
      bookReaderSource,
      /<Input[^>]*className="book-search"/,
      "BookReader search input must render with book-search class",
    );
  });
});

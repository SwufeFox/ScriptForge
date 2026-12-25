import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const GLOBALS_CSS = fs.readFileSync(path.join(REPO_ROOT, "app/globals.css"), "utf8");
const STORY_GRAPH_TSX = fs.readFileSync(
  path.join(REPO_ROOT, "src/components/story-graph.tsx"),
  "utf8",
);

interface Rgb {
  r: number;
  g: number;
  b: number;
}

function oklchToLinearRgb(l: number, c: number, hDeg: number): Rgb {
  const hRad = (hDeg * Math.PI) / 180;
  const a = c * Math.cos(hRad);
  const b = c * Math.sin(hRad);

  const l_ = l + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = l - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = l - 0.0894841775 * a - 1.291485548 * b;

  const l3 = l_ * l_ * l_;
  const m3 = m_ * m_ * m_;
  const s3 = s_ * s_ * s_;

  return {
    r: +4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3,
    g: -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3,
    b: -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3,
  };
}

function parseOklch(expr: string): { l: number; c: number; h: number } {
  const match = expr.trim().match(/^oklch\(\s*([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)\s*\)$/);
  assert.ok(match, `Expected oklch(L C H), got: ${expr}`);
  return {
    l: Number(match[1]),
    c: Number(match[2]),
    h: Number(match[3]),
  };
}

function relativeLuminance(rgb: Rgb): number {
  return 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b;
}

function contrastRatio(fgExpr: string, bgExpr: string): number {
  const fg = parseOklch(fgExpr);
  const bg = parseOklch(bgExpr);
  const l1 = relativeLuminance(oklchToLinearRgb(fg.l, fg.c, fg.h));
  const l2 = relativeLuminance(oklchToLinearRgb(bg.l, bg.c, bg.h));
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function extractThemeBlock(css: string, selector: ":root" | ".dark"): Record<string, string> {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const blockMatch = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  assert.ok(blockMatch, `Missing ${selector} block in app/globals.css`);
  const tokens: Record<string, string> = {};
  for (const match of blockMatch[1].matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    tokens[match[1]] = match[2].trim();
  }
  return tokens;
}

describe("WCAG 2.2 SC 1.4.11 non-text contrast tokens", () => {
  const lightTokens = extractThemeBlock(GLOBALS_CSS, ":root");
  const darkTokens = extractThemeBlock(GLOBALS_CSS, ".dark");

  const lightBackground = "oklch(1 0 0)";
  const lightBinding = lightTokens["--binding"];
  const darkBackground = "oklch(0.13 0.028 261.692)";
  const darkStudio = darkTokens["--studio"];
  const darkBinding = darkTokens["--binding"];

  const requiredTokens = [
    "--border-control",
    "--graph-edge",
    "--graph-edge-dimmed",
    "--graph-arrow",
    "--chart-1",
    "--chart-2",
    "--chart-3",
    "--chart-4",
    "--chart-5",
  ];

  it("keeps all non-text contrast and chart OKLCH tokens strictly inside the sRGB gamut", () => {
    for (const [themeName, tokens] of [
      [":root", lightTokens],
      [".dark", darkTokens],
    ] as const) {
      for (const name of requiredTokens) {
        const value = tokens[name];
        assert.ok(value, `Missing ${name} in ${themeName}`);
        const { l, c, h } = parseOklch(value);
        const rgb = oklchToLinearRgb(l, c, h);
        for (const [channel, v] of Object.entries(rgb)) {
          assert.ok(
            v >= -1e-4 && v <= 1 + 1e-4,
            `${themeName} ${name} (${value}) is out of sRGB gamut: ${channel}=${v}`,
          );
        }
      }
    }
  });

  it("meets >= 3:1 WCAG 2.2 non-text contrast in light mode across target surfaces", () => {
    assert.ok(contrastRatio(lightTokens["--border-control"], lightBackground) >= 3);
    assert.ok(contrastRatio(lightTokens["--border-control"], lightBinding) >= 3);
    assert.ok(contrastRatio(lightTokens["--graph-edge"], lightBackground) >= 3);
    assert.ok(contrastRatio(lightTokens["--graph-edge-dimmed"], lightBackground) >= 3);
    assert.ok(contrastRatio(lightTokens["--graph-arrow"], lightBackground) >= 3);

    for (let i = 1; i <= 5; i++) {
      const token = lightTokens[`--chart-${i}`];
      assert.ok(
        contrastRatio(token, lightBackground) >= 3,
        `Light --chart-${i} failed 3:1 vs --background`,
      );
      assert.ok(
        contrastRatio(token, lightBinding) >= 3,
        `Light --chart-${i} failed 3:1 vs --binding`,
      );
    }
  });

  it("meets >= 3:1 WCAG 2.2 non-text contrast in dark mode across target surfaces", () => {
    assert.ok(contrastRatio(darkTokens["--border-control"], darkBackground) >= 3);
    assert.ok(contrastRatio(darkTokens["--border-control"], darkStudio) >= 3);
    assert.ok(contrastRatio(darkTokens["--border-control"], darkBinding) >= 3);
    assert.ok(contrastRatio(darkTokens["--graph-edge"], darkBackground) >= 3);
    assert.ok(contrastRatio(darkTokens["--graph-edge-dimmed"], darkBackground) >= 3);
    assert.ok(contrastRatio(darkTokens["--graph-arrow"], darkBackground) >= 3);

    for (let i = 1; i <= 5; i++) {
      const token = darkTokens[`--chart-${i}`];
      assert.ok(
        contrastRatio(token, darkBackground) >= 3,
        `Dark --chart-${i} failed 3:1 vs --background`,
      );
      assert.ok(
        contrastRatio(token, darkStudio) >= 3,
        `Dark --chart-${i} failed 3:1 vs --studio`,
      );
    }
  });

  it("applies --border-control to form input boundaries while preserving intake and decorative dividers", () => {
    assert.match(
      GLOBALS_CSS,
      /\.directory \.book-search\s*\{[^}]*border-color:\s*var\(--border-control\)/,
    );
    assert.match(
      GLOBALS_CSS,
      /(?<!\[data-view=intake\] )\.agent-composer\s*\{[^}]*border:\s*1px solid var\(--border-control\)/,
    );
    assert.match(
      GLOBALS_CSS,
      /\.agent-dock\[data-running\] \.agent-composer\s*\{[^}]*border-color:\s*var\(--border-control\)/,
    );
    assert.match(
      GLOBALS_CSS,
      /\[data-view=intake\] \.agent-composer\s*\{[^}]*border-color:\s*oklch\(1 0 0 \/ \.37\)/,
    );
    assert.match(GLOBALS_CSS, /\.studio-bar\s*\{[^}]*border-bottom:\s*1px solid var\(--border\)/);
    assert.match(
      GLOBALS_CSS,
      /\.book-sidebar\s*\{[^}]*border-inline-end:\s*1px solid var\(--border\)/,
    );
    assert.match(GLOBALS_CSS, /\.script-paper\s*\{[^}]*border:\s*1px solid var\(--border\)/);
  });

  it("uses contrast tokens and dashed strokes without opacity dimming in StoryGraph", () => {
    assert.ok(STORY_GRAPH_TSX.includes('var(--graph-edge)'));
    assert.ok(STORY_GRAPH_TSX.includes('var(--graph-edge-dimmed)'));
    assert.ok(STORY_GRAPH_TSX.includes('var(--graph-arrow)'));
    assert.ok(STORY_GRAPH_TSX.includes('strokeDasharray={isLive ? "5 4" : isDimmed ? "4 3" : undefined}'));
    assert.ok(STORY_GRAPH_TSX.includes('strokeDasharray={dimmed && !isSelected ? "3 2" : undefined}'));

    assert.doesNotMatch(STORY_GRAPH_TSX, /strokeOpacity=\{isDimmed/);
    assert.doesNotMatch(STORY_GRAPH_TSX, /strokeOpacity=\{dimmed/);
    assert.doesNotMatch(STORY_GRAPH_TSX, /fillOpacity=\{dimmed/);
    assert.doesNotMatch(STORY_GRAPH_TSX, /fillOpacity=\{0\.7\}/);
  });
});

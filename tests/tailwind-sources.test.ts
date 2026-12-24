import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import postcss from "postcss";
import tailwindcss from "@tailwindcss/postcss";
import {
  checkManifest,
  computeAppicaSources,
  extractAppicaImports,
  parseSourceDirectives,
} from "../scripts/sync-appica-sources.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const syncScriptPath = path.join(repoRoot, "scripts", "sync-appica-sources.mjs");

describe("Scoped Tailwind @source manifest for @appica/ui-react", () => {
  it("imports ./appica-sources.css from app/globals.css instead of scanning all of @appica/ui-react/dist", () => {
    const globalsCss = fs.readFileSync(path.join(repoRoot, "app", "globals.css"), "utf8");

    assert.match(
      globalsCss,
      /^@import\s+["']\.\/appica-sources\.css["']\s*;/m,
      "app/globals.css must import ./appica-sources.css",
    );
    assert.doesNotMatch(
      globalsCss,
      /@source\s+["']\.\.\/node_modules\/@appica\/ui-react\/dist["']\s*;/,
      "app/globals.css must not contain an unscoped @source for @appica/ui-react/dist",
    );
  });

  it("keeps app/appica-sources.css in sync with reachable @appica/ui-react imports and shared directories", () => {
    const result = checkManifest(repoRoot);
    assert.equal(
      result.ok,
      true,
      `app/appica-sources.css is out of sync (missing: ${result.missing.join(", ")}; extra: ${result.extra.join(", ")})`,
    );

    const manifestPath = path.join(repoRoot, "app", "appica-sources.css");
    const manifestContent = fs.readFileSync(manifestPath, "utf8");
    const directives = parseSourceDirectives(manifestContent);

    // Deterministic ASCII sort order
    const sorted = [...directives].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    assert.deepEqual(directives, sorted);

    // Must include transitive component dependencies and all shared dist directories
    assert.ok(result.expected.reachableComponents.includes("button-group"));
    assert.ok(result.expected.reachableComponents.includes("navigation"));
    assert.deepEqual(result.expected.sharedDirs, ["hooks", "internal", "lib", "providers"]);

    for (const unused of ["timeline", "progress", "combobox", "slider"]) {
      assert.equal(
        result.expected.reachableComponents.includes(unused),
        false,
        `Unused component "${unused}" should not be in app/appica-sources.css`,
      );
    }

    // Verify CLI --check passes on the clean repo
    const cli = spawnSync(process.execPath, [syncScriptPath, "--check"], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    assert.equal(cli.status, 0, cli.stderr || cli.stdout);
  });

  it("fails --check with actionable output when a required entry is missing or an unused entry is left behind", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sf-tailwind-sources-"));
    try {
      fs.mkdirSync(path.join(tmpRoot, "app"), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, "src"), { recursive: true });
      fs.symlinkSync(
        path.join(repoRoot, "node_modules"),
        path.join(tmpRoot, "node_modules"),
        "dir",
      );

      fs.writeFileSync(
        path.join(tmpRoot, "src", "sample.tsx"),
        `import { Button } from "@appica/ui-react/button";\nimport { Dialog } from "@appica/ui-react";\nexport const x = [Button, Dialog];\n`,
        "utf8",
      );

      // Generate valid manifest first
      const syncRun = spawnSync(process.execPath, [syncScriptPath, "--root", tmpRoot], {
        encoding: "utf8",
      });
      assert.equal(syncRun.status, 0, syncRun.stderr);

      const manifestFile = path.join(tmpRoot, "app", "appica-sources.css");
      const validManifest = fs.readFileSync(manifestFile, "utf8");
      assert.match(validManifest, /dist\/components\/button/);
      assert.match(validManifest, /dist\/components\/dialog/);

      // Remove a required entry -> --check must fail and report missing entry + fix command
      const missingManifest = validManifest.replace(
        '@source "../node_modules/@appica/ui-react/dist/components/dialog";\n',
        "",
      );
      fs.writeFileSync(manifestFile, missingManifest, "utf8");
      const missingRun = spawnSync(
        process.execPath,
        [syncScriptPath, "--check", "--root", tmpRoot],
        { encoding: "utf8" },
      );
      assert.notEqual(missingRun.status, 0);
      assert.match(missingRun.stderr, /dist\/components\/dialog/);
      assert.match(missingRun.stderr, /npm run sync:tailwind-sources/);

      // Add an extra unused entry -> --check must fail and report extra entry
      const extraManifest = `${validManifest}@source "../node_modules/@appica/ui-react/dist/components/timeline";\n`;
      fs.writeFileSync(manifestFile, extraManifest, "utf8");
      const extraRun = spawnSync(
        process.execPath,
        [syncScriptPath, "--check", "--root", tmpRoot],
        { encoding: "utf8" },
      );
      assert.notEqual(extraRun.status, 0);
      assert.match(extraRun.stderr, /dist\/components\/timeline/);
      assert.match(extraRun.stderr, /npm run sync:tailwind-sources/);

      // Dynamic allowlist includes explicitly allowed components
      const withAllowlist = computeAppicaSources(tmpRoot, { allowlist: ["slider"] });
      assert.ok(withAllowlist.reachableComponents.includes("slider"));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("ignores commented-out and type-only imports while capturing subpath and barrel imports", () => {
    const sample = `
      // import { Timeline } from "@appica/ui-react/timeline";
      /* import { Slider } from "@appica/ui-react/slider"; */
      import type { ProgressProps } from "@appica/ui-react/progress";
      import { type ComboboxProps } from "@appica/ui-react/combobox";
      import { Button, type ButtonProps } from "@appica/ui-react/button";
      import { Tooltip, type TooltipProps } from "@appica/ui-react";
    `;
    const extracted = extractAppicaImports(sample);
    assert.deepEqual([...extracted.subpaths], ["button"]);
    assert.deepEqual([...extracted.barrelSymbols], ["Tooltip"]);
  });

  it("compiles app/globals.css without unused component selectors while keeping used component utilities", async () => {
    const globalsPath = path.join(repoRoot, "app", "globals.css");
    const globalsCss = fs.readFileSync(globalsPath, "utf8");
    const tailwindPlugin = tailwindcss() as unknown as postcss.AcceptedPlugin;

    const scopedResult = await postcss([tailwindPlugin]).process(globalsCss, {
      from: globalsPath,
    });
    const scopedCss = scopedResult.css;

    // Unused component selectors must be absent
    assert.equal(scopedCss.includes("--timeline-marker"), false, "timeline utilities should be excluded");
    assert.equal(scopedCss.includes('data-slot="progress-label"'), false, "progress utilities should be excluded");
    assert.equal(scopedCss.includes('data-slot="combobox-chip"'), false, "combobox utilities should be excluded");
    assert.equal(scopedCss.includes("compare-slider"), false, "slider utilities should be excluded");

    // Used component selectors (including transitive navigation) must remain present
    assert.ok(
      scopedCss.includes("alert-dialog-footer"),
      "alert-dialog utilities must remain present",
    );
    assert.ok(
      scopedCss.includes("--drawer-height"),
      "drawer utilities must remain present",
    );
    assert.ok(
      scopedCss.includes('data-slot="dropdown-menu-input"'),
      "dropdown-menu utilities must remain present",
    );
    assert.ok(
      scopedCss.includes('data-slot="navigation-link-indicator"'),
      "transitive navigation utilities must remain present",
    );
    assert.ok(
      scopedCss.includes("--toast-index"),
      "toast utilities must remain present",
    );

    // Compare against unscoped compilation to ensure significant CSS savings
    const unscopedInput = globalsCss.replace(
      '@import "./appica-sources.css";',
      '@source "../node_modules/@appica/ui-react/dist";',
    );
    const unscopedResult = await postcss([tailwindPlugin]).process(unscopedInput, {
      from: globalsPath,
    });

    const scopedRaw = Buffer.byteLength(scopedCss, "utf8");
    const unscopedRaw = Buffer.byteLength(unscopedResult.css, "utf8");
    const scopedGzip = zlib.gzipSync(Buffer.from(scopedCss, "utf8")).length;
    const unscopedGzip = zlib.gzipSync(Buffer.from(unscopedResult.css, "utf8")).length;

    assert.ok(
      unscopedRaw - scopedRaw >= 85 * 1024,
      `Expected at least 85 KiB raw CSS reduction, got ${((unscopedRaw - scopedRaw) / 1024).toFixed(2)} KiB`,
    );
    assert.ok(
      unscopedGzip - scopedGzip >= 10 * 1024,
      `Expected at least 10 KiB gzip CSS reduction, got ${((unscopedGzip - scopedGzip) / 1024).toFixed(2)} KiB`,
    );
  });
});

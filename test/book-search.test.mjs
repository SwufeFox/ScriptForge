import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  createSimplifierLoader,
  filterChapters,
  findHighlightRange,
  getSearchCorpus,
  isWhitespaceCode,
  loadSimplifier,
  searchable,
} from "../src/lib/book-search.ts";
import { paragraphs, parseManuscript } from "../src/lib/manuscript.ts";

function legacyHighlightRange(line, start, length) {
  const match = Array.from(line.matchAll(/\S/g));
  const a = match[start]?.index;
  const b = match[start + length - 1]?.index;
  if (a === undefined || b === undefined) return null;
  return [a, b];
}

describe("isWhitespaceCode and findHighlightRange", () => {
  it("matches ECMAScript /\\s/ across all 65,536 UTF-16 code units", () => {
    for (let code = 0; code <= 0xffff; code++) {
      assert.equal(
        isWhitespaceCode(code),
        /\s/.test(String.fromCharCode(code)),
        `Mismatch at U+${code.toString(16).toUpperCase().padStart(4, "0")}`,
      );
    }
  });

  it("handles full-width spaces (\\u3000) and mixed Unicode whitespace identically to matchAll", () => {
    const cases = [
      { line: "\u3000\u3000許七安\u3000醒來", query: "许七安" },
      { line: "\u3000\t  许\u3000七\u00a0安  \u3000", query: "许七安" },
      { line: "开头\u3000中间\u2003结尾", query: "中间" },
      { line: "单字", query: "字" },
    ];
    for (const { line, query } of cases) {
      const normalized = searchable(line, (text) => text.replace(/許/g, "许").replace(/來/g, "来"));
      const start = normalized.indexOf(query);
      assert.ok(start >= 0, `Expected match for ${query} in ${line}`);
      const actual = findHighlightRange(line, start, query.length);
      const expected = legacyHighlightRange(line, start, query.length);
      assert.deepEqual(actual, expected);
    }
  });

  it("returns null for invalid or out-of-bounds highlight ranges", () => {
    assert.equal(findHighlightRange("你好世界", -1, 2), null);
    assert.equal(findHighlightRange("你好世界", 0, 0), null);
    assert.equal(findHighlightRange("你好", 1, 5), null);
    assert.equal(findHighlightRange("\u3000\u3000", 0, 1), null);
  });
});

describe("createSimplifierLoader", () => {
  it("does not invoke importer until load() is called and caches resolved converter", async () => {
    let importCalls = 0;
    let converterCalls = 0;
    const loader = createSimplifierLoader(async () => {
      importCalls++;
      return {
        Converter: () => {
          converterCalls++;
          return (text) => text.replace(/獄/g, "狱");
        },
      };
    });

    assert.equal(loader.getCached(), null);
    assert.equal(importCalls, 0);

    const [first, second] = await Promise.all([loader.load(), loader.load()]);
    assert.equal(first, second);
    assert.equal(importCalls, 1);
    assert.equal(converterCalls, 1);
    assert.equal(loader.getCached(), first);
    assert.equal(first("牢獄"), "牢狱");

    const third = await loader.load();
    assert.equal(third, first);
    assert.equal(importCalls, 1);
  });

  it("recovers after import failure and does not cache unconverted corpus as OpenCC corpus", async () => {
    let shouldFail = true;
    const loader = createSimplifierLoader(async () => {
      if (shouldFail) throw new Error("network error");
      return {
        Converter: () => (text) => text.replace(/許/g, "许").replace(/獄/g, "狱"),
      };
    });

    const chapters = [
      { index: 1, title: "第一章 牢獄之災", content: "許七安幽幽醒來。" },
      { index: 2, title: "第二章 衙門", content: "京兆府。" },
    ];

    await assert.rejects(() => loader.load(), /network error/);
    assert.equal(loader.getCached(), null);

    // Fallback search works with simplify = null
    const fallbackCorpus = getSearchCorpus(chapters, loader.getCached());
    assert.deepEqual(
      filterChapters(chapters, fallbackCorpus, searchable("京兆府", null)).map((c) => c.index),
      [2],
    );
    // Traditional query against Traditional text works in fallback, Simplified does not yet match Traditional
    assert.deepEqual(
      filterChapters(chapters, fallbackCorpus, searchable("许七安", null)).map((c) => c.index),
      [],
    );

    // Retry succeeds and builds OpenCC corpus without being poisoned by fallback
    shouldFail = false;
    const simplify = await loader.load();
    const openccCorpus = getSearchCorpus(chapters, simplify);
    assert.deepEqual(
      filterChapters(chapters, openccCorpus, searchable("许七安", simplify)).map((c) => c.index),
      [1],
    );
  });
});

describe("getSearchCorpus caching and Traditional-to-Simplified matching", () => {
  it("matches Traditional queries against Simplified chapters and reuses cached corpus after clearing", async () => {
    const raw = readFileSync(new URL("./da-feng-da-geng-ren.md", import.meta.url), "utf8");
    const book = parseManuscript(raw);
    const realSimplify = await loadSimplifier();

    let convertCalls = 0;
    const countingSimplify = (text) => {
      convertCalls++;
      return realSimplify(text);
    };

    // First search (Traditional Chinese query against Simplified Chinese novel)
    const term1 = searchable("牢獄", countingSimplify);
    assert.equal(term1, "牢狱");
    const corpus1 = getSearchCorpus(book.chapters, countingSimplify);
    const visible1 = filterChapters(book.chapters, corpus1, term1);
    assert.ok(visible1.length > 0);
    assert.equal(convertCalls, book.chapters.length + 1); // +1 for term1

    // Simulate clearing search and searching again with another Traditional query
    const callsAfterFirst = convertCalls;
    const term2 = searchable("許七安", countingSimplify);
    assert.equal(term2, "许七安");
    const corpus2 = getSearchCorpus(book.chapters, countingSimplify);
    assert.equal(corpus2, corpus1, "Expected cached corpus reference to be reused");
    const visible2 = filterChapters(book.chapters, corpus2, term2);
    assert.ok(visible2.length > 0);
    assert.equal(convertCalls, callsAfterFirst + 1, "Expected 0 chapter conversions on cached search");

    // New chapters reference builds a new corpus
    const clonedChapters = book.chapters.slice();
    const corpus3 = getSearchCorpus(clonedChapters, countingSimplify);
    assert.notEqual(corpus3, corpus1);
    assert.equal(convertCalls, callsAfterFirst + 1 + clonedChapters.length);
  });

  it("produces identical highlight ranges to legacy matchAll across da-feng-da-geng-ren.md", async () => {
    const raw = readFileSync(new URL("./da-feng-da-geng-ren.md", import.meta.url), "utf8");
    const book = parseManuscript(raw);
    const simplify = await loadSimplifier();
    const term = searchable("許七安", simplify);

    let matchedLines = 0;
    for (const chapter of book.chapters) {
      for (const line of paragraphs(chapter.content)) {
        const text = searchable(line, simplify);
        const start = text.indexOf(term);
        if (start < 0) continue;
        matchedLines++;
        const actual = findHighlightRange(line, start, term.length);
        const expected = legacyHighlightRange(line, start, term.length);
        assert.deepEqual(actual, expected);
        assert.ok(actual !== null);
        assert.equal(line.slice(actual[0], actual[1] + 1), "许七安");
      }
    }
    assert.ok(matchedLines > 0, "Expected matched paragraphs in da-feng-da-geng-ren.md");
  });
});

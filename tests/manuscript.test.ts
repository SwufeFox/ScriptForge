import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { parseManuscript } from "../src/lib/manuscript";

describe("parseManuscript markdown title extraction", () => {
  it("extracts a standard markdown heading title and slices the body", () => {
    const result = parseManuscript("# Fog Harbor\nFirst paragraph of the story.");
    assert.equal(result.title, "Fog Harbor");
    assert.equal(result.indexed, false);
    assert.deepEqual(result.chapters, [
      { index: 1, title: "全文", content: "First paragraph of the story." },
    ]);
    assert.equal(result.words, "Firstparagraphofthestory.".length);
  });

  it("handles CRLF line endings and trailing spaces without leaving stray CR characters", () => {
    const result = parseManuscript("# Fog Harbor  \r\n第一章 开端\r\n夜雨拍打着窗棂。");
    assert.equal(result.title, "Fog Harbor");
    assert.ok(!result.title.includes("\r"));
    assert.equal(result.indexed, true);
    assert.deepEqual(result.chapters, [
      { index: 1, title: "第一章 开端", content: "夜雨拍打着窗棂。" },
    ]);
  });

  it("supports tab delimiters and strips surrounding Chinese book title brackets", () => {
    const result = parseManuscript("#\t《雾港回声》\t\n正文内容。");
    assert.equal(result.title, "雾港回声");
    assert.deepEqual(result.chapters, [
      { index: 1, title: "全文", content: "正文内容。" },
    ]);
  });

  it("does not match heading-only lines without a trailing newline", () => {
    const result = parseManuscript("# Only A Heading");
    assert.equal(result.title, "");
    assert.deepEqual(result.chapters, [
      { index: 1, title: "全文", content: "# Only A Heading" },
    ]);
  });

  it("rejects whitespace-only headings, subheadings, and missing-space headings", () => {
    const whitespaceOnly = parseManuscript("#   \nBody text");
    assert.equal(whitespaceOnly.title, "");
    assert.equal(whitespaceOnly.chapters[0]?.content, "#   \nBody text");

    const fullWidthWhitespace = parseManuscript("# \u3000 \nBody text");
    assert.equal(fullWidthWhitespace.title, "");
    assert.equal(fullWidthWhitespace.chapters[0]?.content, "# \u3000 \nBody text");

    const subheading = parseManuscript("## Not H1\nBody text");
    assert.equal(subheading.title, "");
    assert.equal(subheading.chapters[0]?.content, "## Not H1\nBody text");

    const noSpace = parseManuscript("#NoSpace\nBody text");
    assert.equal(noSpace.title, "");
    assert.equal(noSpace.chapters[0]?.content, "#NoSpace\nBody text");
  });

  it("preserves Gutenberg header title precedence over markdown title", () => {
    const text = [
      "Title: Classic Novel",
      "Author: Jane Doe",
      "*** START OF THIS PROJECT GUTENBERG EBOOK ***",
      "# Markdown Title",
      "Body text.",
      "*** END OF THIS PROJECT GUTENBERG EBOOK ***",
    ].join("\n");
    const result = parseManuscript(text);
    assert.equal(result.title, "Classic Novel");
    assert.equal(result.author, "Jane Doe");
    assert.deepEqual(result.chapters, [
      { index: 1, title: "全文", content: "Body text." },
    ]);
  });

  it("parses existing sample novel fixture cleanly", () => {
    const fixturePath = path.resolve(process.cwd(), "test/fog-harbor-echo.md");
    const raw = fs.readFileSync(fixturePath, "utf-8");
    const result = parseManuscript(raw);
    assert.ok(result.title.length > 0);
    assert.equal(result.indexed, true);
    assert.ok(result.chapters.length > 0);
  });

  it("parses long single-line # whitespace inputs in linear time (ReDoS regression)", () => {
    const singleLine = "#" + " ".repeat(50_000) + "a";
    const t0 = performance.now();
    const res1 = parseManuscript(singleLine);
    const dt1 = performance.now() - t0;
    assert.equal(res1.title, "");
    assert.ok(dt1 < 50, `expected single-line ReDoS input to complete in < 50 ms, took ${dt1.toFixed(2)} ms`);

    const multiLine = "#" + " ".repeat(50_000) + "a\nBody";
    const t1 = performance.now();
    const res2 = parseManuscript(multiLine);
    const dt2 = performance.now() - t1;
    assert.equal(res2.title, "a");
    assert.deepEqual(res2.chapters, [{ index: 1, title: "全文", content: "Body" }]);
    assert.ok(dt2 < 50, `expected multi-line padded heading to complete in < 50 ms, took ${dt2.toFixed(2)} ms`);
  });
});

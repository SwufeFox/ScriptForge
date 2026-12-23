import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseChapterList, validateChapterList } from "../src/lib/screenplay-helpers";

describe("validateChapterList", () => {
  it("parses valid comma, Chinese comma, and whitespace separated positive integers", () => {
    assert.deepEqual(validateChapterList("1, 2, 3"), { ok: true, chapters: [1, 2, 3] });
    assert.deepEqual(validateChapterList("1，2，10"), { ok: true, chapters: [1, 2, 10] });
    assert.deepEqual(validateChapterList("1 2\t3\n4"), { ok: true, chapters: [1, 2, 3, 4] });
    assert.deepEqual(validateChapterList(" 5,  6， 7 , "), { ok: true, chapters: [5, 6, 7] });
    assert.deepEqual(validateChapterList("42"), { ok: true, chapters: [42] });
  });

  it("allows empty and whitespace-only input to clear chapters", () => {
    assert.deepEqual(validateChapterList(""), { ok: true, chapters: [] });
    assert.deepEqual(validateChapterList("   \t\n  "), { ok: true, chapters: [] });
  });

  it("rejects non-numeric text, zero, leading zeros, negative numbers, decimals, and mixed inputs", () => {
    const invalidInputs = [
      "abc",
      "第一章",
      "0",
      "01",
      "-1",
      "1.5",
      "2.0",
      "1, 0",
      "1, -2",
      "1, 2.5",
      "1, abc, 3",
      "1, 2a",
      ",",
      "，，",
      "99999999999999999999999",
    ];

    for (const input of invalidInputs) {
      const result = validateChapterList(input);
      assert.equal(result.ok, false, `expected "${input}" to be rejected`);
      if (!result.ok) {
        assert.ok(result.error.length > 0, `expected non-empty error message for "${input}"`);
      }
    }
  });
});

describe("parseChapterList", () => {
  it("remains intact for existing callers", () => {
    assert.deepEqual(parseChapterList("1, 2，3 4"), [1, 2, 3, 4]);
    assert.deepEqual(parseChapterList("0, -1, abc, 5"), [5]);
    assert.deepEqual(parseChapterList(""), []);
  });
});

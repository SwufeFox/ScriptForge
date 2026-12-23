import test from "node:test";
import assert from "node:assert/strict";
import { getSurvivingFocusCandidates } from "../src/lib/use-focus-restoration";

test("getSurvivingFocusCandidates", async (t) => {
  await t.test("prefers next surviving item, then nearest previous items", () => {
    const items = ["node:a", "node:b", "node:c", "node:d"];
    assert.deepEqual(getSurvivingFocusCandidates(items, ["node:b"]), [
      "node:c",
      "node:d",
      "node:a",
    ]);
  });

  await t.test("moves to previous surviving item when deleting the last item", () => {
    const items = ["scene:1", "scene:2", "scene:3"];
    assert.deepEqual(getSurvivingFocusCandidates(items, ["scene:3"]), [
      "scene:2",
      "scene:1",
    ]);
  });

  await t.test("moves to second item when deleting the first item", () => {
    const items = ["scene:1", "scene:2", "scene:3"];
    assert.deepEqual(getSurvivingFocusCandidates(items, ["scene:1"]), [
      "scene:2",
      "scene:3",
    ]);
  });

  await t.test("returns empty array when deleting the only item", () => {
    assert.deepEqual(getSurvivingFocusCandidates(["node:only"], ["node:only"]), []);
  });

  await t.test("excludes cascading deleted relations alongside a deleted entity", () => {
    const items = ["node:a", "node:b", "node:c", "edge:ab", "edge:bc", "edge:ac"];
    const removed = ["node:b", "edge:ab", "edge:bc"];
    assert.deepEqual(getSurvivingFocusCandidates(items, removed), [
      "node:c",
      "edge:ac",
      "node:a",
    ]);
  });

  await t.test("falls back to filtering remaining items when anchor is absent", () => {
    const items = ["node:a", "node:b"];
    assert.deepEqual(getSurvivingFocusCandidates(items, ["node:missing"]), [
      "node:a",
      "node:b",
    ]);
  });
});

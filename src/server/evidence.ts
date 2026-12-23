import type { SourceChapterInput } from "../types/api";

// Keep only verbatim evidence. Physical line wrapping varies between editions.
export function findEvidence(chapters: SourceChapterInput[], indexes: number[], value: unknown) {
  if (typeof value !== "string" || !value.trim()) return null;
  const quote = value.trim();
  const needle = quote.replace(/\s/g, "");
  const source = chapters.find(c => indexes.includes(c.index) && typeof c.content === "string" && c.content.replace(/\s/g, "").includes(needle));
  return source ? { chapter_index: source.index, quote } : null;
}

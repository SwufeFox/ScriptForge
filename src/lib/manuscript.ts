import type { SourceChapter } from "../types/screenplay";

export interface ManuscriptChapter extends SourceChapter {
  content: string;
}

// Only standalone headings delimit sections. A line like “第一件，徑回” is prose.
const heading = /^(?:[\t 　]*)(第[〇零一二三四五六七八九十百千兩两廿卅萬万０-９0-9]+[章回卷部節节篇]|楔子|序章|前言|尾聲|尾声|後記|后记|終章|终章|chapter\s+[\divxlcdm]+)(?:[\t 　:：.、—-]+([^\r\n]*))?[\t 　]*$/gimu;
const startMarker = /^\*{3}\s*START OF (?:THE|THIS) PROJECT GUTENBERG EBOOK\b.*$/im;
const endMarker = /^\*{3}\s*END OF (?:THE|THIS) PROJECT GUTENBERG EBOOK\b.*$/im;

export interface Manuscript {
  title: string;
  author: string;
  chapters: ManuscriptChapter[];
  indexed: boolean;
  words: number;
}

export function parseManuscript(text: string): Manuscript {
  const marker = startMarker.exec(text);
  const header = marker ? text.slice(0, marker.index) : "";
  const start = marker ? marker.index + marker[0].length : 0;
  const source = text.slice(start, marker ? endMarker.exec(text)?.index : undefined).trim();
  const markdownTitle = source.match(/^#[ \t]+(.+?)[ \t]*\r?\n/);
  const body = source.slice(markdownTitle?.[0].length ?? 0).replace(/^#{1,6}[ \t]+(?=第|楔子|序章|前言|chapter\b)/gim, "").trim();
  const headings = Array.from(body.matchAll(heading));
  const chapters: ManuscriptChapter[] = [];
  const first = headings[0]?.index ?? body.length;
  const preface = body.slice(0, first).replace(marker ? /^Produced by [^\n]+\n+/i : /^\uFEFF/, "").trim();
  if (preface) chapters.push({ index: 1, title: headings.length ? "卷首" : "全文", content: preface });
  for (const [i, match] of headings.entries()) {
    const title = match[0].trim();
    const content = body.slice(match.index + match[0].length, headings[i + 1]?.index).trim();
    if (content) chapters.push({ index: chapters.length + 1, title, content });
  }
  if (body && !chapters.length) chapters.push({ index: 1, title: "全文", content: body });
  return {
    title: header.match(/^Title:[ \t]*(.+)$/im)?.[1].trim() ?? markdownTitle?.[1].replace(/^《|》$/g, "").trim() ?? "",
    author: header.match(/^Author:[ \t]*(.+)$/im)?.[1].trim() ?? "",
    chapters,
    indexed: Boolean(headings.length && chapters.length),
    words: chapters.reduce((sum, chapter) => sum + chapter.content.replace(/\s/g, "").length, 0),
  };
}

export function chapterHeading(title: string) {
  const space = title.search(/[\s　]/);
  return space < 0 ? { number: "", name: title } : { number: title.slice(0, space), name: title.slice(space).trim() };
}

export function paragraphs(text: string) {
  const normalized = text.replace(/\r\n?/g, "\n");
  // Reflow hard-wrapped editions, preserving paragraph breaks, verse and dialogue.
  const lines = /\n\s*\n/.test(normalized)
    ? normalized.split(/\n(?:[ \t　]*\n|(?=[ \t　]))+/)
    : normalized.split("\n");
  return lines.map((line) => line.trim().replace(/(?<=[\p{Script=Han}，。、；！？：」』])\n/gu, "").replace(/\n/g, " ")).filter(Boolean);
}

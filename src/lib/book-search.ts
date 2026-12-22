import type { SourceChapterInput } from "../types/api";

export type Simplifier = (text: string) => string;

interface OpenCCModule {
  Converter: (options: { from: "tw"; to: "cn" }) => Simplifier;
}

export interface SimplifierLoader {
  getCached: () => Simplifier | null;
  load: () => Promise<Simplifier>;
}

export function createSimplifierLoader(
  importer: () => Promise<OpenCCModule> = () => import("opencc-js/t2cn"),
): SimplifierLoader {
  let cached: Simplifier | null = null;
  let pending: Promise<Simplifier> | null = null;

  return {
    getCached: () => cached,
    load: () => {
      if (cached) return Promise.resolve(cached);
      if (!pending) {
        pending = importer()
          .then(({ Converter }) => {
            cached = Converter({ from: "tw", to: "cn" });
            return cached;
          })
          .catch((error) => {
            pending = null;
            throw error;
          });
      }
      return pending;
    },
  };
}

const defaultLoader = createSimplifierLoader();

export const getCachedSimplifier = defaultLoader.getCached;
export const loadSimplifier = defaultLoader.load;

export function searchable(text: string, simplify?: Simplifier | null): string {
  return (simplify ? simplify(text) : text).toLowerCase().replace(/\s/g, "");
}

const corpusCache = new WeakMap<Simplifier, WeakMap<SourceChapterInput[], string[]>>();

export function getSearchCorpus(chapters: SourceChapterInput[], simplify: Simplifier | null): string[] {
  if (!simplify) {
    return chapters.map((chapter) => searchable(chapter.title + chapter.content, null));
  }
  let byChapters = corpusCache.get(simplify);
  if (!byChapters) {
    byChapters = new WeakMap();
    corpusCache.set(simplify, byChapters);
  }
  let corpus = byChapters.get(chapters);
  if (!corpus) {
    corpus = chapters.map((chapter) => searchable(chapter.title + chapter.content, simplify));
    byChapters.set(chapters, corpus);
  }
  return corpus;
}

export function filterChapters(chapters: SourceChapterInput[], corpus: string[], term: string): SourceChapterInput[] {
  return chapters.filter((_, i) => corpus[i].includes(term));
}

export function isWhitespaceCode(code: number): boolean {
  return (
    code === 0x20 ||
    (code >= 0x09 && code <= 0x0d) ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

export function findHighlightRange(line: string, start: number, length: number): [number, number] | null {
  if (start < 0 || length <= 0) return null;
  const end = start + length - 1;
  let count = 0;
  let a = -1;
  for (let i = 0; i < line.length; i++) {
    if (isWhitespaceCode(line.charCodeAt(i))) continue;
    if (count === start) a = i;
    if (count === end) return [a, i];
    count++;
  }
  return null;
}

import type {
  BookSearchWorkerRequest,
  BookSearchWorkerResponse,
  Simplifier,
} from "./book-search";

interface WorkerScopeLike {
  addEventListener: (
    type: "message",
    listener: (event: MessageEvent<BookSearchWorkerRequest>) => void,
  ) => void;
  postMessage: (message: BookSearchWorkerResponse) => void;
}

let cachedSimplifier: Simplifier | null = null;
let pendingSimplifier: Promise<Simplifier> | null = null;

function loadWorkerSimplifier(): Promise<Simplifier> {
  if (cachedSimplifier) return Promise.resolve(cachedSimplifier);
  if (!pendingSimplifier) {
    pendingSimplifier = import("opencc-js/t2cn")
      .then(({ Converter }) => {
        cachedSimplifier = Converter({ from: "tw", to: "cn" });
        return cachedSimplifier;
      })
      .catch((error) => {
        pendingSimplifier = null;
        throw error;
      });
  }
  return pendingSimplifier;
}

function toSearchable(text: string, simplify: Simplifier): string {
  return simplify(text).toLowerCase().replace(/\s/g, "");
}

export async function handleBookSearchWorkerRequest(
  request: BookSearchWorkerRequest,
  loadConverter: () => Promise<Simplifier> = loadWorkerSimplifier,
): Promise<BookSearchWorkerResponse> {
  try {
    const simplify = await loadConverter();
    switch (request.type) {
      case "index-corpus": {
        const corpus = request.chapters.map((chapter) =>
          toSearchable(chapter.title + chapter.content, simplify),
        );
        return {
          type: "index-corpus",
          requestId: request.requestId,
          corpus,
        };
      }
      case "normalize-query": {
        return {
          type: "normalize-query",
          requestId: request.requestId,
          term: toSearchable(request.query, simplify),
        };
      }
      case "normalize-lines": {
        return {
          type: "normalize-lines",
          requestId: request.requestId,
          lines: request.lines.map((line) => toSearchable(line, simplify)),
        };
      }
    }
  } catch (error) {
    return {
      type: "error",
      requestId: request.requestId,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

const workerScope = globalThis as unknown as Partial<WorkerScopeLike>;

if (
  typeof workerScope.addEventListener === "function" &&
  typeof workerScope.postMessage === "function" &&
  typeof (globalThis as { window?: unknown }).window === "undefined"
) {
  workerScope.addEventListener("message", (event) => {
    void handleBookSearchWorkerRequest(event.data).then((response) => {
      workerScope.postMessage?.(response);
    });
  });
}

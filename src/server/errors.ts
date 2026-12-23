export class RequestValidationError extends Error {
  status = 400;

  constructor(message: string) {
    super(message);
    this.name = "RequestValidationError";
  }
}

export class GenerationError extends Error {
  status: number;

  constructor(message: string, status = 502) {
    super(message);
    this.status = status;
  }
}

export class InterruptedResponse extends GenerationError {}

export class NeedSourceError extends GenerationError {
  chapterIndexes: number[] | "all";

  constructor(chapterIndexes: number[] | "all", message = "需要补充原文章节正文。") {
    super(message, 409);
    this.name = "NeedSourceError";
    this.chapterIndexes = chapterIndexes;
  }
}

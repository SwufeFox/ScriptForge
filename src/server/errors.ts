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

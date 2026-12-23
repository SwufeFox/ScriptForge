export interface RequestLimits {
  maxRequestBodyBytes: number;
  maxRawTextChars: number;
  maxChaptersPerRequest: number;
  maxChapterContentChars: number;
  maxAdaptationNotes: number;
  maxAdaptationNoteChars: number;
  maxProjectEntities: number;
  maxProjectRelations: number;
  maxProjectScenes: number;
  maxContextConversation: number;
  maxContextRevisions: number;
  maxDraftPendingChapters: number;
  maxDraftBlocks: number;
  maxDraftConcurrency: number;
  agentFuel: number;
  requestTimeoutMs: number;
}

export const DEFAULT_REQUEST_LIMITS: RequestLimits = {
  maxRequestBodyBytes: 2 * 1024 * 1024, // 2 MiB
  maxRawTextChars: 200_000,
  maxChaptersPerRequest: 20,
  maxChapterContentChars: 50_000,
  maxAdaptationNotes: 20,
  maxAdaptationNoteChars: 2_000,
  maxProjectEntities: 500,
  maxProjectRelations: 1_000,
  maxProjectScenes: 500,
  maxContextConversation: 100,
  maxContextRevisions: 200,
  maxDraftPendingChapters: 20,
  maxDraftBlocks: 20,
  maxDraftConcurrency: 4,
  agentFuel: 200,
  requestTimeoutMs: 300_000, // 5 minutes
};

function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.floor(parsed);
}

export function getRequestLimits(): RequestLimits {
  const maxChaptersPerRequest = positiveIntEnv(
    "MAX_CHAPTERS_PER_REQUEST",
    DEFAULT_REQUEST_LIMITS.maxChaptersPerRequest,
  );
  const maxDraftBlocks = positiveIntEnv(
    "MAX_DRAFT_BLOCKS",
    DEFAULT_REQUEST_LIMITS.maxDraftBlocks,
  );
  const maxDraftConcurrency = Math.min(
    positiveIntEnv(
      "MAX_DRAFT_CONCURRENCY",
      DEFAULT_REQUEST_LIMITS.maxDraftConcurrency,
    ),
    maxDraftBlocks,
  );
  return {
    maxRequestBodyBytes: positiveIntEnv(
      "MAX_REQUEST_BODY_BYTES",
      DEFAULT_REQUEST_LIMITS.maxRequestBodyBytes,
    ),
    maxRawTextChars: positiveIntEnv(
      "MAX_RAW_TEXT_CHARS",
      DEFAULT_REQUEST_LIMITS.maxRawTextChars,
    ),
    maxChaptersPerRequest,
    maxChapterContentChars: positiveIntEnv(
      "MAX_CHAPTER_CONTENT_CHARS",
      DEFAULT_REQUEST_LIMITS.maxChapterContentChars,
    ),
    maxAdaptationNotes: positiveIntEnv(
      "MAX_ADAPTATION_NOTES",
      DEFAULT_REQUEST_LIMITS.maxAdaptationNotes,
    ),
    maxAdaptationNoteChars: positiveIntEnv(
      "MAX_ADAPTATION_NOTE_CHARS",
      DEFAULT_REQUEST_LIMITS.maxAdaptationNoteChars,
    ),
    maxProjectEntities: positiveIntEnv(
      "MAX_PROJECT_ENTITIES",
      DEFAULT_REQUEST_LIMITS.maxProjectEntities,
    ),
    maxProjectRelations: positiveIntEnv(
      "MAX_PROJECT_RELATIONS",
      DEFAULT_REQUEST_LIMITS.maxProjectRelations,
    ),
    maxProjectScenes: positiveIntEnv(
      "MAX_PROJECT_SCENES",
      DEFAULT_REQUEST_LIMITS.maxProjectScenes,
    ),
    maxContextConversation: positiveIntEnv(
      "MAX_CONTEXT_CONVERSATION",
      DEFAULT_REQUEST_LIMITS.maxContextConversation,
    ),
    maxContextRevisions: positiveIntEnv(
      "MAX_CONTEXT_REVISIONS",
      DEFAULT_REQUEST_LIMITS.maxContextRevisions,
    ),
    maxDraftPendingChapters: positiveIntEnv(
      "MAX_DRAFT_PENDING_CHAPTERS",
      maxChaptersPerRequest,
    ),
    maxDraftBlocks,
    maxDraftConcurrency,
    agentFuel: positiveIntEnv(
      "AGENT_FUEL",
      DEFAULT_REQUEST_LIMITS.agentFuel,
    ),
    requestTimeoutMs: positiveIntEnv(
      "REQUEST_TIMEOUT_MS",
      DEFAULT_REQUEST_LIMITS.requestTimeoutMs,
    ),
  };
}

export function formatByteLimit(bytes: number): string {
  if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) {
    return `${bytes / (1024 * 1024)} MiB`;
  }
  if (bytes >= 1024 && bytes % 1024 === 0) {
    return `${bytes / 1024} KiB`;
  }
  return `${bytes} 字节`;
}

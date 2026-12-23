import type { GenerateRequest, Revision } from "../types/api";

type Conversation = NonNullable<GenerateRequest["context"]>["conversation"][number];
export type HistoryItem = Conversation | Revision;

const historyTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

const TIME_QUERY_PATTERN = /^[\d/:\s]+$/;
const MAX_DATE_MS = 8.64e15;

export function formatHistoryTime(time: number | Date): string {
  if (typeof time === "number") {
    if (!Number.isFinite(time) || Math.abs(time) > MAX_DATE_MS) return "Invalid Date";
  } else if (Number.isNaN(time.getTime())) {
    return "Invalid Date";
  }
  return historyTimeFormatter.format(time);
}

export function historyMatch(item: HistoryItem, query: string) {
  if (!query) return true;
  const match = (text?: string) => text?.toLowerCase().includes(query);
  if (item.time && TIME_QUERY_PATTERN.test(query) && formatHistoryTime(item.time).includes(query)) return true;
  if ("changes" in item) {
    return match(item.title) || match(item.author === "user" ? "我 手动 用户" : "助手 AI") ||
      item.changes.some(change => match(change.path) || match(change.before) || match(change.after));
  }
  return match(item.request) || match(item.scope) || match(item.reply) || match(item.excerpt) || match(item.replacement) ||
    item.actions?.some(action => match(action.desc) || match(action.detail));
}

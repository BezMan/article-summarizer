import { DailyCapError } from "./errors";
import { extractText } from "./extract";
import type { SafeFetchResult } from "./safe-fetch";
import type { SummaryRow } from "./types";
import { normalizeUrl, validateUrlShape } from "./url";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Persistence port. The Supabase adapter lives in the route (the only server code allowed to touch the DB client). */
export interface SummaryStore {
  /** Find a summary by URL and set its last_requested_at in one step (UPDATE … RETURNING). Null if none. */
  touchByUrl(url: string, requestedAtIso: string): Promise<SummaryRow | null>;
  countCreatedSince(sinceIso: string): Promise<number>;
  /** Returns "conflict" when the unique constraint on url rejects the insert. */
  insert(row: { url: string; summary: string }): Promise<SummaryRow | "conflict">;
}

export interface SummarizeDeps {
  store: SummaryStore;
  dailyCap: number;
  fetchPage: (url: URL) => Promise<SafeFetchResult>;
  summarize: (text: string) => Promise<string>;
  now?: () => number;
}

export interface SummarizeResult {
  row: SummaryRow;
  duplicate: boolean;
}

/**
 * The whole use case, independent of HTTP and of the concrete DB / LLM / fetcher.
 * Order is cheapest-first: validate → dedupe → cap → fetch → LLM → insert,
 * so duplicates and capped requests never spend network or Gemini quota.
 * Throws AppError subclasses; the caller maps them to HTTP.
 */
export async function summarizeUrl(rawUrl: string, deps: SummarizeDeps): Promise<SummarizeResult> {
  const url = normalizeUrl(validateUrlShape(rawUrl, "input"));
  const now = (deps.now ?? Date.now)();

  // Dedupe and bump to the top of the list. Does not touch created_at, so it never affects the cap.
  const existing = await deps.store.touchByUrl(url, new Date(now).toISOString());
  if (existing) return { row: existing, duplicate: true };

  const since = new Date(now - DAY_MS).toISOString();
  if ((await deps.store.countCreatedSince(since)) >= deps.dailyCap) throw new DailyCapError();

  const page = await deps.fetchPage(new URL(url));
  const summary = await deps.summarize(extractText(page.body, page.mimeType));

  const inserted = await deps.store.insert({ url, summary });
  if (inserted !== "conflict") return { row: inserted, duplicate: false };

  // A concurrent request for the same URL won the race: return its row (bumped, like any duplicate).
  const winner = await deps.store.touchByUrl(url, new Date(now).toISOString());
  if (!winner) throw new Error("unique conflict but no row found");
  return { row: winner, duplicate: true };
}

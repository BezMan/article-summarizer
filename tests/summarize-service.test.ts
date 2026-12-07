import { describe, expect, it, vi } from "vitest";
import { AppError, StorageError } from "@/lib/errors";
import { summarizeUrl, type SummarizeDeps, type SummaryStore } from "@/lib/summarize-service";
import type { SummaryRow } from "@/lib/types";

const ARTICLE = "<html><body><article><p>" + "Real article content. ".repeat(20) + "</p></article></body></html>";
const T0 = "2026-12-07T00:00:00.000Z";
const row = (url: string, summary = "S"): SummaryRow => ({ id: "1", url, summary, created_at: T0, last_requested_at: T0 });

/** In-memory store with call spies; behaves like the table incl. the unique constraint. */
function memoryStore(initial: SummaryRow[] = [], countOverride?: number) {
  const rows = [...initial];
  const store: SummaryStore = {
    touchByUrl: vi.fn(async (url: string, at: string) => {
      const r = rows.find((x) => x.url === url);
      if (r) r.last_requested_at = at;
      return r ? { ...r } : null;
    }),
    countCreatedSince: vi.fn(async () => countOverride ?? rows.length),
    insert: vi.fn(async ({ url, summary }: { url: string; summary: string }) => {
      if (rows.some((r) => r.url === url)) return "conflict" as const;
      const r = row(url, summary);
      rows.push(r);
      return r;
    }),
  };
  return { store, rows };
}

function deps(store: SummaryStore, overrides: Partial<SummarizeDeps> = {}): SummarizeDeps {
  return {
    store,
    dailyCap: 10,
    fetchPage: vi.fn(async (url: URL) => ({ finalUrl: url.href, mimeType: "text/html", body: ARTICLE, truncated: false })),
    summarize: vi.fn(async () => "A summary."),
    ...overrides,
  };
}

async function statusOf(p: Promise<unknown>): Promise<number | undefined> {
  return p.then(
    () => undefined,
    (e) => (e instanceof AppError ? e.status : -1),
  );
}

describe("summarizeUrl", () => {
  it("creates a summary for a new URL, storing the normalized URL", async () => {
    const { store, rows } = memoryStore();
    const d = deps(store);
    const res = await summarizeUrl("https://Example.com/a/?utm_source=x#top", d);
    expect(res.duplicate).toBe(false);
    expect(res.row.summary).toBe("A summary.");
    expect(rows[0].url).toBe("https://example.com/a");
    expect(d.fetchPage).toHaveBeenCalledOnce();
    expect(d.summarize).toHaveBeenCalledOnce();
  });

  it("returns an existing row for a normalized duplicate without fetching, calling Gemini, or checking the cap", async () => {
    const { store } = memoryStore([row("https://example.com/a")]);
    const d = deps(store);
    const res = await summarizeUrl("https://example.com/a/#frag", d);
    expect(res.duplicate).toBe(true);
    expect(store.countCreatedSince).not.toHaveBeenCalled();
    expect(d.fetchPage).not.toHaveBeenCalled();
    expect(d.summarize).not.toHaveBeenCalled();
  });

  it("moves a re-submitted URL to the top (last_requested_at) without changing created_at", async () => {
    const { store, rows } = memoryStore([row("https://example.com/a")]);
    const later = Date.parse("2026-12-08T09:30:00Z");
    const res = await summarizeUrl("https://example.com/a", deps(store, { now: () => later }));
    expect(res.duplicate).toBe(true);
    expect(res.row.last_requested_at).toBe("2026-12-08T09:30:00.000Z");
    expect(res.row.created_at).toBe(T0);
    expect(rows[0].created_at).toBe(T0); // the cap counts created_at, so duplicates never use it up
  });

  it("returns 429 at the daily cap before any fetch or LLM call", async () => {
    const { store } = memoryStore([], 10);
    const d = deps(store, { dailyCap: 10 });
    expect(await statusOf(summarizeUrl("https://example.com/new", d))).toBe(429);
    expect(d.fetchPage).not.toHaveBeenCalled();
    expect(d.summarize).not.toHaveBeenCalled();
  });

  it("counts the cap over a rolling 24h window", async () => {
    const { store } = memoryStore();
    const now = Date.parse("2026-12-07T12:00:00Z");
    await summarizeUrl("https://example.com/x", deps(store, { now: () => now }));
    expect(store.countCreatedSince).toHaveBeenCalledWith("2026-12-06T12:00:00.000Z");
  });

  it("handles the insert race: a unique conflict returns the winner's row as a duplicate", async () => {
    const { store, rows } = memoryStore();
    // Another request inserts the same URL while we're summarizing.
    const d = deps(store, {
      summarize: vi.fn(async () => {
        rows.push(row("https://example.com/race", "winner"));
        return "loser";
      }),
    });
    const res = await summarizeUrl("https://example.com/race", d);
    expect(res).toEqual({ row: expect.objectContaining({ summary: "winner" }), duplicate: true });
    expect(rows).toHaveLength(1);
  });

  it("rejects invalid or blocked URLs before touching the store", async () => {
    const { store } = memoryStore();
    for (const u of ["ftp://x.com", "http://169.254.169.254/", "not a url"]) {
      expect(await statusOf(summarizeUrl(u, deps(store)))).toBe(400);
    }
    expect(store.touchByUrl).not.toHaveBeenCalled();
  });

  it("propagates storage failures as 503", async () => {
    const { store } = memoryStore();
    store.touchByUrl = vi.fn(async () => {
      throw new StorageError("PGRST000");
    });
    expect(await statusOf(summarizeUrl("https://example.com/a", deps(store)))).toBe(503);
  });

  it("does not insert when the LLM fails", async () => {
    const { store, rows } = memoryStore();
    const d = deps(store, { summarize: vi.fn(async () => Promise.reject(new StorageError())) });
    await summarizeUrl("https://example.com/a", d).catch(() => {});
    expect(rows).toHaveLength(0);
    expect(store.insert).not.toHaveBeenCalled();
  });
});

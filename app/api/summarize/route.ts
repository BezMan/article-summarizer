import { NextResponse } from "next/server";
import { getEnv } from "@/lib/env";
import { AppError, BadRequestError, StorageError, errorBody } from "@/lib/errors";
import { GeminiError, summarize } from "@/lib/gemini";
import { safeFetch } from "@/lib/safe-fetch";
import { getSupabase } from "@/lib/supabase";
import { summarizeUrl, type SummaryStore } from "@/lib/summarize-service";
import type { SummaryRow } from "@/lib/types";
import { MAX_URL_LENGTH } from "@/lib/url";

export const runtime = "nodejs";
// Budget: fetch <= 8s + Gemini <= 3 x 12s + backoff ~5s ≈ 49s. 60s fits Vercel Hobby.
export const maxDuration = 60;
export const dynamic = "force-dynamic";

const COLUMNS = "id,url,summary,created_at,last_requested_at";

/** HTTP adapter: parse → run the use case → map the result or error to a response. */
export async function POST(req: Request) {
  let host: string | undefined;
  try {
    const rawUrl = await readUrlFromBody(req);
    host = hostnameOf(rawUrl);

    const env = getEnv();
    const { row, duplicate } = await summarizeUrl(rawUrl, {
      store: supabaseStore(),
      dailyCap: env.DAILY_CAP,
      fetchPage: (url) => safeFetch(url),
      summarize: (text) => summarize(text, { apiKey: env.GEMINI_API_KEY, model: env.GEMINI_MODEL }),
    });

    return NextResponse.json({ ...row, duplicate }, { status: duplicate ? 200 : 201 });
  } catch (err) {
    return toErrorResponse(err, host);
  }
}

/** Supabase adapter for the SummaryStore port. Kept here so only the route and the page touch the DB client. */
function supabaseStore(): SummaryStore {
  const db = getSupabase();
  return {
    async touchByUrl(url, requestedAtIso) {
      const { data, error } = await db
        .from("summaries")
        .update({ last_requested_at: requestedAtIso })
        .eq("url", url)
        .select(COLUMNS)
        .maybeSingle();
      if (error) throw new StorageError(error.code);
      return (data as SummaryRow | null) ?? null;
    },
    async countCreatedSince(sinceIso) {
      const { count, error } = await db
        .from("summaries")
        .select("id", { count: "exact", head: true })
        .gte("created_at", sinceIso);
      if (error) throw new StorageError(error.code);
      return count ?? 0;
    },
    async insert(row) {
      const { data, error } = await db.from("summaries").insert(row).select(COLUMNS).single();
      if (error?.code === "23505") return "conflict"; // unique_violation on url
      if (error) throw new StorageError(error.code);
      return data as SummaryRow;
    },
  };
}

async function readUrlFromBody(req: Request): Promise<string> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    throw new BadRequestError("invalid_body", "Please provide a valid URL.");
  }
  const url = (body as { url?: unknown } | null)?.url;
  if (typeof url !== "string" || !url.trim() || url.length > MAX_URL_LENGTH) {
    throw new BadRequestError("invalid_body", "Please provide a valid URL.");
  }
  return url;
}

/** Hostname for logs only (never the full URL, which may carry tokens in the query). */
function hostnameOf(raw: string): string | undefined {
  try {
    return new URL(raw.trim()).hostname;
  } catch {
    return undefined;
  }
}

function toErrorResponse(err: unknown, host?: string) {
  if (err instanceof AppError) {
    // Log only the code, status and hostname. Never env values, full URLs, or upstream bodies.
    console.error("[summarize]", {
      code: err.code,
      status: err.status,
      ...(host && { host }),
      ...(err instanceof GeminiError && err.upstreamStatus && { upstream: err.upstreamStatus }),
      ...(err instanceof StorageError && err.dbCode && { dbCode: err.dbCode }),
    });
    return NextResponse.json(errorBody(err), { status: err.status });
  }
  console.error("[summarize]", { code: "internal", host, name: err instanceof Error ? err.name : typeof err });
  return NextResponse.json({ error: { code: "internal", message: "Internal error." } }, { status: 500 });
}

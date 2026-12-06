import { NextResponse } from "next/server";
import { getEnv } from "@/lib/env";
import { AppError, BadRequestError, DailyCapError, StorageError, errorBody } from "@/lib/errors";
import { extractText } from "@/lib/extract";
import { GeminiError, summarize } from "@/lib/gemini";
import { safeFetch } from "@/lib/safe-fetch";
import { getSupabase, type SummaryRow } from "@/lib/supabase";
import { MAX_URL_LENGTH, normalizeUrl, validateUrlShape } from "@/lib/url";

export const runtime = "nodejs";
// Budget: fetch <= 8s + Gemini <= 3 x 12s + backoff ~5s ≈ 49s. 60s fits Vercel Hobby.
export const maxDuration = 60;
export const dynamic = "force-dynamic";

const COLUMNS = "id,url,summary,created_at";
const DAY_MS = 24 * 60 * 60 * 1000;

export async function POST(req: Request) {
  let host: string | undefined;
  try {
    // 1. Parse body
    const rawUrl = await readUrlFromBody(req);

    // 2. Shape validation (scheme, credentials, port, literal IPs, localhost)
    const parsed = validateUrlShape(rawUrl, "input");
    host = parsed.hostname;

    // 3. Normalize -> dedupe key
    const url = normalizeUrl(parsed);
    const env = getEnv();
    const db = getSupabase();

    // 4. Dedupe: return existing row without spending cap or Gemini quota
    const existing = await findByUrl(url);
    if (existing) return NextResponse.json({ ...existing, duplicate: true }, { status: 200 });

    // 5. Daily cap, counted in the DB (rolling 24h)
    const since = new Date(Date.now() - DAY_MS).toISOString();
    const { count, error: countError } = await db
      .from("summaries")
      .select("id", { count: "exact", head: true })
      .gte("created_at", since);
    if (countError) throw new StorageError(countError.code);
    if ((count ?? 0) >= env.DAILY_CAP) throw new DailyCapError();

    // 6. Fetch with SSRF protections, 7. extract text
    const page = await safeFetch(new URL(url));
    const text = extractText(page.body, page.mimeType);

    // 8. Summarize
    const summary = await summarize(text, { apiKey: env.GEMINI_API_KEY, model: env.GEMINI_MODEL });

    // 9. Insert; the unique constraint settles concurrent requests for the same URL
    const { data, error } = await db.from("summaries").insert({ url, summary }).select(COLUMNS).single();
    if (error) {
      if (error.code === "23505") {
        const winner = await findByUrl(url);
        if (winner) return NextResponse.json({ ...winner, duplicate: true }, { status: 200 });
      }
      throw new StorageError(error.code);
    }

    // 10. Respond
    return NextResponse.json({ ...(data as SummaryRow), duplicate: false }, { status: 201 });
  } catch (err) {
    return toErrorResponse(err, host);
  }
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

async function findByUrl(url: string): Promise<SummaryRow | null> {
  const { data, error } = await getSupabase().from("summaries").select(COLUMNS).eq("url", url).maybeSingle();
  if (error) throw new StorageError(error.code);
  return (data as SummaryRow | null) ?? null;
}

function toErrorResponse(err: unknown, host?: string) {
  if (err instanceof AppError) {
    // Log only the code, status and hostname. Never env values, full URLs, or upstream bodies.
    const upstream = err instanceof GeminiError ? err.upstreamStatus : undefined;
    const dbCode = err instanceof StorageError ? err.dbCode : undefined;
    console.error("[summarize]", { code: err.code, status: err.status, host, upstream, dbCode });
    return NextResponse.json(errorBody(err), { status: err.status });
  }
  console.error("[summarize]", { code: "internal", host, name: err instanceof Error ? err.name : typeof err });
  return NextResponse.json({ error: { code: "internal", message: "Internal error." } }, { status: 500 });
}

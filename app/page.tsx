import { getSupabase } from "@/lib/supabase";
import type { SummaryRow } from "@/lib/types";
import SummarizeForm from "./SummarizeForm";

// Always read fresh rows from the DB; never prerender or cache this page.
export const dynamic = "force-dynamic";

async function loadSummaries(): Promise<SummaryRow[] | null> {
  try {
    const { data, error } = await getSupabase()
      .from("summaries")
      .select("id,url,summary,created_at")
      .order("created_at", { ascending: false })
      .limit(200);
    if (error) throw error;
    return (data ?? []) as SummaryRow[];
  } catch (err) {
    // Log only the DB error code (e.g. PGRST205 = table missing, 42501 = permission). Never keys or payloads.
    const code = (err as { code?: unknown } | null)?.code;
    console.error("[page] failed to load summaries", { code: typeof code === "string" ? code : "unknown" });
    return null;
  }
}

export default async function HomePage() {
  const summaries = await loadSummaries();

  return (
    <main>
      <h1>Article Summarizer</h1>
      <SummarizeForm />

      <h2>Saved summaries</h2>
      {summaries === null ? (
        <p>Could not load summaries.</p>
      ) : summaries.length === 0 ? (
        <p>No summaries yet.</p>
      ) : (
        <ul>
          {summaries.map((s) => (
            <li key={s.id}>
              <p>
                <a href={s.url} target="_blank" rel="noopener noreferrer nofollow">
                  {s.url}
                </a>{" "}
                <small>({new Date(s.created_at).toISOString().slice(0, 16).replace("T", " ")} UTC)</small>
              </p>
              <p>{s.summary}</p>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}

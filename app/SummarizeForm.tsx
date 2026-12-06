"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

// Talks only to /api/summarize. Never imports Supabase or any server module.
export default function SummarizeForm() {
  const router = useRouter();
  const [url, setUrl] = useState("");
  const [status, setStatus] = useState<string>("");
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setStatus("Summarizing…");
    try {
      const res = await fetch("/api/summarize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setStatus(`Error: ${data?.error?.message ?? `Request failed (HTTP ${res.status}).`}`);
        return;
      }
      setStatus(data?.duplicate ? "Already summarized. Showing the saved summary below." : "Saved.");
      setUrl("");
      router.refresh(); // re-runs the server page, which reads Supabase
    } catch {
      setStatus("Error: Network error. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={onSubmit}>
      <label htmlFor="url">Article URL</label>{" "}
      <input
        id="url"
        type="url"
        required
        maxLength={2048}
        placeholder="https://example.com/article"
        value={url}
        onChange={(e) => setUrl(e.target.value)}
        disabled={busy}
        size={60}
      />{" "}
      <button type="submit" disabled={busy}>
        {busy ? "Working…" : "Summarize"}
      </button>
      <p role="status" aria-live="polite">
        {status}
      </p>
    </form>
  );
}

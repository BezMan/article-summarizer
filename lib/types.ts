/** A row of public.summaries, as the app reads it. */
export interface SummaryRow {
  id: string;
  url: string;
  summary: string;
  /** When the summary was first created. Drives the daily cap; never changes. */
  created_at: string;
  /** Last time anyone submitted this URL (creation or duplicate). Drives list order. */
  last_requested_at: string;
}

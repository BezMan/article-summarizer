import "server-only";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { getEnv } from "./env";

export interface SummaryRow {
  id: string;
  url: string;
  summary: string;
  created_at: string;
}

let client: SupabaseClient | null = null;

/**
 * Service-role client. Bypasses RLS, so it must only ever run on the server.
 * The "server-only" import makes the build fail if a client component imports this file.
 * Used only by app/page.tsx and app/api/summarize/route.ts.
 */
export function getSupabase(): SupabaseClient {
  if (!client) {
    const env = getEnv();
    client = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
  }
  return client;
}

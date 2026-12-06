import "server-only";
import { ConfigError } from "./errors";

export interface ServerEnv {
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  GEMINI_API_KEY: string;
  GEMINI_MODEL: string;
  DAILY_CAP: number;
}

/**
 * Read server-only env vars lazily (at request time, not at build time).
 * Never logs values; only reports which variable NAMES are missing.
 */
export function getEnv(): ServerEnv {
  const names = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "GEMINI_API_KEY", "GEMINI_MODEL", "DAILY_CAP"] as const;
  const missing = names.filter((n) => !process.env[n]?.trim());
  const cap = Number(process.env.DAILY_CAP);
  if (missing.length > 0 || !Number.isInteger(cap) || cap < 0) {
    console.error("[config] missing or invalid env vars:", missing.length ? missing.join(", ") : "DAILY_CAP");
    throw new ConfigError();
  }
  return {
    SUPABASE_URL: process.env.SUPABASE_URL!.trim(),
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY!.trim(),
    GEMINI_API_KEY: process.env.GEMINI_API_KEY!.trim(),
    GEMINI_MODEL: process.env.GEMINI_MODEL!.trim(),
    DAILY_CAP: cap,
  };
}

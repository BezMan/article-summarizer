/**
 * Errors carry an HTTP status and a public message that is safe to show to users.
 * Internal details (upstream bodies, stack traces, secrets) never go into publicMessage.
 */
export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    public readonly publicMessage: string,
  ) {
    super(publicMessage);
    this.name = new.target.name;
  }
}

/** Bad user input or disallowed target URL. */
export class BadRequestError extends AppError {
  constructor(code: string, message: string) {
    super(400, code, message);
  }
}

export class UnsupportedMediaError extends AppError {
  constructor(message = "Only HTML or plain-text pages are supported.") {
    super(415, "unsupported_media_type", message);
  }
}

export class DailyCapError extends AppError {
  constructor() {
    super(429, "daily_cap", "Daily limit reached. Try again later.");
  }
}

/** The target page misbehaved (timeout, non-2xx, too many redirects, no text). */
export class UpstreamError extends AppError {
  constructor(code: string, message: string) {
    super(502, code, message);
  }
}

/** A dependency we rely on (DB, LLM, config) is unavailable right now. */
export class ServiceUnavailableError extends AppError {
  constructor(code: string, message: string) {
    super(503, code, message);
  }
}

export class ConfigError extends ServiceUnavailableError {
  constructor() {
    super("not_configured", "Service is not configured.");
  }
}

export class StorageError extends ServiceUnavailableError {
  /** Postgres/PostgREST error code, for logs only (e.g. PGRST205 = table missing). */
  constructor(public readonly dbCode?: string) {
    super("storage_unavailable", "Storage is temporarily unavailable.");
  }
}

export function errorBody(err: AppError) {
  return { error: { code: err.code, message: err.publicMessage } };
}

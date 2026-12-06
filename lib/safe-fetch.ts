import { lookup as dnsLookup } from "node:dns/promises";
import { AppError, BadRequestError, UnsupportedMediaError, UpstreamError } from "./errors";
import { isBlockedAddress } from "./ip";
import { bareHostname, blockedAddressError, validateUrlShape, type UrlContext } from "./url";

export const FETCH_TIMEOUT_MS = 8_000;
export const MAX_REDIRECTS = 3;
export const MAX_BODY_BYTES = 2 * 1024 * 1024; // read at most 2 MB, then stop
export const MAX_DECLARED_BYTES = 10 * 1024 * 1024; // reject outright if Content-Length says more

const ALLOWED_TYPES = new Set(["text/html", "application/xhtml+xml", "text/plain"]);

export type LookupFn = (host: string) => Promise<Array<{ address: string; family: number }>>;

export interface SafeFetchOptions {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  lookup?: LookupFn;
  fetchImpl?: typeof fetch;
}

export interface SafeFetchResult {
  finalUrl: string;
  mimeType: string;
  body: string;
  truncated: boolean;
}

const defaultLookup: LookupFn = (host) => dnsLookup(host, { all: true, verbatim: true });

/**
 * Fetch a user-supplied URL with SSRF protections:
 *  - http/https only, no credentials, ports 80/443 only (validateUrlShape)
 *  - every DNS answer must be a public address (all of them, not just the first)
 *  - redirects are followed manually (max 3) and every hop is re-validated
 *  - one overall deadline, Content-Type allowlist, byte cap on the body
 *
 * Known limitation: DNS rebinding. fetch() resolves the hostname again after our check,
 * so a hostile DNS server could answer differently the second time. See README.
 */
export async function safeFetch(input: URL, opts: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const timeoutMs = opts.timeoutMs ?? FETCH_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? MAX_BODY_BYTES;
  const maxRedirects = opts.maxRedirects ?? MAX_REDIRECTS;
  const lookup = opts.lookup ?? defaultLookup;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const signal = AbortSignal.timeout(timeoutMs);

  try {
    let url = input;
    let context: UrlContext = "input";

    for (let hop = 0; ; hop++) {
      validateUrlShape(url, context);
      await assertPublicHost(url, context, lookup, signal);

      const res = await fetchImpl(url, {
        method: "GET",
        redirect: "manual",
        signal,
        headers: {
          "User-Agent": "ArticleSummarizer/1.0",
          Accept: "text/html,application/xhtml+xml,text/plain;q=0.9",
        },
      });

      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => {});
        const location = res.headers.get("location");
        if (!location) throw new UpstreamError("bad_redirect", "The page sent an invalid redirect.");
        if (hop >= maxRedirects) throw new UpstreamError("too_many_redirects", "Too many redirects.");
        try {
          url = new URL(location, url);
        } catch {
          throw new UpstreamError("bad_redirect", "The page sent an invalid redirect.");
        }
        context = "redirect";
        continue;
      }

      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new UpstreamError("upstream_status", `The page returned HTTP ${res.status}.`);
      }

      const contentType = res.headers.get("content-type") ?? "";
      const mimeType = contentType.split(";")[0].trim().toLowerCase();
      if (!ALLOWED_TYPES.has(mimeType)) {
        await res.body?.cancel().catch(() => {});
        throw new UnsupportedMediaError();
      }

      const declared = Number(res.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > MAX_DECLARED_BYTES) {
        await res.body?.cancel().catch(() => {});
        throw new UpstreamError("too_large", "The page is too large.");
      }

      const { bytes, truncated } = await readCapped(res, maxBytes);
      return { finalUrl: url.href, mimeType, body: decode(bytes, contentType), truncated };
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (signal.aborted) {
      throw new UpstreamError("timeout", "The page took too long to respond.");
    }
    throw new UpstreamError("fetch_failed", "Could not fetch the page.");
  }
}

async function assertPublicHost(url: URL, context: UrlContext, lookup: LookupFn, signal: AbortSignal) {
  const host = bareHostname(url);
  let addresses: Array<{ address: string }>;
  try {
    addresses = await raceAbort(lookup(host), signal);
  } catch (err) {
    if (signal.aborted) throw err;
    throw new BadRequestError("dns_failed", "Could not resolve the host.");
  }
  if (addresses.length === 0) {
    throw new BadRequestError("dns_failed", "Could not resolve the host.");
  }
  // Every answer must be public: an attacker could mix public and private records.
  if (addresses.some((a) => isBlockedAddress(a.address))) {
    throw blockedAddressError(context);
  }
}

function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

async function readCapped(res: Response, maxBytes: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!res.body) return { bytes: new Uint8Array(), truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const remaining = maxBytes - total;
    if (value.byteLength >= remaining) {
      chunks.push(value.subarray(0, remaining));
      total += remaining;
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return { bytes: out, truncated };
}

function decode(bytes: Uint8Array, contentType: string): string {
  const charset = /charset=["']?([^;"'\s]+)/i.exec(contentType)?.[1];
  try {
    return new TextDecoder(charset ?? "utf-8", { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
}

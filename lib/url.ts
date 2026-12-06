import { isIP } from "node:net";
import { BadRequestError } from "./errors";
import { isBlockedAddress } from "./ip";

export const MAX_URL_LENGTH = 2048;

const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);
const ALLOWED_PORTS = new Set(["", "80", "443"]);
const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal"];
const TRACKING_PARAMS = new Set(["fbclid", "gclid", "dclid", "msclkid", "mc_cid", "mc_eid"]);

export type UrlContext = "input" | "redirect";

/** The hostname without IPv6 brackets or a trailing dot. */
export function bareHostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
}

/**
 * Synchronous shape checks (no DNS). Runs on the user's input and again on every redirect hop.
 * WHATWG URL parsing already canonicalizes tricks like 2130706433 / 0177.0.0.1 / 0x7f.1 to 127.0.0.1.
 */
export function validateUrlShape(raw: string | URL, context: UrlContext = "input"): URL {
  let url: URL;
  if (raw instanceof URL) {
    url = raw;
  } else {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > MAX_URL_LENGTH) {
      throw new BadRequestError("invalid_url", "Please provide a valid URL.");
    }
    try {
      url = new URL(trimmed);
    } catch {
      throw new BadRequestError("invalid_url", "Please provide a valid URL.");
    }
  }

  if (url.href.length > MAX_URL_LENGTH) {
    throw new BadRequestError("invalid_url", "Please provide a valid URL.");
  }
  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    throw new BadRequestError(
      context === "redirect" ? "blocked_redirect" : "invalid_scheme",
      context === "redirect"
        ? "This URL redirects to a disallowed address."
        : "Only http and https URLs are allowed.",
    );
  }
  if (url.username || url.password) {
    throw new BadRequestError("credentials_in_url", "URLs with credentials are not allowed.");
  }
  if (!ALLOWED_PORTS.has(url.port)) {
    throw new BadRequestError("invalid_port", "Only ports 80 and 443 are allowed.");
  }

  const host = bareHostname(url);
  if (!host) throw new BadRequestError("invalid_url", "Please provide a valid URL.");

  const blockedName = host === "localhost" || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s));
  const blockedLiteral = isIP(host) !== 0 && isBlockedAddress(host);
  if (blockedName || blockedLiteral) throw blockedAddressError(context);

  return url;
}

export function blockedAddressError(context: UrlContext): BadRequestError {
  return context === "redirect"
    ? new BadRequestError("blocked_redirect", "This URL redirects to a disallowed address.")
    : new BadRequestError("blocked_address", "This URL points to a disallowed address.");
}

/**
 * Canonical form used as the dedupe key and stored in the DB.
 * Keeps scheme and "www." as-is (they can serve different content).
 */
export function normalizeUrl(input: URL): string {
  const url = new URL(input.href);
  url.hash = "";
  url.hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  // URL already drops default ports (:80 for http, :443 for https).

  const kept = [...url.searchParams.entries()].filter(
    ([key]) => !key.toLowerCase().startsWith("utm_") && !TRACKING_PARAMS.has(key.toLowerCase()),
  );
  kept.sort(([a, av], [b, bv]) => (a === b ? av.localeCompare(bv) : a < b ? -1 : 1));
  url.search = new URLSearchParams(kept).toString();

  if (url.pathname.length > 1 && url.pathname.endsWith("/")) {
    url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  }
  return url.href;
}

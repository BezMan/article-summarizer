import { describe, expect, it } from "vitest";
import { BadRequestError } from "@/lib/errors";
import { normalizeUrl, validateUrlShape } from "@/lib/url";

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(BadRequestError);
    expect((e as BadRequestError).status).toBe(400);
    return (e as BadRequestError).code;
  }
  return undefined;
}

describe("validateUrlShape", () => {
  it.each(["https://example.com/a", "http://example.com:80/", "https://example.com:443/x?y=1", "  https://example.com  "])(
    "accepts %s",
    (u) => expect(validateUrlShape(u)).toBeInstanceOf(URL),
  );

  it.each([
    ["ftp://example.com", "invalid_scheme"],
    ["file:///etc/passwd", "invalid_scheme"],
    ["javascript:alert(1)", "invalid_scheme"],
    ["data:text/html,hi", "invalid_scheme"],
    ["https://user:pass@example.com", "credentials_in_url"],
    ["https://:pw@example.com", "credentials_in_url"],
    ["https://user@example.com", "credentials_in_url"],
    ["https://example.com:8080", "invalid_port"],
    ["http://example.com:22", "invalid_port"],
    ["not a url", "invalid_url"],
    ["", "invalid_url"],
    ["   ", "invalid_url"],
    ["https://example.com/" + "a".repeat(3000), "invalid_url"],
  ])("rejects %s (%s)", (u, code) => expect(codeOf(() => validateUrlShape(u))).toBe(code));

  it.each([
    "http://localhost",
    "http://LOCALHOST./",
    "http://foo.localhost",
    "http://printer.local",
    "http://metadata.google.internal",
    "http://127.0.0.1",
    "http://[::1]/",
    "http://2130706433", // decimal 127.0.0.1
    "http://0177.0.0.1", // octal
    "http://0x7f.0.0.1", // hex
    "http://127.1",
    "http://0.0.0.0",
    "http://169.254.169.254/latest/meta-data/",
    "http://[::ffff:169.254.169.254]/",
    "http://10.0.0.1",
    "http://100.64.1.1",
    "http://192.168.1.1",
  ])("blocks private/local host %s", (u) => expect(codeOf(() => validateUrlShape(u))).toBe("blocked_address"));

  it("uses redirect-specific codes for redirect hops", () => {
    expect(codeOf(() => validateUrlShape("http://169.254.169.254/", "redirect"))).toBe("blocked_redirect");
    expect(codeOf(() => validateUrlShape("file:///etc/passwd", "redirect"))).toBe("blocked_redirect");
  });
});

describe("normalizeUrl", () => {
  const n = (u: string) => normalizeUrl(new URL(u));

  it("lowercases host, drops fragment/default port/tracking params, sorts query, trims trailing slash", () => {
    expect(n("https://A.com/x/?b=2&a=1#f")).toBe("https://a.com/x?a=1&b=2");
    expect(n("HTTPS://Example.COM:443/Path/?utm_source=x&utm_medium=y&fbclid=z")).toBe("https://example.com/Path");
    expect(n("http://example.com:80/")).toBe("http://example.com/");
    expect(n("https://example.com./a")).toBe("https://example.com/a");
  });

  it("keeps meaningful differences", () => {
    expect(n("http://example.com/a")).not.toBe(n("https://example.com/a"));
    expect(n("https://www.example.com/a")).not.toBe(n("https://example.com/a"));
    expect(n("https://example.com/a?id=1")).not.toBe(n("https://example.com/a?id=2"));
    expect(n("https://example.com/A")).not.toBe(n("https://example.com/a")); // paths are case-sensitive
  });

  it("is idempotent", () => {
    const once = n("https://Example.com/x/?z=1&a=2#top");
    expect(n(once)).toBe(once);
  });
});

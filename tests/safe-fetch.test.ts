import { describe, expect, it, vi } from "vitest";
import { AppError } from "@/lib/errors";
import { safeFetch, type LookupFn } from "@/lib/safe-fetch";

const PUBLIC = [{ address: "93.184.216.34", family: 4 }];

/** Map hostname -> addresses. Unknown hosts fail like NXDOMAIN. */
function fakeDns(table: Record<string, Array<{ address: string; family: number }>>): LookupFn {
  return vi.fn(async (host: string) => {
    const r = table[host];
    if (!r) throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
    return r;
  });
}

function html(body = "<html><body><p>hello</p></body></html>", headers: Record<string, string> = {}) {
  return new Response(body, { status: 200, headers: { "content-type": "text/html; charset=utf-8", ...headers } });
}
function redirect(location: string, status = 302) {
  return new Response(null, { status, headers: { location } });
}

async function expectError(p: Promise<unknown>, status: number, code?: string) {
  const err = await p.then(
    () => null,
    (e) => e,
  );
  expect(err).toBeInstanceOf(AppError);
  expect((err as AppError).status).toBe(status);
  if (code) expect((err as AppError).code).toBe(code);
}

describe("safeFetch", () => {
  it("fetches a public HTML page with redirect: manual", async () => {
    const fetchImpl = vi.fn(async () => html());
    const res = await safeFetch(new URL("https://example.com/a"), { lookup: fakeDns({ "example.com": PUBLIC }), fetchImpl });
    expect(res.body).toContain("hello");
    expect(res.mimeType).toBe("text/html");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const init = (fetchImpl.mock.calls[0] as unknown as [URL, RequestInit])[1];
    expect(init.redirect).toBe("manual");
  });

  it("rejects when ANY resolved address is private", async () => {
    const fetchImpl = vi.fn();
    const lookup = fakeDns({ "evil.test": [{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.1", family: 4 }] });
    await expectError(safeFetch(new URL("https://evil.test/"), { lookup, fetchImpl }), 400, "blocked_address");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects a host resolving to loopback IPv6", async () => {
    const lookup = fakeDns({ "v6.test": [{ address: "::1", family: 6 }] });
    await expectError(safeFetch(new URL("https://v6.test/"), { lookup, fetchImpl: vi.fn() }), 400, "blocked_address");
  });

  it("returns 400 when DNS fails", async () => {
    await expectError(safeFetch(new URL("https://nx.test/"), { lookup: fakeDns({}), fetchImpl: vi.fn() }), 400, "dns_failed");
  });

  it("blocks a redirect to the metadata IP and never requests it", async () => {
    const fetchImpl = vi.fn(async () => redirect("http://169.254.169.254/latest/meta-data/"));
    await expectError(
      safeFetch(new URL("https://example.com/"), { lookup: fakeDns({ "example.com": PUBLIC }), fetchImpl }),
      400,
      "blocked_redirect",
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("blocks a redirect to a hostname that resolves to a private IP", async () => {
    const fetchImpl = vi.fn(async () => redirect("https://internal.test/admin"));
    const lookup = fakeDns({ "example.com": PUBLIC, "internal.test": [{ address: "127.0.0.1", family: 4 }] });
    await expectError(safeFetch(new URL("https://example.com/"), { lookup, fetchImpl }), 400, "blocked_redirect");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("blocks a redirect to file://", async () => {
    const fetchImpl = vi.fn(async () => redirect("file:///etc/passwd"));
    await expectError(
      safeFetch(new URL("https://example.com/"), { lookup: fakeDns({ "example.com": PUBLIC }), fetchImpl }),
      400,
      "blocked_redirect",
    );
  });

  it("follows up to 3 redirects (relative Location) and re-resolves each hop", async () => {
    const responses = [redirect("/1"), redirect("/2", 301), redirect("https://other.test/3", 307), html()];
    const fetchImpl = vi.fn(async () => responses.shift()!);
    const lookup = fakeDns({ "example.com": PUBLIC, "other.test": PUBLIC });
    const res = await safeFetch(new URL("https://example.com/"), { lookup, fetchImpl });
    expect(res.finalUrl).toBe("https://other.test/3");
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(lookup).toHaveBeenCalledTimes(4);
  });

  it("fails with 502 on a 4th redirect", async () => {
    const fetchImpl = vi.fn(async () => redirect("/again"));
    await expectError(
      safeFetch(new URL("https://example.com/"), { lookup: fakeDns({ "example.com": PUBLIC }), fetchImpl }),
      502,
      "too_many_redirects",
    );
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it("returns 502 for a redirect without Location", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 302 }));
    await expectError(
      safeFetch(new URL("https://example.com/"), { lookup: fakeDns({ "example.com": PUBLIC }), fetchImpl }),
      502,
      "bad_redirect",
    );
  });

  it("returns 415 for a PDF", async () => {
    const fetchImpl = vi.fn(async () => new Response("%PDF-1.4", { headers: { "content-type": "application/pdf" } }));
    await expectError(
      safeFetch(new URL("https://example.com/x.pdf"), { lookup: fakeDns({ "example.com": PUBLIC }), fetchImpl }),
      415,
    );
  });

  it("returns 415 when Content-Type is missing", async () => {
    const fetchImpl = vi.fn(async () => new Response(new Uint8Array([1, 2, 3])));
    const res = safeFetch(new URL("https://example.com/"), { lookup: fakeDns({ "example.com": PUBLIC }), fetchImpl });
    await expectError(res, 415);
  });

  it("accepts text/plain", async () => {
    const fetchImpl = vi.fn(async () => new Response("plain", { headers: { "content-type": "text/plain" } }));
    const res = await safeFetch(new URL("https://example.com/"), { lookup: fakeDns({ "example.com": PUBLIC }), fetchImpl });
    expect(res.mimeType).toBe("text/plain");
  });

  it("returns 502 for upstream non-2xx without leaking the body", async () => {
    const fetchImpl = vi.fn(async () => new Response("secret stack trace", { status: 500 }));
    const err = await safeFetch(new URL("https://example.com/"), {
      lookup: fakeDns({ "example.com": PUBLIC }),
      fetchImpl,
    }).catch((e) => e);
    expect(err.status).toBe(502);
    expect(err.publicMessage).not.toContain("secret");
  });

  it("truncates a large streamed body at the byte cap", async () => {
    const chunk = new Uint8Array(64 * 1024).fill(0x61); // "a"
    let sent = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        if (sent >= 3 * 1024 * 1024) return ctrl.close();
        sent += chunk.byteLength;
        ctrl.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchImpl = vi.fn(async () => new Response(stream, { headers: { "content-type": "text/html" } }));
    const res = await safeFetch(new URL("https://example.com/"), {
      lookup: fakeDns({ "example.com": PUBLIC }),
      fetchImpl,
      maxBytes: 2 * 1024 * 1024,
    });
    expect(res.truncated).toBe(true);
    expect(res.body.length).toBe(2 * 1024 * 1024);
    expect(cancelled).toBe(true);
    expect(sent).toBeLessThan(3 * 1024 * 1024);
  });

  it("rejects a declared Content-Length over 10 MB", async () => {
    const fetchImpl = vi.fn(
      async () => new Response("x", { headers: { "content-type": "text/html", "content-length": String(50 * 1024 * 1024) } }),
    );
    await expectError(
      safeFetch(new URL("https://example.com/"), { lookup: fakeDns({ "example.com": PUBLIC }), fetchImpl }),
      502,
      "too_large",
    );
  });

  it("times out a slow page with 502", async () => {
    // fetch that only settles when aborted, like a real hanging server
    const fetchImpl = vi.fn(
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason))),
    ) as unknown as typeof fetch;
    const started = Date.now();
    await expectError(
      safeFetch(new URL("https://example.com/"), { lookup: fakeDns({ "example.com": PUBLIC }), fetchImpl, timeoutMs: 100 }),
      502,
      "timeout",
    );
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("times out a hanging DNS lookup", async () => {
    const lookup: LookupFn = () => new Promise(() => {});
    await expectError(safeFetch(new URL("https://example.com/"), { lookup, fetchImpl: vi.fn(), timeoutMs: 100 }), 502, "timeout");
  });
});

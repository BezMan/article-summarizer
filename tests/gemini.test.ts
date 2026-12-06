import { describe, expect, it, vi } from "vitest";
import {
  GeminiBadResponseError,
  GeminiRateLimitError,
  GeminiRequestError,
  GeminiUnavailableError,
  backoff,
  extractSummaryText,
  summarize,
} from "@/lib/gemini";

const KEY = "test-key-123";
const ok = (parts: unknown[]) =>
  new Response(JSON.stringify({ candidates: [{ content: { parts }, finishReason: "STOP" }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
const status = (s: number, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ error: { message: "upstream detail" } }), { status: s, headers });

function opts(fetchImpl: typeof fetch) {
  return { apiKey: KEY, model: "gemini-3.5-flash-lite", fetchImpl, sleep: vi.fn(async () => {}), random: () => 0 };
}

describe("extractSummaryText", () => {
  it("joins all text parts and skips thoughtSignature-only and thought parts", () => {
    const text = extractSummaryText({
      candidates: [
        {
          content: {
            parts: [{ thoughtSignature: "abc" }, { text: "thinking...", thought: true }, { text: "A " }, { text: "B" }],
          },
        },
      ],
    });
    expect(text).toBe("A B");
  });

  it.each([
    [{}],
    [{ candidates: [] }],
    [{ candidates: [{ content: { parts: [{ thoughtSignature: "x" }] } }] }],
    [{ candidates: [{ content: { parts: [{ text: "   " }] } }] }],
    [{ promptFeedback: { blockReason: "SAFETY" } }],
    [{ candidates: [{ content: { parts: [{ text: "x" }] }, finishReason: "SAFETY" }] }],
  ])("throws GeminiBadResponseError for %j", (data) => {
    expect(() => extractSummaryText(data)).toThrow(GeminiBadResponseError);
  });
});

describe("summarize", () => {
  it("sends the key only in the x-goog-api-key header", async () => {
    const fetchImpl = vi.fn(async () => ok([{ text: "Summary." }]));
    await expect(summarize("article", opts(fetchImpl as unknown as typeof fetch))).resolves.toBe("Summary.");
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).not.toContain(KEY);
    expect(url).not.toContain("key=");
    expect(url).toContain("/models/gemini-3.5-flash-lite:generateContent");
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe(KEY);
  });

  it("retries 429 then succeeds (3 calls total)", async () => {
    const responses = [status(429), status(429), ok([{ text: "Done" }])];
    const fetchImpl = vi.fn(async () => responses.shift()!);
    const o = opts(fetchImpl as unknown as typeof fetch);
    await expect(summarize("a", o)).resolves.toBe("Done");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(o.sleep).toHaveBeenCalledTimes(2);
  });

  it("gives up after 2 retries on 503 with GeminiUnavailableError (503 to client)", async () => {
    const fetchImpl = vi.fn(async () => status(503));
    const err = await summarize("a", opts(fetchImpl as unknown as typeof fetch)).catch((e) => e);
    expect(err).toBeInstanceOf(GeminiUnavailableError);
    expect(err.status).toBe(503);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("gives up after 2 retries on 429 with GeminiRateLimitError", async () => {
    const fetchImpl = vi.fn(async () => status(429));
    const err = await summarize("a", opts(fetchImpl as unknown as typeof fetch)).catch((e) => e);
    expect(err).toBeInstanceOf(GeminiRateLimitError);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("does not retry 400/403/404 and does not leak the upstream body", async () => {
    for (const s of [400, 403, 404]) {
      const fetchImpl = vi.fn(async () => status(s));
      const err = await summarize("a", opts(fetchImpl as unknown as typeof fetch)).catch((e) => e);
      expect(err).toBeInstanceOf(GeminiRequestError);
      expect(err.status).toBe(502);
      expect(err.publicMessage).not.toContain("upstream detail");
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });

  it("retries network errors", async () => {
    let n = 0;
    const fetchImpl = vi.fn(async () => {
      if (n++ === 0) throw new TypeError("fetch failed");
      return ok([{ text: "ok" }]);
    });
    await expect(summarize("a", opts(fetchImpl as unknown as typeof fetch))).resolves.toBe("ok");
  });
});

describe("backoff", () => {
  it("grows exponentially with jitter and caps", () => {
    expect(backoff(0, null, () => 0)).toBe(500);
    expect(backoff(1, null, () => 0)).toBe(1000);
    expect(backoff(10, null, () => 0)).toBe(4000);
    expect(backoff(0, null, () => 0.999)).toBeLessThan(750);
  });
  it("honors Retry-After seconds but caps it", () => {
    expect(backoff(0, "2", () => 0)).toBe(2000);
    expect(backoff(0, "120", () => 0)).toBe(4000);
  });
});

import { describe, expect, it } from "vitest";
import { AppError } from "@/lib/errors";
import { MAX_TEXT_CHARS, extractText } from "@/lib/extract";

const para = "This is a sentence of real article content. ".repeat(10);

describe("extractText", () => {
  it("strips scripts, styles, and nav; prefers <article>", () => {
    const html = `<html><head><title>T</title><style>.x{}</style></head><body>
      <nav>MENU</nav><script>alert("x")</script>
      <article><h1>Head</h1><p>${para}</p></article><footer>FOOT</footer></body></html>`;
    const text = extractText(html, "text/html");
    expect(text.startsWith("T Head")).toBe(true);
    expect(text).not.toMatch(/MENU|FOOT|alert|\.x\{\}/);
  });

  it("truncates to 15k chars", () => {
    const html = `<body><p>${"word ".repeat(10_000)}</p></body>`;
    expect(extractText(html, "text/html").length).toBe(MAX_TEXT_CHARS);
  });

  it("throws 502 when there's no readable text", () => {
    try {
      extractText("<html><body><script>x</script></body></html>", "text/html");
      expect.unreachable();
    } catch (e) {
      expect((e as AppError).status).toBe(502);
    }
  });

  it("passes plain text through, collapsing whitespace", () => {
    expect(extractText(`a\n\n  b ${para}`, "text/plain").startsWith("a b ")).toBe(true);
  });
});

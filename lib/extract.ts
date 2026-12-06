import * as cheerio from "cheerio";
import { UpstreamError } from "./errors";

export const MAX_TEXT_CHARS = 15_000;
export const MIN_TEXT_CHARS = 200;

const NOISE = "script, style, noscript, template, svg, iframe, nav, header, footer, aside, form, button";

/** Turn an HTML or plain-text body into clean, truncated text for the LLM. */
export function extractText(body: string, mimeType: string): string {
  let text: string;

  if (mimeType === "text/plain") {
    text = body;
  } else {
    const $ = cheerio.load(body);
    const title = $("title").first().text().trim();
    $(NOISE).remove();
    const root = $("article").first().length
      ? $("article").first()
      : $("main").first().length
        ? $("main").first()
        : $("body");
    // Add spaces between block elements so words don't run together.
    root.find("p, div, li, h1, h2, h3, h4, h5, h6, br, tr, section").after(" ");
    text = [title, root.text()].filter(Boolean).join("\n\n");
  }

  text = text.replace(/\s+/g, " ").trim();

  if (text.length < MIN_TEXT_CHARS) {
    throw new UpstreamError("no_text", "Could not extract readable text from the page.");
  }
  return text.length > MAX_TEXT_CHARS ? text.slice(0, MAX_TEXT_CHARS) : text;
}

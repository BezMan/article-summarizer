# Article Summarizer

Paste an article URL. The server fetches the page safely, summarizes it with Gemini, saves `{url, summary}` to Supabase Postgres and lists every saved summary on the home page.

Stack: Next.js 16 (App Router, TypeScript), Supabase Postgres, Gemini REST API. Everything runs on free tiers (Vercel Hobby, Supabase Free, Gemini free tier).

## Setup

```zsh
npm install
cp .env.example .env.local   # fill in the values
npm run dev
```

| Env var | Purpose |
|---|---|
| `SUPABASE_URL` | Supabase project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Service role key (server only, bypasses RLS) |
| `GEMINI_API_KEY` | Gemini API key, sent in the `x-goog-api-key` header |
| `GEMINI_MODEL` | e.g. `gemini-3.5-flash-lite` |
| `DAILY_CAP` | Max new summaries per rolling 24h (integer) |

All of these are server-only. None uses the `NEXT_PUBLIC_` prefix, and `lib/env.ts` and `lib/supabase.ts` import `server-only`.

**Database:** apply `supabase/migrations/0001_summaries.sql` with the Supabase SQL editor or `supabase db push`. RLS is enabled with no policies, so only the service role can read or write the table.

**Deploy:** import the repo in Vercel and add the 5 env vars for Production and Preview.

## How it works

```
app/page.tsx                 server component (force-dynamic), reads Supabase directly
app/SummarizeForm.tsx        client form, POSTs to /api/summarize, then router.refresh()
app/api/summarize/route.ts   validate → normalize → dedupe → daily cap → safeFetch → extract → Gemini → insert
lib/url.ts                   scheme/credentials/port/host checks + URL normalization (dedupe key)
lib/ip.ts                    blocklist: loopback, private, link-local, CGNAT, multicast, reserved, IPv6 equivalents
lib/safe-fetch.ts            DNS check of every address, manual redirects (≤3, each re-validated), 8s deadline,
                             HTML/text only, 2 MB read cap
lib/extract.ts               cheerio: drop script/style/nav/etc., prefer <article>/<main>, truncate to 15k chars
lib/gemini.ts                generateContent, joins all text parts, retries 429/503 (2x, backoff + jitter), typed errors
```

### Status codes

| Status | When |
|---|---|
| 201 | New summary created |
| 200 | URL already summarized (`duplicate: true`): no Gemini call, no cap used |
| 400 | Bad JSON or URL, non-http(s), credentials, port other than 80/443, blocked or unresolvable host, redirect to a blocked target |
| 415 | Content-Type is not HTML or plain text (PDF, images, JSON) |
| 429 | `DAILY_CAP` reached (rows created in the last 24h, counted in the DB) |
| 502 | Page timeout (8s), non-2xx, too many redirects, declared size > 10 MB, no readable text, invalid Gemini response |
| 503 | Gemini busy or unavailable after retries, database unavailable, missing config |
| 500 | Unexpected bug (generic message) |

Errors look like `{ "error": { "code", "message" } }`. Upstream bodies and stack traces are never returned. Logs record only the error code, status and hostname.

## Tests

```zsh
npm test                                          # unit tests (Vitest): URL, IP, safeFetch, extract, Gemini
BASE_URL=http://localhost:3000 ./scripts/smoke.sh # end-to-end against a running server
BASE_URL=https://<app>.vercel.app ./scripts/smoke.sh
```

The smoke script checks:
- the happy path, duplicates and normalized duplicates, and that summaries persist on `/`
- localhost, `127.0.0.1`, `[::1]`, `169.254.169.254`, a redirect to a private IP and too many redirects
- bad URLs, a PDF, a 3 MB page (truncated), an upstream 404 and a slow page (502 in under 12s)
- that no error response leaks internals

Set `SMOKE_CAP=1` with a server started with `DAILY_CAP=0` to test the 429.

The redirect-to-private-IP and slow-page cases use postman-echo.com (`REDIRECTOR`). httpbin.org and httpbingo.org now refuse to redirect to private addresses and cap `/delay`, so they can't exercise those paths. Each error case asserts the error code as well as the HTTP status, so a third-party failure can't produce a false pass.

## Known limitations

- **DNS rebinding (TOCTOU).** The app validates every address returned by `dns.lookup`, but `fetch` resolves the hostname again when it connects. A hostile DNS server with a very short TTL could return a public IP for the check and a private IP for the connection.
  - Hardening: pass an undici `Agent({ connect: { lookup } })` whose `lookup` runs `isBlockedAddress`, so the check applies to the IP that is actually used.
  - On Vercel the impact is limited because functions have no private network to reach.
- **Soft daily cap.** The count and the insert are not one atomic step, so N concurrent requests can exceed the cap by up to N−1. A strict cap would need a Postgres function that takes an advisory lock and then counts and inserts.
- **Large pages.** Only the first 2 MB is read and the first 15k characters of text are summarized.
- **JS-rendered pages** (single-page apps with empty server HTML) return 502 "no readable text". PDFs are not supported.
- No auth and no per-IP rate limiting, by design for this assignment.

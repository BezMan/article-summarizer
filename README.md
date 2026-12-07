# Article Summarizer

Paste an article URL and get a short AI summary. Every summary is saved and listed on the home page.

**Live:** https://article-summarizer-steel.vercel.app

**Stack:** Next.js 16 (App Router, TypeScript) on Vercel · Supabase Postgres · Gemini API. Everything runs on free tiers.

---

## Architecture

```mermaid
flowchart LR
    subgraph Browser
        F["SummarizeForm<br/>(client component)"]
    end

    subgraph Vercel["Vercel · Node.js function · dub1"]
        P["app/page.tsx<br/>server component"]
        R["POST /api/summarize<br/>route handler"]
        L["lib/<br/>url · ip · safe-fetch<br/>extract · gemini"]
    end

    DB[("Supabase Postgres<br/>eu-west-1<br/>public.summaries")]
    G["Gemini API"]
    W["Target website"]

    F -- "POST {url}" --> R
    F -. "router.refresh()" .-> P
    P -- "select (service role)" --> DB
    R --> L
    L -- "guarded GET" --> W
    L -- "generateContent" --> G
    R -- "lookup · count · insert" --> DB
```

| Component | Responsibility |
|---|---|
| `app/page.tsx` | Async server component (`force-dynamic`). Reads the 200 most recently requested summaries straight from Postgres on every request. |
| `app/SummarizeForm.tsx` | The only client code. Posts the URL to the API, shows the result or error, then calls `router.refresh()` to re-render the server page. Never touches the database. |
| `app/api/summarize/route.ts` | Thin HTTP adapter: parses the body, wires the real dependencies (the Supabase store, `safeFetch`, Gemini) into the service, and maps errors to status codes. Node runtime, `maxDuration = 60`. |
| `lib/summarize-service.ts` | The use case, `summarizeUrl()`: validate → dedupe → cap → fetch → summarize → insert. Has no knowledge of HTTP, Supabase or Gemini; it depends on small interfaces. |
| `lib/url.ts` · `lib/ip.ts` | Validate URLs (scheme, credentials, port, host) and block private/reserved IPs (IPv4 and IPv6, incl. mapped/NAT64). Normalize the URL into the dedupe key. |
| `lib/safe-fetch.ts` | SSRF-safe fetch: checks every DNS answer, follows redirects manually and re-checks each hop, enforces the deadline, the content-type allowlist and the byte cap. |
| `lib/extract.ts` | cheerio: drops scripts and page chrome, prefers `<article>`/`<main>`, caps text at 15k chars. |
| `lib/gemini.ts` | Calls Gemini over REST, joins the text parts, retries 429/503 with backoff and jitter, throws typed errors. |
| `lib/supabase.ts` · `lib/env.ts` | Service-role client and env loading. Both import `server-only`, so importing them from client code fails the build. |

The function region (`dub1`, set in `vercel.json`) is next to the database (`eu-west-1`), so each Postgres round-trip stays within Europe.

### Code structure

The code is split into three layers, and dependencies point inward:

```
app/            adapters   HTTP route, server page, client form; wire concrete dependencies
lib/summarize-service.ts   use case: orchestration and business rules (dedupe, cap, race handling)
lib/*                      building blocks: url, ip, safe-fetch, extract, gemini, errors — pure or single-purpose
```

- **The use case depends on interfaces, not vendors.** `summarizeUrl()` receives a `SummaryStore` (`findByUrl`, `countCreatedSince`, `insert`), a `fetchPage` and a `summarize` function. Swapping Gemini for another LLM, or Supabase for another Postgres host, touches one adapter, not the logic.
- **The same function can run anywhere.** The route calls it synchronously today. The async worker in the scaling plan below would call the same `summarizeUrl()` from a queue consumer, with no rewrite.
- **Business rules are tested without I/O.** `tests/summarize-service.test.ts` uses an in-memory store to check the parts most likely to break: a duplicate never calls Gemini, the cap fires before any fetch, the insert race returns the winner's row, and a failed LLM call never writes.
- **Errors are typed once.** Every failure is an `AppError` subclass carrying its status and a safe message, so new features get correct HTTP mapping and log hygiene for free.
- **Server-only boundaries are enforced by the build.** `lib/supabase.ts` and `lib/env.ts` import `server-only`, so importing either from client code fails the build.

## Where state lives

| State | Location | Notes |
|---|---|---|
| Summaries | Supabase Postgres, `public.summaries` | `id uuid pk`, `url text unique`, `summary text`, `created_at`, `last_requested_at`. The **only** persistent state. |
| Daily usage cap | Derived from the same table | `count(*) where created_at > now() - 24h`. No counters in memory, so it holds across serverless instances. |
| Dedupe | `url` unique constraint | The key is the *normalized* URL (fragment, tracking params, host case and trailing slash removed). |
| List order | `last_requested_at` | Re-submitting a URL updates `last_requested_at`, which moves it to the top. `created_at` never changes, so duplicates never count toward the cap. |
| Secrets | Vercel env vars | Server-only, never `NEXT_PUBLIC_`; the keys are marked *sensitive*. |
| Client state | React `useState` | Only the input text and the status message. No cookies, sessions or local storage. |

**Access control.** RLS is enabled with **no policies**, and `anon`/`authenticated` have no grants, so the public Supabase key can read nothing. `service_role`, whose key exists only inside the Vercel function, has exactly `select`, `insert`, and `update` on the single column `last_requested_at`. It has no `delete` or `truncate` and cannot update `url` or `summary`, so even a leaked key could not alter or wipe existing summaries. See [`supabase/migrations/`](supabase/migrations/).

## Request flow: `POST /api/summarize`

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant R as Route handler
    participant DB as Postgres
    participant W as Target site
    participant G as Gemini

    B->>R: POST { url }
    R->>R: validate shape and normalize URL
    R->>DB: update last_requested_at where url (returning row)
    alt already summarized
        R-->>B: 200 { ...row, duplicate: true }
    end
    R->>DB: count rows from the last 24h
    alt count ≥ DAILY_CAP
        R-->>B: 429
    end
    loop each hop (max 3 redirects, 8s total)
        R->>R: DNS lookup, block if ANY address is private
        R->>W: GET (redirect: manual)
    end
    R->>R: check content type, read ≤ 2 MB, extract ≤ 15k chars
    R->>G: generateContent (key in x-goog-api-key header)
    G-->>R: summary (retry 429/503 up to 2x)
    R->>DB: insert { url, summary }
    alt unique violation (concurrent request won)
        R->>DB: update last_requested_at where url (returning row)
        R-->>B: 200 { ...row, duplicate: true }
    end
    R-->>B: 201 { ...row, duplicate: false }
    B->>B: router.refresh() → server page re-reads DB
```

The cheap checks run first. Duplicates and the cap are checked before any network or LLM call, so neither uses Gemini quota.

### Responses

| Status | Meaning |
|---|---|
| `201` | Created. |
| `200` | Already summarized: returns the stored row with `duplicate: true`. |
| `400` | Invalid URL, or a disallowed target: non-http(s), credentials, port ≠ 80/443, private/reserved IP (directly, via DNS, or via a redirect), unresolvable host. |
| `415` | Not HTML or plain text (PDF, image, JSON…). |
| `429` | Daily cap reached. |
| `502` | Target page failed: timeout, non-2xx, too many redirects, >10 MB, no readable text; or Gemini returned an unusable response. |
| `503` | Gemini or the database is unavailable (after retries), or config is missing. |

Errors are `{ "error": { "code", "message" } }` with a fixed, safe message. Upstream bodies and stack traces are never returned. Logs record only the error code, status, hostname, and upstream/DB error codes. No secrets, no full URLs.

## Security

- **SSRF, in layers:**
  - http/https only, no credentials, ports 80/443 only.
  - `localhost`, `*.local` and `*.internal` are blocked.
  - Every IP returned by DNS must be public: loopback, RFC 1918, link-local (incl. `169.254.169.254`), CGNAT, multicast, reserved, and the IPv6 equivalents are blocked.
  - Redirects are followed by hand (max 3), and each hop goes through all of these checks again.
  - Numeric tricks (`2130706433`, `0x7f.1`, `[::ffff:127.0.0.1]`) are normalized by the URL parser and then blocked.
- **Resource limits:** 8 s overall fetch deadline, 2 MB read cap, 10 MB declared-size reject, 15k-char LLM input, 12 s per Gemini attempt.
- **Secrets:** server-only modules, sent in headers (never in URLs), never logged. The client bundle was checked to contain no Supabase code or key names.
- **Prompt injection:** the article goes to Gemini inside delimiters, and the system instruction tells the model to ignore instructions in the content.

## Testing

```zsh
npm test                                                        # 147 unit tests (Vitest)
BASE_URL=https://article-summarizer-steel.vercel.app ./scripts/smoke.sh   # 34 end-to-end checks
```

**Unit tests** (`tests/`):
- URL validation and normalization.
- The IP blocklist, including range edges.
- `safeFetch` with mocked DNS and fetch: redirect to a private IP, mixed public/private DNS answers, the 4th redirect, PDF, 3 MB stream truncation, hanging server and hanging DNS.
- Text extraction.
- The Gemini client: `thoughtSignature`-only parts, retry counts, key never in the URL.
- The use case (`summarizeUrl`) with an in-memory store: dedupe, cap order, rolling 24h window, insert race, failure paths.

**Smoke tests** (`scripts/smoke.sh`) run against a live deployment:
- The happy path, duplicates and normalized duplicates, and that summaries persist.
- Every SSRF case, including real redirects to `169.254.169.254` and to a hostname that resolves to `127.0.0.1`.
- Bad input, PDF, a 3 MB page and a 10 s page (it must be cut off at our 8 s deadline).
- Each check asserts the error **code** as well as the status, and that no internals leak.
- `SMOKE_CAP=1` with `DAILY_CAP=0` also checks the 429.

All 34 checks pass against production.

## Scaling to 100× traffic

The current design is right for free-tier volume. At 100× traffic, the bottleneck moves from our code to the Gemini quota and to holding a function open for every request.

| Bottleneck at 100× | Change |
|---|---|
| **Gemini quota and latency.** Each request waits synchronously for the LLM (up to ~50 s in the worst case). | Make summarization **async**: `POST` inserts a `pending` row and enqueues a job (Vercel Queues, QStash or Postgres `pgmq`), a worker fills in the summary, and the UI polls `GET /api/summaries/:id`. Use a paid Gemini tier with a fallback model, and size worker concurrency to the quota. |
| **Abuse and fairness.** A single global cap lets one client use up everyone's quota. | **Per-client rate limits** (Vercel WAF or Upstash Redis) on top of the global cap. Add auth if usage needs to be attributed to users. |
| **Soft cap.** Count-then-insert can overshoot under concurrency. | Enforce the cap **atomically** in a Postgres function (advisory lock, or a daily counter row updated with `UPDATE … RETURNING`). |
| **Duplicate work.** Concurrent requests for the same new URL each call Gemini, and the unique constraint keeps one result. | The `pending` row claims the URL **before** fetching, so later requests see it and wait instead of calling Gemini again. Also dedupe on `<link rel="canonical">` and a content hash. |
| **Home page reads.** Every view queries Postgres for 200 rows. | **Cache** the list (`unstable_cache` / tags, invalidated on insert), add **cursor pagination** on the `last_requested_at` index. |
| **DNS rebinding** (the remaining SSRF gap). | Re-check the IP **at connect time** (undici `Agent` with a custom `lookup`) and/or route outbound fetches through an egress proxy with an allowlist. |
| **Shared data across environments.** Preview and Production use the same Supabase project, so testing a preview writes to live data and uses up the live daily cap. | Give Preview its **own database** (a second Supabase project or Supabase branching) with separate keys, scoped in Vercel per environment. Run migrations on preview first, then production. |
| **Visibility.** | Structured logs to a log drain, plus metrics for Gemini latency and 429 rate, fetch failures by code, and queue depth. Alert on error-rate spikes. |

## Known limitations

- **DNS rebinding.** IPs are checked from `dns.lookup`, and then `fetch` resolves the name again. A hostile DNS server could answer differently the second time. The fix is in the scaling table above.
- **The daily cap is soft** under concurrent requests.
- **JS-rendered pages** with empty server HTML return 502, and PDFs are not supported.
- No auth or per-user limits, by design for this assignment.

## Run locally

```zsh
npm install
cp .env.example .env.local   # SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, GEMINI_API_KEY, GEMINI_MODEL, DAILY_CAP
npm run dev                  # http://localhost:3000
```

Create the table by running [`supabase/migrations/0001_summaries.sql`](supabase/migrations/0001_summaries.sql) in the Supabase SQL editor. To deploy: `vercel deploy --prod`, after adding the same five env vars in Vercel.

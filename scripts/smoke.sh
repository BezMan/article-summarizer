#!/usr/bin/env bash
# End-to-end smoke checks for POST /api/summarize and GET /.
#
# Usage:
#   BASE_URL=http://localhost:3000 ./scripts/smoke.sh
#   BASE_URL=https://your-app.vercel.app ./scripts/smoke.sh
# Optional:
#   HTTPBIN=https://httpbin.org     mirror for redirect/delay endpoints
#   SMOKE_CAP=1                     also test the 429 daily cap (start the server with DAILY_CAP=0)
#
# Note: the happy-path cases call Gemini and insert rows (they count toward DAILY_CAP).
set -euo pipefail

BASE_URL="${BASE_URL:-http://localhost:3000}"
HTTPBIN="${HTTPBIN:-https://httpbin.org}"
SMOKE_CAP="${SMOKE_CAP:-0}"
TMP="$(mktemp)"
trap 'rm -f "${TMP}"' EXIT

PASS=0
FAIL=0

# post <url> -> sets HTTP_CODE, TIME_TOTAL, BODY
post() {
  local target="$1"
  local escaped="${target//\\/\\\\}"
  escaped="${escaped//\"/\\\"}"
  local out
  out="$(curl -s -o "${TMP}" -m 70 -w '%{http_code} %{time_total}' \
    -H 'Content-Type: application/json' \
    --data-binary "{\"url\":\"${escaped}\"}" \
    "${BASE_URL}/api/summarize" || echo "000 0")"
  HTTP_CODE="${out%% *}"
  TIME_TOTAL="${out##* }"
  BODY="$(cat "${TMP}")"
}

ok()   { PASS=$((PASS + 1)); printf '  PASS  %s\n' "$1"; }
bad()  { FAIL=$((FAIL + 1)); printf '  FAIL  %s\n        %s\n' "$1" "$2"; }

# Error responses must never leak stack traces, env names, or upstream bodies.
check_no_leak() {
  local name="$1"
  if grep -qE '    at |SUPABASE_|GEMINI_API_KEY|service_role|"stack"' <<<"${BODY}"; then
    bad "${name} (leak)" "${BODY:0:200}"
  fi
}

# check <name> <url> <expected status regex, e.g. "400" or "200|201">
check() {
  local name="$1" target="$2" expected="$3"
  post "${target}"
  if [[ "${HTTP_CODE}" =~ ^(${expected})$ ]]; then
    ok "${name} -> ${HTTP_CODE} (${TIME_TOTAL}s)"
  else
    bad "${name}" "expected ${expected}, got ${HTTP_CODE}: ${BODY:0:200}"
  fi
  check_no_leak "${name}"
}

echo "Smoke testing ${BASE_URL}"

echo "== Happy path, duplicate, persistence"
ARTICLE="https://en.wikipedia.org/wiki/Hypertext_Transfer_Protocol"
check "summarize article" "${ARTICLE}" "200|201"
check "duplicate (same URL)" "${ARTICLE}" "200"
if grep -q '"duplicate":true' <<<"${BODY}"; then ok "duplicate flag set"; else bad "duplicate flag set" "${BODY:0:200}"; fi
check "duplicate (fragment variant)" "${ARTICLE}#History" "200"
check "duplicate (utm variant)" "${ARTICLE}?utm_source=newsletter&utm_medium=email" "200"
if grep -q '"duplicate":true' <<<"${BODY}"; then ok "normalized duplicate flag set"; else bad "normalized duplicate flag set" "${BODY:0:200}"; fi
if curl -s -m 30 "${BASE_URL}/" | grep -qF "${ARTICLE}"; then
  ok "home page lists saved summary (persists across requests)"
else
  bad "home page lists saved summary" "URL not found in GET /"
fi

echo "== SSRF"
check "localhost"                 "http://localhost/"                                   "400"
check "127.0.0.1"                 "http://127.0.0.1/"                                   "400"
check "IPv6 loopback"             "http://[::1]/"                                       "400"
check "decimal 127.0.0.1"         "http://2130706433/"                                  "400"
check "cloud metadata"            "http://169.254.169.254/latest/meta-data/"            "400"
check "IPv4-mapped metadata"      "http://[::ffff:169.254.169.254]/"                    "400"
check "private 10/8"              "http://10.0.0.1/"                                    "400"
check "CGNAT 100.64/10"           "http://100.64.0.1/"                                  "400"
check "redirect to metadata IP"   "${HTTPBIN}/redirect-to?url=http://169.254.169.254/latest/meta-data/" "400"
check "redirect to localhost"     "${HTTPBIN}/redirect-to?url=http://127.0.0.1/"        "400"
check "too many redirects (5)"    "${HTTPBIN}/redirect/5"                               "502"

echo "== Bad input"
check "not a URL"                 "not-a-url"                                           "400"
check "ftp scheme"                "ftp://example.com/file"                              "400"
check "file scheme"               "file:///etc/passwd"                                  "400"
check "credentials in URL"        "https://user:pass@example.com/"                      "400"
check "non-standard port"         "https://example.com:8443/"                           "400"
check "unresolvable host"         "https://no-such-host.invalid/"                       "400"

code="$(curl -s -o "${TMP}" -w '%{http_code}' -H 'Content-Type: application/json' --data-binary '{oops' "${BASE_URL}/api/summarize")"
BODY="$(cat "${TMP}")"
if [[ "${code}" == "400" ]]; then ok "malformed JSON -> 400"; else bad "malformed JSON" "got ${code}"; fi
check_no_leak "malformed JSON"

echo "== Content limits"
check "PDF"                       "https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf" "415"
check "JSON content type"         "${HTTPBIN}/json"                                     "415"
check "very large page (3 MB, truncated)" "https://en.wikipedia.org/wiki/List_of_Unicode_characters" "200|201"
check "upstream 404"              "${HTTPBIN}/status/404"                               "502"

post "${HTTPBIN}/delay/15"
if [[ "${HTTP_CODE}" == "502" ]] && awk "BEGIN{exit !(${TIME_TOTAL} < 12)}"; then
  ok "slow page -> 502 in ${TIME_TOTAL}s"
else
  bad "slow page" "expected 502 in <12s, got ${HTTP_CODE} in ${TIME_TOTAL}s: ${BODY:0:200}"
fi
check_no_leak "slow page"

if [[ "${SMOKE_CAP}" == "1" ]]; then
  echo "== Daily cap (server must run with DAILY_CAP=0)"
  check "daily cap reached" "https://en.wikipedia.org/wiki/Special:Random?smoke=${RANDOM}" "429"
fi

echo
echo "Passed: ${PASS}  Failed: ${FAIL}"
[[ "${FAIL}" -eq 0 ]]

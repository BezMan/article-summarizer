#!/usr/bin/env bash
# End-to-end smoke checks for POST /api/summarize and GET /.
#
# Usage:
#   BASE_URL=http://localhost:3000 ./scripts/smoke.sh
#   BASE_URL=https://your-app.vercel.app ./scripts/smoke.sh
# Optional:
#   HTTPBIN=https://httpbin.org          multi-hop redirects, JSON, status codes
#   REDIRECTOR=https://postman-echo.com  open redirect to arbitrary targets + slow responses
#                                        (httpbin/httpbingo now refuse to redirect to private IPs
#                                         and cap /delay, so they can't exercise those paths)
#   SMOKE_CAP=1                          also test the 429 daily cap (start the server with DAILY_CAP=0)
#
# Every error case asserts the HTTP status AND the error code in the body, so a check
# can't pass just because a third-party service happened to fail with the same status.
#
# Note: the happy-path cases call Gemini and insert rows (they count toward DAILY_CAP).
set -euo pipefail

BASE_URL="${BASE_URL:-http://localhost:3000}"
HTTPBIN="${HTTPBIN:-https://httpbin.org}"
REDIRECTOR="${REDIRECTOR:-https://postman-echo.com}"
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

# check <name> <url> <expected status regex, e.g. "400" or "200|201"> [expected error code regex]
check() {
  local name="$1" target="$2" expected="$3" want_code="${4:-}"
  post "${target}"
  local got_code=""
  got_code="$(sed -n 's/.*"code":"\([^"]*\)".*/\1/p' <<<"${BODY}")"
  if [[ ! "${HTTP_CODE}" =~ ^(${expected})$ ]]; then
    bad "${name}" "expected ${expected}, got ${HTTP_CODE}: ${BODY:0:200}"
  elif [[ -n "${want_code}" && ! "${got_code}" =~ ^(${want_code})$ ]]; then
    bad "${name}" "status ${HTTP_CODE} ok, but expected code ${want_code}, got '${got_code}': ${BODY:0:200}"
  else
    ok "${name} -> ${HTTP_CODE}${got_code:+ ${got_code}} (${TIME_TOTAL}s)"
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
HOME_HTML="$(curl -s -m 30 "${BASE_URL}/")"
if grep -qF "${ARTICLE}" <<<"${HOME_HTML}"; then
  ok "home page lists saved summary (persists across requests)"
else
  bad "home page lists saved summary" "URL not found in GET /"
fi
# The duplicate requests above bumped last_requested_at, so this URL must now be first in the list.
TOP_URL="$(grep -o 'href="https\{0,1\}://[^"]*" target="_blank"' <<<"${HOME_HTML}" | head -1 | sed 's/^href="//; s/" target="_blank"$//')"
if [[ "${TOP_URL}" == "${ARTICLE}" ]]; then
  ok "re-submitted URL moved to the top of the list"
else
  bad "re-submitted URL moved to the top" "top of list is '${TOP_URL}'"
fi

echo "== SSRF"
check "localhost"                 "http://localhost/"                                   "400" "blocked_address"
check "127.0.0.1"                 "http://127.0.0.1/"                                   "400" "blocked_address"
check "IPv6 loopback"             "http://[::1]/"                                       "400" "blocked_address"
check "decimal 127.0.0.1"         "http://2130706433/"                                  "400" "blocked_address"
check "cloud metadata"            "http://169.254.169.254/latest/meta-data/"            "400" "blocked_address"
check "IPv4-mapped metadata"      "http://[::ffff:169.254.169.254]/"                    "400" "blocked_address"
check "private 10/8"              "http://10.0.0.1/"                                    "400" "blocked_address"
check "CGNAT 100.64/10"           "http://100.64.0.1/"                                  "400" "blocked_address"
check "public name -> 127.0.0.1 (DNS check)" "http://localtest.me/"                     "400" "blocked_address"
check "redirect to metadata IP"   "${REDIRECTOR}/redirect-to?url=http://169.254.169.254/latest/meta-data/" "400" "blocked_redirect"
check "redirect to localhost"     "${REDIRECTOR}/redirect-to?url=http://127.0.0.1/"     "400" "blocked_redirect"
check "redirect to name -> 127.0.0.1" "${REDIRECTOR}/redirect-to?url=http://localtest.me/" "400" "blocked_redirect"
check "redirect to file://"       "${REDIRECTOR}/redirect-to?url=file:///etc/passwd"    "400" "blocked_redirect"
check "too many redirects (5)"    "${HTTPBIN}/redirect/5"                               "502" "too_many_redirects"

echo "== Bad input"
check "not a URL"                 "not-a-url"                                           "400" "invalid_url"
check "ftp scheme"                "ftp://example.com/file"                              "400" "invalid_scheme"
check "file scheme"               "file:///etc/passwd"                                  "400" "invalid_scheme"
check "credentials in URL"        "https://user:pass@example.com/"                      "400" "credentials_in_url"
check "non-standard port"         "https://example.com:8443/"                           "400" "invalid_port"
check "unresolvable host"         "https://no-such-host.invalid/"                       "400" "dns_failed"

code="$(curl -s -o "${TMP}" -w '%{http_code}' -H 'Content-Type: application/json' --data-binary '{oops' "${BASE_URL}/api/summarize")"
BODY="$(cat "${TMP}")"
if [[ "${code}" == "400" ]] && grep -q '"code":"invalid_body"' <<<"${BODY}"; then
  ok "malformed JSON -> 400 invalid_body"
else
  bad "malformed JSON" "got ${code}: ${BODY:0:200}"
fi
check_no_leak "malformed JSON"

echo "== Content limits"
check "PDF"                       "https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf" "415" "unsupported_media_type"
check "JSON content type"         "${HTTPBIN}/json"                                     "415" "unsupported_media_type"
check "very large page (3 MB, truncated)" "https://en.wikipedia.org/wiki/List_of_Unicode_characters" "200|201"
check "upstream 404"              "${HTTPBIN}/status/404"                               "502" "upstream_status"

# Slow page: the upstream waits 10s; we must give up at our ~8s deadline (not earlier, not later).
check "slow page (10s upstream)"  "${REDIRECTOR}/delay/10"                              "502" "timeout"
if awk "BEGIN{exit !(${TIME_TOTAL} >= 7 && ${TIME_TOTAL} < 10)}"; then
  ok "slow page cut off at our deadline (${TIME_TOTAL}s, expected 7-10s)"
else
  bad "slow page timing" "expected 7-10s, took ${TIME_TOTAL}s"
fi

if [[ "${SMOKE_CAP}" == "1" ]]; then
  echo "== Daily cap (server must run with DAILY_CAP=0)"
  check "daily cap reached" "https://en.wikipedia.org/wiki/Special:Random?smoke=${RANDOM}" "429" "daily_cap"
fi

echo
echo "Passed: ${PASS}  Failed: ${FAIL}"
[[ "${FAIL}" -eq 0 ]]

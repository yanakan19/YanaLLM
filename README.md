# YanaFreeLLM

A reusable "council of free LLMs" engine: fan a question out to up to 28
models pinned on a self-hosted [FreeLLMAPI](https://github.com/tashfeenahmed/freellmapi)
router, score every surviving answer anonymously with a weighted matrix
(`server/scoring.js`), and return the best one. No perfume/e-commerce/any
other domain code lives here — this is the generic engine, extracted from
a perfume-chatbot project (`YanaFragrancePriceChecker/YanaFreeAPIMerger`)
so it can be reused for any future chatbot idea.

## How it works

1. You self-host FreeLLMAPI (Docker) and add your own free provider keys
   (Google AI Studio, Groq, Mistral, Cohere, etc. — all free tiers).
2. This app pins up to 28 model ids (`server/config/agents.json`) and, per
   question, calls all of them in parallel through FreeLLMAPI's OpenAI-
   compatible `/v1/chat/completions` endpoint, labeling them `Agent 1`..
   `Agent N` — their real provider/model identity is never shown to the UI.
3. Every surviving answer is scored on the same deterministic, weighted
   criteria (relevance, structure, actionability, concision, calibrated
   confidence, safety) — no answer sees another's score, and the scorer
   never sees which model produced which answer.
4. The top-ranked answer is returned. The UI shows a live splash sequence
   while this happens ("Thinking…", "Consulting our N agents…", per-agent
   ✓/✗ chips, "Ranking responses anonymously…").

## Adapting this to a specific project

This repo is intentionally thin. To build a domain-specific chatbot on top
of it:

1. **Swap the system prompt.** `runCouncil()` in `server/council.js` takes
   a `systemPrompt` param — pass your own instead of the generic default.
2. **Inject retrieved context.** Pass `extraContext` to `runCouncil()` with
   whatever domain data is relevant to the current question (pulled from
   your own database/API/static data — fetch it before calling the council,
   not inside it).
3. **Add domain-specific scoring, if needed.** `server/scoring.js`'s
   `CRITERIA` array is a plain list of `{ key, weight, describe, score }`
   objects — add a new criterion (e.g. "groundedness": does every fact in
   the answer trace back to the injected context?) without touching the
   rest.
4. **Adjust `server/config/agents.json`** to the model ids your own
   FreeLLMAPI instance actually serves. Don't hand-copy them from a
   `curl /v1/models` any more — run the generator:
   ```bash
   npm run generate-agents              # writes server/config/agents.json
   npm run generate-agents -- --dry-run # print the plan, write nothing
   npm run generate-agents -- --max=12  # cap the panel (default 28)
   ```
   It reads `FREELLMAPI_BASE_URL`/`FREELLMAPI_API_KEY` from `.env`, calls
   `GET /v1/models` with your unified key, keeps only `available: true`
   models, drops the virtual `auto`/`fusion` pseudo-models, and then picks a
   **diverse** panel: it round-robins across `owned_by` providers so every
   provider is used once before any is used twice, and within a provider
   alternates between the largest and smallest context windows so the council
   isn't 28 near-identical models. The cap comes from `--max=N`, a bare
   numeric arg, or `MAX_AGENTS` in env.

   If the router is unreachable or returns nothing usable, it prints the
   error and exits non-zero **without touching the committed
   `agents.json`**. `npm test` runs the script's built-in fixture self-test
   (`node scripts/generate-agents.mjs --self-test`), which verifies the
   parsing, filtering and diversity logic with no live router.
5. Restyle `public/` to match whatever product this powers.

The perfume-specific version of all this (price lookups, notes-based
suggestions, pricesniffs.space branding) lives in a separate repo,
`YanaFragrancePriceChecker`, subfolder `YanaFreeAPIMerger` — that's the
worked example of steps 1-3 above, if you want to see it applied.

## Setup

1. Stand up FreeLLMAPI:
   ```bash
   curl -fsSL https://freellmapi.co/install.sh | bash
   ```
   Add your free provider keys on its Keys page, grab the unified
   `freellmapi-…` key.

2. Configure this app:
   ```bash
   cp .env.example .env
   # edit .env: FREELLMAPI_BASE_URL, FREELLMAPI_API_KEY
   npm install
   ```

3. Populate `server/config/agents.json` with the model ids your instance
   actually has enabled:
   ```bash
   npm run generate-agents
   ```
   See "Adjust `server/config/agents.json`" above for the flags and the
   selection rules; hand-editing the file still works.

4. Run it:
   ```bash
   npm start
   ```
   Open http://localhost:4000

## API

| Endpoint | Purpose |
| --- | --- |
| `GET /api/live` | Liveness: `{ ok: true, uptimeSeconds }` whenever the process is serving HTTP. Checks nothing else — this is what the Docker `HEALTHCHECK` probes. |
| `GET /api/health` | Readiness: `{ ok, configured, agentCount, routerReachable, routerCheckedAt, … }`. `ok` requires the env vars set, at least one agent model configured, *and* a real `GET /v1/models` probe of the router succeeding — it returns **503** when not ready. The probe is cached for `ROUTER_HEALTH_TTL_MS` (default 45s) and concurrent callers share one in-flight request, so polling costs at most one router call per TTL. Don't wire it to anything that restarts the app on a false: a down router is not fixed by a restart. Use `/api/live` for that. |
| `GET /api/config` | `{ agentCount, configured, maxMessageChars, webEnabled, webSearchProvider }` for the UI. |
| `POST /api/chat` | `{ "message": "…", "web": false }` → a `text/event-stream` of `status` / `sources` / `agent` / `result` / `error` events. `web` is optional — see [Web access](#web-access). |

`POST /api/chat` fails fast with a JSON error body rather than a 500 or a
hang:

| Status | `error` | When |
| --- | --- | --- |
| 400 | `invalid_json` | body isn't valid JSON |
| 400 | `invalid_body` | body isn't a JSON object |
| 400 | `invalid_message` | `message` missing or not a string |
| 400 | `empty_message` | `message` is blank/whitespace |
| 400 | `invalid_web` | `web` present but not a boolean |
| 413 | `message_too_long` | over `MAX_MESSAGE_CHARS` (default 4000) |
| 413 | `body_too_large` | over `JSON_BODY_LIMIT` (default 64kb) |
| 429 | `rate_limited` | over `RATE_LIMIT_MAX` runs per `RATE_LIMIT_WINDOW_MS` per IP (default 10/min) — response carries `Retry-After` |
| 503 | `not_configured` / `no_agents_configured` | router env vars missing, or `agents.json` empty |

The rate limiter (`server/rateLimit.js`) is a deliberately tiny in-memory
fixed-window counter: it exists to stop one client looping a question into
28 upstream free-tier calls, not to be a production edge limiter. It is
per-process and resets on restart — if you ever run more than one instance,
put a real limiter in front of it.

#### Identifying the client behind a proxy

The limiter keys on one client identity per request, and there are two ways
to get that wrong. Trust nothing while running behind a proxy and every
request looks like it came from the proxy, so all users share a single
bucket. Trust everything and any client can rotate a fake `X-Forwarded-For`
and never be limited at all. Two env vars pick the middle path:

| Var | Local dev | On Fly.io |
| --- | --- | --- |
| `TRUST_PROXY` | leave unset | `2` |
| `CLIENT_IP_HEADER` | leave unset | `Fly-Client-IP` |

**Local dev — leave both unset.** Nothing sits in front of the process, so
no forwarding header is trustworthy; the limiter keys on the address that
actually opened the socket and ignores headers entirely.

**On Fly.io — `TRUST_PROXY=2`.** Fly's proxy appends *two* entries to
`X-Forwarded-For`: the real client, then the app's own shared/dedicated
anycast address. So the header ends `..., <client>, <fly-app-ip>` and
anything the client sent itself is left in front of that. Express walks in
from the right by the configured hop count, so `2` lands on the client and
`1` would land on Fly's own address — collapsing everyone into one bucket
again. `TRUST_PROXY=true` is worse still: it takes the *leftmost* entry,
which is exactly the part a client controls.

**`CLIENT_IP_HEADER=Fly-Client-IP`** is belt and braces on top. Fly's proxy
overwrites this header on every request rather than appending to it, so it
can't be seeded by the client, and with it set the hop count stops being
load-bearing. It is only consulted when `TRUST_PROXY` is also set — a
directly-exposed process must ignore it, since then nothing is overwriting
it and it is just another attacker-supplied string.

Behind a different proxy, set `TRUST_PROXY` to that deployment's hop count
(or any value express's `trust proxy` accepts: `loopback`, an IP, a CIDR
list) and point `CLIENT_IP_HEADER` at whatever header it overwrites, if
any. The resolution logic and its tests live in `server/clientIp.js` and
`tests/clientIp.test.js`.

The server also shuts down gracefully on `SIGTERM`/`SIGINT`: it stops
accepting connections, lets in-flight council runs finish, and hard-exits
after 30s if something is still hanging.

### Agent failure codes

`callAgentModel()` never throws. On failure it returns the original
`{ ok: false, model, error, latencyMs }` shape plus a stable
`errorCode` (from `ErrorCodes` in `server/freellmapiClient.js`), a
`retryable` boolean and, when there was a response, `httpStatus`:

| `errorCode` | Meaning | Retryable |
| --- | --- | --- |
| `timeout` | no answer within `AGENT_TIMEOUT_SECONDS` | yes |
| `rate_limited` | 429/402 — free-tier quota hit | yes |
| `upstream_error` | 5xx from the router or the provider behind it | yes |
| `network_error` | router unreachable / connection dropped | yes |
| `auth_failure` | 401/403 — unified key wrong or lacking access | no |
| `bad_request` | 4xx we caused (unknown model id, bad payload) | no |
| `malformed_response` | 2xx without a usable completion | no |
| `empty_completion` | valid response, no text | no |
| `unknown` | unclassified | no |

`runCouncil()` forwards the code on each failing `agent` event and
returns a `failureCounts` tally (e.g. `{ rate_limited: 4, timeout: 1 }`)
so a caller can tell "the router is down" apart from "one flaky model".

## Web access

`POST /api/chat` accepts an optional `web: true`. When set, the server does a
**single pre-council retrieval pass** — search, then read a handful of pages —
and injects what it found through `runCouncil()`'s existing `extraContext`
parameter, on the same one round of fan-out.

That "single pass" is the whole design constraint. One question already costs
~28 upstream calls; a per-agent tool-calling loop would multiply retrieval by
28 as well. So retrieval happens once, up front, and every agent sees the same
gathered material. There are deliberately no tool-calling loops in
`server/webRetrieval.js`.

Two ways in:

| Request | What happens |
| --- | --- |
| `{ "message": "…", "web": true }` | Search the web, open the top results, inject them. |
| `{ "message": "summarise https://example.com/x" }` | A bare `http(s)` URL in the message is read **without** a search — the user already said what to read. No flag needed. |
| both | Read the pasted links *and* search. |

The council is told, via `systemPrompt`, to cite anything web-derived as
`[Source N]` and never to invent a source. The `[Source N]` numbering matches
the order of the `sources` array on the new SSE event, so the third link in the
UI and a `[Source 3]` citation are the same page. Sources that failed to load
are reported separately and are never numbered.

### SSE events

Retrieval streams the same `{ type: 'status', message }` events the council
already uses ("Searching the web…", "Reading example.com…", "Read 3 sources."),
so the existing splash handler renders them with no special case. One new event
type is added, emitted **before** the council starts:

```jsonc
{ "type": "sources", "ok": true, "searchStatus": "ok", "truncated": false,
  "sources": [{ "ok": true, "title": "…", "url": "https://…", "truncated": false }],
  "failedSources": [{ "ok": false, "url": "https://…", "errorCode": "timeout" }] }
```

### Limits

Every one of these is a hard cap, tunable by env, and each has a matching
argument so tests never mutate `process.env`:

| Var | Default | What it bounds |
| --- | --- | --- |
| `WEB_ACCESS_ENABLED` | `true` | Set `false` to refuse retrieval entirely; the UI hides the toggle. |
| `WEB_FETCH_TIMEOUT_MS` | `8000` | Whole-fetch deadline **including all redirect hops**. |
| `WEB_MAX_RESPONSE_BYTES` | `524288` | Bytes read off the wire per page. Enforced *while streaming*, so an endless body is cut off rather than buffered. |
| `WEB_MAX_REDIRECTS` | `3` | Redirect hops. Every hop is re-validated. |
| `WEB_PAGE_MAX_CHARS` | `4000` | Extracted text kept from one page. |
| `WEB_CONTEXT_MAX_CHARS` | `12000` | Total injected context across all sources. |
| `WEB_MAX_SOURCES` | `4` | Pages actually opened for one question. |
| `WEB_SEARCH_RESULTS` | `5` | Search hits requested before choosing what to open. |

Truncation is always **visible in the text the model reads**:
`… [truncated: 812 more characters omitted]`, and
`… [truncated: 2 further source(s) omitted — the context budget of 12000 characters was reached]`.
A silent truncation is the dangerous kind — a model that cannot see the cut
will happily reason as though the missing half agreed with it.

Only textual responses are accepted (`text/html`, `application/xhtml+xml`,
`text/plain`, `text/markdown`, `application/json`); a PDF or an image is
reported as an unreadable source rather than fed to the council as bytes.
Bodies compressed despite our `Accept-Encoding: identity` are decompressed with
`maxOutputLength` set to the same byte cap, so a zip bomb fails closed.

### Extraction

`extractReadableText()` is a compact regex extractor: it drops
`script`/`style`/`noscript`/`svg`/`iframe`/`nav`/`footer`/`aside`/`form`,
converts block tags to line breaks and `<li>` to bullets, strips the remaining
tags, then decodes entities — in that order, so `&lt;script&gt;` in body text
can never be resurrected into a tag.

It is **not a browser** and does not pretend to be. A JavaScript-rendered SPA
yields little or nothing, and reports `empty_extraction` rather than an empty
source. That is the accepted trade for not shipping a headless browser.

### Search provider — and how fragile it is

**Default: DuckDuckGo's HTML endpoint (`html.duckduckgo.com/html/`), keyless.**
It is the only genuinely keyless option that still works from a server, which
is why it is the default. Be honest about what that means:

- It is **unofficial and undocumented**. Nothing is promised and nothing is
  versioned.
- DDG **rate-limits by IP** and will serve a bot challenge instead of results
  from a busy or datacentre address. A deployed server is exactly such an
  address, so expect this in production more than in local dev.
- The result markup has changed before and will change again. The parser keys
  on `result__a` / `result__snippet` and will simply stop matching when it does.

When any of that happens the parser yields nothing, and that is reported as
`no_results_parsed` → **"search unavailable"**. It is never reported as zero
results, and results are never fabricated to paper over it. The council then
answers the question without the web and the UI says the answer is unsourced.

**Optional: Brave Search (`SEARCH_API_KEY`).** Set it and Brave's JSON API is
used first, with DDG as the fallback. It has a free tier, is a documented
contract, and does not break on a markup change — the recommended setting for
anything you actually depend on.

| Var | Effect |
| --- | --- |
| `SEARCH_API_KEY` | Brave Search key. Present ⇒ Brave first, DDG fallback. |
| `SEARCH_PROVIDER` | `auto` (default), `brave`, `duckduckgo`, or `none`. `brave` without a key resolves to `none`. |

`none` disables search while still allowing pasted links to be read.
`GET /api/config` reports the resolved provider so the UI can say so.

### SSRF policy

This module fetches URLs that a user chose, which makes it the one place in
this app where server-side request forgery is a real risk. The policy is
mandatory and applies identically to the first URL, to **every redirect hop**,
and to every URL that comes back from a search.

A URL is refused unless all of the following hold:

1. **Scheme is `http` or `https`.** `file:`, `ftp:`, `gopher:`, `data:`,
   `javascript:`, `ws:` and everything else are refused.
2. **No embedded credentials.** `http://user:pass@host/` is refused.
3. **Hostname is not a reserved local name** — `localhost`, `*.localhost`,
   `*.local`, `*.internal`, `*.home.arpa`.
4. **Hostname is not the FreeLLMAPI router**, by name *or* by resolved
   address — so a hostname an attacker points at the router's IP is refused
   too. Without this, "read this URL" becomes a relay onto internal services.
5. **Every resolved address is public.** The hostname is resolved and *all*
   returned addresses are checked, not just the first. Refused ranges:

   | IPv4 | IPv6 |
   | --- | --- |
   | `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16` (incl. cloud metadata `169.254.169.254`), `172.16.0.0/12`, `192.0.0.0/24`, `192.0.2.0/24`, `192.88.99.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `198.51.100.0/24`, `203.0.113.0/24`, `224.0.0.0/4`, `240.0.0.0/4` | `::/96` (incl. `::` and `::1`), `64:ff9b::/96`, `100::/64`, `2001:db8::/32`, `fc00::/7`, `fe80::/10`, `ff00::/8` |

   Literal IPs are checked by the same code as resolved ones, and every
   address is normalised to its 16-byte form first — so `::ffff:127.0.0.1`
   and `127.0.0.1` are caught by one rule, with no second code path to forget.
6. **Port is 80, 443, 8080 or 8443.** Cheap depth: it stops a *public*
   hostname being used to reach Redis, Postgres or memcached.

Two details that make the difference between real protection and a check an
attacker can race:

- **Per-hop revalidation.** A public URL that `302`s to
  `http://169.254.169.254/` is the most common real SSRF in the wild, and it is
  only caught if the check runs on every hop. It does.
- **Address pinning (DNS rebinding).** After the check passes, the connection
  is pinned to the exact addresses that were vetted, via a custom `lookup`
  passed to `node:http`/`node:https`. Without this the socket would do its own
  second DNS lookup, and a name that answered publicly during the check could
  answer `127.0.0.1` microseconds later during the connect. This is why the
  module uses `node:http`/`node:https` rather than global `fetch`: undici does
  not expose a `lookup` hook on Node 20 without taking the package as a
  dependency.

There is one bypass argument, `allowPrivateAddresses`, used **only** by the
test suite to point `fetchUrl` at a fixture server on `127.0.0.1`. It is a
function parameter — never read from env, never reachable from a request body —
so no deployment or request can flip it. It also accepts an explicit
`["host:port"]` allowlist, which is how the tests prove that a redirect *out
of* an exempted fixture into a private range is still refused.

Note that this module connects **directly** and does not honour `HTTP_PROXY` /
`HTTPS_PROXY`; address pinning and an egress proxy are mutually exclusive by
nature. Behind a mandatory egress proxy, retrieval will fail closed.

### Dependencies

None. This feature adds no runtime dependency. `html-to-text` was the obvious
candidate and was evaluated and dropped: at v10 it pulls in a `deepmerge-ts`
version carrying a high-severity advisory, and this repo ships two runtime deps
in total. For a module whose entire job is touching attacker-influenced URLs, a
compact extractor that can be read end to end is the better trade.

## Tests

```bash
npm test            # generate-agents self-test + vitest unit tests
npm run test:unit
npm run test:watch
```

Unit tests live in `tests/` and cover `server/scoring.js` (every criterion
scorer plus `scoreAndRank`'s ranking), `server/council.js` (`runCouncil`
with a mocked FreeLLMAPI client: fan-out, partial failure, total failure,
SSE event ordering), `server/rateLimit.js`, and `/api/chat`'s request
validation.

`server/webRetrieval.js` is covered by `tests/webRetrieval.test.js` — every
blocked IP range (v4, v6 and v4-mapped), every refused scheme, credentials,
ports, reserved hostnames, the router-host rules, redirects into each of those,
the byte/timeout/redirect/character caps, extraction against fixture HTML, the
context budget and its truncation markers, DuckDuckGo parsing against fixture
markup, and the search-unavailable path. `tests/chatWeb.test.js` covers the
`/api/chat` wiring with retrieval and the council both mocked.

These never reach the public internet: fixture origins are booted on ephemeral
ports (the pattern `tests/endpoints.test.js` already uses), so the SSRF guards
are provable offline and no test depends on a search engine being in a good
mood. The one exception is loopback DNS, which the reserved-hostname and
router-address tests resolve locally.

## Remote deployment

See `deploy/fly/` for Fly.io configs (no VCN/networking setup required,
unlike some cloud providers) — one for FreeLLMAPI itself (uses the
official published image + a persistent volume for its encrypted key
database), one for this app. Comments in each `.toml` file walk through
the exact `flyctl` commands.

## Status / limitations

- Free-tier LLMs have no SLA — see FreeLLMAPI's own documented limitations
  (daily quota resets, variable latency, no frontier models). The scoring
  matrix exists specifically to surface that: a bad answer ranks low and
  loses, rather than being trusted just because it's first.
- This is a reusable engine/starting point, not a finished product on its
  own — it needs a domain layered on top (see "Adapting this to a specific
  project" above) to be useful for an end user.

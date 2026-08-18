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
| `GET /api/config` | `{ agentCount, configured, maxMessageChars, maxUploadBytes, maxUploadFiles, uploadTtlMs, allowedExtensions }` for the UI. |
| `POST /api/chat` | `{ "message": "…", "uploadIds": ["up_…"] }` → a `text/event-stream` of `attachments` / `status` / `agent` / `result` / `error` events. `uploadIds` is optional — see [Files](#files). |
| `POST /api/upload` | `multipart/form-data`, one or more parts named `files` → `201 { uploads: [{ id, name, kind, bytes, chars, expiresAt }] }`. See [Files](#files). |
| `GET /api/uploads/:id` | Metadata for one live upload, or `404 unknown_upload` once it has expired. Never returns the extracted text. |
| `DELETE /api/uploads/:id` | Forgets an upload immediately — what the UI's chip "×" calls. `204` on success. |

`POST /api/chat` fails fast with a JSON error body rather than a 500 or a
hang:

| Status | `error` | When |
| --- | --- | --- |
| 400 | `invalid_json` | body isn't valid JSON |
| 400 | `invalid_body` | body isn't a JSON object |
| 400 | `invalid_message` | `message` missing or not a string |
| 400 | `empty_message` | `message` is blank/whitespace |
| 413 | `message_too_long` | over `MAX_MESSAGE_CHARS` (default 4000) |
| 413 | `body_too_large` | over `JSON_BODY_LIMIT` (default 64kb) |
| 400 | `invalid_upload_ids` | `uploadIds` isn't an array of strings |
| 400 | `duplicate_upload_ids` | the same file attached twice |
| 400 | `unknown_upload` | an upload id has expired or was never issued |
| 413 | `too_many_uploads` | more than `MAX_UPLOAD_FILES` ids (default 5) |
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

## Files

Attach files to a question and the council answers from their contents. The
UI has a 📎 button and accepts drag-and-drop anywhere on the page; attached
files show as chips you can remove before sending.

### The contract

Upload first, then reference the ids on the question. Two steps rather than
one so a re-asked question doesn't re-upload the same PDF, and so a slow
extraction never delays the council run.

```bash
# 1. upload — multipart/form-data, one or more parts named "files"
curl -X POST http://localhost:4000/api/upload \
  -F files=@notes.pdf -F files=@rows.csv
# 201
# { "uploads": [
#     { "id": "up_1e0c…", "name": "notes.pdf", "kind": "pdf",
#       "bytes": 88213, "chars": 4120, "expiresAt": "2026-01-01T12:30:00.000Z" },
#     { "id": "up_9ab4…", "name": "rows.csv",  "kind": "text", … } ] }

# 2. ask, referencing the ids
curl -X POST http://localhost:4000/api/chat \
  -H 'Content-Type: application/json' \
  -d '{"message":"Which row is priciest?","uploadIds":["up_1e0c…","up_9ab4…"]}'
```

**multipart, not base64-in-JSON.** Base64 inflates every payload by a third,
and the JSON body cap is 64kb (`JSON_BODY_LIMIT`) — raising it to ~14MB to
fit a 10MB file would raise it for `/api/chat` too, handing every caller a
much larger buffer to abuse. multipart keeps the two limits independent, and
lets multer abort an oversized part mid-stream instead of after it has all
been buffered.

The extracted text is never echoed back: the response carries only an id and
metadata. `GET /api/uploads/:id` returns the same metadata, and
`DELETE /api/uploads/:id` forgets it early.

### Accepted types and caps

| | |
| --- | --- |
| Text, data, code | `.txt` `.md` `.csv` `.tsv` `.json` `.yaml` `.toml` `.xml` `.html` `.log`, and ~30 code extensions (`.js` `.ts` `.py` `.go` `.rs` `.java` `.c` `.cpp` `.sh` `.sql` …) |
| LaTeX | `.tex` `.sty` `.cls` `.bib` — read as plain text, which is all a model needs |
| Documents | `.pdf`, `.docx` |
| Per file | `MAX_UPLOAD_BYTES`, default 10MB |
| Per request / per question | `MAX_UPLOAD_FILES`, default 5 |
| Lifetime | `UPLOAD_TTL_MS`, default 30 minutes |

`GET /api/config` publishes the full extension list, so the UI's `accept`
filter can't drift from what the server takes.

Types are decided by extension, not by the browser's `Content-Type`: that
header is routinely empty or wrong for `.md`, `.tex` and anything code-shaped.
The bytes are still checked — a file claiming to be text that contains a NUL
byte is rejected as `not_text` rather than pasted into 28 prompts.

A batch is all-or-nothing. The first unreadable file fails the whole request
and names itself, and nothing from that batch is stored — a half-accepted
batch would leave the user guessing which chips are real.

| Status | `error` | When |
| --- | --- | --- |
| 400 | `no_files` | no `files` part in the request |
| 400 | `unexpected_field` | files sent under some other field name |
| 400 | `unsupported_type` | extension not in the list above |
| 400 | `empty_file` | zero bytes |
| 400 | `not_text` | binary content under a text extension |
| 413 | `file_too_large` | over `MAX_UPLOAD_BYTES` |
| 413 | `too_many_files` | over `MAX_UPLOAD_FILES` |
| 422 | `extraction_failed` | recognised format, unreadable content (corrupt PDF, image-only scan, a `.docx` that isn't OOXML) |
| 429 | `rate_limited` | over `UPLOAD_RATE_LIMIT_MAX` per IP (default 30/min) |

Uploads get their own rate-limit bucket, looser than `/api/chat`'s: an upload
costs one PDF parse, not 28 upstream model calls, and attaching files to a
question shouldn't eat the allowance for asking it.

### Storage: memory only, with a TTL

Extracted text lives in a bounded in-memory map (`server/uploadStore.js`) and
never touches disk. The deploy target runs this process in an ephemeral
container that can move or restart at any moment, so a file written to disk
is both untrustworthy state and a leak of user content outliving the request
that produced it. The worst case of a crash here is "re-attach the file".

The store is bounded three ways: `UPLOAD_TTL_MS` (default 30min),
`MAX_STORED_UPLOADS` (default 200 entries) and `MAX_STORE_CHARS` (default
20M characters ≈ 40MB of strings — bounding entry count alone wouldn't do,
since 200 novels is not 200 shopping lists). Expired entries are swept on
every write and on every read; when the store is full the oldest entries are
evicted rather than the new upload being refused.

Same caveats as the rate limiter: per-process, and gone on restart. If you
run more than one instance, an upload id only works on the instance that
minted it — put sticky sessions in front, or move this behind a real object
store.

### How attachments reach the models

Each file becomes a labeled fenced block in an extra system message, ahead of
the user's question, which `runCouncil` already supports via `extraContext`:

~~~
The user attached 2 files to this question. Their extracted text follows…

### Attached file 1 of 2: rows.csv
```csv
name,price
Aventus,240
```
~~~

The fence is lengthened as needed so a markdown upload containing ``` can't
break out of its own block.

**The prompt budget is the important part.** One question is one fan-out to
up to 28 models, so a 200k-character PDF isn't one big request — it's 28 of
them, and the smallest models in the panel have context windows well below
that. They'd reject the call outright, silently shrinking the council to
whichever few models happen to be roomy. So attachments are capped at
`MAX_ATTACHMENT_PROMPT_CHARS` (default 24,000) in total.

The budget is split so small files are never crowded out by a large one:
equal shares, then every file needing less than its share hands the remainder
back to be re-split among the rest. A file that still doesn't fit is cut with
an explicit marker in the prompt —

```
[truncated: showing the first 12000 of 84213 characters of this file]
```

— the header tells the model to say so if the missing part matters, and an
`attachments` SSE event tells the *user* before the council even starts:

```json
{ "type": "attachments",
  "files": [{ "name": "thesis.pdf", "chars": 84213, "includedChars": 12000, "truncated": true }],
  "totalChars": 84213, "includedChars": 12000, "budgetChars": 24000, "truncated": true }
```

### LaTeX

Three separate things, all client-side except the first:

1. **`.tex` uploads** are parsed as plain text. Nothing special is needed —
   a model reads LaTeX source fine.
2. **Math in answers renders with [KaTeX](https://katex.org/).** `$…$`,
   `$$…$$`, `\(…\)` and `\[…\]` are recognised. Fenced code blocks are never
   scanned, so `echo $PATH` stays a shell snippet, and prose about money
   ("$5 and $10") isn't mistaken for an equation. The parsing rules live in
   `public/latex.js`, DOM-free so they're unit-tested in `tests/latex.test.js`.
3. **"Download as .tex"** appears on any answer that is or contains LaTeX. An
   answer that already has a `\documentclass` is downloaded untouched;
   anything else is wrapped in a minimal `article` preamble with `amsmath`,
   math normalised to `\(…\)` / `\[…\]` and code blocks turned into
   `verbatim`.

KaTeX is **self-hosted, not loaded from a CDN**: it's a normal dependency,
and `server/index.js` mounts its `dist/` at `/vendor/katex`. The browser
therefore loads no third-party origin, the app works on a locked-down network
or behind an egress policy, and the CSS/JS/fonts can't drift apart or vanish
when someone else's CDN has a bad day. Cost: ~4MB in the image. If KaTeX
fails to load for any reason, math degrades to its source text rather than
disappearing.

**Compiling LaTeX to PDF is deliberately out of scope.** No TeX distribution
is installed and none should be: TeX Live is a multi-GB dependency, and
compiling user-supplied `.tex` means running a Turing-complete macro language
with file I/O on your server. The download hands you `.tex` source to compile
wherever you already compile LaTeX. PDF *reading* is supported; PDF *writing*
is not.

### Dependencies this added

| Package | Why |
| --- | --- |
| `multer` | Multipart parsing, `memoryStorage` only. Maintained by the Express org; enforces the byte cap as parts stream in. |
| `unpdf` | PDF text extraction. See below. |
| `mammoth` | `.docx` → raw text. Pure JS, actively maintained, the standard choice. |
| `katex` | Math rendering, served from `/vendor/katex`. |

None pulls a native binary — the image is `node:20-slim` and must stay
installable with a plain `npm ci` on any platform.

**Why `unpdf` for PDFs.** All three realistic options wrap Mozilla's pdf.js;
they differ in how:

- `pdf-parse@1` wraps a 2018 fork of pdf.js and has had no release since. Its
  entry point also runs a debug branch that reads a file from its own `test/`
  directory when imported as ESM, which throws.
- `pdf-parse@2` fixed that, but took a dependency on `@napi-rs/canvas` — a
  native binary, which rules it out.
- `pdfjs-dist` directly works and is Mozilla-maintained, but installs ~37MB
  (every build variant, worker bundles, source maps, standard fonts) to make
  one text call.

`unpdf` is a maintained, zero-dependency repackaging of the same pdf.js text
layer at ~2.6MB, with `@napi-rs/canvas` only as an *optional* peer for image
rendering, which this app never does.

Image-only PDFs (scans) yield no text and are rejected with a message saying
so. OCR is out of scope.

## Tests

```bash
npm test            # generate-agents self-test + vitest unit tests
npm run test:unit
npm run test:watch
```

Unit tests live in `tests/` and cover `server/scoring.js` (every criterion
scorer plus `scoreAndRank`'s ranking), `server/council.js` (`runCouncil`
with a mocked FreeLLMAPI client: fan-out, partial failure, total failure,
SSE event ordering), `server/rateLimit.js`, `/api/chat`'s request
validation, and the file pipeline — upload validation and extraction
(`tests/fileExtract.test.js`), TTL expiry and eviction
(`tests/uploadStore.test.js`), prompt assembly with budget and truncation
(`tests/promptAttachments.test.js`), the LaTeX parsing rules
(`tests/latex.test.js`), and `/api/upload` end to end over real HTTP
(`tests/uploadEndpoint.test.js`). They never touch the network.

The PDF and `.docx` fixtures are *generated* by `tests/fixtures/make.js`
rather than committed as binaries — a checked-in blob is unreviewable in a
diff, and a test that depends on one can't say what it's asserting. Both
writers are the minimum valid form of each format, small enough to read.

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

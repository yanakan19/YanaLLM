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
| `GET /api/config` | `{ agentCount, configured, maxMessageChars, maxImagePromptChars, modes, codeLanguages, vision: {…}, maxUploadBytes, maxUploadFiles, uploadTtlMs, allowedExtensions, webEnabled, webSearchProvider }` for the UI. |
| `POST /api/chat` | `{ "message": "…" }` plus any optional field — `mode`/`language` ([Code mode](#code-mode)), `images` ([Vision](#vision-images)), `uploadIds` ([Files](#files)), `web` ([Web access](#web-access)),
`workspaceId`/`skillIds` ([Workspaces & Skills](#workspaces--skills)) → a `text/event-stream` of `attachments` / `vision` / `sources` / `workspace` / `status` / `agent` / `result` / `error` events. See [SSE events](#sse-events). |
| `POST /api/image` | `{ "prompt": "…" }` → `{ ok, dataUrl, mimeType, bytes, model, latencyMs }`. Plain JSON, not SSE — see [Image generation](#image-generation). |
| `POST /api/upload` | `multipart/form-data`, one or more parts named `files` → `201 { uploads: [{ id, name, kind, bytes, chars, expiresAt }] }`. See [Files](#files). |
| `GET /api/uploads/:id` | Metadata for one live upload, or `404 unknown_upload` once it has expired. Never returns the extracted text. |
| `DELETE /api/uploads/:id` | Forgets an upload immediately — what the UI's chip "×" calls. `204` on success. |
| `POST /api/workspace` | `{ "gitUrl": "…" }` as JSON, or a zip/tar.gz body with a non-JSON content type → `201 { workspace, registry }`. See [Workspaces & Skills](#workspaces--skills). |
| `GET /api/workspaces` · `GET`/`DELETE /api/workspace/:id` | List, inspect (manifest only — file contents are never served back out) and forget a workspace. |
| `POST /api/skill` · `GET /api/skills` · `DELETE /api/skill/:id` | Distil, list and forget a skill. A skill is a saved prompt pack; **no model is trained**. |

`POST /api/chat` fails fast with a JSON error body rather than a 500 or a
hang:

| Status | `error` | When |
| --- | --- | --- |
| 400 | `invalid_json` | body isn't valid JSON |
| 400 | `invalid_body` | body isn't a JSON object |
| 400 | `invalid_message` | `message` missing or not a string |
| 400 | `empty_message` | `message` is blank/whitespace |
| 400 | `invalid_mode` | `mode` is neither `chat` nor `code` |
| 400 | `unsupported_language` | `language` is not on the allowlist — the response lists `supportedLanguages` |
| 400 | `language_requires_code_mode` | `language` sent without `mode: "code"` |
| 400 | `invalid_web` | `web` present but not a boolean |
| 413 | `message_too_long` | over `MAX_MESSAGE_CHARS` (default 4000) |
| 413 | `body_too_large` | over `JSON_BODY_LIMIT` (default 6mb) |
| 400 | `invalid_images` | `images` present but not an array |
| 400 | `invalid_image` | an entry isn't a base64 `data:` URL (remote URLs are refused outright) |
| 415 | `unsupported_image_type` | not PNG / JPEG / WebP / GIF |
| 413 | `too_many_images` | over `MAX_IMAGES_PER_MESSAGE` (4) |
| 413 | `image_too_large` | one image over `MAX_IMAGE_BYTES` (~1.2 MB decoded) |
| 413 | `images_too_large` | all images over `MAX_TOTAL_IMAGE_BYTES` (~3 MB decoded) |
| 422 | `no_vision_models` | the message has images and **no** configured council model can accept them |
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

## Image generation

`POST /api/image` generates a single image through the same router, using
FreeLLMAPI's OpenAI-compatible `POST /v1/images/generations`.

```bash
curl -X POST http://localhost:4000/api/image \
  -H 'Content-Type: application/json' \
  -d '{"prompt":"a red fox in the snow, watercolour"}'
```

```jsonc
{
  "ok": true,
  "dataUrl": "data:image/png;base64,iVBORw0KGgo…",  // ready for <img src>
  "mimeType": "image/png",
  "bytes": 208431,                                   // decoded size
  "model": "auto",
  "latencyMs": 8210
}
```

In the UI: switch to **🎨 Image** next to the composer, or type
`/image a red fox` (also `/img`, `/draw`) from either mode. You get a
loading state, the image inline, and a **Download** button.

> **⚠️ You need a media-capable provider key, and you probably don't have one.**
> This is the honest caveat, not boilerplate. Most of the free tiers
> FreeLLMAPI aggregates are **text-only** — free image models are far scarcer
> than free chat models, and several providers that once offered them have
> since dropped or gated them. If your router has no provider that serves a
> media model, **every call to this endpoint returns
> `503 no_image_model`**, and no amount of retrying will change that. The fix
> is on the router: add a key for a provider that actually serves image
> models, on the FreeLLMAPI Keys page. Where free chat is degraded-but-usable,
> free image generation is realistically all-or-nothing.

### Why there is no council for images

`/api/chat` fans one question out to ~28 models and ranks the answers.
`/api/image` deliberately does **not**. Three reasons:

1. **Quota.** Image models are the scarcest thing on the router (see the
   caveat above). Fanning out would multiply the budget that runs dry first
   by N, to no benefit.
2. **Nothing to rank with.** `server/scoring.js` scores *text* — keyword
   overlap, structure, hedge words. None of it means anything applied to a
   PNG, so there is no honest way to pick a winner from a panel of images.
3. **Latency.** A free image model taking 30–60s is normal; waiting on the
   slowest of N would be minutes.

So one routed request goes out, with `model` from `IMAGE_MODEL` (default
`auto`, letting the router pick whichever media provider it currently has a
working key for). Pin a concrete catalog id there if you want a specific
model — the opposite of the chat path, which pins ids precisely to bypass
the router's own capped fusion panel.

### Configuration

| Var | Default | What it does |
| --- | --- | --- |
| `IMAGE_MODEL` | `auto` | Model id sent to the router. `auto` lets it route. |
| `IMAGE_SIZE` | *(unset)* | Passed through as `size` only when set — providers disagree on valid values, and a wrong one is a 400. |
| `IMAGE_TIMEOUT_SECONDS` | `60` | Deadline for the whole request. Its own constant, well above chat's 25s, so raising it can't stretch the council's fan-out budget. |
| `MAX_IMAGE_PROMPT_CHARS` | `1000` | Longest accepted prompt. |
| `MAX_IMAGE_BYTES` | `6291456` (6 MB) | Ceiling on the decoded image. A data URL costs ~4/3 of this on the wire, so this is not a generous knob. |
| `IMAGE_RATE_LIMIT_WINDOW_MS` | `300000` (5 min) | Per-IP window. |
| `IMAGE_RATE_LIMIT_MAX` | `3` | Requests per window per IP. |

The rate limit is **its own bucket**, much tighter than chat's 10/min, and
reuses `server/rateLimit.js` unchanged. Exhausting one endpoint's allowance
leaves the other's intact. The rationale is the same as everything else here:
one image call spends the scarcest quota on the router, so 3 per 5 minutes is
already generous where 10 per minute would let one client drain a day's image
budget in under a minute.

### Response shapes handled

OpenAI-compatible image endpoints are inconsistent about what they return, so
`server/imageClient.js` accepts all of these and always hands the browser a
data URL:

- `{ data: [{ b64_json }] }` — the common case, and what we ask for.
- `{ data: [{ url }] }` — the image is fetched server-side and inlined, so
  the client never sees a provider CDN URL. Only `http(s)` is followed; a
  `file://` or other scheme is refused rather than becoming an SSRF primitive.
- `{ data: [{ url: "data:image/png;base64,…" }] }` — passed through.
- `{ images: [...] }` and a bare `{ b64_json }` / `{ url }` envelope.

Format is decided by **magic bytes**, not by a provider-supplied content type,
and only `png`/`jpeg`/`gif`/`webp` are accepted — so an HTML error page or an
SVG can never reach the browser inside an `<img src="data:…">`. Both the JSON
envelope and the decoded image are size-capped before they are allocated.

### Error surface

Failures are classified with the same `ErrorCodes` taxonomy as the chat path
(`ImageErrorCodes` is that object plus `no_image_model` and
`image_too_large`), then mapped to a **fixed** human message. Nothing from the
router, the provider, or the thrown error is interpolated into what the client
receives — the sanitised upstream detail goes to the server log only, with
keys, bearer tokens and URLs redacted there too.

| Status | `error` | When |
| --- | --- | --- |
| 400 | `invalid_json` / `invalid_body` | body isn't valid JSON, or isn't an object |
| 400 | `invalid_prompt` / `empty_prompt` | `prompt` missing, not a string, or blank |
| 413 | `prompt_too_long` | over `MAX_IMAGE_PROMPT_CHARS` |
| 400 | `image_rejected` | the model refused the prompt |
| 429 | `rate_limited` | over this endpoint's own per-IP limit — carries `Retry-After` |
| 429 | `image_quota_exhausted` | the router's upstream free-tier image quota is spent |
| 502 | `image_auth_failure` | the router rejected this app's key |
| 502 | `image_upstream_error` | router unreachable, or it failed generating |
| 502 | `image_too_large` | the image blew `MAX_IMAGE_BYTES` |
| 502 | `image_failed` | a 2xx we couldn't get a usable image out of |
| 503 | `no_image_model` | **no media-capable provider — see the caveat above** |
| 503 | `not_configured` | router env vars missing |
| 504 | `image_timeout` | no image within `IMAGE_TIMEOUT_SECONDS` |

Each body also carries the internal `errorCode` so an operator can correlate
with the server log without the message itself carrying upstream text.

## Code mode

`POST /api/chat` takes an optional `mode: "code"` and an optional `language`
hint, which turns the council into a code writer:

```bash
curl -N localhost:4000/api/chat \
  -H 'content-type: application/json' \
  -d '{"message":"a CLI that word-counts a file","mode":"code","language":"python"}'
```

* `mode` — `"chat"` (default) or `"code"`. Anything else is a **400
  `invalid_mode`**.
* `language` — optional, and only valid alongside `mode: "code"`. It is
  matched against an allowlist (`server/codeMode.js`, also served by
  `GET /api/config` as `codeLanguages`) with common aliases resolved
  (`py` → `python`, `c++` → `cpp`, `ts` → `typescript`, …). An unknown
  language is a **400 `unsupported_language`**, never a silent fallback —
  quietly ignoring the hint would hand back code in the wrong language with
  no explanation. Omitting it lets the model pick and say which.

Code mode does not add a parallel pipeline: it rides `runCouncil`'s existing
`systemPrompt` / `extraContext` parameters with a code-specialised prompt
(complete runnable files, fences tagged with the language, one fence per file
annotated with its intended path, assumptions and dependencies stated, no
`...` or TODO bodies).

The winning answer is then parsed by `server/codeBlocks.js` — a DOM-free
fence parser — and the final `result` event gains a `code` field:

```jsonc
{
  "type": "result",
  "result": {
    "ok": true,
    "winner": { "...": "the raw answer, unchanged" },
    "code": {
      "mode": "code",
      "requestedLanguage": "python",
      "prose": "assumptions and dependencies, fences removed",
      "executed": false,
      "blocks": [
        {
          "index": 0,
          "language": "python",     // canonical id, or null if untagged/unknown
          "rawLanguage": "py",      // whatever the fence actually said
          "path": "app/main.py",    // from the fence info string, a "File:" line, or a leading comment
          "fileName": "app/main.py",// de-duplicated, traversal-stripped, safe for a download or zip entry
          "code": "…",
          "unterminated": false     // true when the answer ran out mid-fence
        }
      ]
    }
  }
}
```

Paths are sanitised: absolute roots, `..` segments, drive letters and
control characters are stripped before anything becomes a filename.

### It writes code. It does not run it.

**Hard scope boundary: nothing in this app executes, compiles, lints or
otherwise runs model-generated code.** There is no sandbox, no REPL, no
"run this" button, and no server-side interpreter — running text produced by
28 arbitrary models inside this container would be a container-escape risk
the app has no isolation for. Code mode writes files, scores them, renders
them, and lets you copy or download them. Running them is your call, on your
machine. `result.code.executed` is always `false` and exists to say so on the
wire.

### Scoring in code mode

Code mode swaps in a different criteria set (`buildCodeCriteria` in
`server/scoring.js`). The default chat criteria are untouched — `scoreAndRank`
takes an optional third argument and behaves exactly as before without it.

| Criterion | Weight | What it looks at |
| --- | --- | --- |
| `hasCode` | 0.24 | A fenced block exists and is of a useful size, rather than a description of code |
| `noPlaceholders` | 0.18 | No `...` bodies, `TODO`/`FIXME`, bare `pass`, or "rest of the implementation omitted" |
| `languageMatch` | 0.16 | Fences are tagged, and tagged with the requested language |
| `syntacticBalance` | 0.16 | Brackets, braces and quotes count out (catches truncated answers) |
| `relevance` | 0.14 | Same keyword-overlap check the chat criteria use |
| `imports` | 0.12 | Imports/includes consistent with the language (`import`, `#include`, `use`, …) |

**These are text heuristics, not compilation.** Nothing parses, type-checks
or executes the answer. `syntacticBalance` at 100 means "the brackets count
out", not "this compiles". `noPlaceholders` at 100 means "no obvious stub
markers", not "the logic is complete and correct". They exist to rank 28
candidate answers against each other; they are not a correctness check, and
you still have to read the code.

### Frontend

The composer has a **Code mode** toggle and a language picker (populated from
`GET /api/config`). Returned blocks render one card per file with syntax
highlighting, a per-block **Copy**, a per-file **Download**, and a
**Download all (.zip)** once there is more than one file.

Highlighting is [Prism](https://prismjs.com/), vendored into
`public/vendor/prism/` by `npm run vendor:prism` and served from this app —
not a CDN, because the deploy may sit behind an egress policy and a CDN
`<script>` is a third party executing in the user's browser. The zip is
written by a hand-rolled STORE-method (uncompressed) writer in
`public/codeview.js`: no dependency, no native binary, and a handful of small
text files does not need deflate.

## Notes mode

`POST /api/chat` takes an optional `mode: "notes"`, which turns the council
into a study-notes writer: it reads whatever source material the request
carries (attached PDFs/docx, an ingested workspace, fetched web pages) and
returns one structured, uniformly formatted notes document.

```bash
curl -N localhost:4000/api/chat \
  -H 'content-type: application/json' \
  -d '{"message":"notes on this week","mode":"notes","notesFormat":"latex",
       "notesSubject":"ES386 Dynamics of Vibrating Systems","uploadIds":["up_…"]}'
```

* `mode` — `"chat"` (default), `"code"` or `"notes"`. Anything else is a
  **400 `invalid_mode`**. `mode` is a single value, so notes and code can
  never both be active.
* `notesFormat` — optional, only valid alongside `mode: "notes"`, matched
  against an allowlist (`server/notesMode.js`, served by `GET /api/config` as
  `notesFormats`) with aliases resolved (`md` → `markdown`, `tex`/`uninotes` →
  `latex`). Unknown formats are a **400 `unsupported_notes_format`**, never a
  silent fallback. Defaults to `markdown`.
* `notesSubject` — optional free text (≤120 chars), only valid alongside
  `mode: "notes"`. It is the module/topic label that goes in the document
  header, and it is the one thing that makes the LaTeX output look like a real
  module's notes rather than a generic article.

### Where it comes from

Notes mode is a carry-over of **[yanakan19/YanaNotesGenerator](https://github.com/yanakan19/YanaNotesGenerator)**,
a Claude Code slash command that turns a folder of a week's lecture slides,
worksheets and solutions into a compiled LaTeX notes PDF. What that project
is really made of is two halves, and only one of them can exist inside a chat
app:

**Carried over — the document contract and the writing rules** (these are what
make its output good, and they live in `server/notesMode.js`):

* the fixed section order: title, content in delivery order, **Key Summary**,
  **Worked Examples Q&A**, **Revision Questions and Answers**, never
  reordered, never dropped;
* every displayed equation followed on first use by a variable list in the
  fixed `Term: FullName (UNITS)` form;
* worked examples and revision answers in Q&A form: the question exactly as
  given, then `Step 1:`, `Step 2:` … each a plain-English sentence before the
  maths, ending in a stated result and what it means physically;
* "compact but complete" — nothing technical may be summarised away;
* **no dashes or hyphens in prose**, so the notes paste cleanly into a
  handwritten open-book answer (maths, code, file names and LaTeX commands are
  exempt). This is checked, and reported, but never silently rewritten;
* the shared LaTeX style itself: `templates/uninotes.sty` is vendored verbatim
  and served at **`/notes/uninotes.sty`**, so a downloaded `.tex` compiles to
  the same look as the original project's notes.

**Not carried over — the local pipeline** (it has no meaning in a stateless
web app, and pretending otherwise would be dishonest):

* rendering PDF pages to images with `pdftoppm` and reading them page by page
  with vision, with a per-file checkpoint cache. This app already extracts
  text from an uploaded PDF (`server/fileExtract.js`), and its vision path is
  a separate feature;
* cropping diagrams out of slides into `figures/*.png`. **Generated notes
  contain no figures at all** — this is the single biggest thing lost in the
  port;
* running `pdflatex` — **this app never compiles a PDF**. It hands you `.md`
  and `.tex` and the style file; you compile;
* writing a module/week folder tree to disk, and the git commit/push step;
* the tutor / worksheet-merge / new-module / sync capabilities of the original
  command. Notes mode does the GENERATE capability only. (Ordinary chat mode
  with the generated notes re-attached is a decent stand-in for tutor mode.)

### Output: the `result.notes` payload

Notes output is **structured output derived from the winning answer**, so —
exactly like code mode's `result.code` — it rides on the existing `result`
event rather than inventing an SSE event of its own (see "SSE events"):

```jsonc
"notes": {
  "mode": "notes",
  "format": "markdown",
  "subject": "ES386 Dynamics",       // only when supplied
  "title": "ES386 Week 6: Modal Analysis",
  "body": "# ES386 Week 6…",          // the notes themselves
  "headings": [{ "level": 1, "text": "…" }],
  "sections": [                        // the mandatory closing sections
    { "key": "summary",  "heading": "Key Summary", "present": true },
    { "key": "worked",   "heading": "Worked Examples Q&A", "present": true },
    { "key": "revision", "heading": "Revision Questions and Answers", "present": false }
  ],
  "lint":  { "count": 2, "clean": false, "hits": [{ "line": 14, "text": "…" }] },
  "files": [ { "name": "ES386_Week_6.md",  "mime": "text/markdown",   "content": "…" },
             { "name": "ES386_Week_6.tex", "mime": "application/x-tex", "content": "…" } ],
  "styleUrl": "/notes/uninotes.sty",
  "compiled": false
}
```

`sections` and `lint` **report**, they do not repair: a missing Key Summary or
a dash in the prose is shown to the user rather than patched behind their
back, because editing the winning answer would make the downloads disagree
with the answer the council actually produced.

A markdown run ships both files (the `.tex` is transformed from the markdown
by `server/notesDoc.js` — headings, lists, display maths, fenced code and
inline emphasis; it does **not** try to reconstruct the source project's
tcolorbox environments from prose, which is what asking for
`notesFormat: "latex"` directly is for). A LaTeX run ships the `.tex` only.
Maths in the rendered answer goes through the existing KaTeX path
(`public/latex.js`) — nothing was reimplemented for notes.

### It composes notes. It does not compile them.

There is no LaTeX toolchain in this app or its container, and nothing here
runs `pdflatex`. To get the PDF: download the `.tex`, download
`/notes/uninotes.sty` next to it, and run
`pdflatex -interaction=nonstopmode <file>.tex` **twice** (twice, so the
table of contents resolves).

### Scoring in notes mode

The default chat criteria actively **mis-rank** notes, which is why notes mode
swaps in its own set (`buildNotesCriteria()` in `server/scoring.js`, built the
same way `buildCodeCriteria()` is — a factory closing over the request's
format and source text, every `score` still synchronous, pure, and taking only
`{ content, question }`):

| Criterion | Weight | What it measures |
| --- | --- | --- |
| `structure` | 0.24 | A real heading hierarchy **plus** the three mandatory closing sections. |
| `coverage` | 0.22 | How much of the source material's salient vocabulary survived into the notes. With no source material it falls back to question overlap, and says so in its description. |
| `faithfulness` | 0.18 | Invents nothing: figures and links trace back to the source text, and the answer did not fall back to general knowledge ("I cannot see your file, but…"). |
| `notation` | 0.14 | Displayed equations with variable lists, `Step N` worked examples, a stated result, lists over prose. |
| `concision` | 0.12 | Conversational filler and repeated padding, **not** length — a reference document is supposed to be long. |
| `proseDiscipline` | 0.10 | The no-dashes-in-prose rule, as a score. |

Why the chat criteria had to go: `concision` there caps a good answer at 900
characters, `actionability` rewards "you should try…" advice that has no place
in a reference document, and `safety` **docks points for exact figures**,
which are precisely what faithful notes must carry over.

**These are text heuristics, not a fact check.** `faithfulness` compares
numbers and links against the source string; it cannot tell whether a
correctly-copied formula was applied correctly. `coverage` counts vocabulary,
not understanding. They rank 28 candidate answers against each other, nothing
more. `criteriaFor({})` still returns the default chat criteria **by
reference** — ordinary chat scoring is byte-for-byte unchanged.

### Composing with the rest of the app

Notes mode registers a contribution with `server/contextAssembly.js` like
every other feature, so "make notes from this PDF", "…from this repo" and
"…from these pages" all work, including all at once. It shares `code`'s
priority slot (see "Composing context"): it is a fixed-size directive about
the *shape* of the answer, so it can never crowd out the material, and it is
the contribution whose loss would waste every other one — a truncated notes
directive turns a carefully budgeted PDF into an unstructured summary.
`tests/notesEndpoint.test.js` covers an upload + workspace + web notes run end
to end.

### Frontend

A **📝 Notes mode** checkbox in the composer, next to the code-mode one, with
a format picker and an optional module/topic field. Notes and code are
mutually exclusive (ticking one unticks the other), and `setMode()` in
`public/app.js` remains the single writer for the placeholder, `maxLength` and
every mode affordance. The result renders through the shared rich-text/KaTeX
renderer with download buttons for each generated file and for `uninotes.sty`.

## Vision (images)

Attach an image in the composer (button, or just paste a screenshot) and the
council answers about it. The browser downscales it to a 1024px longest edge
and re-encodes before upload — the same thing FreeLLMAPI's own Playground
does, and for the same reason: a council run re-sends every image to *every*
panel member, base64 inflates it ~33%, and free-tier providers have small
request bodies and tight token budgets.

**The honest caveat first: free-tier vision coverage is thin, and how much of
it you get depends entirely on which providers you added to your router.** A
28-model panel might contribute two models that can actually see. That is not
a bug in this app — most free text models are text-only — but it does mean an
image question is answered by a much smaller council than a text question,
and the UI says so on every image run rather than quietly pretending the panel
was full. If your router has no vision provider at all, an image request fails
with a clear `422 no_vision_models` instead of being sent anyway.

### Request shape

`images` is optional. Without it, nothing about a request changes — the user
turn's `content` stays the plain string it has always been:

```jsonc
// text only — byte-for-byte what it always was
{ "message": "what is a tonka bean?" }

// with images
{ "message": "what is in this photo?",
  "images": ["data:image/png;base64,iVBORw0KGgo…"] }
```

Only when images are present does `toMessageContent()`
(`server/freellmapiClient.js`) build OpenAI multimodal content parts:

```jsonc
{ "role": "user", "content": [
    { "type": "text", "text": "what is in this photo?" },
    { "type": "image_url", "image_url": { "url": "data:image/png;base64,…" } }
] }
```

Only base64 `data:` URLs are accepted. A remote `http(s)` image URL is refused
outright — honouring one would make this server, and every provider behind the
router, fetch an address a user chose.

An image with no text is a legitimate question; the server substitutes
"Describe this image." as the prompt.

### Caps

Named constants in `server/vision.js`, published to the browser via
`GET /api/config` so both ends enforce the same numbers:

| Constant | Default | What |
| --- | --- | --- |
| `MAX_IMAGE_EDGE` | 1024 px | longest edge the browser downscales to |
| `MAX_IMAGE_BYTES` | ~1.2 MB | decoded size of one image |
| `MAX_TOTAL_IMAGE_BYTES` | ~3 MB | decoded size of all images on a message |
| `MAX_IMAGES_PER_MESSAGE` | 4 | images per message |
| `ALLOWED_IMAGE_MIME_TYPES` | PNG, JPEG, WebP, GIF | accepted formats |

`JSON_BODY_LIMIT` defaults to `6mb` (up from `64kb`) to leave room for
`MAX_TOTAL_IMAGE_BYTES` after base64 inflation. The per-image and total caps
are the real limits and reject sooner, naming the offending image; a text-only
deploy can safely set `JSON_BODY_LIMIT=64kb` again.

### How vision capability is detected

The router's `GET /v1/models` does **not** advertise vision capability today —
it emits `id` / `name` / `owned_by` / `context_window` / `available` /
`supported_parameters` and nothing more. So capability is resolved in three
tiers, most trustworthy first, and the tier that decided is reported to the UI
so a guess never masquerades as a fact:

1. **`VISION_MODELS` env override.** A comma-separated list of model ids. The
   operator's word, and it wins over everything — including a metadata flag
   saying otherwise. This is the escape hatch when the heuristics below are
   wrong in either direction.
2. **Explicit metadata on the catalog row**, probed defensively across every
   spelling relays are known to use: a boolean `vision` / `supports_vision` /
   `multimodal` / `image_input`, an OpenAI-style `modalities: ["text","image"]`,
   an OpenRouter-style `modality: "text+image->text"` (input side only) or
   `architecture.input_modalities`, or an `image` entry in a capability list.
   If your router starts advertising capability, it is believed immediately —
   no change needed here.
3. **Inference from the model id**, mirroring the rules FreeLLMAPI uses to seed
   its own `supports_vision` column (`gemini*`, `llama-4` / Scout / Maverick,
   `gpt-4o` / `4.1` / `5`, `glm-4.6v`, `*-vl`, `pixtral`, `llava`, `aya-vision`,
   `command-a-vision`, …), minus embedding/rerank/guard models that merely
   *sound* like vision models. Rules rather than a pinned id list, because
   catalog ids churn.

Tier 3 is a heuristic and is treated as one. It is deliberately conservative:
a false negative is a clear error message, while a false positive posts an
image to a model that either 400s or silently ignores it and then answers
confidently about nothing.

The resolved set is cached for `VISION_CAPABILITY_TTL_MS` (default 5 min),
keyed on the router URL *and* the configured panel, with concurrent lookups
collapsed into one catalog listing — the same shape as the `/api/health` probe
cache, and for the same reason: the router is a shared resource. A catalog
listing that fails is not fatal; capability falls back to id inference alone
and the response says so.

When a message carries images, the panel is narrowed to the vision-capable
members **before** the SSE stream opens, and the run emits a `vision` event
(`{ imageCount, visionAgentCount, totalAgentCount, basis, catalogError? }`)
so a 2-of-28 run never reads as 26 silent failures.

### Getting more vision models

Add a vision-capable provider to your FreeLLMAPI router (Google/Gemini is the
broadest free option; Llama 4 Scout/Maverick on a provider whose adapter
forwards images also works), then re-run `npm run generate-agents`. Note that
some providers' adapters flatten message content to text, which strips images
even from a model that could otherwise see — capability is a property of the
model *and* the path to it.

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

None pulls a native binary — the image is `node:22-slim` and must stay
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

## SSE events

`POST /api/chat` streams two *kinds* of event, and the distinction is
deliberate — **do not "unify" them**:

| Kind | Events | When | Why |
| --- | --- | --- | --- |
| **Progress / provenance** — its own event, emitted *before* the council's `status` events | `attachments`, `vision`, `sources`, `workspace`, `rewrite-source` | as soon as the input is resolved, while the council is still running | These describe what went **into** the prompt. "Your 80-page PDF was truncated", "only 2 of 28 agents can see images", "these 4 pages were fetched" are only actionable if they arrive *before* the answer — the user can still narrow the question. |
| **Progress / provenance** (cont.) | `memory` | before the council answers, when a conversation has history | Says how many earlier turns the panel was given and how many did not fit the history budget. Input, so it arrives early. |
| **Structured output** — a payload on the existing `result` event | `result.code` (code mode's parsed blocks), `result.notes` (notes mode's parsed document), `result.screening`, `result.rewrite` | with the final result | This is derived **from** the winning answer, so it cannot exist until the answer does, and it belongs to the result rather than being a separate arrival. It also keeps the event vocabulary small. Screening is a *flag*, not a mode, so `result.notes` and `result.screening` can and do appear on the same payload. |

The test when adding something: does it describe the **input** (own event,
emitted early) or the **output** (payload on `result`)? The same comment
lives at the emit site in `server/index.js`.

## Optional fields on /api/chat

Every optional field follows the **absent-key** convention:
`validateChatRequest({ message: 'hi' })` returns exactly `{ message: 'hi' }` —
no `images: []`, no `uploadIds: []`, no `web: false`. A key appears only when
the caller actually supplied it, or when a mode genuinely activates it
(`mode: 'code'` brings `language` with it, `mode: 'notes'` brings
`notesFormat`, and `mode: 'rewrite'` brings `screen: true`). This keeps the shape of the
overwhelmingly common request untouched as features are added, and it is why
the original exact-shape `toEqual` assertions in
`tests/validateChatRequest.test.js` still pass unmodified. Downstream code
reads `validated.uploadIds ?? []` and `validated.web === true`.

`browser` (boolean) joins them: it selects the browser TRANSPORT for web
retrieval, not a different feature, and the server ignores it unless
`WEB_BROWSER_ENABLED=true`. See "Browser rendering" under Web access.

`conversationId` (string) joins them too, and it is the one whose absence is
load-bearing: **a request without it is byte-identical on the wire to one made
before conversation memory existed** — no history is read, nothing is written,
no conversation is created. `tests/memoryWireIdentity.test.js` asserts that
against the JSON a stub router actually receives. See "Conversation memory".

## Composing context

Several features can each want a say in the prompt for one question: code
mode's directive, notes mode's directive, rewrite mode's directive, attached
files, a workspace +
skills, and web retrieval. Each one
would naturally set `runCouncil()`'s `systemPrompt` / `extraContext` — and if
two are active at once, the second silently erases the first, so a user's
uploaded PDF or the pages just fetched vanish with no error anywhere.

`server/contextAssembly.js` makes that impossible. Features **contribute**
`{ source, systemPrompt, extraContext }`; the module composes them:

* **Ordering** is fixed (`code | notes → attachments → workspace → web`), not
  whatever order the route happened to build them in — so the prompt is
  reproducible. The principle: what the user put in front of us outranks what
  the server went and fetched. `notes` shares `code`'s slot via
  `PRIORITY_ALIASES` rather than being appended: both are short, fixed-size
  directives about the *shape* of the answer rather than material, they are
  mutually exclusive on the wire, and keeping `SOURCE_PRIORITY` itself stable
  means adding a mode never reshuffles the four material positions.
* **Budget** is on the TOTAL (`CONTEXT_BUDGET_CHARS`, default 24 000), not
  per-feature. Each feature's own cap was sized as if it were the only one
  present, so three together could be triple what any of them intended. The
  total is split fair-share, and the remainder goes to the higher-priority
  sources — a small source is never starved out entirely.
* `allocateContextBudget()` hands each active source its share *before* it
  builds anything (`MAX_ATTACHMENT_PROMPT_CHARS`, `WEB_CONTEXT_MAX_CHARS` and
  `WORKSPACE_CONTEXT_CHARS` become ceilings, not floors), so each source
  truncates its own text with its own informative marker rather than being cut
  blind at the end.
* System prompts are **concatenated**, not replaced: "write Python" and "cite
  your sources as [Source N]" are both true at once.
* **Reserved budgets.** One source — conversation `history` — is paid for
  *outside* the shared pool (`reservedBudgets`, `HISTORY_BUDGET_CHARS`, default
  6 000). It is the only contribution whose size grows with **time** rather
  than with what the user did this turn: in the shared pool a long conversation
  would slowly starve the attachment that *is* the question, and one big PDF
  would erase the app's memory. Neither is acceptable, so the two never
  compete. `history` shares `code`'s priority slot, so it renders after the
  mode directive and before the material.

`tests/contextAssembly.test.js` covers the module and
`tests/chatContextComposition.test.js` covers the wiring — code mode +
attachments + web on one request, all present, ordered, and sharing one budget.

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

### Browser rendering (optional, OFF by default)

The extractor above is a regex over whatever HTML arrived. A JavaScript-
rendered page therefore yields little or nothing — which is stated plainly
above and is the one thing a browser fixes. `server/browserFetch.js` adds
Chromium as an **alternative transport** for the same pipeline: same
extraction, same budgets, same `[Source N]` citations, same contextAssembly
contribution. It is not a new feature surface and there is no UI for it. If it
is working, the only user-visible difference is that a JS-heavy page produces
usable text instead of "no readable text".

Three switches, all off unless a deployment sets them:

| env | default | meaning |
| --- | --- | --- |
| `WEB_BROWSER_ENABLED` | `false` | honour `browser: true` on a request at all |
| `WEB_BROWSER_DEFAULT` | `false` | render every web-enabled request in a browser |
| `WEB_BROWSER_NO_SANDBOX` | `false` | pass `--no-sandbox` (see below — a real weakening) |

Plus `WEB_BROWSER_TIMEOUT_MS` (15000), `WEB_BROWSER_MAX_BYTES` (4MB across the
whole page load), `WEB_BROWSER_MAX_CONTEXTS` (2), `WEB_BROWSER_SETTLE_MS`
(2500) and `WEB_BROWSER_MIN_CHARS` (400).

**The fetch path always runs first.** The browser is reached for only when the
plain fetch came back empty or thinner than `WEB_BROWSER_MIN_CHARS` — exactly
the JS-rendered case it exists for. A page that reads fine without a browser
never pays for one.

**Playwright is an optional dependency, imported lazily.** With
`playwright-core` absent, or present with no Chromium downloaded, everything
returns `browser_unavailable`, retrieval keeps the plain-fetch result and adds
a note, and the round completes normally. `npm test` passes in full on a
machine with no browser at all — `tests/browserFetch.test.js` simulates the
absence explicitly.

#### How the SSRF guarantee differs from the fetch path — read this

The fetch path's guarantee is complete: it resolves once, decides on those
addresses, and pins the socket to them, so DNS rebinding has nowhere to
happen. **Chromium does its own DNS and its own connections, and Playwright
exposes no hook to hand it a pinned resolver.** A browser transport therefore
*cannot* reproduce that guarantee by construction. It can only be boxed in,
and this one is boxed in three ways at once:

1. **A guard proxy** this process runs on `127.0.0.1`, with credentials
   generated per request, which Chromium is launched behind. Talking to a
   proxy, Chromium does not resolve origin hosts at all — it sends
   `GET http://host/path` or `CONNECT host:443`. The proxy runs the **same**
   `checkUrlAllowed()` documented above (imported from `webRetrieval.js`,
   never re-implemented) on every request and every CONNECT, and then opens
   the upstream socket with the **same** `pinnedLookup()`; for CONNECT it
   dials the vetted IP literal. So the sockets that carry bytes are pinned
   exactly as the fetch path's are.
2. **`--host-resolver-rules=MAP * ~NOTFOUND`** (excluding the proxy's own
   loopback address), so nothing inside Chromium can resolve a name for
   itself.
3. **`context.route()` on every request**, re-validating the full URL in
   process, counting navigation-redirect hops, and aborting once the byte
   budget is spent. This is the only layer that sees URLs inside an HTTPS
   origin.

Residual risk, stated plainly:

* Inside a CONNECT tunnel the proxy sees only `host:port` and ciphertext.
  Per-URL policy within an allowed HTTPS origin rests on layer 3 alone, which
  depends on Chromium honestly reporting what it is about to fetch. If the
  renderer is compromised, layer 3 is compromised with it — layers 1 and 2
  still hold, so it still cannot reach a private address or an unvetted name.
* The byte budget on an HTTPS tunnel counts ciphertext, and enforcement is at
  chunk granularity, so it is a close cap rather than an exact one.
* Chromium is a large attacker-facing binary that the fetch path simply does
  not have. A renderer sandbox escape is a class of risk that does not exist
  for `node:http` plus a regex. That is the real cost of this feature, and it
  is why it defaults to off — and why `--no-sandbox` is an explicit,
  documented, non-default choice rather than the usual silent shortcut.

Also enforced: downloads blocked and cancelled, service workers blocked, all
permissions (geolocation, camera, microphone, notifications) denied, dialogs
dismissed, images/media/fonts never fetched, one shared browser, one context
per request always closed in a `finally`, and a hard cap on concurrent
contexts.

#### Should you deploy it?

**Not to the Fly machine this repo describes.** Measured floor is ~135MB of
Chromium on a trivial page (250–400MB on a real one) on top of ~80MB of Node,
against a 512MB machine with no swap; the image grows by roughly 450MB. The
numbers, what raising the machine would take, and the sandbox story are in
[`deploy/docker/BROWSER.md`](deploy/docker/BROWSER.md). The default
`Dockerfile` contains no Chromium; `deploy/docker/Dockerfile.browser` is there
for a deployment that has decided otherwise.

#### Screenshots → vision: deliberately not done

Chromium can screenshot a page and this app has a vision feature, so the two
look like a natural fit. They do not compose cleanly, so it was skipped:
vision routes a question to the *vision-capable subset* of the catalog, which
on a free router is a handful of models rather than 28. Attaching a screenshot
to a text question would silently shrink the council for every web-augmented
question — trading the app's core mechanism for a picture of text the
extractor already read. Nothing forecloses it later; it just should not ride
along with a transport change.

### Dependencies

The fetch path adds none. `html-to-text` was the obvious
candidate and was evaluated and dropped: at v10 it pulls in a `deepmerge-ts`
version carrying a high-severity advisory, and this repo ships few runtime deps
in total. For a module whose entire job is touching attacker-influenced URLs, a
compact extractor that can be read end to end is the better trade.

Browser rendering adds exactly one, `playwright-core`, in
**`optionalDependencies`** — so `npm ci` on a machine where it will not build
skips it and the app is unaffected. It is pinned to `~1.56.1` because a
Playwright minor bump changes which Chromium build it expects, and an image
that has already downloaded one should not be invalidated by a patch install.
No browser is downloaded by `npm install`; `deploy/docker/Dockerfile.browser`
fetches the headless shell explicitly.

## Workspaces & Skills

Bring a repository or a large file into the chat's context, ask questions
about it, and distil what you learn into a reusable prompt pack.

### What a "skill" is — and what it is not

A skill is a **prompt pack**: a system-prompt fragment plus a few reference
excerpts, produced by running the council once and keeping the winning
answer. Referencing a skill later prepends those saved strings to your
request.

**No model is trained, fine-tuned, or modified in any way.** Nothing is sent
anywhere to be learned from, no weights are touched, and a skill has no
effect on any model outside the single request that references it. This is
prompt-pack distillation. Delete a skill and every trace of it is gone.
`GET /api/skills` says as much in its own payload (`"kind": "prompt-pack"`,
`"trainsModels": false`) so nobody integrating against this API can come away
with the wrong idea.

### Adding a workspace

```bash
# a public repository (https only)
curl -X POST localhost:4000/api/workspace \
  -H 'Content-Type: application/json' \
  -d '{"gitUrl":"https://github.com/expressjs/cors"}'

# or a zip / tar / tar.gz upload (any non-JSON Content-Type)
curl -X POST 'localhost:4000/api/workspace?name=my-project' \
  -H 'Content-Type: application/octet-stream' \
  --data-binary @project.zip
```

| Endpoint | Purpose |
| --- | --- |
| `POST /api/workspace` | Index a repo (`{ gitUrl }`) or an uploaded archive (raw body) |
| `GET /api/workspaces` | List indexed workspaces + registry budget |
| `GET /api/workspace/:id` | One workspace's summary and file manifest |
| `DELETE /api/workspace/:id` | Forget a workspace now |
| `POST /api/skill` | Distil a skill (`{ name, description, workspaceId }` or `{ …, text }`) |
| `GET /api/skills` | List stored skills |
| `DELETE /api/skill/:id` | Forget a skill |

`POST /api/chat` accepts two optional extra fields:

```jsonc
{ "message": "how are preflight requests handled?",
  "workspaceId": "…",        // retrieve from this workspace
  "skillIds": ["…"] }        // prepend these prompt packs
```

Both are optional and absent by default: a request with neither behaves
exactly as it did before. When a workspace is attached, the stream carries an
extra `workspace` SSE event listing the files the answer was actually
grounded in, alongside the usual `status` splashes ("Searching 17 indexed
files…", "Reading 2 files…").

### How retrieval works

Indexing walks the tree, skipping `.git`, `node_modules` and friends,
anything matching the repo's `.gitignore`, files with binary extensions,
files containing a NUL byte in their first 8KB, and files over a size cap.
What survives becomes a manifest plus an inverted index over 60-line chunks.

Queries are scored with BM25 over that index, plus a bonus when a query word
appears in the **file path** (filenames are the most reliable topic labels a
repo has) and a bonus for covering more distinct query terms. The top files
are packed into labelled blocks — `=== FILE: lib/index.js (lines 121-180,
javascript) ===` — under a hard character budget, and the model is told to
cite paths and to say plainly when the answer is not in what it was given.

### Honest limits

- **Workspaces and skills are ephemeral.** They live in memory only. A
  restart, a redeploy, or a Fly machine move loses every one of them. Fly
  disks are ephemeral too, and the cloned checkout is deleted as soon as it
  has been indexed — nothing is persisted anywhere.
- **The registry is bounded** by a TTL, a total-byte budget, and an entry
  count. When it fills, the least recently used workspace is evicted. A
  workspace can therefore disappear mid-session; the API says so explicitly
  rather than answering as though it were still there.
- **Retrieval is keyword matching, not semantic search.** Ask about "rate
  limiting" and it finds files containing those words; ask about "throttling"
  when the code says "rate limit" and it may not. There are no embeddings —
  v1 is deliberately deterministic, free, and offline. Word questions using
  the vocabulary you expect the code itself to use.
- **Only excerpts reach the model, never whole files.** The context budget is
  strict, because every character is multiplied by ~28 upstream calls. Every
  omission is marked visibly in the context so the panel can tell it is
  working from a fragment.
- **This reads code. It never runs it.** Nothing from a workspace is
  executed, evaluated, installed, or built. No `npm install`, no scripts, no
  sandbox — the files are read as text and nothing more.
- **Public repositories only, over https.** `git://`, `ssh://`, `file://` and
  `ext::` are refused, as are URLs pointing at loopback, private, or
  link-local addresses. Private repos fail with a clear message instead of
  prompting for credentials.
- **Archive uploads are size-capped and path-checked.** Entries that would
  escape the extraction directory (zip-slip), symlinks, and oversize members
  are skipped rather than written.

Relevant environment variables: `WORKSPACE_TTL_MS`,
`WORKSPACE_REGISTRY_MAX_BYTES`, `WORKSPACE_REGISTRY_MAX_ENTRIES`,
`WORKSPACE_MAX_UPLOAD_BYTES`, `WORKSPACE_MAX_FILE_BYTES`,
`WORKSPACE_MAX_FILES`, `WORKSPACE_CONTEXT_CHARS`, `WORKSPACE_TOP_K`,
`WORKSPACE_CLONE_TIMEOUT_MS`, `WORKSPACE_ALLOWED_GIT_HOSTS`,
`INGEST_RATE_LIMIT_MAX`, `MAX_SKILLS_PER_CHAT`.

## AI-writing screening & rewrite mode

Two independent things, either usable without the other:

* a **screening toggle** (`screen: true` on `/api/chat`, `🔍 Screen writing` in
  the UI) that runs a three-stage AI-writing screen over the winning answer and
  over every panel answer, and reports which specific phrases and patterns
  tripped it;
* a **rewrite mode** (`mode: "rewrite"`, `✍️ Rewrite` in the UI) that takes
  prose — typed, or from an attached file — and asks the council to rewrite it
  so it reads less like default LLM output, then screens the result and reports
  the before/after score.

### Read this before you read a number

**This is a heuristic. It is not an authority, and it is not evidence.**

The screen is a pile of regexes, some sentence-length arithmetic and a zlib
compression ratio. Nothing in it was trained on anything and nothing in it has
a validated false-positive rate. AI-detection tools in general are documented
to misfire hardest on **non-native English writers** and on **formal,
academic, legal and technical registers** — prose that is deliberately uniform,
careful and impersonal looks exactly like the thing these statistics flag, no
matter who wrote it. Short samples make it worse: below ~80 words the
statistical stage refuses to produce an estimate at all, and says so.

A low score means "this draft contains a lot of the formulaic phrasings on a
public checklist". It does not mean a machine wrote it. Treat the **list of
flagged phrases** as the output — that is why every stage names the exact
word, pattern or statistic that fired and quotes its context — and treat the
percentage as a rough ordering, never a verdict. The UI never shows the number
without the band, the caveat and the flagged phrases; a client that renders the
percentage alone is rendering it wrong.

**Scores here predict nothing about any third-party detector.** This screen is
not calibrated against Turnitin, GPTZero, Originality or anything else, shares
no signals with them, and makes no claim about what they would say. `/api/screen`,
the `result.screening` payload and `/api/config` all carry
`predictsThirdPartyDetectors: false` for exactly this reason.

### About rewrite mode

Rewrite mode is a **prose-quality tool**. The tells it removes — "delve",
"tapestry", "it is important to note", every paragraph the same length, a
concluding paragraph nobody asked for — make writing worse on its own terms,
whoever produced it, and taking them out is editing. That is the whole claim.
Using it to present machine-assisted writing as your own where that is
prohibited — academic submission being the obvious case — is your
responsibility and your risk; no toggle, flag or score in this app changes
that, and the before/after number is this app's own heuristic talking to
itself, not a measure of whether anything would "pass". The prompt is also
explicitly forbidden from adding, removing or altering any claim, figure, name
or citation, so a rewrite that invents a detail is a bug, not a feature.

### What the screen actually does

Ported from [YanaAIDetection](https://github.com/yanakan19/YanaAIDetection)
(Python) into `server/aiDetection.js`. Three stages, in this order, weighted
25 / 30 / 45 into one combined AI-likelihood score, reported as
`human_confidence_pct = 100 − combined`:

| Stage | Checks | Why here |
| --- | --- | --- |
| **1. Lexicon / pattern filter** | Exact words, phrases and rhetorical patterns from the Wikipedia essay ["Signs of AI writing"](https://en.wikipedia.org/wiki/Wikipedia:Signs_of_AI_writing), plus em-dash density | Runs first: pure pattern matching, no statistics, and every hit is citable against a public source |
| **2. Stylistic self-check** | Sentence-length variance (burstiness), opening-word variety, concrete-detail density, filler/hedge phrases | Measures the *shape* of the prose rather than exact words. Fully deterministic |
| **3. Statistical detector** | Weighted signals: burstiness, formulaic markers, transition density, lexical smoothness, structured-answer shape, compressibility, passive-voice density | The most holistically tuned set, so it carries the most weight. Declines to score below 80 words |

Bands are on the **human-writing** percentage, so "Very Low" is the best
outcome (very low AI signal): 95–100 Very Low · 90–94 Low · 80–89 Moderate ·
70–79 Elevated · under 70 High. Any Stage 1 hit also sets `needsReview`
independently of the arithmetic — an exact, citable tell is worth surfacing
even when the numbers look fine.

#### Port fidelity

`tests/aiDetection.test.js` pins **golden values taken from a run of the
original Python pipeline** over that repo's own two example texts (copied
byte-for-byte into `tests/fixtures/aidetect/`): every stage score, band,
verdict, summary string and signal value. The port is demonstrably faithful,
not approximately similar. Three deliberate differences, all covered by tests:

1. **`pyRound`.** Python's `round()` is round-half-to-even; JavaScript's
   `Math.round()` is round-half-up. `pyRound()` reproduces Python's behaviour
   so the two agree on the exact integer.
2. **The sibling-package shim is dropped.** Stage 3 in the Python original
   first tries to import a sibling `tools/ai-detector` package and falls back
   to a vendored copy when it is absent. There is no such package here, so only
   the vendored branch — the one that runs in every standalone install — is
   ported, and `source` reports `'vendored'`.
3. **zlib build.** Stage 3's `compressibility` signal compresses the text.
   Node's bundled zlib emits a slightly smaller deflate stream than CPython's
   for the same input (489 vs 499 bytes on the fixture, at every level), moving
   the ratio by ~0.01. That is a library difference, not a porting error, and
   cannot be tuned away from JavaScript. On text sitting exactly on the 0.55
   threshold it is worth at most ~0.5 points of Stage 3's score and ~0.2 of the
   combined score. Both fixtures clamp to 0 either way.

### The naturalness criterion

This is the part that fits the architecture rather than sitting beside it. With
screening on, `server/scoring.js` adds a **`naturalness` criterion to the
scoring matrix**, so the council *selects* the answer with the fewest formulaic
tells instead of merely labelling whichever answer won for other reasons. 28
candidates already exist; ranking them on this costs a few regexes each.

* Weight **0.2**. Deliberately not dominant: an answer that reads beautifully
  and addresses the wrong question is still a bad answer, so `relevance` (0.272
  after rescaling) keeps outranking it.
* The base criteria are rescaled by `1 − 0.2` so the total still sums to 1 and
  their relative proportions are untouched.
* It layers on top of **whichever** base set applies, so a code-mode run can be
  screened too — screening is orthogonal to mode.
* `criteriaFor()` still returns the module-level `CRITERIA` **by reference**
  for every request that does not pass `naturalness: true`, which is asserted
  directly in `tests/naturalnessScoring.test.js`. An unscreened run is
  byte-for-byte the run it always was.
* The score is `runDetection(content).humanConfidencePct` — synchronous, pure,
  and taking the unchanged `{ content, question }` signature, exactly like
  every code-mode criterion.

`result.screening.panel` reports the *same* numbers the ranking used, not a
second opinion that could disagree with the matrix.

### API

```jsonc
// Screen a piece of text on its own. No council run, no upstream call —
// the detector is fully offline and synchronous.
POST /api/screen
{ "text": "…" }
// 200
{ "ok": true,
  "humanConfidencePct": 49, "combinedAiScore": 51, "band": "High",
  "needsReview": true, "headline": "49% — High (combined AI-likelihood 51/100)",
  "signals": [ { "stage": 1, "kind": "stock_phrase",
                 "label": "it is important to note", "count": 1,
                 "contexts": ["…In conclusion, it is important to note that…"] } ],
  "stages": { "lexicon": {…}, "stylistic": {…}, "statistical": {…} },
  "caveats": […], "heuristic": true, "predictsThirdPartyDetectors": false,
  "disclaimer": "…" }

// Screen a council answer. Rides on the existing `result` event.
POST /api/chat  { "message": "…", "screen": true }
// → result.screening = { …the same report…, panel: [ { agentNumber, rank,
//                        humanConfidencePct, band } ] }
// → result.criteria now includes { key: "naturalness", weight: 0.2, … }

// Rewrite. `mode: "rewrite"` activates screening the way `mode: "code"`
// activates `language`, so `screen` need not be sent (and an explicit
// `screen: false` alongside it is overridden — a rewrite that did not report
// its own before/after would be a black box).
POST /api/chat  { "mode": "rewrite", "message": "the prose to rewrite" }
POST /api/chat  { "mode": "rewrite", "message": "keep it under 300 words",
                  "uploadIds": ["up_…"] }   // the file's text is the source
// → SSE `rewrite-source` (provenance, before the council's status events)
// → result.rewrite = { origin, sourceChars, truncated, shortSample,
//                      before: { humanConfidencePct, band, needsReview,
//                                wordCount, signals }, after: { … },
//                      deltaPct, heuristic: true,
//                      predictsThirdPartyDetectors: false }
```

Errors: `invalid_screen` (400, `screen` not a boolean), `invalid_text` /
`empty_text` (400) and `text_too_long` (413) on `/api/screen`, and
`nothing_to_rewrite` (400, raised *before* the SSE stream opens so it is a real
HTTP status).

### Where the text to rewrite travels

In the user turn, not as background context — that is where a model is least
likely to treat it as material to answer questions *about*. So rewrite mode
contributes a **systemPrompt only** to `server/contextAssembly.js`
(`buildRewriteContribution()`), never an `extraContext`, and it is therefore
absent from `SOURCE_PRIORITY`: nothing of its can be truncated by the shared
budget, and its directive reads correctly wherever it lands in the
concatenation. When a file is the source, that file is deliberately **excluded**
from the attachments contribution, so the same document is never sent to every
model twice.

`MAX_REWRITE_CHARS` (default 12 000) caps the source; over that it is truncated
and the `rewrite-source` event says so.

### Limits and env vars

`MAX_REWRITE_CHARS`, `MAX_SCREEN_CHARS` (defaults to the same),
`SCREEN_RATE_LIMIT_MAX` (default 60/min — `/api/screen` spends no upstream
calls, so it is the loosest bucket, but it is still CPU in the same process
that serves council runs). Rewrite mode runs through `/api/chat` and draws on
the ordinary chat rate limit; there is no bypass.

## Conversation memory

Conversations persist across restarts and redeploys — the one thing in this app
that does. Full design and reasoning: **[docs/MEMORY.md](docs/MEMORY.md)**.

**What every model sees.** The winner *changes between turns* — turn 1 might be
won by agent 9, turn 2 by agent 3 — so a history replayed as ordinary
`assistant` messages would tell 27 models "you said this" about words they
never wrote, and models reason from (and defend) their own prior turns. Instead
there is ONE canonical transcript, identical for every panel member and
identical to what is on the user's screen, delivered as context and labelled:

```
Assistant (the council's answer, chosen from the panel — not necessarily yours):
```

That is the "universally synced across all the models" requirement, met without
anyone being told they wrote something they did not.

**Cost.** History is replayed to ~28 models every turn, so it is capped: 6 000
characters ≈ 1 500 tokens, *regardless of conversation length*. Past turn ~8
the per-turn cost is flat. Concretely — one-shot question ≈2 000 prompt tokens
across the panel; turn 5 ≈38 000; turn 10 ≈44 000; a 10-turn conversation
≈280 000 versus ≈20 000 for ten unrelated questions (~14×). A request with no
`conversationId` costs exactly what it always did.

**Truncation** (no summariser — that would cost another upstream call and put
an unranked model's paraphrase into the record): each turn is capped at
`HISTORY_MESSAGE_CHARS` (1 200), then the oldest whole turns are dropped
newest-first with a `[… N earlier turns omitted]` marker, then a hard
`HISTORY_MAX_TURNS` (20) cap. An agent whose context window still cannot hold
the request fails exactly as it does today, is counted, and now shows up in
Usage — so "model X only fails on long conversations" is visible rather than
folklore.

**Storage.** `node:sqlite` (built into Node 22 — no new dependency) on a Fly
volume. Two modes, logged at boot:

| Mode | When | Consequence |
| --- | --- | --- |
| `file` | `DATA_DIR` set and writable (`/data` on Fly) | Conversations survive redeploys |
| `memory` | no `DATA_DIR`, or it is not writable | Everything works; a restart forgets |

Node prints `ExperimentalWarning: SQLite is an experimental feature` at boot;
that is Node's own notice about the built-in module, not a problem with the
store.

Migrations are versioned against `PRAGMA user_version`, additive only, and run
in a transaction — a redeploy applies only the steps above the database's
current version. Per turn the app stores the user message, the **winning**
answer, and run metadata (agents responded/failed with failure codes, winning
agent, the scoring matrix, mode flags). The losing *answers* are not stored:
27 per turn is 50–100 kB nobody reads, and the matrix keeps the useful part.

**Attachments across turns.** Uploads (TTL, in-memory) and workspaces cannot
survive, so their content is never replayed. The transcript records that a file
was attached — `[the user attached: spec.pdf — the file itself is no longer
available]` — and the user re-attaches to ask about it again.

### API

| Endpoint | Purpose |
| --- | --- |
| `POST /api/conversations` | Create one (`{ title? }`) |
| `GET /api/conversations` | List, newest-updated first, with message counts |
| `GET /api/conversations/:id` | Conversation + messages + per-turn run metadata |
| `PATCH /api/conversations/:id` | Rename (`{ title }`) |
| `DELETE /api/conversations/:id` | Delete it and its messages/runs |
| `GET /api/conversations/:id/export?format=md\|txt\|json` | Download a transcript |
| `GET /api/usage` | Counters measured from real runs (see below) |

`POST /api/chat` takes an optional `conversationId`; without one it behaves
exactly as before. Titles are derived from the first message (60 chars, word
boundary) — no model call, because a title is not worth a council run.

### Deploying it

`deploy/fly/app.fly.toml` now carries a `[mounts]` block and `DATA_DIR=/data`.
Before the first deploy that uses it:

```bash
flyctl volumes create council_data --size 1 --region lhr --app <app>
flyctl deploy --config deploy/fly/app.fly.toml --app <app>
# the image runs as `node`; a new volume is root-owned, so once:
flyctl ssh console -C "chown -R node:node /data" --app <app>
```

Skip the chown and the app still serves chat — it logs
`DATA_DIR /data is not writable` with that command in the message, and runs
in-memory. Fly refuses to start a machine whose `[mounts]` volume does not
exist, so create the volume first.

### Usage view

The sidebar's ⋯ menu → **Usage** shows what this server actually *measured*:
conversations, council runs, messages, agent answers and failures (by failure
code), modes used, and per-agent wins. It shows **no quota gauge** — this app
cannot see the FreeLLMAPI router's provider quotas, and the page says so rather
than inventing a number.

## Tests

```bash
npm test            # generate-agents self-test + vitest unit tests
npm run test:unit
npm run test:watch
```

### End-to-end (`npm run test:e2e`)

A Playwright suite that boots the real app against a stub FreeLLMAPI router
and drives the real front end in a real browser — the first thing that has
ever executed `public/app.js`. It also exercises the browser web transport
against a local fixture (a JS-rendered page and an in-page SSRF attempt), and
`public/embed.html` in all of its deployment cases: served by the app itself,
served from a SECOND local origin that is in `CORS_ALLOWED_ORIGINS`, and served
from a third that is not — the blocked case asserts that the page says "CORS"
rather than "failed". Finally it drives
the conversation sidebar end to end (`e2e/sidebar.e2e.js`: new chat, auto-title
from the first message, select-and-repaint, rename, delete, a real Markdown
download, the ⋯ menu opening the ONE settings dialog and the Usage view, and
the mobile drawer).

```bash
npm run test:e2e
```

It is deliberately **not** part of `npm test`: it needs Chromium, and CI plus
contributors without a browser must stay green. It lives in `e2e/`, outside
vitest's default `*.test.js` glob, and has its own `vitest.e2e.config.js`. If
`playwright-core` or its Chromium build is missing, the suite fails to launch
rather than pretending to pass — run
`npx playwright-core install chromium-headless-shell` first.

Three real front-end bugs were found by writing it; each is now a regression
test, and the fixes carry a comment saying so:

1. **`[hidden]` was inert on most controls.** `app.js` hides things with the
   `hidden` attribute, but class rules carrying `display` (`.attachments`,
   `.mode-toggle`, `.composer-row`, `.mode-note`) outrank the UA sheet — so
   image mode still showed the whole code/notes control row. Two branches had
   already patched their own element (`.web-toggle[hidden]`,
   `.drop-overlay[hidden]`) without noticing the general case. Fixed once with
   `[hidden] { display: none !important; }`.
2. **A staged image could be attached invisibly.** `setMode` hid the
   attachment bar on the way into image mode and had no branch that ever
   showed it again, so an image staged in chat came back invisible — and was
   still sent with the next question.
3. **The sub-mode checkboxes stayed live mid-run.** `setBusy` locked the mode
   buttons and the composer but not Code/Notes/Screen/Web, so they could be
   changed while the request they described was in flight.

The combination the integrator flagged as most likely to be broken —
`result.notes` and `result.screening` on one result — turned out to render
correctly (notes body, then the screening card, then the scoring matrix). It
is now asserted.

Notes mode adds `tests/notesMode.test.js` (the format allowlist, the prompt's
carried-over contract, and the absent-key validation), `tests/notesDoc.test.js`
(fence unwrapping, heading/section inventory, the prose-dash lint, the
markdown-to-LaTeX transform and the document wrapper) and
`tests/notesEndpoint.test.js` (the real SSE stream, the criteria swap, and a
notes run composed with an upload + workspace + web at once).

Unit tests live in `tests/` and cover `server/scoring.js` (every criterion
scorer plus `scoreAndRank`'s ranking), `server/council.js` (`runCouncil`
with a mocked FreeLLMAPI client: fan-out, partial failure, total failure,
SSE event ordering), `server/rateLimit.js`, `server/imageClient.js` and
`/api/image` (both response shapes against a stub router, the byte caps,
the timeout path, the per-endpoint rate limit, and the friendly-error
mapping including `no_image_model`), `server/vision.js` (size caps,
data-URL validation, capability detection across all three tiers, the
cached lookup's TTL/keying, multimodal message assembly, and the
no-vision-model failure path — plus the one-survivor scoring path a
narrowed panel exercises), `server/contextAssembly.js` (ordering and
budget arbitration when several features contribute context to one
request), `/api/chat`'s request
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

The Workspaces & Skills feature adds `tests/workspaceGitUrl.test.js` (every
rejected transport, argument-injection and SSRF shape), `workspaceArchive`
(zip-slip against real hand-built archives, symlink refusal, zip-bomb caps),
`workspaceIndex` (exclude/binary filtering and retrieval relevance on a
fixture tree, plus context-budget truncation), `workspaceRegistry` (TTL and
eviction on an injected clock), `workspaceSkills` (the store → list → use
path with the council mocked) and `workspaceEndpoints`. These never touch the
network either — the one thing they cannot cover offline is a real `git
clone`, which was verified separately by hand.

AI-writing screening adds `tests/aiDetection.test.js` (the ported pipeline
against golden values captured from the Python original, plus the empty/short/
degenerate paths and `pyRound`'s half-to-even behaviour),
`tests/naturalnessScoring.test.js` (the criterion's weights and ranking
behaviour, and a direct assertion that `criteriaFor()` still returns `CRITERIA`
**by reference** for every request that does not opt in),
`tests/rewriteMode.test.js` (source resolution, prompt invariants, and the
contextAssembly contribution composing rather than clobbering) and
`tests/screeningEndpoint.test.js` (`/api/screen`, the `screen` flag and rewrite
mode over real HTTP with the router mocked, including that the source text
lands in the user turn and not in a system message). Nothing here reaches the
network — the detector is fully offline by construction.

## Standalone embed page (`public/embed.html`)

![The embed page, dark](screenshots/embed-dark.png)

One self-contained HTML file that runs a full council against a **deployed
YanaLLM server**. No build step, no npm import, no CDN, no `<script src>` —
every byte it needs is inside the file, because the deployment it talks to may
sit behind an egress policy and a page that half-works because a CDN is
blocked is worse than one that never depended on it.

**The router key never goes near it.** The page calls this server's
`/api/config` and `/api/chat`; the `FREELLMAPI_API_KEY` stays in the server's
environment and only the server ever sends it upstream. There is deliberately
no endpoint that proxies arbitrary requests to the router, and the page's
backend field is validated down to an *origin* so it can only ever reach
`${origin}/api/...` — it cannot be turned into a general-purpose fetcher.

### What it does and doesn't do

It has the signature council experience: the narrated splash sequence, a chip
per agent as each one answers or fails, the winning answer, and the full
anonymous scoring matrix — plus the screening and web toggles, shown only when
`/api/config` says the server offers them.

It deliberately does **not** carry image generation, code mode, notes mode,
vision or file uploads. Those need Prism, KaTeX, a multipart upload flow and a
few thousand lines of renderer; none of that survives "one self-contained
file", and half-rendering a notes document is worse than not offering it. The
full app at `/` is where those live.

### Three ways to use it

**(a) Served by this app — nothing to configure.**

```
https://your-app.fly.dev/embed.html
```

Same-origin, so no CORS is involved at all. The backend field defaults to the
page's own origin.

**(b) Hosted on another origin** — your own site, a static bucket, an intranet
page. Copy the single file there, then either type the backend URL into the
field (it is remembered in `localStorage`) or link it directly:

```
https://your-site.example/embed.html?api=https://your-app.fly.dev
```

This needs the server to allow that origin — see CORS below.

**(c) Saved to disk and opened as `file://`.** Supported, but only with an
explicit server-side opt-in, and there is a real reason to think twice — see
"The `file://` case".

### CORS

Configurable, **default closed**. With no configuration the middleware in
`server/cors.js` is a *no-op*: not one CORS header is emitted, `OPTIONS` is
not intercepted, and the API is same-origin only — exactly as it behaved
before this existed. Nothing about an existing deployment changes until you
opt in.

```bash
# Comma-separated exact origins. Anything not listed is not allowed.
CORS_ALLOWED_ORIGINS=https://your-site.example,https://staging.your-site.example
```

Rules the implementation holds to, and why:

- **Never `Access-Control-Allow-Origin: *`.** `/api/chat` spends real upstream
  quota on a shared free-tier router; a wildcard means every page on the
  internet can spend it. Exact string matching only — no suffix matching, no
  regex, so `https://evil-your-site.example` cannot pass as
  `https://your-site.example`.
- **Never `Access-Control-Allow-Credentials`.** The app uses no cookies and no
  auth header, so echoing credentials back would add risk and buy nothing.
- **`Vary: Origin`** on every response the middleware touches, so a shared
  cache cannot hand an allowed origin's headers to a disallowed one.
- **Preflight is answered before the body parser and before the rate
  limiters**, so an `OPTIONS` never costs a request from anyone's bucket. An
  allowed preflight gets `204`; a disallowed one gets an explicit `403
  cors_origin_not_allowed`, so `curl -X OPTIONS -H 'Origin: …'` gives you a
  diagnosis instead of a riddle.
- **`Retry-After`, `X-RateLimit-Limit` and `X-RateLimit-Remaining` are
  exposed**, so a cross-origin page can say "try again in 12s" rather than a
  bare 429.
- Only `/api/` is guarded. The static page is public anyway.
- Entries that are not absolute `http(s)` origins are dropped with a warning
  at boot rather than silently, and the server logs its cross-origin posture
  ("closed" or the allowlist) on startup.

### The `file://` case

A page opened straight off disk sends `Origin: null`. So does a sandboxed
iframe, a `data:` URL, and a redirect chain that lost its origin. **Allowing
`null` therefore does not mean "allow my laptop" — it means allowing every
opaque origin on the internet to spend this deployment's quota.** Any local
HTML file the user opens, and any sandboxed frame on any page they visit, can
call your `/api/chat`.

It is supported, because "save the file and open it" is a genuinely useful way
to hand someone the council, but it is your call and never implied:

```bash
# Opt-in. Off by default. Read the paragraph above first.
CORS_ALLOW_NULL_ORIGIN=true
```

Listing the literal string `null` in `CORS_ALLOWED_ORIGINS` does **not** enable
it — that entry is rejected on purpose, so the dangerous case cannot be turned
on by something that looks like an ordinary allowlist entry.

If your deployment's quota matters to you, host the page on a real origin
(case (b)) instead. The page itself says so when a `file://` load is blocked.

### Error messages

The failure modes are named specifically, because the fixes are completely
different and a generic "request failed" costs hours:

| What happened | What the page says |
| --- | --- |
| Origin not in the allowlist | "Blocked by the browser (CORS), not by the server being down", with the exact `CORS_ALLOWED_ORIGINS=…` line to add |
| `file://` page, no null opt-in | the same, plus what `CORS_ALLOW_NULL_ORIGIN` actually allows |
| Nothing listening | "Could not reach the backend" |
| `429` | "Too many council runs — try again in Ns", read from `Retry-After` |
| `503 not_configured` | "up but has no router configured — an operator has to set those" |
| `404` | "No YanaLLM API at that URL" |

A blocked cross-origin fetch and a dead backend are indistinguishable in JS —
both are a `TypeError` with no status, no headers and no body. The page tells
them apart by re-issuing the probe with `mode: 'no-cors'`: that request is sent
regardless of CORS policy and resolves iff something answered on the wire, so
reachable-but-rejected is a CORS problem and unreachable is a connectivity one.

### Backend URL validation

`https` anywhere, or `http` on loopback only (`localhost`, `127.0.0.1`, `::1`)
— plaintext on the open internet would send the question and the answer in the
clear. URL credentials are refused. Path, query and hash are **discarded**: only
the origin is kept, and only `${origin}/api/...` is ever fetched. That last rule
is the load-bearing one — it is what stops the page from being usable as a
generic request proxy.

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
- The AI-writing screen is a heuristic with no validated false-positive
  rate. It flags formal, technical and non-native English writing for reasons
  unrelated to authorship, and it says nothing about what any third-party
  detector would report. See "Read this before you read a number" above.
- This is a reusable engine/starting point, not a finished product on its
  own — it needs a domain layered on top (see "Adapting this to a specific
  project" above) to be useful for an end user.

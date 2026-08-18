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
| `GET /api/config` | `{ agentCount, configured, maxMessageChars, maxImagePromptChars, modes, codeLanguages, vision: { maxImageEdge, maxImageBytes, maxTotalImageBytes, maxImages, acceptedTypes } }` for the UI. |
| `POST /api/chat` | `{ "message": "…" }` plus any optional field — `mode`/`language` ([Code mode](#code-mode)), `images` ([Vision](#vision-images)) → a `text/event-stream` of `status` / `vision` / `agent` / `result` / `error` events. |
| `POST /api/image` | `{ "prompt": "…" }` → `{ ok, dataUrl, mimeType, bytes, model, latencyMs }`. Plain JSON, not SSE — see [Image generation](#image-generation). |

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
| 413 | `message_too_long` | over `MAX_MESSAGE_CHARS` (default 4000) |
| 413 | `body_too_large` | over `JSON_BODY_LIMIT` (default 6mb) |
| 400 | `invalid_images` | `images` present but not an array |
| 400 | `invalid_image` | an entry isn't a base64 `data:` URL (remote URLs are refused outright) |
| 415 | `unsupported_image_type` | not PNG / JPEG / WebP / GIF |
| 413 | `too_many_images` | over `MAX_IMAGES_PER_MESSAGE` (4) |
| 413 | `image_too_large` | one image over `MAX_IMAGE_BYTES` (~1.2 MB decoded) |
| 413 | `images_too_large` | all images over `MAX_TOTAL_IMAGE_BYTES` (~3 MB decoded) |
| 422 | `no_vision_models` | the message has images and **no** configured council model can accept them |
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

## Tests

```bash
npm test            # generate-agents self-test + vitest unit tests
npm run test:unit
npm run test:watch
```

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
request), and `/api/chat`'s request
validation. They never touch the network.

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

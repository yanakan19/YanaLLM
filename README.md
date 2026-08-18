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
| `GET /api/config` | `{ agentCount, configured, maxMessageChars }` for the UI. |
| `POST /api/chat` | `{ "message": "…" }` → a `text/event-stream` of `status` / `agent` / `result` / `error` events. |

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
validation. They never touch the network.

The Workspaces & Skills feature adds `tests/workspaceGitUrl.test.js` (every
rejected transport, argument-injection and SSRF shape), `workspaceArchive`
(zip-slip against real hand-built archives, symlink refusal, zip-bomb caps),
`workspaceIndex` (exclude/binary filtering and retrieval relevance on a
fixture tree, plus context-budget truncation), `workspaceRegistry` (TTL and
eviction on an injected clock), `workspaceSkills` (the store → list → use
path with the council mocked) and `workspaceEndpoints`. These never touch the
network either — the one thing they cannot cover offline is a real `git
clone`, which was verified separately by hand.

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

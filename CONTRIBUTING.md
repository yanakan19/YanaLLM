# Contributing

This is a small, deliberately thin engine. The bar for changes is
"does it stay generic?" — domain-specific logic belongs in the project
built on top of it, not here.

## Getting set up

```bash
npm install
cp .env.example .env   # fill in FREELLMAPI_BASE_URL / FREELLMAPI_API_KEY
npm start              # http://localhost:4000
npm run dev            # same, with --watch
```

You don't need a working FreeLLMAPI router to run the tests — every test
stubs the network. You do need one to exercise `/api/chat` for real.

## Tests

```bash
npm test          # generate-agents self-test + vitest unit tests
npm run test:unit # vitest only
npm run test:watch
```

### End-to-end (`npm run test:e2e`)

A Playwright suite that boots the real app against a stub FreeLLMAPI router
and drives the real front end in a real browser — the first thing that has
ever executed `public/app.js`. It also exercises the browser web transport
against a local fixture (a JS-rendered page and an in-page SSRF attempt).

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

CI runs `npm test` on Node 20 and 22 for every push and pull request
(`.github/workflows/ci.yml`). Please add tests with behaviour changes —
`tests/` mirrors `server/`, and the existing files show the patterns:
`vi.mock` for the FreeLLMAPI client, a stubbed global `fetch` for the
client's own tests, an injected clock for the rate limiter.

Anything touching `/api/chat` should also be exercised by hand at least
once (`curl -N -XPOST localhost:4000/api/chat -H 'content-type:
application/json' -d '{"message":"hi"}'`) — SSE bugs hide from unit
tests.

## What belongs where

| File | Responsibility |
| --- | --- |
| `server/index.js` | HTTP surface: validation, limits, SSE plumbing. No council logic. |
| `server/council.js` | Fan-out, event emission, orchestration. No HTTP, no scoring maths. |
| `server/scoring.js` | Pure, deterministic, domain-agnostic scoring. No I/O. |
| `server/freellmapiClient.js` | The only file that talks to the router. Never throws. |
| `server/rateLimit.js` | In-memory fixed-window limiter. |
| `scripts/generate-agents.mjs` | Builds `server/config/agents.json` from `GET /v1/models`. |

Keep `scoring.js` free of topic vocabulary and free of I/O — its whole
value is being deterministic and reusable. If you need domain scoring,
add a criterion in *your* fork/copy, as the README describes.

## Style

- ES modules, Node 20+, no build step, no transpiler.
- No new runtime dependencies without a clear reason — dev dependencies
  are cheaper, runtime ones are a maintenance and supply-chain cost.
- Comments should explain *why*, not restate the code.
- `callAgentModel()`'s return shape (`ok`, `model`, `content`, `error`)
  is a public contract — add optional fields, don't change existing ones.

## Pull requests

- One logical change per PR, with a message that says what and why.
- Green CI before review.
- Don't commit `.env`, keys, or a regenerated `agents.json` that only
  matches your own router.

## Security

Don't open a public issue for anything sensitive — report it privately
to the repository owner instead.

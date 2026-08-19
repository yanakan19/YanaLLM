# Conversation memory

Persistent, multi-turn conversations for the council — the plan, the decisions,
and the reasoning behind them. Written before the feature was built.

## 1. The hard problem: whose history is it?

The winner changes between turns. Turn 1 may be won by Agent 9 (a Gemini
model), turn 2 by Agent 3 (a Mistral model). So "what does each of the 28
agents see on turn 3?" has three non-equivalent answers.

**(a) Canonical shared transcript, impersonated.** Every agent gets
`[user 1, winner 1, user 2, winner 2, …]` as ordinary `assistant` messages.
All 28 stay in sync with what the user read. But every model is told "you said
X" about words 27 of them did not write. Models routinely reason from their own
prior turns ("as I said above, I prefer…"), and asserting authorship that never
happened is a lie the panel can act on — it also invites a model to defend a
position it never held, which corrupts the very thing scoring measures.

**(b) Per-agent private history.** Each agent sees only its own prior answers.
Faithful, but wrong for this product: the 28 diverge into 28 private
conversations, and the user's follow-up ("make that shorter") refers to the one
answer they actually read — the winner — which 27 agents never produced and
cannot see. It also multiplies storage by 28 and makes the transcript
unshowable in the UI. Rejected.

**(c) Canonical shared transcript, framed honestly.** ← **CHOSEN**

The same shared canonical history as (a), but delivered as *context*, not as
impersonated `assistant` turns: one system-role block titled
"Conversation so far", in which prior answers are labelled

```
Assistant (the council's answer, chosen from the panel — not necessarily yours):
```

Every agent sees exactly the conversation the user saw, so follow-ups resolve
against the text the user actually read; and no model is told it wrote
something it did not. The framing costs about 40 tokens and buys correctness.

This also matches the owner's requirement that memory be "universally synced
across all the utilised models" — one history, one source of truth, identical
for every panel member and identical to what is rendered in the browser.

**Wire shape.** History is a *contribution* to
`server/contextAssembly.js`, not a change to `runCouncil`'s message array. The
council still sends `[system, system(extraContext), user]`. That is deliberate:
one place composes everything that lands in the prompt, so memory cannot
silently displace an attached PDF the way five features nearly displaced each
other before `contextAssembly.js` existed.

## 2. Budget and priority

History gets its **own reserved budget**, `HISTORY_BUDGET_CHARS` (default
**6000**), which is *not* taken from `CONTEXT_BUDGET_CHARS` (24 000) and does
not compete with attachments/workspace/web.

Why reserved rather than shared:

- A large attached PDF must not erase the conversation, and the conversation
  must not erase the PDF. Under a shared pool with fair-share splitting, a
  10-turn history would take half the budget from an attachment that *is* the
  question.
- History is the only contribution whose size grows with time rather than with
  what the user did this turn. Left in the shared pool it would slowly starve
  every other source as a conversation gets longer, with no user-visible cause.

Mechanically: `assembleCouncilContext` gains a `reservedBudgets` option;
a source named there is truncated against its own allowance and excluded from
the shared pool's arithmetic. History is aliased into the `code` priority slot
(`PRIORITY_ALIASES`) so it renders near the top of the context, immediately
after any mode directive and before the material — the frame first, then the
evidence. `SOURCE_PRIORITY` itself is untouched, as its comment demands.

Ceiling on total prompt growth: ~6 000 chars ≈ **1 500 tokens**, regardless of
conversation length. That is the single most important number in this design.

## 3. Truncation policy

In order, cheapest first:

1. **Per-message cap.** Each stored turn is rendered into the transcript at up
   to `HISTORY_MESSAGE_CHARS` (default 1200) characters; longer ones are cut at
   the *end* with `[… turn truncated]`. Answers are long, questions are short,
   so this alone usually fits a 10-turn conversation.
2. **Drop oldest whole turns.** Newest-first packing: the most recent turns are
   guaranteed present, older ones fall off the front until the block fits.
   A `[… N earlier turns omitted]` marker replaces them, so the model knows the
   conversation did not begin where the transcript does.
3. **Hard stop.** `HISTORY_MAX_TURNS` (default 20) is an absolute cap even if
   the characters would fit.

**No summarisation call, deliberately.** Summarising older turns costs one more
upstream call per turn on a free tier that is already spending 28 per question,
and it introduces a second, unranked model whose paraphrase silently becomes
the canonical record. Recency-weighted truncation is predictable, free and
reversible. The store keeps the full text, so a summariser can be added later
without a migration.

## 4. Context windows

The panel's windows differ by an order of magnitude. The 6 000-char reservation
is chosen so that prompt + history + material stays within a **~8k-token**
window in the ordinary case, which is the smallest window on the current panel.

When an agent's window still cannot hold the request, it fails exactly as it
does today: `callAgentModel` returns `ok: false`, the failure is counted, and
the council ranks whoever survived (it needs one). Failures are already
surfaced per agent in the UI and are now also **persisted per turn**, so a
model that starts failing only on long conversations becomes visible in the
Usage view instead of being folklore. No pre-emptive per-model window filtering
is done: the router does not publish context sizes reliably, and guessing would
silently shrink the panel.

## 5. Token cost — concretely

Per turn the prompt is sent to ~28 models. Take a plain question of ~30 tokens
plus a ~40-token system prompt:

| | prompt tokens per model | × 28 agents |
|---|---|---|
| single question, no memory | ~70 | ~2 000 |
| turn 2 (1 prior exchange ≈ 350 tok) | ~420 | ~11 800 |
| turn 5 (~4 exchanges, ~1 300 tok) | ~1 370 | ~38 400 |
| turn 10 (history at the 1 500-tok cap) | ~1 570 | ~44 000 |

A 10-turn conversation costs roughly **280 000 prompt tokens** across the panel,
versus ~20 000 for ten unrelated one-shot questions — about **14×**. The cap is
what stops that from being unbounded: past turn ~8 the per-turn cost is flat,
because history stops growing. Output tokens are unchanged.

Practical consequence for a free tier: memory is on by default for a
conversation, but a user who does not need it simply starts a new chat, and a
request with no `conversationId` costs exactly what it costs today.

## 6. What is stored

Three tables (schema and migrations in `server/store/db.js`, all SQL in
`server/store/conversations.js`):

- `conversations` — id, title, created_at, updated_at.
- `messages` — conversation_id, turn index, role (`user` | `assistant`),
  content, created_at. The assistant row is the **winning answer only**.
- `runs` — one row per council turn: agent count, responded/failed counts, the
  failure-code breakdown, the winning agent number, the **scoring matrix** as
  JSON, and the mode flags (mode, language, notes format, screen, web,
  workspace/skill ids, attachment names).

**Losing answers are not stored.** The matrix (agent number, rank, per-criterion
scores) is small and is what the Usage view and any future analysis need; 27
full answers per turn is roughly 50–100 kB per turn and would dominate the
volume within days for information nobody reads. The matrix keeps the
interesting part.

## 7. Attachments, workspaces and skills across turns

Uploads are in-memory with a TTL and workspaces/skills are in-memory by design
(see the note in `server/index.js`) — none of them survives a redeploy, so
replaying their *content* on a later turn is not possible and pretending
otherwise would be worse than saying nothing.

What happens instead: the transcript records what was present, e.g.
`[the user attached: notes.pdf, spec.docx]` on that user turn. The models know
a document existed and was discussed; if the user asks about it again they must
re-attach it, and the UI says so. Workspace/skill selection is *not* sticky
across turns — it is re-sent by the client each turn, unchanged from today.

## 8. Storage engine and survival

`node:sqlite` (`DatabaseSync`), built in from Node 22.5 — **no new dependency**.
The project commits to Node 22: `engines.node` is `>=22`, the Dockerfile base
moves from `node:20-slim` to `node:22-slim`, and the CI matrix drops its Node
20 entry in the same commit so nothing is left red. `better-sqlite3` was
rejected: it is a native module that needs a toolchain in the image and buys
nothing here.

Because Node >= 22 guarantees `node:sqlite`, there are exactly **two** modes,
chosen at boot and logged:

1. `file` — `${DATA_DIR}/council.db` on the Fly volume (`DATA_DIR=/data`).
   Conversations survive a redeploy.
2. `memory` — `DATA_DIR` unset or unwritable (local dev, tests, a machine whose
   volume did not mount): an in-process SQLite database. Everything works;
   nothing survives a restart, and the boot log says so.

There is deliberately no third "disabled" mode: an app that boots but whose
conversations mysteriously do not save is worse than either honest state. And
never a crash — an app that will not boot because a volume is missing is worse
than an app that forgets.

One operational trap is handled explicitly: the image runs as the unprivileged
`node` user and a new Fly volume is root-owned, so a first deploy would fall
back to memory mode. The store detects that, logs it at error level, and prints
the exact `chown` to run.

**Migrations** are a versioned, idempotent list run inside a transaction
against `PRAGMA user_version`. Each step is `CREATE TABLE IF NOT EXISTS` /
additive `ALTER TABLE`; no step ever drops or rewrites user data. A redeploy
against an existing database runs only the steps above its current version.
Tested by constructing a v1 database, then opening it with the current code.

## 9. API

- `POST /api/conversations` → `{ id, title, … }`
- `GET  /api/conversations` → newest first, with message counts
- `GET  /api/conversations/:id` → conversation + messages + run metadata
- `PATCH /api/conversations/:id` → rename
- `DELETE /api/conversations/:id`
- `GET /api/conversations/:id/export?format=md|txt|json` (also available
  client-side; the endpoint exists so a conversation can be exported without
  the UI)
- `POST /api/chat` accepts an optional `conversationId`.

**Absent-key convention holds.** A request without `conversationId` behaves
*exactly* as today: no history, nothing written, no conversation created. That
keeps every existing test and the standalone client working unchanged. The UI
creates a conversation explicitly on the first send of a new chat, so the
"which id am I in?" question always has an answer the client chose.

Titles are derived from the first message: first 60 characters, on a word
boundary. No model call — a title is not worth a council run, and a single
cheap call would be an unranked model writing into the record.

## 10. UI

A left sidebar (`public/sidebar.js`, its own global like `settings.js`):
new chat, list, select, rename, delete, export. At its foot an account row with
a "…" menu containing **Settings** (which opens the *existing*
`#settings-dialog` — `settings.js` stays the one settings system) and
**Usage** (a real view built from the `runs` table: runs, agent success/failure
rates, mode usage). The Usage page states plainly that the router's real quota
is not visible to this app; no fabricated gauge.

Mobile: below 860px the sidebar is an off-canvas drawer behind a ☰ button, and
the `100dvh` flex column is untouched.

Export reuses `downloadBlob` in `public/app.js` (promoted to
`window.YanaDownload`) rather than a third download helper.

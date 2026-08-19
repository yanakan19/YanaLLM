/**
 * Conversation store: the only module that touches SQL.
 *
 * Everything above this speaks in plain objects, so the route layer never has
 * to know whether the database is a file on a Fly volume, an in-process
 * SQLite, or absent entirely. `createConversationStore()` always returns an
 * object with the same methods, and the only difference the caller can see is
 * `store.mode`: 'file' (a volume — survives restarts) or 'memory' (dev, tests
 * — works identically until the process ends). There is no third, disabled
 * mode: Node >= 22 guarantees node:sqlite, so an app that boots always has a
 * working store.
 */

import { randomUUID } from 'node:crypto';
import { openDatabase } from './db.js';

/** Titles are derived, never model-written. See docs/MEMORY.md §9. */
export const MAX_TITLE_CHARS = 60;

export function deriveTitle(message) {
  const text = String(message ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return 'New chat';
  if (text.length <= MAX_TITLE_CHARS) return text;
  const cut = text.slice(0, MAX_TITLE_CHARS);
  const space = cut.lastIndexOf(' ');
  // Cut on a word boundary when there is one worth using, so a title reads as
  // words rather than as a severed token.
  return `${(space > MAX_TITLE_CHARS * 0.5 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

const parseJson = (value, fallback = null) => {
  if (value === null || value === undefined) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
};

function rowToConversation(row) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.message_count === undefined ? {} : { messageCount: row.message_count }),
  };
}

function rowToMessage(row) {
  return {
    id: row.id,
    turn: row.turn,
    role: row.role,
    content: row.content,
    createdAt: row.created_at,
    ...(row.meta ? { meta: parseJson(row.meta, undefined) } : {}),
  };
}

function rowToRun(row) {
  return {
    turn: row.turn,
    createdAt: row.created_at,
    mode: row.mode,
    ok: Boolean(row.ok),
    agentCount: row.agent_count,
    respondedCount: row.responded_count,
    failedCount: row.failed_count,
    ...(row.winner_agent === null ? {} : { winnerAgent: row.winner_agent }),
    failureCounts: parseJson(row.failure_counts, {}) ?? {},
    matrix: parseJson(row.matrix, []) ?? [],
    flags: parseJson(row.flags, {}) ?? {},
  };
}

/**
 * @param {{dataDir?: string|null, sqlite?: object|null, logger?: object, db?: object}} [options]
 */
export function createConversationStore(options = {}) {
  const opened = options.db ? { db: options.db, mode: 'file', path: null } : openDatabase(options);
  const db = opened.db;
  const now = () => Date.now();

  const touch = db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?');

  const store = {
    mode: opened.mode,
    path: opened.path,
    reason: opened.reason,

    create({ id = randomUUID(), title = 'New chat' } = {}) {
      const t = now();
      db.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(
        id,
        String(title).slice(0, 200),
        t,
        t,
      );
      return { conversation: { id, title, createdAt: t, updatedAt: t, messageCount: 0 } };
    },

    list({ limit = 200 } = {}) {
      return db
        .prepare(
          `SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count
             FROM conversations c ORDER BY c.updated_at DESC LIMIT ?`,
        )
        .all(limit)
        .map(rowToConversation);
    },

    get(id, { includeRuns = true } = {}) {
      const row = db
        .prepare(
          `SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count
             FROM conversations c WHERE c.id = ?`,
        )
        .get(id);
      if (!row) return null;
      const messages = db
        .prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY turn, id')
        .all(id)
        .map(rowToMessage);
      const runs = includeRuns
        ? db.prepare('SELECT * FROM runs WHERE conversation_id = ? ORDER BY turn').all(id).map(rowToRun)
        : undefined;
      return { ...rowToConversation(row), messages, ...(runs ? { runs } : {}) };
    },

    rename(id, title) {
      const clean = String(title ?? '').trim().slice(0, 200);
      if (!clean) return { ok: false, error: 'empty_title' };
      const res = db.prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?').run(clean, now(), id);
      return { ok: res.changes > 0, title: clean };
    },

    remove(id) {
      // No ON DELETE CASCADE: the child rows are deleted explicitly so the
      // behaviour does not depend on a pragma that a future connection might
      // not set.
      db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(id);
      db.prepare('DELETE FROM runs WHERE conversation_id = ?').run(id);
      const res = db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
      return { ok: res.changes > 0 };
    },

    /** The next turn index for a conversation (0-based, one per user message). */
    nextTurn(id) {
      const row = db.prepare('SELECT MAX(turn) AS t FROM messages WHERE conversation_id = ?').get(id);
      const max = row?.t;
      return max === null || max === undefined ? 0 : Number(max) + 1;
    },

    appendMessage({ conversationId, turn, role, content, meta }) {
      const t = now();
      db.prepare(
        'INSERT INTO messages (conversation_id, turn, role, content, meta, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(conversationId, turn, role, String(content ?? ''), meta ? JSON.stringify(meta) : null, t);
      touch.run(t, conversationId);
      return { ok: true, createdAt: t };
    },

    recordRun({ conversationId, turn, mode = 'chat', ok = true, result = {}, flags = {} }) {
      db.prepare(
        `INSERT INTO runs (conversation_id, turn, created_at, mode, ok, agent_count, responded_count,
                           failed_count, winner_agent, failure_counts, matrix, flags)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        conversationId,
        turn,
        now(),
        mode,
        ok ? 1 : 0,
        Number(result.agentCount ?? 0),
        Number(result.respondedCount ?? 0),
        Number(result.failedCount ?? 0),
        result.winner?.agentNumber ?? null,
        JSON.stringify(result.failureCounts ?? {}),
        // Scores only — never the losing ANSWERS. docs/MEMORY.md §6.
        JSON.stringify(
          (result.matrix ?? []).map((m) => ({
            agentNumber: m.agentNumber,
            rank: m.rank,
            total: m.total,
            ...(m.criteriaScores ? { criteriaScores: m.criteriaScores } : {}),
          })),
        ),
        JSON.stringify(flags ?? {}),
      );
      return { ok: true };
    },

    /**
     * The canonical shared transcript, oldest first, as
     * `[{ role, content, meta }]`. This is what every agent sees — see
     * server/history.js for how it is rendered and truncated.
     */
    history(conversationId, { maxTurns = 200 } = {}) {
      const rows = db
        .prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY turn, id')
        .all(conversationId)
        .map(rowToMessage);
      if (rows.length === 0) return rows;
      // Coarse cut here (whole turns, newest kept), fine truncation in
      // server/history.js, which is where the character budget lives.
      const lastTurn = rows[rows.length - 1].turn;
      const floor = Math.max(0, lastTurn - maxTurns + 1);
      return rows.filter((m) => m.turn >= floor);
    },

    /**
     * Everything the Usage view can HONESTLY say, all of it measured from the
     * runs we actually performed. Nothing here is a quota estimate: this app
     * cannot see the router's quotas, and the page says so.
     */
    usage() {
      const conversations = db.prepare('SELECT COUNT(*) AS n FROM conversations').get()?.n ?? 0;
      const runRows = db.prepare('SELECT * FROM runs').all();
      const modes = {};
      const agents = new Map();
      let responded = 0;
      let failed = 0;
      const failureCounts = {};
      for (const row of runRows) {
        modes[row.mode] = (modes[row.mode] ?? 0) + 1;
        responded += row.responded_count;
        failed += row.failed_count;
        for (const [code, n] of Object.entries(parseJson(row.failure_counts, {}) ?? {})) {
          failureCounts[code] = (failureCounts[code] ?? 0) + n;
        }
        for (const entry of parseJson(row.matrix, []) ?? []) {
          const a = agents.get(entry.agentNumber) ?? { agentNumber: entry.agentNumber, answered: 0, wins: 0 };
          a.answered += 1;
          if (entry.rank === 1) a.wins += 1;
          agents.set(entry.agentNumber, a);
        }
        const flags = parseJson(row.flags, {}) ?? {};
        for (const [key, value] of Object.entries(flags)) {
          if (value === true) modes[key] = (modes[key] ?? 0) + 1;
        }
      }
      return {
        enabled: true,
        storage: { mode: opened.mode, persistent: opened.mode === 'file' },
        conversations,
        runs: runRows.length,
        messages: db.prepare('SELECT COUNT(*) AS n FROM messages').get()?.n ?? 0,
        agentResponses: responded,
        agentFailures: failed,
        failureCounts,
        modes,
        agents: [...agents.values()].sort((a, b) => b.wins - a.wins || a.agentNumber - b.agentNumber),
      };
    },

    close() {
      try {
        db.close();
      } catch {
        /* already closed */
      }
    },
  };

  return store;
}

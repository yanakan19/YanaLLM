// The persistence layer: migrations (including against a database created by
// an OLDER schema), survival across a simulated restart, CRUD, and the run
// metadata the Usage view is built from.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrate, openDatabase, MIGRATIONS, SCHEMA_VERSION } from '../server/store/db.js';
import { createConversationStore, deriveTitle } from '../server/store/conversations.js';

let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'council-store-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const silent = { log() {}, warn() {}, error() {} };

describe('migrations', () => {
  it('brings a fresh database to the current version', () => {
    const db = new DatabaseSync(':memory:');
    const result = migrate(db);
    expect(result.from).toBe(0);
    expect(result.to).toBe(SCHEMA_VERSION);
    expect(result.applied.length).toBe(MIGRATIONS.length);
  });

  it('is idempotent — a second run applies nothing', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const again = migrate(db);
    expect(again.applied).toEqual([]);
    expect(again.to).toBe(SCHEMA_VERSION);
  });

  it('upgrades a database created by an older schema version WITHOUT losing data', () => {
    // A v0 database: the tables exist (as migration 1 would create them) but
    // user_version was never stamped — the shape a pre-migration-runner deploy
    // would leave behind. The point of the test is that data written before
    // the upgrade is still there afterwards.
    const file = path.join(dir, 'council.db');
    const old = new DatabaseSync(file);
    for (const sql of MIGRATIONS[0].statements) old.exec(sql);
    old.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(
      'old-1',
      'Written by the previous version',
      1,
      1,
    );
    old.close();

    const opened = openDatabase({ dataDir: dir, logger: silent });
    expect(opened.mode).toBe('file');
    expect(opened.migration.from).toBe(0);
    expect(opened.migration.to).toBe(SCHEMA_VERSION);
    const row = opened.db.prepare('SELECT * FROM conversations WHERE id = ?').get('old-1');
    expect(row.title).toBe('Written by the previous version');
    opened.db.close();
  });
});

describe('storage modes', () => {
  it('uses file mode when DATA_DIR is writable', () => {
    const opened = openDatabase({ dataDir: dir, logger: silent });
    expect(opened.mode).toBe('file');
    expect(fs.existsSync(path.join(dir, 'council.db'))).toBe(true);
    opened.db.close();
  });

  it('falls back to in-memory rather than crashing when there is no DATA_DIR', () => {
    const opened = openDatabase({ dataDir: null, logger: silent });
    expect(opened.mode).toBe('memory');
    expect(opened.reason).toBe('no_data_dir');
    opened.db.close();
  });

  it('falls back to in-memory when DATA_DIR cannot be created', () => {
    // A FILE where the directory should be: mkdir fails, and the app must
    // still boot.
    const blocked = path.join(dir, 'not-a-dir');
    fs.writeFileSync(blocked, 'x');
    const opened = openDatabase({ dataDir: path.join(blocked, 'data'), logger: silent });
    expect(opened.mode).toBe('memory');
    opened.db.close();
  });
});

describe('persistence across a restart', () => {
  it('survives closing and reopening the store', () => {
    const first = createConversationStore({ dataDir: dir, logger: silent });
    const { conversation } = first.create({ title: 'Kept' });
    first.appendMessage({ conversationId: conversation.id, turn: 0, role: 'user', content: 'first question' });
    first.appendMessage({ conversationId: conversation.id, turn: 0, role: 'assistant', content: 'first answer' });
    first.recordRun({
      conversationId: conversation.id,
      turn: 0,
      result: {
        agentCount: 3,
        respondedCount: 2,
        failedCount: 1,
        failureCounts: { timeout: 1 },
        winner: { agentNumber: 2 },
        matrix: [{ agentNumber: 2, rank: 1, total: 9 }],
      },
      flags: { web: true },
    });
    first.close();

    // The simulated restart: a brand-new process would open the same file.
    const second = createConversationStore({ dataDir: dir, logger: silent });
    const loaded = second.get(conversation.id);
    expect(loaded.title).toBe('Kept');
    expect(loaded.messages.map((m) => m.content)).toEqual(['first question', 'first answer']);
    expect(loaded.runs[0].winnerAgent).toBe(2);
    expect(loaded.runs[0].failureCounts).toEqual({ timeout: 1 });
    expect(loaded.runs[0].flags).toEqual({ web: true });
    second.close();
  });

  it('does NOT survive in memory mode — and says so', () => {
    const first = createConversationStore({ dataDir: null, logger: silent });
    expect(first.mode).toBe('memory');
    const { conversation } = first.create({ title: 'Ephemeral' });
    first.close();
    const second = createConversationStore({ dataDir: null, logger: silent });
    expect(second.get(conversation.id)).toBeNull();
    second.close();
  });
});

describe('CRUD and turn bookkeeping', () => {
  let store;
  beforeEach(() => {
    store = createConversationStore({ dataDir: null, logger: silent });
  });
  afterEach(() => store.close());

  it('lists newest-updated first with message counts', () => {
    const a = store.create({ title: 'A' }).conversation;
    const b = store.create({ title: 'B' }).conversation;
    store.appendMessage({ conversationId: a.id, turn: 0, role: 'user', content: 'hi' });
    const list = store.list();
    expect(list[0].id).toBe(a.id);
    expect(list[0].messageCount).toBe(1);
    expect(list.find((c) => c.id === b.id).messageCount).toBe(0);
  });

  it('numbers turns from zero, one per user message', () => {
    const c = store.create().conversation;
    expect(store.nextTurn(c.id)).toBe(0);
    store.appendMessage({ conversationId: c.id, turn: 0, role: 'user', content: 'q' });
    store.appendMessage({ conversationId: c.id, turn: 0, role: 'assistant', content: 'a' });
    expect(store.nextTurn(c.id)).toBe(1);
  });

  it('renames and deletes, taking messages and runs with it', () => {
    const c = store.create().conversation;
    store.appendMessage({ conversationId: c.id, turn: 0, role: 'user', content: 'q' });
    store.recordRun({ conversationId: c.id, turn: 0, result: {} });
    expect(store.rename(c.id, 'Renamed').ok).toBe(true);
    expect(store.get(c.id).title).toBe('Renamed');
    expect(store.remove(c.id).ok).toBe(true);
    expect(store.get(c.id)).toBeNull();
    expect(store.history(c.id)).toEqual([]);
  });

  it('reports missing conversations rather than throwing', () => {
    expect(store.get('nope')).toBeNull();
    expect(store.rename('nope', 'x').ok).toBe(false);
    expect(store.remove('nope').ok).toBe(false);
  });

  it('stores the scoring matrix but never the losing answers', () => {
    const c = store.create().conversation;
    store.recordRun({
      conversationId: c.id,
      turn: 0,
      result: {
        matrix: [
          { agentNumber: 1, rank: 1, total: 10, content: 'winning text', criteriaScores: { depth: 5 } },
          { agentNumber: 2, rank: 2, total: 8, content: 'losing text' },
        ],
        winner: { agentNumber: 1 },
      },
    });
    const stored = JSON.stringify(store.get(c.id).runs[0].matrix);
    expect(stored).toContain('criteriaScores');
    expect(stored).not.toContain('losing text');
    expect(stored).not.toContain('winning text');
  });

  it('summarises usage from the runs it recorded, and never invents a quota', () => {
    const c = store.create().conversation;
    store.recordRun({
      conversationId: c.id,
      turn: 0,
      mode: 'code',
      result: {
        agentCount: 3,
        respondedCount: 2,
        failedCount: 1,
        failureCounts: { timeout: 1 },
        winner: { agentNumber: 1 },
        matrix: [
          { agentNumber: 1, rank: 1 },
          { agentNumber: 2, rank: 2 },
        ],
      },
      flags: { web: true },
    });
    const usage = store.usage();
    expect(usage.runs).toBe(1);
    expect(usage.agentResponses).toBe(2);
    expect(usage.agentFailures).toBe(1);
    expect(usage.failureCounts).toEqual({ timeout: 1 });
    expect(usage.modes.code).toBe(1);
    expect(usage.modes.web).toBe(1);
    expect(usage.agents[0]).toMatchObject({ agentNumber: 1, wins: 1, answered: 1 });
    expect(usage.storage.persistent).toBe(false);
  });
});

describe('deriveTitle', () => {
  it('keeps a short message verbatim', () => {
    expect(deriveTitle('  What is a monad?  ')).toBe('What is a monad?');
  });
  it('cuts a long message on a word boundary', () => {
    const title = deriveTitle('a'.repeat(3) + ' ' + 'word '.repeat(40));
    expect(title.length).toBeLessThanOrEqual(62);
    expect(title.endsWith('…')).toBe(true);
    expect(title).not.toMatch(/ …$/);
  });
  it('falls back for an empty message', () => {
    expect(deriveTitle('')).toBe('New chat');
  });
});

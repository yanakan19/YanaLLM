/**
 * SQLite connection + versioned migrations for conversation memory.
 *
 * WHY node:sqlite. It is built into Node (>=22.5), so persistence costs this
 * project ZERO new dependencies and no native toolchain in the Docker image.
 * better-sqlite3 would be the alternative and buys nothing here: same API
 * shape, but a compiled addon that has to be rebuilt for the image.
 *
 * The project requires Node >= 22 (package.json `engines`, Dockerfile
 * `node:22-slim`, one CI matrix entry), so node:sqlite is GUARANTEED present.
 * There is deliberately no "SQLite missing" mode: an app that boots but whose
 * conversations mysteriously do not save is worse than either honest state.
 *
 * TWO MODES, decided at boot and logged — see docs/MEMORY.md §8:
 *
 *   file    DATA_DIR is set and writable → ${DATA_DIR}/council.db. This is the
 *           Fly volume; conversations survive a redeploy.
 *   memory  no DATA_DIR, or it cannot be written (local dev, tests, a machine
 *           whose volume failed to mount) → an in-process database. Everything
 *           works; nothing survives a restart, and the log says so.
 *
 * The distinction that matters operationally is exactly "is the volume there",
 * and the app never refuses to boot because it is not.
 */

import path from 'node:path';
import fs from 'node:fs';
import * as sqliteModule from 'node:sqlite';

/** Bumped by adding a migration below — never by editing an existing one. */
export const SCHEMA_VERSION = 1;

/**
 * Versioned, idempotent, additive. Each entry brings the database from
 * `version - 1` to `version` and is run inside one transaction with the
 * `user_version` bump, so a half-applied migration cannot exist.
 *
 * RULES, because a redeploy runs this against a database with real data in it:
 *   - never DROP, never rewrite a column, never DELETE;
 *   - new tables use CREATE TABLE IF NOT EXISTS;
 *   - new columns are added with ALTER TABLE ... ADD COLUMN and a default;
 *   - an existing entry is frozen once it has shipped. Add a new one instead.
 */
export const MIGRATIONS = [
  {
    version: 1,
    name: 'conversations, messages, runs',
    statements: [
      `CREATE TABLE IF NOT EXISTS conversations (
         id          TEXT PRIMARY KEY,
         title       TEXT NOT NULL DEFAULT '',
         created_at  INTEGER NOT NULL,
         updated_at  INTEGER NOT NULL
       )`,
      `CREATE TABLE IF NOT EXISTS messages (
         id              INTEGER PRIMARY KEY AUTOINCREMENT,
         conversation_id TEXT NOT NULL,
         turn            INTEGER NOT NULL,
         role            TEXT NOT NULL,
         content         TEXT NOT NULL,
         meta            TEXT,
         created_at      INTEGER NOT NULL
       )`,
      `CREATE INDEX IF NOT EXISTS messages_by_conversation
         ON messages (conversation_id, turn, id)`,
      // One row per council turn: what the panel did, not what it said.
      // The winning ANSWER lives in messages; the losing answers are
      // deliberately not stored (docs/MEMORY.md §6).
      `CREATE TABLE IF NOT EXISTS runs (
         id              INTEGER PRIMARY KEY AUTOINCREMENT,
         conversation_id TEXT NOT NULL,
         turn            INTEGER NOT NULL,
         created_at      INTEGER NOT NULL,
         mode            TEXT NOT NULL DEFAULT 'chat',
         ok              INTEGER NOT NULL DEFAULT 1,
         agent_count     INTEGER NOT NULL DEFAULT 0,
         responded_count INTEGER NOT NULL DEFAULT 0,
         failed_count    INTEGER NOT NULL DEFAULT 0,
         winner_agent    INTEGER,
         failure_counts  TEXT,
         matrix          TEXT,
         flags           TEXT
       )`,
      `CREATE INDEX IF NOT EXISTS runs_by_conversation
         ON runs (conversation_id, turn)`,
    ],
  },
];

/** The SQLite binding. Injectable so tests can drive migrations in isolation. */
export function loadSqlite() {
  return sqliteModule;
}

/**
 * Runs every migration above the database's current `user_version`.
 * Idempotent: running it twice is a no-op, which is exactly what a redeploy
 * against an existing volume does.
 *
 * @returns {{from: number, to: number, applied: string[]}}
 */
export function migrate(db) {
  const row = db.prepare('PRAGMA user_version').get();
  const from = Number(row?.user_version ?? 0);
  const applied = [];
  for (const migration of MIGRATIONS) {
    if (migration.version <= from) continue;
    db.exec('BEGIN');
    try {
      for (const sql of migration.statements) db.exec(sql);
      // PRAGMA does not accept a bound parameter, and the value is one of our
      // own integers — never user input.
      db.exec(`PRAGMA user_version = ${Number(migration.version)}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    applied.push(migration.name);
  }
  const to = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? from);
  return { from, to, applied };
}

/**
 * Opens the database according to DATA_DIR, migrates it, and reports which
 * mode it ended up in. Never throws: a storage problem downgrades the mode.
 *
 * @param {{dataDir?: string|null, sqlite?: object|null, logger?: object}} [options]
 * @returns {{db: object, mode: 'file'|'memory', path: string|null, reason?: string, migration?: object}}
 */
export function openDatabase({ dataDir = process.env.DATA_DIR, sqlite = loadSqlite(), logger = console } = {}) {
  let file = null;
  let reason;
  if (dataDir) {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.accessSync(dataDir, fs.constants.W_OK);
      file = path.join(dataDir, 'council.db');
    } catch (err) {
      reason = `data_dir_unwritable: ${err?.message ?? err}`;
      file = null;
      // Loud, and with the fix in it: the overwhelmingly likely cause on Fly
      // is a freshly created volume owned by root while this image runs as
      // the unprivileged `node` user. Forgetting every conversation because
      // of a chown, silently, would be a miserable thing to debug.
      logger.error?.(
        `[store] DATA_DIR ${dataDir} is not writable (${err?.message ?? err}). ` +
          'On Fly a new volume is root-owned and this image runs as `node`: run ' +
          `\`flyctl ssh console -C "chown -R node:node ${dataDir}"\` once, then restart the machine.`,
      );
    }
  } else {
    reason = 'no_data_dir';
  }

  const open = (target) => {
    const db = new sqlite.DatabaseSync(target);
    // WAL survives an ungraceful machine stop far better than the default,
    // which is the whole point of a volume on a platform that restarts you.
    try {
      db.exec('PRAGMA journal_mode = WAL');
    } catch {
      /* :memory: does not do WAL; not worth failing over */
    }
    db.exec('PRAGMA foreign_keys = ON');
    return db;
  };

  if (file) {
    try {
      const db = open(file);
      const migration = migrate(db);
      logger.log?.(
        `[store] conversation memory: file mode at ${file} (schema v${migration.to}` +
          `${migration.applied.length ? `, applied ${migration.applied.length} migration(s)` : ''}).`,
      );
      return { db, mode: 'file', path: file, migration };
    } catch (err) {
      reason = `open_failed: ${err?.message ?? err}`;
      logger.error?.(`[store] could not open ${file} — falling back to in-memory: ${err?.message ?? err}`);
    }
  }

  // In-memory is the fallback, never a failure: local dev and the test suite
  // run here, and a machine whose volume did not mount still serves chat.
  const db = open(':memory:');
  const migration = migrate(db);
  logger.warn?.(
    `[store] conversation memory: IN-MEMORY mode (${reason}) — conversations will NOT survive a restart. ` +
      'Set DATA_DIR to a writable directory (a Fly volume) to persist them.',
  );
  return { db, mode: 'memory', path: null, reason, migration };
}

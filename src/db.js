import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

const dbPath = process.env.DATABASE_URL || './data/signals.db';
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new Database(dbPath);

// WAL for concurrent reads, busy_timeout for lock waits, NORMAL sync is safe with WAL
db.pragma('journal_mode = WAL');      // concurrent reads while writing
db.pragma('busy_timeout = 5000');     // wait up to 5s on lock contention
db.pragma('synchronous = NORMAL');    // safe with WAL, better perf


// UNIQUE on idempotency_key already creates an implicit index
db.exec(`
CREATE TABLE IF NOT EXISTS signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  idempotency_key TEXT UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_created ON signals(user_id, created_at);
`);

// Simulated failures for testing retry logic
function maybeFail() {
  const rate = Number(process.env.DB_FAIL_RATE || 0);
  if (rate > 0 && Math.random() < rate) {
    const err = new Error('simulated_db_failure');
    err.code = 'SQLITE_BUSY';
    throw err;
  }
}

// Prepared statements
const stmtInsertOrIgnore = db.prepare(
  `INSERT OR IGNORE INTO signals (user_id, type, payload, idempotency_key, created_at)
   VALUES (?, ?, ?, ?, ?)`
);

const stmtInsert = db.prepare(
  `INSERT INTO signals (user_id, type, payload, idempotency_key, created_at)
   VALUES (?, ?, ?, ?, ?)`
);

const stmtGetByIdemKey = db.prepare(
  `SELECT id, user_id AS userId, type, payload,
          idempotency_key AS idempotencyKey, created_at AS createdAt
   FROM signals WHERE idempotency_key = ?`
);

const stmtListSignals = db.prepare(
  `SELECT id, user_id AS userId, type, payload,
          idempotency_key AS idempotencyKey, created_at AS createdAt
   FROM signals WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`
);

// Atomic upsert: INSERT OR IGNORE then SELECT if row already existed.
// Wrapped in a transaction so the pair can't partially fail.
const upsertTx = db.transaction((userId, type, payload, idemKey, nowMs) => {
  const info = stmtInsertOrIgnore.run(userId, type, String(payload), idemKey, nowMs);

  if (info.changes === 0) {
    // already existed
    const existing = stmtGetByIdemKey.get(idemKey);
    return { row: existing, created: false };
  }

  // New row inserted
  return {
    row: {
      id: Number(info.lastInsertRowid),
      userId,
      type,
      payload: String(payload),
      idempotencyKey: idemKey,
      createdAt: nowMs,
    },
    created: true,
  };
});

export function upsertSignal(userId, type, payload, idemKey, nowMs) {
  maybeFail();
  return upsertTx(userId, type, payload, idemKey, nowMs);
}

/**
 * Plain insert (no idempotency key).
 */
export function insertSignal(userId, type, payload, idemKey, nowMs) {
  maybeFail();
  const info = stmtInsert.run(userId, type, String(payload), idemKey || null, nowMs);
  return info;
}


export function getByIdemKey(idemKey) {
  maybeFail();
  return stmtGetByIdemKey.get(idemKey);
}

export function listSignals(userId, limit) {
  maybeFail();
  return stmtListSignals.all(userId, limit);
}

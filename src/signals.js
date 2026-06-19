import { upsertSignal, insertSignal, listSignals } from './db.js';
import { checkAndConsume } from './rateLimit.js';

// Retry config
const MAX_RETRIES = 3;
const BASE_DELAY_MS = 50;
const BACKOFF_FACTOR = 2;
const JITTER_FACTOR = 0.25; // ±25%

// Retries fn() with exponential backoff + jitter on transient DB errors.
async function withRetry(fn, label = 'db_op') {
  let lastErr;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      return fn();
    } catch (err) {
      lastErr = err;
      const isTransient =
        err.code === 'SQLITE_BUSY' ||
        err.message === 'simulated_db_failure';

      if (!isTransient || attempt === MAX_RETRIES - 1) {
        throw err; // non-transient or final attempt — propagate
      }

      // backoff with jitter
      const baseDelay = BASE_DELAY_MS * Math.pow(BACKOFF_FACTOR, attempt);
      const jitter = baseDelay * JITTER_FACTOR * (2 * Math.random() - 1); // ±25%
      const delay = Math.max(1, Math.round(baseDelay + jitter));
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastErr; // should not reach here
}

// POST /v1/signals
// Rate limit -> then atomic upsert (INSERT OR IGNORE + SELECT).
// Retries transient DB errors. Returns 201 (new) or 200 (replay).
export async function postSignal(req, reply) {
  const idem = req.headers['idempotency-key'] || null;
  const { userId, type, payload } = req.body || {};


  if (!userId || !type || typeof payload === 'undefined') {
    return reply.code(400).send({ error: 'invalid_body' });
  }


  const now = Date.now();
  const { ok, remaining, resetMs } = checkAndConsume(userId, now);
  reply.header('X-RateLimit-Remaining', String(remaining));
  reply.header('X-RateLimit-Reset', String(resetMs));

  if (!ok) {
    const retryAfterSec = Math.max(1, Math.ceil((resetMs - now) / 1000));
    reply.header('Retry-After', String(retryAfterSec));
    return reply.code(429).send({ error: 'rate_limited', remaining, resetMs });
  }


  try {
    if (idem) {
      // INSERT OR IGNORE; UNIQUE constraint prevents duplicates
      const { row, created } = await withRetry(
        () => upsertSignal(userId, type, payload, idem, now),
        'upsertSignal'
      );

      return reply.code(created ? 201 : 200).send(row);
    }

    // No idempotency key — plain insert
    const info = await withRetry(
      () => insertSignal(userId, type, payload, null, now),
      'insertSignal'
    );

    return reply.code(201).send({
      id: Number(info.lastInsertRowid),
      userId,
      type,
      payload: String(payload),
      idempotencyKey: null,
      createdAt: now,
    });
  } catch (e) {
    req.log.error({ err: e, ctx: 'postSignal' });
    return reply.code(503).send({ error: 'db_unavailable' });
  }
}

// GET /v1/signals?userId=...&limit=...
export async function getSignals(req, reply) {
  const { userId, limit = 20 } = req.query || {};
  if (!userId) return reply.code(400).send({ error: 'missing_userId' });
  const lim = Math.min(Number(limit) || 20, 100);

  try {
    const rows = await withRetry(
      () => listSignals(userId, lim),
      'listSignals'
    );
    return { items: rows };
  } catch (e) {
    req.log.error({ err: e, ctx: 'listSignals' });
    return reply.code(503).send({ error: 'db_unavailable' });
  }
}

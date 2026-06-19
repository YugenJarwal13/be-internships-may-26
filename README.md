# Signals Challenge (Node.js + Fastify)

A minimal, production-leaning service that handles load, rate limits, and avoids duplicates via idempotency.

## Quick Start

```bash
# Install dependencies
npm install

# Copy and configure environment
cp .env.example .env

# Start development server
npm run dev

# Run tests
npm test

# Benchmark
npm run bench
```

## Architecture

```
src/
├── server.js       # Fastify app factory + startup
├── signals.js      # POST/GET route handlers, retry/backoff logic
├── rateLimit.js    # Sliding-window log rate limiter
└── db.js           # SQLite (better-sqlite3) + atomic upsert

tests/
├── rate-limit.test.js    # Rate limiting tests
├── idempotency.test.js   # Idempotency + concurrency tests
└── signals.test.js       # API validation, auth, healthz, DB failure
```

## API Endpoints

### `POST /v1/signals`
Create a new signal.

**Headers:**
| Header | Required | Description |
|--------|----------|-------------|
| `X-API-Key` | Yes | API authentication key |
| `Idempotency-Key` | No | Prevents duplicate creation |
| `Content-Type` | Yes | `application/json` |

**Body:**
```json
{ "userId": "string", "type": "string", "payload": "string" }
```

**Response:** `201 Created` (new) or `200 OK` (idempotent replay)
```json
{
  "id": 1,
  "userId": "u1",
  "type": "note",
  "payload": "hello",
  "idempotencyKey": "abc-123",
  "createdAt": 1718000000000
}
```

**Error responses:**
- `400` — Missing/invalid body fields
- `401` — Missing or wrong API key
- `429` — Rate limited (5 requests/min per userId)
- `503` — Database unavailable

### `GET /v1/signals?userId=...&limit=...`
List signals for a user.

**Query params:**
| Param | Required | Default | Max |
|-------|----------|---------|-----|
| `userId` | Yes | — | — |
| `limit` | No | 20 | 100 |

### `GET /healthz`
Health check. No auth required. Returns `{ "ok": true }`.

## Design Decisions

### 1. Rate Limiting — Sliding Window Log
- Stores an **array of timestamps** per userId instead of a fixed-window counter.
- Prunes expired entries, checks count, then pushes — giving true sliding-window semantics.
- No burst at window boundaries (unlike fixed-window).
- Single-threaded Node.js guarantees no races in the synchronous prune-check-push sequence.
- **Multi-instance:** Replace with Redis ZSET (see [SCALE.md](SCALE.md)).

### 2. Idempotency — Atomic INSERT OR IGNORE
- Uses `INSERT OR IGNORE` against the `UNIQUE` constraint on `idempotency_key`.
- If `changes === 0`, the row already existed → SELECT and return (idempotent replay).
- **No check-then-insert race** — the DB constraint is the single source of truth.
- Survives concurrent requests and restarts.

### 3. DB Failure Resilience — Retry with Exponential Backoff + Jitter
- All DB operations wrapped in `withRetry()`: 3 attempts, 50ms base, 2× factor, ±25% jitter.
- Only retries on transient errors (`SQLITE_BUSY`, `simulated_db_failure`).
- The atomic upsert ensures retries never create duplicates.
- Returns `503 db_unavailable` after all retries exhausted.

### 4. SQLite Optimizations
- **WAL mode** — concurrent reads during writes.
- **busy_timeout = 5s** — waits on lock contention instead of failing immediately.
- **Prepared statements** — reused for performance.
- **Partial index** on `idempotency_key WHERE NOT NULL` — smaller index, faster lookups.

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `API_KEY` | `change-me` | API authentication key |
| `PORT` | `8080` | Server port |
| `DATABASE_URL` | `./data/signals.db` | SQLite database path |
| `RATE_LIMIT_PER_MIN` | `5` | Max requests per userId per minute |
| `DB_FAIL_RATE` | `0` | Simulated DB failure probability (0-1) |

## Testing

```bash
# Run all tests
npm test

# Run specific test file
node --test tests/idempotency.test.js
```

Tests spawn isolated server instances with unique ports and databases to avoid interference.

## Scale Plan

See [SCALE.md](SCALE.md) for the full 10k RPS design including:
- Redis-based distributed rate limiting (ZSET sliding window)
- Redis-backed idempotency cache with PostgreSQL fallback
- Horizontal scaling architecture with cost estimates
- Failure modes and observability plan

# Scale Plan — 10k RPS Design

## Data Model & Indexes

### Current Schema (SQLite)
```sql
CREATE TABLE signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  idempotency_key TEXT UNIQUE,    -- DB-level uniqueness
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_user_created ON signals(user_id, created_at);
CREATE INDEX idx_idem_key ON signals(idempotency_key)
  WHERE idempotency_key IS NOT NULL;  -- partial index, skip NULLs
```

### At Scale (PostgreSQL)
- Switch from SQLite to **PostgreSQL** for true multi-connection concurrency.
- Use `UUID` primary keys (generated client-side) for distributed ID generation.
- Partition `signals` table by `created_at` (monthly range partitions) to keep index sizes manageable.
- Add a `TTL`-based cleanup job to archive/delete signals older than 90 days.

---

## Idempotency Across Instances

### Problem
SQLite `INSERT OR IGNORE` works for single-instance. With horizontal scaling, multiple app servers cannot share a SQLite file.

### Solution: Redis-Backed Idempotency Store
```
IDEM_KEY → { signalId, response JSON }    TTL: 24 hours
```

**Atomic pattern (Lua script):**
```lua
local key = KEYS[1]
local val = ARGV[1]
local ttl = tonumber(ARGV[2])
local existing = redis.call('GET', key)
if existing then
  return existing  -- idempotent replay
end
redis.call('SET', key, val, 'EX', ttl, 'NX')
return nil  -- proceed with insert
```

**Flow:**
1. Check Redis for `idempotency_key` → if found, return cached response.
2. If not found, `SET NX` atomically to claim the key.
3. Insert into PostgreSQL.
4. If PG insert succeeds, update Redis value with the full response.
5. If PG insert fails (constraint violation), another instance won — read from PG and cache in Redis.

**Why not just PG?** Redis lookup is ~0.1ms vs ~1-5ms for PG `SELECT`. At 10k RPS with ~30% idempotent retries, that's 3k fewer PG queries/sec.

---

## Rate Limiting Across Instances

### Problem
In-memory sliding-window log is per-process. Horizontal scaling means each instance has its own counter — a user could exceed the limit by distributing requests across instances.

### Solution: Redis Sorted Set (ZSET) Sliding Window
```lua
-- Atomic Lua script: prune + count + add
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]  -- unique ID (e.g., request UUID)

redis.call('ZREMRANGEBYSCORE', key, 0, now - window)
local count = redis.call('ZCARD', key)
if count >= limit then
  return 0  -- rejected
end
redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, window)
return 1  -- allowed
```

- **Key**: `ratelimit:{userId}`
- **Score**: request timestamp (ms)
- **Member**: unique request ID
- Prune, check, add in one atomic Lua call — no races.

**Performance**: Single Redis node handles ~100k ops/sec. For 10k RPS, one Redis instance is sufficient. Add Redis Cluster for HA.

---

## Observability (Logs / Metrics / Alerts)

### Structured Logging
- Already using Fastify's Pino logger (JSON output).
- Add `request_id` (UUID per request) for trace correlation.
- Add `userId`, `idempotency_key` to log context for debugging.

### Metrics (Prometheus)
| Metric | Type | Labels |
|--------|------|--------|
| `signals_requests_total` | Counter | `method`, `status`, `endpoint` |
| `signals_request_duration_ms` | Histogram | `method`, `endpoint` |
| `signals_rate_limit_rejections_total` | Counter | `userId` (cardinality-bound) |
| `signals_db_retries_total` | Counter | `operation` |
| `signals_db_errors_total` | Counter | `operation`, `error_code` |
| `signals_idempotent_replays_total` | Counter | — |

### Alerts
- **P1**: `signals_db_errors_total` rate > 10/min → DB connectivity issue
- **P1**: `signals_request_duration_ms` p99 > 500ms → latency degradation
- **P2**: `signals_rate_limit_rejections_total` spike → possible abuse
- **P2**: Error rate > 1% of total requests → investigate

---

## Failure Modes

### DB Down / Partial Outages
- **Retry with backoff + jitter**: 3 attempts, base 50ms, 2× factor, ±25% jitter.
- **Circuit breaker** (future): After N consecutive failures in T seconds, open circuit → fast-fail for 30s → half-open → probe → close.
- **Fallback**: Return `503 db_unavailable` with `Retry-After` header.

### Idempotency on Retry
- `INSERT OR IGNORE` / `INSERT ... ON CONFLICT DO NOTHING` is inherently retry-safe.
- Even if a retry succeeds after the original write committed, the duplicate is silently ignored and we SELECT the existing row.

### Redis Down (Multi-Instance Mode)
- Fall back to local in-memory rate limiting (degraded but functional).
- Idempotency falls back to PostgreSQL `ON CONFLICT` (still correct, just slower).

### Network Partitions
- Each instance operates independently with local state.
- Rate limits become per-instance (user could get N × limit) — acceptable short-term degradation.
- Idempotency is always correct via DB unique constraint.

---

## 10k RPS Design Sketch

### Architecture
```
                    ┌────────────────┐
    Clients ───────▶│  Load Balancer │
                    │  (NGINX/ALB)   │
                    └───────┬────────┘
                            │
              ┌─────────────┼─────────────┐
              ▼             ▼             ▼
        ┌──────────┐  ┌──────────┐  ┌──────────┐
        │  App #1  │  │  App #2  │  │  App #3  │
        │ (Fastify)│  │ (Fastify)│  │ (Fastify)│
        └────┬─────┘  └────┬─────┘  └────┬─────┘
             │              │              │
             └──────────────┼──────────────┘
                   ┌────────┴────────┐
                   ▼                 ▼
             ┌───────────┐    ┌────────────┐
             │   Redis   │    │ PostgreSQL │
             │ (cluster) │    │ (primary + │
             │           │    │  replicas) │
             └───────────┘    └────────────┘
```

### Component Sizing (10k RPS)

| Component | Count | Spec | Notes |
|-----------|-------|------|-------|
| App servers (Fastify) | 3-5 | 2 vCPU, 2GB RAM | Node.js single-threaded; use `cluster` or PM2 for multi-core |
| PostgreSQL | 1 primary + 2 read replicas | 4 vCPU, 16GB RAM, SSD | Connection pooling via PgBouncer (pool size ~50/instance) |
| Redis | 1 primary + 1 replica | 2 vCPU, 4GB RAM | Rate limits + idempotency cache |
| Load Balancer | 1 | ALB / NGINX | Round-robin or least-connections |

### Request Flow (Happy Path)
1. LB routes to app server (round-robin).
2. API key validation (O(1) string compare).
3. Rate limit check via Redis ZSET Lua script (~0.1ms).
4. If `Idempotency-Key`: Redis `GET` → hit = return cached response.
5. PostgreSQL `INSERT ... ON CONFLICT DO NOTHING RETURNING *`.
6. If `changes = 0`: `SELECT` existing row, cache in Redis.
7. Return response.

### Throughput Budget
| Operation | Per-request cost | At 10k RPS |
|-----------|-----------------|------------|
| Redis rate limit | ~0.1ms | 10k ops/s (well within 100k capacity) |
| Redis idempotency lookup | ~0.1ms | 10k ops/s |
| PG write (new signal) | ~2ms | ~7k writes/s (assuming 30% idempotent replays) |
| PG read (idempotent replay) | ~1ms | ~3k reads/s |

### Estimated Monthly Cost (AWS, us-east-1)
| Resource | Spec | ~Monthly |
|----------|------|----------|
| 3× c6g.large (app) | 2 vCPU, 4GB | ~$150 |
| RDS PostgreSQL db.r6g.xlarge | 4 vCPU, 32GB | ~$450 |
| ElastiCache r6g.large | 2 vCPU, 13GB | ~$200 |
| ALB | — | ~$50 |
| **Total** | | **~$850/mo** |

### Further Optimizations (Beyond 10k RPS)
- **Write batching**: Buffer signals in memory, flush every 10ms as a batch INSERT (reduces PG round-trips 10-50×).
- **Async writes with queues**: Push to SQS/Kafka, consumer workers batch-write to PG. POST returns `202 Accepted` immediately.
- **Read replicas**: Route GET queries to PG replicas.
- **Connection pooling**: PgBouncer in transaction mode (reduces PG connection overhead).
- **Caching GET responses**: Redis cache for `GET /v1/signals?userId=X` with short TTL (5-10s).
- **CDN / Edge**: For healthz and static responses.

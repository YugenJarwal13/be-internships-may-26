// Sliding-window log rate limiter.
// Tracks per-userId timestamp arrays; prunes old entries each call.
// Single-process safe (synchronous JS). For multi-instance, swap to Redis ZSET (see SCALE.md).

const RATE = Number(process.env.RATE_LIMIT_PER_MIN || 5);
const WINDOW_MS = 60_000;

// userId -> array of request timestamps
const buckets = new Map();

// Periodic cleanup to prevent memory leaks from stale users
const CLEANUP_INTERVAL_MS = 5 * 60_000; // every 5 minutes
let lastCleanup = Date.now();

function maybeCleanup(nowMs) {
  if (nowMs - lastCleanup < CLEANUP_INTERVAL_MS) return;
  lastCleanup = nowMs;
  const wStart = nowMs - WINDOW_MS;
  for (const [userId, timestamps] of buckets) {
    // Remove entirely stale buckets
    if (timestamps.length === 0 || timestamps[timestamps.length - 1] < wStart) {
      buckets.delete(userId);
    }
  }
}

// Check rate limit for userId. Returns { ok, remaining, resetMs }.
export function checkAndConsume(userId, nowMs = Date.now()) {
  maybeCleanup(nowMs);

  const wStart = nowMs - WINDOW_MS;
  let timestamps = buckets.get(userId);

  if (!timestamps) {
    timestamps = [];
    buckets.set(userId, timestamps);
  }

  // Prune expired timestamps
  let pruneIdx = 0;
  while (pruneIdx < timestamps.length && timestamps[pruneIdx] <= wStart) {
    pruneIdx++;
  }
  if (pruneIdx > 0) {
    timestamps.splice(0, pruneIdx);
  }

  // Reset = when the oldest request in the window expires
  const resetMs = timestamps.length > 0
    ? timestamps[0] + WINDOW_MS
    : nowMs + WINDOW_MS;


  if (timestamps.length >= RATE) {
    return { ok: false, remaining: 0, resetMs };
  }


  timestamps.push(nowMs);
  const remaining = Math.max(RATE - timestamps.length, 0);

  return { ok: true, remaining, resetMs };
}

// For tests
export function _reset() {
  buckets.clear();
}

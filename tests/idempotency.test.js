import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import http from 'node:http';

// Helper: POST and return { status, body }
async function postJson(url, { headers, body }) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(
      url,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
      },
      (res) => {
        let chunks = '';
        res.on('data', (d) => (chunks += d));
        res.on('end', () =>
          resolve({ status: res.statusCode, body: JSON.parse(chunks || '{}') })
        );
      }
    );
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function spawnServer(port, extraEnv = {}) {
  const dbPath = `./data/test-idem-${port}.db`;
  const proc = spawn('node', ['src/server.js'], {
    env: {
      ...process.env,
      API_KEY: 'k',
      PORT: String(port),
      RATE_LIMIT_PER_MIN: '100', // high limit so idempotency tests aren't rate-limited
      DATABASE_URL: dbPath,
      DB_FAIL_RATE: '0',
      ...extraEnv,
    },
    stdio: 'pipe',
  });
  return { proc, dbPath };
}

test('idempotency: returns same resource for same key', async () => {
  const { proc } = spawnServer(9095);
  await wait(500);

  try {
    const base = 'http://localhost:9095';
    const idem = 'same-key-1';

    const a = await postJson(`${base}/v1/signals`, {
      headers: { 'x-api-key': 'k', 'Idempotency-Key': idem },
      body: { userId: 'u1', type: 'note', payload: 'x' },
    });
    const b = await postJson(`${base}/v1/signals`, {
      headers: { 'x-api-key': 'k', 'Idempotency-Key': idem },
      body: { userId: 'u1', type: 'note', payload: 'x' },
    });

    assert.equal(a.status, 201, 'First request should create (201)');
    assert.equal(b.status, 200, 'Second request should replay (200)');
    assert.equal(a.body.id, b.body.id, 'Same id for same idempotency key');
    assert.equal(
      a.body.idempotencyKey,
      b.body.idempotencyKey,
      'Same idempotency key returned'
    );
  } finally {
    proc.kill();
  }
});

test('idempotency: different keys create different resources', async () => {
  const { proc } = spawnServer(9096);
  await wait(500);

  try {
    const base = 'http://localhost:9096';

    const a = await postJson(`${base}/v1/signals`, {
      headers: { 'x-api-key': 'k', 'Idempotency-Key': 'key-alpha' },
      body: { userId: 'u1', type: 'note', payload: 'a' },
    });
    const b = await postJson(`${base}/v1/signals`, {
      headers: { 'x-api-key': 'k', 'Idempotency-Key': 'key-beta' },
      body: { userId: 'u1', type: 'note', payload: 'b' },
    });

    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.notEqual(a.body.id, b.body.id, 'Different keys should produce different ids');
  } finally {
    proc.kill();
  }
});

test('idempotency: concurrent requests with same key produce no duplicates', async () => {
  const { proc } = spawnServer(9097);
  await wait(500);

  try {
    const base = 'http://localhost:9097';
    const idem = 'concurrent-key-1';

    // Fire 5 concurrent requests with the same idempotency key
    const promises = Array.from({ length: 5 }, () =>
      postJson(`${base}/v1/signals`, {
        headers: { 'x-api-key': 'k', 'Idempotency-Key': idem },
        body: { userId: 'u1', type: 'note', payload: 'concurrent' },
      })
    );

    const results = await Promise.all(promises);

    // All should have the same id (no duplicates)
    const ids = results
      .filter((r) => r.status === 200 || r.status === 201)
      .map((r) => r.body.id);

    assert.ok(ids.length >= 1, 'At least one should succeed');
    const uniqueIds = [...new Set(ids)];
    assert.equal(
      uniqueIds.length,
      1,
      `All should resolve to the same id, got: ${JSON.stringify(ids)}`
    );
  } finally {
    proc.kill();
  }
});

test('idempotency: no idempotency key creates distinct rows each time', async () => {
  const { proc } = spawnServer(9098);
  await wait(500);

  try {
    const base = 'http://localhost:9098';

    const a = await postJson(`${base}/v1/signals`, {
      headers: { 'x-api-key': 'k' },
      body: { userId: 'u1', type: 'note', payload: 'no-idem-a' },
    });
    const b = await postJson(`${base}/v1/signals`, {
      headers: { 'x-api-key': 'k' },
      body: { userId: 'u1', type: 'note', payload: 'no-idem-b' },
    });

    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.notEqual(
      a.body.id,
      b.body.id,
      'Without idempotency key, each request creates a new row'
    );
  } finally {
    proc.kill();
  }
});

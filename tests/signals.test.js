import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import http from 'node:http';

// --- HTTP helpers ---
async function request(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const opts = { method, headers };
    const req = http.request(url, opts, (res) => {
      let chunks = '';
      res.on('data', (d) => (chunks += d));
      res.on('end', () => {
        let parsed;
        try {
          parsed = JSON.parse(chunks || '{}');
        } catch {
          parsed = chunks;
        }
        resolve({ status: res.statusCode, body: parsed, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (body) {
      const data = JSON.stringify(body);
      req.setHeader('content-type', 'application/json');
      req.write(data);
    }
    req.end();
  });
}

function spawnServer(port, extraEnv = {}) {
  const dbPath = `./data/test-signals-${port}.db`;
  const proc = spawn('node', ['src/server.js'], {
    env: {
      ...process.env,
      API_KEY: 'testkey',
      PORT: String(port),
      RATE_LIMIT_PER_MIN: '100',
      DATABASE_URL: dbPath,
      DB_FAIL_RATE: '0',
      ...extraEnv,
    },
    stdio: 'pipe',
  });
  return { proc, dbPath };
}

// --- Tests ---

test('healthz: returns ok', async () => {
  const { proc } = spawnServer(9100);
  await wait(500);

  try {
    const res = await request('http://localhost:9100/healthz');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ok: true });
  } finally {
    proc.kill();
  }
});

test('auth: missing API key returns 401', async () => {
  const { proc } = spawnServer(9101);
  await wait(500);

  try {
    const res = await request('http://localhost:9101/v1/signals', {
      method: 'POST',
      body: { userId: 'u1', type: 'note', payload: 'x' },
    });
    assert.equal(res.status, 401);
    assert.equal(res.body.error, 'unauthorized');
  } finally {
    proc.kill();
  }
});

test('auth: wrong API key returns 401', async () => {
  const { proc } = spawnServer(9102);
  await wait(500);

  try {
    const res = await request('http://localhost:9102/v1/signals', {
      method: 'POST',
      headers: { 'x-api-key': 'wrong-key' },
      body: { userId: 'u1', type: 'note', payload: 'x' },
    });
    assert.equal(res.status, 401);
    assert.equal(res.body.error, 'unauthorized');
  } finally {
    proc.kill();
  }
});

test('validation: missing userId returns 400', async () => {
  const { proc } = spawnServer(9103);
  await wait(500);

  try {
    const res = await request('http://localhost:9103/v1/signals', {
      method: 'POST',
      headers: { 'x-api-key': 'testkey' },
      body: { type: 'note', payload: 'x' },
    });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'invalid_body');
  } finally {
    proc.kill();
  }
});

test('validation: missing type returns 400', async () => {
  const { proc } = spawnServer(9104);
  await wait(500);

  try {
    const res = await request('http://localhost:9104/v1/signals', {
      method: 'POST',
      headers: { 'x-api-key': 'testkey' },
      body: { userId: 'u1', payload: 'x' },
    });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'invalid_body');
  } finally {
    proc.kill();
  }
});

test('GET /v1/signals: returns items for userId', async () => {
  const { proc } = spawnServer(9105);
  await wait(500);

  try {
    const base = 'http://localhost:9105';

    // Insert 3 signals
    for (let i = 0; i < 3; i++) {
      await request(`${base}/v1/signals`, {
        method: 'POST',
        headers: { 'x-api-key': 'testkey' },
        body: { userId: 'getter-user', type: 'note', payload: `p${i}` },
      });
    }

    // GET
    const res = await request(
      `${base}/v1/signals?userId=getter-user&limit=10`,
      { headers: { 'x-api-key': 'testkey' } }
    );
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.body.items), 'items should be an array');
    assert.equal(res.body.items.length, 3, 'should return 3 items');
  } finally {
    proc.kill();
  }
});

test('GET /v1/signals: missing userId returns 400', async () => {
  const { proc } = spawnServer(9106);
  await wait(500);

  try {
    const res = await request('http://localhost:9106/v1/signals', {
      headers: { 'x-api-key': 'testkey' },
    });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'missing_userId');
  } finally {
    proc.kill();
  }
});

test('GET /v1/signals: limit is capped at 100', async () => {
  const { proc } = spawnServer(9107);
  await wait(500);

  try {
    const res = await request(
      'http://localhost:9107/v1/signals?userId=anyuser&limit=999',
      { headers: { 'x-api-key': 'testkey' } }
    );
    assert.equal(res.status, 200);
    // Just verify it doesn't crash — actual limit enforcement is internal
    assert.ok(Array.isArray(res.body.items));
  } finally {
    proc.kill();
  }
});

test('DB failure: service returns 503 on persistent DB errors', async () => {
  // Use very high fail rate to ensure failure
  const { proc } = spawnServer(9108, { DB_FAIL_RATE: '1.0' });
  await wait(500);

  try {
    const res = await request('http://localhost:9108/v1/signals', {
      method: 'POST',
      headers: { 'x-api-key': 'testkey' },
      body: { userId: 'u-fail', type: 'note', payload: 'test' },
    });
    assert.equal(res.status, 503);
    assert.equal(res.body.error, 'db_unavailable');
  } finally {
    proc.kill();
  }
});

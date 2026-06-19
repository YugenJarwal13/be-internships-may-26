import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import http from 'node:http';

// Helper: POST and return status code
async function postStatus(url, { headers, body }) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(
      url,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      }
    );
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

// Helper: POST and return parsed JSON body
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

// Helper: spawn server with unique port and DB
function spawnServer(port, extraEnv = {}) {
  const dbPath = `./data/test-ratelimit-${port}.db`;
  const proc = spawn('node', ['src/server.js'], {
    env: {
      ...process.env,
      API_KEY: 'k',
      PORT: String(port),
      RATE_LIMIT_PER_MIN: '5',
      DATABASE_URL: dbPath,
      DB_FAIL_RATE: '0',
      ...extraEnv,
    },
    stdio: 'pipe',
  });
  return { proc, dbPath };
}

test('rate limit: allow 5 per minute, 6th is 429', async () => {
  const { proc } = spawnServer(9092);
  await wait(500);

  try {
    const base = 'http://localhost:9092';
    const statuses = [];
    for (let i = 0; i < 6; i++) {
      const code = await postStatus(`${base}/v1/signals`, {
        headers: { 'x-api-key': 'k' },
        body: { userId: 'u-rl-1', type: 'note', payload: String(i) },
      });
      statuses.push(code);
    }
    const counts = statuses.reduce(
      (acc, c) => ((acc[c] = (acc[c] || 0) + 1), acc),
      {}
    );
    assert.ok(counts[201] >= 5, `Expected at least 5x 201, got ${JSON.stringify(counts)}`);
    assert.ok(counts[429] >= 1, `Expected at least 1x 429, got ${JSON.stringify(counts)}`);
  } finally {
    proc.kill();
  }
});

test('rate limit: different userIds have independent limits', async () => {
  const { proc } = spawnServer(9093);
  await wait(500);

  try {
    const base = 'http://localhost:9093';

    // Fill up user A's limit
    for (let i = 0; i < 5; i++) {
      await postStatus(`${base}/v1/signals`, {
        headers: { 'x-api-key': 'k' },
        body: { userId: 'user-a', type: 'note', payload: String(i) },
      });
    }

    // User B should still be allowed
    const code = await postStatus(`${base}/v1/signals`, {
      headers: { 'x-api-key': 'k' },
      body: { userId: 'user-b', type: 'note', payload: 'hello' },
    });
    assert.equal(code, 201, 'User B should not be rate limited by User A');
  } finally {
    proc.kill();
  }
});

test('rate limit: 429 response includes rate_limited error', async () => {
  const { proc } = spawnServer(9094);
  await wait(500);

  try {
    const base = 'http://localhost:9094';

    // Exhaust limit
    for (let i = 0; i < 5; i++) {
      await postStatus(`${base}/v1/signals`, {
        headers: { 'x-api-key': 'k' },
        body: { userId: 'u-rl-3', type: 'note', payload: String(i) },
      });
    }

    // 6th should be 429 with proper body
    const { status, body } = await postJson(`${base}/v1/signals`, {
      headers: { 'x-api-key': 'k' },
      body: { userId: 'u-rl-3', type: 'note', payload: '5' },
    });
    assert.equal(status, 429);
    assert.equal(body.error, 'rate_limited');
    assert.equal(body.remaining, 0);
    assert.ok(body.resetMs > Date.now(), 'resetMs should be in the future');
  } finally {
    proc.kill();
  }
});

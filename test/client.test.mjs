import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { ApiError, AuthExpiredError, NetworkError, NotFoundError } from '../src/errors.mjs';
import { createClient } from '../src/client.mjs';

const cookies = [{ name: 'connect.sid', value: 'FAKEVALUE' }];

// Captured once: a test that stubs twice must still restore the real fetch.
const realFetch = globalThis.fetch;

function installFetch(t, fn) {
  globalThis.fetch = fn;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
}

test('request includes Cookie header from token cookies', async t => {
  let headers;
  installFetch(t, async (_url, init) => {
    headers = init.headers;
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
  await createClient({ cookies }).get('/api/test');
  assert.equal(headers.Cookie, 'connect.sid=FAKEVALUE');
});

test('401 and 403 responses throw AuthExpiredError with exit code 3', async t => {
  for (const status of [401, 403]) {
    installFetch(t, async () => new Response(JSON.stringify({ error: 'auth' }), { status }));
    await assert.rejects(() => createClient({ cookies }).get('/api/test'), err => {
      assert.ok(err instanceof AuthExpiredError);
      assert.equal(err.exitCode, 3);
      return true;
    });
  }
});

test('404 response throws NotFoundError with exit code 4', async t => {
  installFetch(t, async () => new Response(JSON.stringify({ error: 'missing' }), { status: 404 }));
  await assert.rejects(() => createClient({ cookies }).get('/api/missing'), err => {
    assert.ok(err instanceof NotFoundError);
    assert.equal(err.exitCode, 4);
    return true;
  });
});

test('network errors throw NetworkError', async t => {
  installFetch(t, async () => {
    throw new Error('socket closed');
  });
  await assert.rejects(() => createClient({ cookies, retryDelayMs: 0 }).get('/api/test'), NetworkError);
});

test('JSON request body sets Content-Type and stringifies body', async t => {
  let init;
  installFetch(t, async (_url, requestInit) => {
    init = requestInit;
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
  await createClient({ cookies }).post('/api/test', { hello: 'world' });
  assert.equal(init.headers['Content-Type'], 'application/json');
  assert.equal(init.body, JSON.stringify({ hello: 'world' }));
});

// Loopback server: request n runs script[n]; the last entry repeats.
async function loopback(t, script) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.method);
    req.resume();
    script[Math.min(seen.length, script.length) - 1](req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { seen, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

const reply = (status, body = { ok: true }, headers = {}) => (_req, res) => {
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
};
const hang = () => {};
const hangUp = req => req.socket.destroy();
const cutBody = (req, res) => {
  res.writeHead(200, { 'Content-Length': '100' });
  res.write('{"ok":', () => setImmediate(() => req.socket.destroy()));
};
const stallBody = (_req, res) => {
  res.writeHead(200, { 'Content-Length': '100' });
  res.write('{"ok":');
};

const client = (baseUrl, extra = {}) => createClient({ cookies, baseUrl, readTimeoutMs: 300, retryDelayMs: 5, ...extra });

for (const [name, first] of [
  ['a 500', reply(500)],
  ['a 503', reply(503)],
  ['a 429', reply(429, { error: 'slow' }, { 'Retry-After': '1' })],
  ['a hang before headers', hang],
  ['a hang mid-body', stallBody],
  ['a hang-up', hangUp],
  ['a body cut mid-stream', cutBody],
]) {
  test(`GET succeeds on the second attempt after ${name}`, async t => {
    const server = await loopback(t, [first, reply(200)]);
    assert.deepEqual(await client(server.baseUrl).get('/api/test'), { ok: true });
    assert.equal(server.seen.length, 2);
  });
}

for (const [name, handler, type, message] of [
  ['500', reply(500), ApiError, /server error \(500\) \(after 2 attempts\)/],
  ['429', reply(429), ApiError, /\(429\).*\(after 2 attempts\)/],
  ['timeout', hang, NetworkError, /timed out after 300 ms \(after 2 attempts\)/],
  ['cut body', cutBody, NetworkError, /Network error.*\(after 2 attempts\)/],
]) {
  test(`a persistent GET ${name} fails after exactly 2 attempts`, async t => {
    const server = await loopback(t, [handler]);
    await assert.rejects(() => client(server.baseUrl).get('/api/test'), err => {
      assert.ok(err instanceof type);
      assert.equal(err.exitCode, 1);
      assert.match(err.message, message);
      return true;
    });
    assert.equal(server.seen.length, 2);
  });
}

for (const [name, handler, type] of [
  ['401', reply(401), AuthExpiredError],
  ['403', reply(403), AuthExpiredError],
  ['404', reply(404), NotFoundError],
  ['400', reply(400), ApiError],
  ['unparseable 200', (_req, res) => res.end('<html>'), ApiError],
]) {
  test(`GET ${name} is not retried`, async t => {
    const server = await loopback(t, [handler]);
    await assert.rejects(() => client(server.baseUrl).get('/api/test'), type);
    assert.equal(server.seen.length, 1);
  });
}

for (const method of ['post', 'put', 'del']) {
  for (const [name, handler] of [['500', reply(500)], ['429', reply(429)], ['hang-up', hangUp], ['cut body', cutBody]]) {
    test(`${method} is sent once on ${name}`, async t => {
      const server = await loopback(t, [handler, reply(200)]);
      await assert.rejects(() => client(server.baseUrl)[method]('/api/test', { a: 1 }));
      assert.equal(server.seen.length, 1);
    });
  }
}

test('the read timeout does not apply to writes', async t => {
  const server = await loopback(t, [(req, res) => setTimeout(() => reply(200)(req, res), 100)]);
  assert.deepEqual(await client(server.baseUrl, { readTimeoutMs: 20 }).post('/api/test', {}), { ok: true });
});

test('wlog sync plan recovers from one cut read', async t => {
  const fixtures = new URL('./fixtures/sync/', import.meta.url);
  const load = async name => JSON.parse(await fs.readFile(new URL(name, fixtures), 'utf8'));
  const doc = (await load('vectors.json')).docs.base;
  const server = await loopback(t, [cutBody, reply(200, doc)]);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wlog-client-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'token.json'), JSON.stringify({
    version: 1, baseUrl: server.baseUrl, userId: 'fixture', createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z', cookies: [{ name: 'connect.sid', value: 'FAKEVALUE', domain: '127.0.0.1', path: '/' }],
  }), { mode: 0o600 });
  const bin = new URL('../bin/wlog.mjs', import.meta.url).pathname;
  const child = spawn(process.execPath, [bin, 'sync', 'plan', doc.tripPlan.key, '--config-dir', dir, '--base-url', server.baseUrl, '--json'], {
    env: { PATH: process.env.PATH, HOME: dir }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const code = await new Promise(resolve => child.on('close', resolve));
  assert.equal(code, 0, stderr || stdout);
  assert.equal(JSON.parse(stdout).version, doc.tripPlan.overallVersion ?? doc.overallVersion);
  assert.deepEqual(server.seen, ['GET', 'GET']);
});

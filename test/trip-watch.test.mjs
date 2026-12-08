import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

class FakeShareDb {
  constructor() {
    this.version = 10;
    this.sockets = [];
    this.frames = [];
    this.server = http.createServer((request, response) => {
      if (!request.url.startsWith('/api/tripPlans/trip123')) {
        response.writeHead(404).end();
        return;
      }
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ tripPlan: { key: 'trip123', overallVersion: this.version } }));
    });
    this.server.on('upgrade', (request, socket) => {
      const accept = crypto.createHash('sha1')
        .update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
        + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
      this.sockets.push(socket);
      let buffered = Buffer.alloc(0);
      socket.on('data', chunk => {
        buffered = Buffer.concat([buffered, chunk]);
        while (buffered.length >= 2) {
          const opcode = buffered[0] & 0x0f;
          let length = buffered[1] & 0x7f;
          let offset = 2;
          if (length === 126) {
            if (buffered.length < 4) return;
            length = buffered.readUInt16BE(2);
            offset = 4;
          }
          const masked = Boolean(buffered[1] & 0x80);
          if (masked) {
            if (buffered.length < offset + 4 + length) return;
            const mask = buffered.subarray(offset, offset + 4);
            offset += 4;
            const payload = Buffer.from(buffered.subarray(offset, offset + length));
            for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
            buffered = buffered.subarray(offset + length);
            if (opcode !== 0x1) continue;
            const message = JSON.parse(payload.toString());
            this.frames.push(message);
            this.reply(socket, message);
          } else {
            buffered = Buffer.alloc(0);
          }
        }
      });
    });
  }

  reply(socket, message) {
    if (message.a === 'hs') this.send(socket, { a: 'hs', protocol: 1, protocolMinor: 2 });
    if (message.a === 'f') {
      const data = [];
      for (let version = message.v; version < this.version; version += 1) data.push({ v: version, op: [] });
      this.send(socket, { a: 'f', c: message.c, d: message.d, v: message.v, ...(data.length ? { data } : {}) });
    }
    if (message.a === 's') this.send(socket, { a: 's', c: message.c, d: message.d, v: message.v });
  }

  send(socket, message) {
    const payload = Buffer.from(JSON.stringify(message));
    socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
  }

  push(socket = this.sockets.at(-1)) {
    this.version += 1;
    this.send(socket, { a: 'op', c: 'TripPlans', d: 'trip123', v: this.version - 1, op: [] });
  }

  disconnect() {
    this.sockets.at(-1)?.destroy();
  }

  async listen() {
    await new Promise(resolve => this.server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${this.server.address().port}`;
  }

  async close() {
    for (const socket of this.sockets) socket.destroy();
    await new Promise(resolve => this.server.close(resolve));
  }
}

async function tokenFile(root, baseUrl) {
  const file = path.join(root, 'token.json');
  await fs.writeFile(file, JSON.stringify({
    version: 1, baseUrl, userId: 'fixture', createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    cookies: [{ name: 'connect.sid', value: 'fixture', domain: '127.0.0.1', path: '/' }],
  }));
  return file;
}

function runCli(args) {
  const child = spawn(process.execPath, [path.join(ROOT, 'bin/wlog.mjs'), ...args], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  return { child, output: () => stdout, error: () => stderr };
}

async function waitFor(check, timeout = 4000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('timed out');
}

test('trips version reads only the ShareDB version channel', async t => {
  const fake = new FakeShareDb();
  const baseUrl = await fake.listen();
  t.after(() => fake.close());
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wlog-watch-'));
  const token = await tokenFile(root, baseUrl);
  fake.version = 12;
  const cli = runCli(['trips', 'version', 'trip123', '--since', '10', '--token-file', token, '--base-url', baseUrl, '--json']);
  const code = await new Promise(resolve => cli.child.once('close', resolve));
  assert.equal(code, 0, cli.error());
  assert.deepEqual(JSON.parse(cli.output()), { key: 'trip123', version: 12 });
  assert.ok(fake.frames.some(row => row.a === 'hs'));
  assert.ok(fake.frames.some(row => row.a === 'f' && row.v === 10));
  assert.equal(fake.frames.some(row => Object.hasOwn(row, 'op')), false);
});

test('trips version can fetch its starting version when --since is omitted', async t => {
  const fake = new FakeShareDb();
  const baseUrl = await fake.listen();
  t.after(() => fake.close());
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wlog-watch-'));
  const token = await tokenFile(root, baseUrl);
  fake.version = 14;
  const cli = runCli(['trips', 'version', 'trip123', '--token-file', token, '--base-url', baseUrl, '--json']);
  const code = await new Promise(resolve => cli.child.once('close', resolve));
  assert.equal(code, 0, cli.error());
  assert.deepEqual(JSON.parse(cli.output()), { key: 'trip123', version: 14 });
});

test('trips watch emits version-only JSON lines for a pushed ShareDB op', async t => {
  const fake = new FakeShareDb();
  const baseUrl = await fake.listen();
  t.after(() => fake.close());
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wlog-watch-'));
  const token = await tokenFile(root, baseUrl);
  const cli = runCli(['trips', 'watch', 'trip123', '--since', '10', '--token-file', token, '--base-url', baseUrl, '--json']);
  t.after(() => cli.child.kill('SIGTERM'));
  await waitFor(() => fake.frames.some(row => row.a === 's'));
  fake.push();
  const line = await waitFor(() => cli.output().trim().split('\n').find(Boolean));
  assert.deepEqual(JSON.parse(line), { key: 'trip123', version: 11 });
  assert.equal(fake.frames.some(row => Object.hasOwn(row, 'op')), false, 'watch is read-only');
  cli.child.kill('SIGTERM');
  assert.equal(await new Promise(resolve => cli.child.once('close', resolve)), 0, cli.error());
});

test('trips watch reconnects and resumes from its last version', async t => {
  const fake = new FakeShareDb();
  const baseUrl = await fake.listen();
  t.after(() => fake.close());
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wlog-watch-'));
  const token = await tokenFile(root, baseUrl);
  const cli = runCli(['trips', 'watch', 'trip123', '--since', '10', '--token-file', token, '--base-url', baseUrl, '--json']);
  t.after(() => cli.child.kill('SIGTERM'));
  await waitFor(() => fake.frames.filter(row => row.a === 's').length === 1);
  fake.disconnect();
  await waitFor(() => fake.frames.filter(row => row.a === 's').length >= 2);
  fake.push();
  const line = await waitFor(() => cli.output().trim().split('\n').find(value => value.includes('11')));
  assert.deepEqual(JSON.parse(line), { key: 'trip123', version: 11 });
  cli.child.kill('SIGTERM');
  assert.equal(await new Promise(resolve => cli.child.once('close', resolve)), 0, cli.error());
});

import { createClient, buildCookieHeader } from './client.mjs';
import { AuthRequiredError, NetworkError, UsageError } from './errors.mjs';
import { loadToken } from './token-store.mjs';

const COLLECTION = 'TripPlans';
const DEFAULT_KEEPALIVE_MS = 60_000;
const DEFAULT_RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 20_000;

export async function tripVersion(opts = {}, tripKey) {
  const known = opts.since == null ? await currentVersion(opts, tripKey) : parseVersion(opts.since);
  const since = known;
  const result = await fetchToVersion(opts, tripKey, since, { oneShot: true });
  return { key: tripKey, version: result };
}

export async function watchTrip(opts = {}, tripKey, {
  emit = line => process.stdout.write(`${JSON.stringify(line)}\n`),
  status = line => {
    if (opts.format === 'json' || opts.json) process.stderr.write(`${JSON.stringify(line)}\n`);
  },
} = {}) {
  assertTripKey(tripKey);
  let version = opts.since == null ? await currentVersion(opts, tripKey) : parseVersion(opts.since);
  const reconnectBase = positiveMs(opts.reconnectMs, DEFAULT_RECONNECT_MS, 'reconnectMs');
  const reconnectMax = positiveMs(opts.reconnectMaxMs, MAX_RECONNECT_MS, 'reconnectMaxMs');
  const keepaliveMs = positiveMs(opts.keepaliveMs, DEFAULT_KEEPALIVE_MS, 'keepaliveMs');
  let stopped = false;
  let delay = reconnectBase;
  let active = null;

  const stop = () => {
    stopped = true;
    if (active) active.close(1000, 'wlog stopped');
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  try {
    while (!stopped) {
      try {
        const session = await subscribeSession(opts, tripKey, version, keepaliveMs, changed => {
          version = changed;
          emit({ key: tripKey, version: changed });
        });
        active = session.socket;
        delay = reconnectBase;
        status({ event: 'connected' });
        await session.closed;
        if (!stopped) {
          status({ event: 'disconnected' });
          delay = Math.min(delay * 2, reconnectMax);
          await wait(delay);
        }
      } catch (err) {
        if (stopped) break;
        active = null;
        status({ event: 'disconnected' });
        await wait(delay);
        delay = Math.min(delay * 2, reconnectMax);
      }
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
  return null;
}

export async function fetchToVersion(opts = {}, tripKey, since, { oneShot = false } = {}) {
  assertTripKey(tripKey);
  const connection = await connect(opts, tripKey);
  let version = parseVersion(since, '--since');
  try {
    await connection.ready;
    const reply = connection.next('f');
    connection.send({ a: 'f', c: COLLECTION, d: tripKey, v: version });
    const message = await reply;
    version = resultingVersion(message, version);
    if (oneShot) return version;
    return { connection, version };
  } catch (error) {
    connection.close();
    throw error;
  } finally {
    if (oneShot) connection.close();
  }
}

async function subscribeSession(opts, tripKey, since, keepaliveMs, onVersion) {
  const { connection, version: initial } = await fetchToVersion(opts, tripKey, since);
  let version = initial;
  let timer = null;
  const heartbeat = async () => {
    if (connection.closed) return;
    try {
      connection.send({ a: 'f', c: COLLECTION, d: tripKey, v: version });
    } catch {
      connection.close();
    }
  };
  const observe = message => {
    if (message.a !== 'f' && message.a !== 's' && message.a !== 'op') return;
    const next = resultingVersion(message, version);
    if (next > version) {
      version = next;
      onVersion(version);
    }
  };
  connection.onMessage(observe);
  try {
    const subscribed = connection.next('s');
    connection.send({ a: 's', c: COLLECTION, d: tripKey, v: version });
    const acknowledgement = await subscribed;
    if (acknowledgement.c !== COLLECTION || acknowledgement.d !== tripKey || acknowledgement.error) {
      throw new NetworkError('Wanderlog websocket subscription acknowledgement was invalid');
    }
  } catch (error) {
    connection.close();
    throw error;
  }
  timer = setInterval(heartbeat, keepaliveMs);
  timer.unref?.();
  const closed = connection.waitClosed().finally(() => clearInterval(timer));
  return { socket: connection, closed };
}

async function currentVersion(opts, tripKey) {
  assertTripKey(tripKey);
  const client = await clientFor(opts);
  const data = await client.get(`/api/tripPlans/${encodeURIComponent(tripKey)}?clientSchemaVersion=2`);
  const value = data?.tripPlan?.overallVersion;
  if (!Number.isInteger(value) || value < 0) throw new NetworkError('Wanderlog trip response has no valid overallVersion');
  return value;
}

async function clientFor(opts) {
  const token = await loadToken(opts);
  if (!token) throw new AuthRequiredError();
  return createClient({ ...opts, baseUrl: opts.baseUrl || token.baseUrl, cookies: token.cookies });
}

async function connect(opts, tripKey) {
  const token = await loadToken(opts);
  if (!token) throw new AuthRequiredError();
  const baseUrl = new URL(opts.baseUrl || token.baseUrl);
  baseUrl.protocol = baseUrl.protocol === 'http:' ? 'ws:' : 'wss:';
  baseUrl.pathname = `/api/tripPlans/wsOverall/${encodeURIComponent(tripKey)}`;
  baseUrl.search = '?clientSchemaVersion=2';
  const headers = {
    'User-Agent': 'wlog/0.3.11',
    Origin: new URL(opts.baseUrl || token.baseUrl).origin,
    Cookie: buildCookieHeader(token.cookies),
  };
  const WebSocketImpl = opts.WebSocketImpl || globalThis.WebSocket;
  if (!WebSocketImpl) throw new NetworkError('WebSocket is unavailable; use Node 22 or newer');
  const socket = new WebSocketImpl(baseUrl, headersEmpty(optionsFor(WebSocketImpl, headers)) ? undefined : optionsFor(WebSocketImpl, headers));
  return new ShareDbConnection(socket, tripKey);
}

function optionsFor(_WebSocketImpl, headers) {
  return { headers };
}

function headersEmpty(value) {
  return !value?.headers;
}

class ShareDbConnection {
  constructor(socket) {
    this.socket = socket;
    this.closed = false;
    this.listeners = new Set();
    this.waiters = new Map();
    this.closePromise = new Promise(resolve => { this.resolveClose = resolve; });
    this.ready = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new NetworkError('Wanderlog websocket connection timed out')), REQUEST_TIMEOUT_MS);
      this.socket.addEventListener('open', () => {
        clearTimeout(timeout);
        this.next('hs').then(resolve, reject);
        this.socket.send(JSON.stringify({ a: 'hs', id: null, protocol: 1, protocolMinor: 2 }));
      }, { once: true });
      this.socket.addEventListener('error', () => {
        clearTimeout(timeout);
        reject(new NetworkError('Wanderlog websocket connection failed'));
      }, { once: true });
    });
    this.socket.addEventListener('message', event => {
      let message;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      for (const listener of this.listeners) listener(message);
      const waiters = this.waiters.get(message.a) || [];
      this.waiters.delete(message.a);
      for (const waiter of waiters) {
        clearTimeout(waiter.timeout);
        waiter.resolve(message);
      }
    });
    this.socket.addEventListener('close', () => {
      this.closed = true;
      for (const waiters of this.waiters.values()) {
        for (const waiter of waiters) {
          clearTimeout(waiter.timeout);
          waiter.reject(new NetworkError('Wanderlog websocket connection closed'));
        }
      }
      this.waiters.clear();
      this.resolveClose();
    }, { once: true });
  }

  send(value) {
    if (this.closed) throw new NetworkError('Wanderlog websocket connection closed');
    this.socket.send(JSON.stringify(value));
  }

  next(action) {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new NetworkError(`Wanderlog websocket ${action} timed out`)), REQUEST_TIMEOUT_MS);
      const waiters = this.waiters.get(action) || [];
      waiters.push({ resolve, reject, timeout });
      this.waiters.set(action, waiters);
    });
  }

  onMessage(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  waitClosed() {
    return this.closePromise;
  }

  close(...args) {
    if (!this.closed) {
      this.closed = true;
      this.socket.close(...args);
      this.resolveClose();
    }
  }
}

function resultingVersion(message, fallback) {
  if (message?.error) throw new NetworkError('Wanderlog websocket request was rejected');
  let version = Number.isInteger(message?.v) ? message.v : fallback;
  if (message?.a === 'op') version += 1;
  const data = Array.isArray(message?.data) ? message.data : [];
  for (const item of data) {
    if (Number.isInteger(item?.v)) version = Math.max(version, item.v + 1);
  }
  return Math.max(fallback, version);
}

function assertTripKey(tripKey) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(String(tripKey || ''))) throw new UsageError('Usage requires a valid trip key');
}

function parseVersion(value, label = '--since') {
  if (value == null || value === '') throw new UsageError(`${label} must be a non-negative integer`);
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) throw new UsageError(`${label} must be a non-negative integer`);
  return number;
}

function positiveMs(value, fallback, label) {
  if (value == null) return fallback;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new UsageError(`${label} must be positive`);
  return number;
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

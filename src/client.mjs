import { setTimeout as sleep } from 'node:timers/promises';
import { loadToken } from './token-store.mjs';
import { ApiError, AuthExpiredError, AuthRequiredError, NetworkError, NotFoundError, redact } from './errors.mjs';

const DEFAULT_BASE_URL = 'https://wanderlog.com';
// Reads only: per-attempt limit covering headers and body, and the pause before the one retry.
// 25 s: three slow reads (51 s each) leave about 27 s of the caller's 180 s cap for the POST in sync apply/restore.
const DEFAULT_READ_TIMEOUT_MS = 25_000;
const DEFAULT_RETRY_DELAY_MS = 1_000;

export function createClient(opts = {}) {
  const baseUrl = (opts.baseUrl || DEFAULT_BASE_URL).replace(/\/$/, '');
  const readTimeoutMs = opts.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
  const retryDelayMs = opts.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  let tokenPromise = null;

  async function resolveCookies() {
    if (opts.cookies) return opts.cookies;
    if (!tokenPromise) tokenPromise = loadToken(opts);
    const token = await tokenPromise;
    if (!token) throw new AuthRequiredError();
    return token.cookies;
  }

  async function request(method, requestPath, body) {
    const cookies = await resolveCookies();
    const headers = {
      Accept: 'application/json',
      'User-Agent': 'wlog/0.1.0',
      Cookie: buildCookieHeader(cookies),
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    const init = { method, headers, body: body === undefined ? undefined : JSON.stringify(body) };

    // A write's outcome may be uncertain after a failure, so it is sent once.
    if (method !== 'GET') return send(requestPath, init);

    for (let attempt = 1; ; attempt += 1) {
      try {
        return await send(requestPath, init, readTimeoutMs);
      } catch (err) {
        const transient = err instanceof NetworkError
          || (err instanceof ApiError && (err.status === 429 || err.status >= 500));
        if (!transient) throw err;
        if (attempt === 2) {
          err.message += ` (after ${attempt} attempts)`;
          throw err;
        }
        await sleep(retryDelayMs);
      }
    }
  }

  async function send(requestPath, init, timeoutMs) {
    const isRead = timeoutMs !== undefined;
    let response;
    let text;
    try {
      response = await fetch(`${baseUrl}${requestPath}`, isRead ? { ...init, signal: AbortSignal.timeout(timeoutMs) } : init);
      if (isRead) text = await response.text();
    } catch (err) {
      const reason = err.name === 'TimeoutError' ? `request timed out after ${timeoutMs} ms` : err.message;
      throw new NetworkError(redact(`Network error while contacting Wanderlog: ${reason}`));
    }

    if (!isRead) text = await response.text();
    const data = parseJson(text, response.status);
    if (response.status === 401 || response.status === 403) throw new AuthExpiredError();
    if (response.status === 404) throw new NotFoundError(`Wanderlog resource not found: ${requestPath}`);
    if (response.status >= 500) throw new ApiError(`Wanderlog API server error (${response.status})`, response.status);
    if (!response.ok) throw new ApiError(redact(`Wanderlog API error (${response.status}): ${text.slice(0, 200)}`), response.status);
    return data;
  }

  return {
    get: request.bind(null, 'GET'),
    post: request.bind(null, 'POST'),
    del: request.bind(null, 'DELETE'),
    put: request.bind(null, 'PUT'),
    baseUrl,
  };
}

export async function validateSession(client, opts = {}) {
  // Wanderlog does not publish an auth API. Try common current-user endpoints
  // first; if they are absent (404) or return non-JSON (HTML), fall through.
  // Auth errors (401/403) are surfaced; anything else means "endpoint not usable".
  for (const userPath of ['/api/users/me', '/api/users/current']) {
    try {
      const data = await client.get(userPath);
      const userId = extractUserId(data);
      if (userId != null) return { userId: String(userId), raw: data };
    } catch (err) {
      if (err instanceof AuthExpiredError) throw err;
      // NotFoundError, ApiError (HTML response, server error), etc. → try next
      continue;
    }
  }

  // No reliable /me endpoint. Probe an authenticated list endpoint with the
  // supplied user id to verify the cookie actually authenticates us.
  if (opts.userId) {
    try {
      await client.get(`/api/tripPlans?userId=${encodeURIComponent(opts.userId)}`);
      return { userId: String(opts.userId), raw: null };
    } catch (err) {
      if (err instanceof AuthExpiredError) throw err;
      throw new Error(`Could not validate session with userId=${opts.userId}: ${err.message}`);
    }
  }
  throw new Error('Could not discover userId; pass --user-id <id> to wlog auth login');
}

export function buildCookieHeader(cookies = []) {
  return cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; ');
}

function parseJson(text, status) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    if (status >= 400) return { error: text.slice(0, 200) };
    throw new ApiError(`Failed to parse Wanderlog response (${status})`, status);
  }
}

function extractUserId(data) {
  if (!data || typeof data !== 'object') return null;
  return data.userId ?? data.id ?? data.user?.id ?? data.data?.id ?? data.data?.userId ?? data.data?.user?.id ?? null;
}

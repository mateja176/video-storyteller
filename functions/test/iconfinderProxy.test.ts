import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createClosedTokenHandler,
  createIconfinderSearchHandler,
  createWindowRateLimiter,
  type IconfinderProxyOptions,
  type ProxyRequest,
  type ProxyResponse,
  type SafeLogEntry,
} from '../src/iconfinderProxy';

const CLIENT_ID = 'synthetic-client-id';
const CLIENT_SECRET = 'synthetic-client-secret';
const USER_TOKEN = 'synthetic-firebase-id-token';
const OAUTH_TOKEN = 'synthetic-oauth-access-token';
const UID = 'synthetic-user';

interface MockResponse {
  statusCode: number;
  body: string;
  headers: Record<string, string | number | readonly string[]>;
  setHeader(name: string, value: string | number | readonly string[]): void;
  end(chunk?: string): void;
}

interface RecordedCall {
  url: string;
  init: RequestInit;
}

function createMockResponse(): MockResponse {
  const res = {
    statusCode: 0,
    body: '',
    headers: {} as Record<string, string | number | readonly string[]>,
    setHeader(name: string, value: string | number | readonly string[]) {
      this.headers[name.toLowerCase()] = value;
    },
    end(chunk?: string) {
      this.body = chunk ?? '';
    },
  };
  return res;
}

function createRequest(options: {
  method?: string;
  url?: string;
  headers?: Record<string, string>;
  query?: Record<string, unknown>;
}): ProxyRequest {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    headers[name.toLowerCase()] = value;
  }
  return {
    method: options.method ?? 'GET',
    url: options.url ?? '/iconfinderSearch',
    headers,
    query: options.query,
  } as ProxyRequest;
}

async function invoke(
  handler: (req: ProxyRequest, res: ProxyResponse) => Promise<void> | void,
  req: ProxyRequest,
): Promise<{
  status: number;
  body: Record<string, unknown> | null;
  raw: string;
  headers: Record<string, string | number | readonly string[]>;
}> {
  const res = createMockResponse();
  await handler(req, res as unknown as ProxyResponse);
  return {
    status: res.statusCode,
    body: res.body ? (JSON.parse(res.body) as Record<string, unknown>) : null,
    raw: res.body,
    headers: res.headers,
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function textResponse(status: number, body: string): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/plain' },
  });
}

function createFetchMock(
  impl: (url: string, init: RequestInit) => Response | Promise<Response>,
): { fetchFn: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const requestInit = init ?? {};
    calls.push({ url, init: requestInit });
    return impl(url, requestInit);
  };
  return { fetchFn, calls };
}

function authorizedRequest(
  query: Record<string, unknown> | string,
  extraHeaders?: Record<string, string>,
): ProxyRequest {
  const url = typeof query === 'string' ? query : '/iconfinderSearch';
  return createRequest({
    url,
    headers: {
      authorization: `Bearer ${USER_TOKEN}`,
      ...extraHeaders,
    },
    query: typeof query === 'string' ? undefined : query,
  });
}

function successFetch(): { fetchFn: typeof fetch; calls: RecordedCall[] } {
  return createFetchMock(async (url) => {
    if (url.startsWith('https://upstream.test/token')) {
      return jsonResponse(200, {
        access_token: OAUTH_TOKEN,
        expires_in: 3600,
      });
    }
    return jsonResponse(200, {
      icons: [{ icon_id: 7, tags: ['cat'] }],
      total_count: 1,
    });
  });
}

function createHandler(
  overrides: Partial<IconfinderProxyOptions> = {},
  logs: SafeLogEntry[] = [],
) {
  const fetched = successFetch();
  const options: IconfinderProxyOptions = {
    verifyIdToken: async (idToken: string) => {
      if (idToken !== USER_TOKEN) {
        throw new Error('rejected synthetic token');
      }
      return { uid: UID };
    },
    getCredentials: () => ({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    }),
    fetchFn: fetched.fetchFn,
    tokenUrl: 'https://upstream.test/token',
    searchUrl: 'https://upstream.test/search',
    timeoutMs: 50,
    rateLimitMax: 30,
    rateLimitWindowMs: 60_000,
    now: () => 1_700_000_000_000,
    logger: (entry) => {
      logs.push(entry);
    },
    allowedOrigins: ['https://app.test'],
    ...overrides,
  };
  return {
    handler: createIconfinderSearchHandler(options),
    calls: fetched.calls,
    logs,
  };
}

function assertNoSecrets(value: unknown): void {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  assert.equal(serialized.includes(CLIENT_SECRET), false);
  assert.equal(serialized.includes(OAUTH_TOKEN), false);
  assert.equal(serialized.includes(USER_TOKEN), false);
  assert.equal(serialized.includes(CLIENT_ID), false);
}

describe('iconfinder search proxy', () => {
  it('rejects a missing Firebase identity before any upstream call', async () => {
    const { handler, calls } = createHandler();
    const response = await invoke(
      handler,
      createRequest({ url: '/iconfinderSearch?query=cat' }),
    );
    assert.equal(response.status, 401);
    assert.deepEqual(response.body, {
      error: 'unauthorized',
      message: 'Authentication required.',
    });
    assert.equal(calls.length, 0);
    assertNoSecrets(response.raw);
  });

  it('rejects a synthetic identity the verifier refuses', async () => {
    const logs: SafeLogEntry[] = [];
    const { handler, calls } = createHandler(
      {
        verifyIdToken: async () => {
          throw new Error(`bad token ${USER_TOKEN} secret ${CLIENT_SECRET}`);
        },
      },
      logs,
    );
    const response = await invoke(
      handler,
      authorizedRequest({ query: 'cat' }),
    );
    assert.equal(response.status, 401);
    assert.equal(calls.length, 0);
    assert.deepEqual(logs, [
      {
        event: 'iconfinder_auth_rejected',
        statusCode: 401,
        reason: 'invalid_token',
      },
    ]);
    assertNoSecrets(response.raw);
    assertNoSecrets(logs);
  });

  it('rejects a verifier result that has no uid', async () => {
    const { handler, calls } = createHandler({
      verifyIdToken: async () => ({ uid: '' }),
    });
    const response = await invoke(handler, authorizedRequest({ query: 'cat' }));
    assert.equal(response.status, 401);
    assert.equal(calls.length, 0);
  });

  it('rejects an oversized Authorization header without calling the verifier', async () => {
    let called = false;
    const { handler } = createHandler({
      verifyIdToken: async () => {
        called = true;
        return { uid: UID };
      },
    });
    const response = await invoke(
      handler,
      createRequest({
        url: '/iconfinderSearch?query=cat',
        headers: { authorization: `Bearer ${'a'.repeat(9000)}` },
      }),
    );
    assert.equal(response.status, 401);
    assert.equal(called, false);
  });

  it('searches with server credentials and free commercial filters', async () => {
    const { handler, calls } = createHandler();
    const response = await invoke(
      handler,
      authorizedRequest({
        query: 'red cat',
        offset: '20',
        count: '5',
        premium: 'true',
        license: 'free',
      }),
    );
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, {
      icons: [{ icon_id: 7, tags: ['cat'] }],
      total_count: 1,
    });
    assert.equal(calls.length, 2);

    const tokenCall = calls[0];
    assert.equal(tokenCall.url, 'https://upstream.test/token');
    assert.equal(tokenCall.init.method, 'POST');
    const tokenBody = String(tokenCall.init.body);
    assert.equal(tokenBody.includes('grant_type=jwt_bearer'), true);
    assert.equal(tokenBody.includes(`client_id=${CLIENT_ID}`), true);
    assert.equal(
      tokenBody.includes(`client_secret=${encodeURIComponent(CLIENT_SECRET)}`) ||
        tokenBody.includes(`client_secret=${CLIENT_SECRET}`),
      true,
    );

    const searchCall = calls[1];
    const searchUrl = new URL(searchCall.url);
    assert.equal(searchUrl.origin + searchUrl.pathname, 'https://upstream.test/search');
    assert.equal(searchUrl.searchParams.get('premium'), 'false');
    assert.equal(searchUrl.searchParams.get('license'), 'commercial');
    assert.equal(searchUrl.searchParams.get('size_minimum'), '256');
    assert.equal(searchUrl.searchParams.get('size_maximum'), '1024');
    assert.equal(searchUrl.searchParams.get('query'), 'red cat');
    assert.equal(searchUrl.searchParams.get('offset'), '20');
    assert.equal(searchUrl.searchParams.get('count'), '5');
    const searchHeaders = new Headers(searchCall.init.headers);
    assert.equal(searchHeaders.get('authorization'), `JWT ${OAUTH_TOKEN}`);
    assert.equal(JSON.stringify(searchCall).includes(USER_TOKEN), false);
    assertNoSecrets(response.raw);
  });

  it('keeps injected query text inside the query parameter', async () => {
    const { handler, calls } = createHandler();
    const response = await invoke(
      handler,
      authorizedRequest({ query: 'cat&premium=true' }),
    );
    assert.equal(response.status, 200);
    const searchUrl = new URL(calls[1].url);
    assert.equal(searchUrl.searchParams.get('query'), 'cat&premium=true');
    assert.equal(searchUrl.searchParams.get('premium'), 'false');
  });

  it('uses default offset and count when they are omitted', async () => {
    const { handler, calls } = createHandler();
    const response = await invoke(handler, authorizedRequest({ query: 'cat' }));
    assert.equal(response.status, 200);
    const searchUrl = new URL(calls[1].url);
    assert.equal(searchUrl.searchParams.get('offset'), '0');
    assert.equal(searchUrl.searchParams.get('count'), '10');
  });

  it('rejects empty, oversized, and control-character queries', async () => {
    const { handler, calls } = createHandler();
    const empty = await invoke(handler, authorizedRequest({ query: '   ' }));
    const missing = await invoke(handler, authorizedRequest({}));
    const huge = await invoke(
      handler,
      authorizedRequest({ query: 'a'.repeat(101) }),
    );
    const control = await invoke(
      handler,
      authorizedRequest({ query: 'cat\npremium' }),
    );
    const literalMissing = await invoke(
      handler,
      authorizedRequest({ query: 'missing' }),
    );
    const literalInvalid = await invoke(
      handler,
      authorizedRequest({ query: 'invalid' }),
    );
    assert.equal(empty.status, 400);
    assert.equal(missing.status, 400);
    assert.equal(huge.status, 400);
    assert.equal(control.status, 400);
    assert.equal(literalMissing.status, 200);
    assert.equal(literalInvalid.status, 200);
    assert.equal(calls.filter((call) => call.url.includes('/search')).length, 2);
    assert.equal(huge.body?.error, 'invalid_request');
  });

  it('rejects offsets and counts outside the allowed range', async () => {
    const { handler, calls } = createHandler();
    const cases = [
      { offset: '-1' },
      { offset: '5001' },
      { offset: '1.5' },
      { offset: 'nope' },
      { count: '0' },
      { count: '51' },
      { count: '10abc' },
    ];
    for (const query of cases) {
      const response = await invoke(
        handler,
        authorizedRequest({ query: 'cat', ...query }),
      );
      assert.equal(response.status, 400, JSON.stringify(query));
    }
    const nonString = await invoke(
      handler,
      authorizedRequest({ query: 'cat', offset: 4, count: { bad: true } }),
    );
    assert.equal(nonString.status, 400);
    assert.equal(calls.length, 0);
  });

  it('accepts the maximum offset and count', async () => {
    const { handler, calls } = createHandler();
    const response = await invoke(
      handler,
      authorizedRequest({ query: 'a'.repeat(100), offset: '5000', count: '50' }),
    );
    assert.equal(response.status, 200);
    const searchUrl = new URL(calls[1].url);
    assert.equal(searchUrl.searchParams.get('offset'), '5000');
    assert.equal(searchUrl.searchParams.get('count'), '50');
    assert.equal(searchUrl.searchParams.get('query'), 'a'.repeat(100));
  });

  it('rejects unsupported methods and disallowed origins before upstream work', async () => {
    const { handler, calls } = createHandler();
    const post = await invoke(
      handler,
      createRequest({
        method: 'POST',
        url: '/iconfinderSearch?query=cat',
        headers: { authorization: `Bearer ${USER_TOKEN}` },
      }),
    );
    assert.equal(post.status, 405);
    assert.equal(post.headers.allow, 'GET, OPTIONS');

    const options = await invoke(
      handler,
      createRequest({
        method: 'OPTIONS',
        headers: { origin: 'https://app.test' },
      }),
    );
    assert.equal(options.status, 204);
    assert.equal(options.headers['access-control-allow-origin'], 'https://app.test');

    const blockedOptions = await invoke(
      handler,
      createRequest({
        method: 'OPTIONS',
        headers: { origin: 'https://evil.test' },
      }),
    );
    assert.equal(blockedOptions.status, 403);

    const blockedGet = await invoke(
      handler,
      createRequest({
        method: 'GET',
        url: '/iconfinderSearch?query=cat',
        headers: {
          origin: 'https://evil.test',
          authorization: `Bearer ${USER_TOKEN}`,
        },
      }),
    );
    assert.equal(blockedGet.status, 403);
    assert.equal(calls.length, 0);
  });

  it('rate limits each synthetic user independently', async () => {
    let current = 1_000_000;
    const { handler, calls } = createHandler({
      rateLimitMax: 2,
      rateLimitWindowMs: 60_000,
      now: () => current,
      verifyIdToken: async (idToken: string) => {
        if (idToken === 'user-b-token') {
          return { uid: 'user-b' };
        }
        if (idToken !== USER_TOKEN) {
          throw new Error('rejected');
        }
        return { uid: UID };
      },
    });
    const first = await invoke(handler, authorizedRequest({ query: 'cat' }));
    const second = await invoke(handler, authorizedRequest({ query: 'cat' }));
    const third = await invoke(handler, authorizedRequest({ query: 'cat' }));
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(third.status, 429);
    assert.equal(third.headers['retry-after'], '60');
    assert.equal(third.body?.error, 'rate_limited');
    assertNoSecrets(third.raw);

    const otherUser = await invoke(
      handler,
      createRequest({
        url: '/iconfinderSearch?query=dog',
        headers: { authorization: 'Bearer user-b-token' },
        query: { query: 'dog' },
      }),
    );
    assert.equal(otherUser.status, 200);

    current += 60_000;
    const afterWindow = await invoke(handler, authorizedRequest({ query: 'cat' }));
    assert.equal(afterWindow.status, 200);
    assert.equal(calls.filter((call) => call.url.includes('/token')).length >= 1, true);
  });

  it('returns a safe 503 when server credentials are missing', async () => {
    const logs: SafeLogEntry[] = [];
    const { handler, calls } = createHandler({ getCredentials: () => null }, logs);
    const response = await invoke(handler, authorizedRequest({ query: 'cat' }));
    assert.equal(response.status, 503);
    assert.equal(response.body?.error, 'service_unavailable');
    assert.equal(calls.length, 0);
    assert.deepEqual(logs[0], {
      event: 'iconfinder_misconfigured',
      statusCode: 503,
      reason: 'missing_credentials',
    });
    assertNoSecrets(response.raw);
  });

  it('hides echoed secrets when the token endpoint fails', async () => {
    const logs: SafeLogEntry[] = [];
    const fetched = createFetchMock(async () =>
      jsonResponse(400, {
        error: 'invalid_client',
        client_secret: CLIENT_SECRET,
        access_token: OAUTH_TOKEN,
      }),
    );
    const { handler } = createHandler({ fetchFn: fetched.fetchFn }, logs);
    const response = await invoke(handler, authorizedRequest({ query: 'cat' }));
    assert.equal(response.status, 502);
    assert.equal(response.body?.error, 'upstream_error');
    assert.equal(
      response.body?.message,
      'Image search is temporarily unavailable.',
    );
    assert.equal(logs[0]?.reason, 'oauth_non_ok_status');
    assertNoSecrets(response.raw);
    assertNoSecrets(logs);
  });

  it('returns 504 when the upstream token call times out', async () => {
    const logs: SafeLogEntry[] = [];
    const fetched = createFetchMock(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          const onAbort = () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          };
          if (init.signal?.aborted) {
            onAbort();
            return;
          }
          init.signal?.addEventListener('abort', onAbort, { once: true });
        }),
    );
    const { handler } = createHandler(
      { fetchFn: fetched.fetchFn, timeoutMs: 20 },
      logs,
    );
    const response = await invoke(handler, authorizedRequest({ query: 'cat' }));
    assert.equal(response.status, 504);
    assert.equal(response.body?.error, 'upstream_timeout');
    assert.equal(logs[0]?.reason, 'upstream_timeout');
    assertNoSecrets(response.raw);
    assertNoSecrets(logs);
  });

  it('returns a safe 502 for invalid token payloads and search failures', async () => {
    const invalidJson = createFetchMock(async () => textResponse(200, 'not-json'));
    const missingToken = createFetchMock(async () =>
      jsonResponse(200, { token_type: 'Bearer' }),
    );
    const searchFailure = createFetchMock(async (url) => {
      if (url.includes('/token')) {
        return jsonResponse(200, { access_token: OAUTH_TOKEN, expires_in: 3600 });
      }
      return jsonResponse(500, {
        error: 'boom',
        access_token: OAUTH_TOKEN,
        client_secret: CLIENT_SECRET,
      });
    });
    const badSearchPayload = createFetchMock(async (url) => {
      if (url.includes('/token')) {
        return jsonResponse(200, { access_token: OAUTH_TOKEN, expires_in: 3600 });
      }
      return jsonResponse(200, { icons: 'nope' });
    });

    for (const fetched of [invalidJson, missingToken, searchFailure, badSearchPayload]) {
      const logs: SafeLogEntry[] = [];
      const { handler } = createHandler({ fetchFn: fetched.fetchFn }, logs);
      const response = await invoke(handler, authorizedRequest({ query: 'cat' }));
      assert.equal(response.status, 502);
      assert.equal(response.body?.error, 'upstream_error');
      assertNoSecrets(response.raw);
      assertNoSecrets(logs);
    }
  });

  it('refreshes the server token once after an upstream 401', async () => {
    let searchAttempts = 0;
    const fetched = createFetchMock(async (url) => {
      if (url.includes('/token')) {
        return jsonResponse(200, {
          access_token: OAUTH_TOKEN,
          expires_in: 3600,
        });
      }
      searchAttempts += 1;
      if (searchAttempts === 1) {
        return jsonResponse(401, { error: 'invalid_token', access_token: OAUTH_TOKEN });
      }
      return jsonResponse(200, { icons: [], total_count: 0 });
    });
    const { handler } = createHandler({ fetchFn: fetched.fetchFn });
    const response = await invoke(handler, authorizedRequest({ query: 'cat' }));
    assert.equal(response.status, 200);
    assert.equal(fetched.calls.filter((call) => call.url.includes('/token')).length, 2);
    assert.equal(
      fetched.calls.filter((call) => call.url.includes('/search')).length,
      2,
    );
    assertNoSecrets(response.raw);
  });

  it('reuses a cached server token for a later search', async () => {
    const { handler, calls } = createHandler();
    const first = await invoke(handler, authorizedRequest({ query: 'cat' }));
    const second = await invoke(handler, authorizedRequest({ query: 'dog' }));
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(calls.filter((call) => call.url.includes('/token')).length, 1);
    assert.equal(calls.filter((call) => call.url.includes('/search')).length, 2);
  });

  it('does not log secrets through the default logger', async () => {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((arg) => String(arg)).join(' '));
    };
    try {
      const fetched = createFetchMock(async () =>
        jsonResponse(500, { client_secret: CLIENT_SECRET, access_token: OAUTH_TOKEN }),
      );
      const handler = createIconfinderSearchHandler({
        verifyIdToken: async () => ({ uid: UID }),
        getCredentials: () => ({
          clientId: CLIENT_ID,
          clientSecret: CLIENT_SECRET,
        }),
        fetchFn: fetched.fetchFn,
        tokenUrl: 'https://upstream.test/token',
        searchUrl: 'https://upstream.test/search',
        timeoutMs: 50,
        now: () => 1_700_000_000_000,
        allowedOrigins: ['https://app.test'],
      });
      const response = await invoke(handler, authorizedRequest({ query: 'cat' }));
      assert.equal(response.status, 502);
      assertNoSecrets(warnings.join('\n'));
      assert.equal(warnings.length > 0, true);
    } finally {
      console.warn = original;
    }
  });
});

describe('legacy token endpoint', () => {
  it('closes public token minting with 410 Gone', async () => {
    const handler = createClosedTokenHandler();
    for (const method of ['GET', 'POST', 'PUT']) {
      const response = await invoke(handler, createRequest({ method, url: '/token' }));
      assert.equal(response.status, 410);
      assert.equal(response.body?.error, 'gone');
      assert.equal(String(response.body?.message).includes('iconfinderSearch'), true);
      assertNoSecrets(response.raw);
    }
  });
});

describe('window rate limiter', () => {
  it('blocks a key only inside its window', () => {
    let current = 0;
    const limiter = createWindowRateLimiter({
      maxRequests: 1,
      windowMs: 1000,
      now: () => current,
    });
    assert.equal(limiter.check('user').allowed, true);
    assert.equal(limiter.check('user').allowed, false);
    assert.equal(limiter.check('other').allowed, true);
    current = 1000;
    assert.equal(limiter.check('user').allowed, true);
  });
});

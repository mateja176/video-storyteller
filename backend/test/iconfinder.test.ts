import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createApp } from '../src/app.ts';
import { LocalMediaStore, LocalStoryStore } from '../src/local/index.ts';
import { startLocalServer } from '../src/localServer.ts';
import type {
  AuthVerifier,
  IconfinderCredentialsProvider,
  SafeLogEntry,
} from '../src/ports.ts';
import { createWindowRateLimiter } from '../src/routes/iconfinder.ts';

const CLIENT_ID = 'synthetic-client-id';
const CLIENT_SECRET = 'synthetic-client-secret';
const USER_TOKEN = 'synthetic-cognito-id-token';
const OAUTH_TOKEN = 'synthetic-oauth-access-token';
const UID = 'synthetic-user';

interface RecordedCall {
  url: string;
  init: RequestInit;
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

function successFetch() {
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

function assertNoSecrets(value: unknown): void {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  assert.equal(serialized.includes(CLIENT_SECRET), false);
  assert.equal(serialized.includes(OAUTH_TOKEN), false);
  assert.equal(serialized.includes(USER_TOKEN), false);
  assert.equal(serialized.includes(CLIENT_ID), false);
}

function buildSearchApp(overrides: {
  authVerifier?: AuthVerifier;
  credentialsProvider?: IconfinderCredentialsProvider;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  now?: () => number;
  logs?: SafeLogEntry[];
  useDefaultLogger?: boolean;
} = {}) {
  const fetched = successFetch();
  const logs = overrides.logs ?? [];
  const mediaStore = new LocalMediaStore();
  const app = createApp({
    authVerifier: overrides.authVerifier ?? {
      async verifyIdToken(idToken: string) {
        if (idToken !== USER_TOKEN) {
          throw new Error('rejected synthetic token');
        }
        return {
          uid: UID,
          displayName: 'Synthetic',
          email: null,
          phoneNumber: null,
          photoURL: null,
        };
      },
    },
    storyStore: new LocalStoryStore(),
    mediaStore,
    iconfinderCredentialsProvider: overrides.credentialsProvider ?? {
      async getCredentials() {
        return { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET };
      },
    },
    allowedOrigins: ['https://app.test'],
    now: overrides.now ?? (() => 1_700_000_000_000),
    logger: overrides.useDefaultLogger
      ? undefined
      : (entry) => {
          logs.push(entry);
        },
    iconfinder: {
      fetchFn: overrides.fetchFn ?? fetched.fetchFn,
      tokenUrl: 'https://upstream.test/token',
      searchUrl: 'https://upstream.test/search',
      timeoutMs: overrides.timeoutMs ?? 50,
      rateLimitMax: overrides.rateLimitMax ?? 30,
      rateLimitWindowMs: overrides.rateLimitWindowMs ?? 60_000,
    },
  });

  return {
    app,
    calls: fetched.calls,
    logs,
    cleanup() {
      mediaStore.cleanup();
    },
  };
}

function searchUrl(params: Record<string, string>): string {
  const u = new URL('http://api.test/api/iconfinder/search');
  for (const [k, v] of Object.entries(params)) {
    u.searchParams.set(k, v);
  }
  return u.toString();
}

describe('iconfinder search proxy (/api/iconfinder/search)', () => {
  it('rejects a missing identity before any upstream call', async () => {
    const h = buildSearchApp();
    try {
      const res = await h.app.request(searchUrl({ query: 'cat' }));
      assert.equal(res.status, 401);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const raw = await res.text();
      assert.deepEqual(JSON.parse(raw), {
        error: 'unauthorized',
        message: 'Authentication required.',
      });
      assert.equal(h.calls.length, 0);
      assertNoSecrets(raw);
    } finally {
      h.cleanup();
    }
  });

  it('rejects a token the verifier refuses and emits a safe log', async () => {
    const logs: SafeLogEntry[] = [];
    const h = buildSearchApp({
      authVerifier: {
        async verifyIdToken() {
          throw new Error(`bad token ${USER_TOKEN} secret ${CLIENT_SECRET}`);
        },
      },
      logs,
    });
    try {
      const res = await h.app.request(searchUrl({ query: 'cat' }), {
        headers: { authorization: `Bearer ${USER_TOKEN}` },
      });
      assert.equal(res.status, 401);
      const raw = await res.text();
      assert.equal(h.calls.length, 0);
      assert.deepEqual(logs, [
        {
          event: 'iconfinder_auth_rejected',
          statusCode: 401,
          reason: 'invalid_token',
        },
      ]);
      assertNoSecrets(raw);
      assertNoSecrets(logs);
    } finally {
      h.cleanup();
    }
  });

  it('rejects a verifier result with empty uid', async () => {
    const h = buildSearchApp({
      authVerifier: {
        async verifyIdToken() {
          return {
            uid: '',
            displayName: null,
            email: null,
            phoneNumber: null,
            photoURL: null,
          };
        },
      },
    });
    try {
      const res = await h.app.request(searchUrl({ query: 'cat' }), {
        headers: { authorization: `Bearer ${USER_TOKEN}` },
      });
      assert.equal(res.status, 401);
      assert.equal(h.calls.length, 0);
    } finally {
      h.cleanup();
    }
  });

  it('rejects an oversized Authorization header without calling verifier', async () => {
    let called = false;
    const h = buildSearchApp({
      authVerifier: {
        async verifyIdToken() {
          called = true;
          return {
            uid: UID,
            displayName: null,
            email: null,
            phoneNumber: null,
            photoURL: null,
          };
        },
      },
    });
    try {
      const res = await h.app.request(searchUrl({ query: 'cat' }), {
        headers: { authorization: `Bearer ${'a'.repeat(9000)}` },
      });
      assert.equal(res.status, 401);
      assert.equal(called, false);
    } finally {
      h.cleanup();
    }
  });

  it('searches with server credentials and forces free commercial filters', async () => {
    const h = buildSearchApp();
    try {
      const res = await h.app.request(
        searchUrl({
          query: 'red cat',
          offset: '20',
          count: '5',
          premium: 'true',
          license: 'free',
        }),
        { headers: { authorization: `Bearer ${USER_TOKEN}` } },
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const raw = await res.text();
      assert.deepEqual(JSON.parse(raw), {
        icons: [{ icon_id: 7, tags: ['cat'] }],
        total_count: 1,
      });
      assert.equal(h.calls.length, 2);

      const tokenCall = h.calls[0]!;
      assert.equal(tokenCall.url, 'https://upstream.test/token');
      assert.equal(tokenCall.init.method, 'POST');
      const tokenBody = String(tokenCall.init.body);
      assert.equal(tokenBody.includes('grant_type=jwt_bearer'), true);
      assert.equal(tokenBody.includes(`client_id=${CLIENT_ID}`), true);
      assert.equal(tokenBody.includes(`client_secret=${CLIENT_SECRET}`), true);

      const searchCall = h.calls[1]!;
      const upstream = new URL(searchCall.url);
      assert.equal(upstream.origin + upstream.pathname, 'https://upstream.test/search');
      assert.equal(upstream.searchParams.get('premium'), 'false');
      assert.equal(upstream.searchParams.get('license'), 'commercial');
      assert.equal(upstream.searchParams.get('size_minimum'), '256');
      assert.equal(upstream.searchParams.get('size_maximum'), '1024');
      assert.equal(upstream.searchParams.get('query'), 'red cat');
      assert.equal(upstream.searchParams.get('offset'), '20');
      assert.equal(upstream.searchParams.get('count'), '5');
      const headers = new Headers(searchCall.init.headers);
      assert.equal(headers.get('authorization'), `JWT ${OAUTH_TOKEN}`);
      assert.equal(JSON.stringify(searchCall).includes(USER_TOKEN), false);
      assertNoSecrets(raw);
    } finally {
      h.cleanup();
    }
  });

  it('keeps injected query text inside the query parameter and applies default offset/count', async () => {
    const h = buildSearchApp();
    try {
      const injected = await h.app.request(
        searchUrl({ query: 'cat&premium=true' }),
        { headers: { authorization: `Bearer ${USER_TOKEN}` } },
      );
      assert.equal(injected.status, 200);
      const u1 = new URL(h.calls[1]!.url);
      assert.equal(u1.searchParams.get('query'), 'cat&premium=true');
      assert.equal(u1.searchParams.get('premium'), 'false');
      assert.equal(u1.searchParams.get('offset'), '0');
      assert.equal(u1.searchParams.get('count'), '10');
    } finally {
      h.cleanup();
    }
  });

  it('rejects empty, missing, oversized, and control-character queries while accepting literal missing/invalid', async () => {
    const h = buildSearchApp();
    try {
      const auth = { authorization: `Bearer ${USER_TOKEN}` };
      assert.equal((await h.app.request(searchUrl({ query: '   ' }), { headers: auth })).status, 400);
      assert.equal((await h.app.request('http://api.test/api/iconfinder/search', { headers: auth })).status, 400);
      const huge = await h.app.request(searchUrl({ query: 'a'.repeat(101) }), { headers: auth });
      assert.equal(huge.status, 400);
      assert.equal(((await huge.json()) as { error: string }).error, 'invalid_request');
      assert.equal((await h.app.request(searchUrl({ query: 'cat\npremium' }), { headers: auth })).status, 400);

      assert.equal((await h.app.request(searchUrl({ query: 'missing' }), { headers: auth })).status, 200);
      assert.equal((await h.app.request(searchUrl({ query: 'invalid' }), { headers: auth })).status, 200);
      assert.equal(h.calls.filter((c) => c.url.includes('/search')).length, 2);
    } finally {
      h.cleanup();
    }
  });

  it('rejects out-of-range offset/count and accepts maximum bounds', async () => {
    const h = buildSearchApp();
    try {
      const auth = { authorization: `Bearer ${USER_TOKEN}` };
      const badCases: Array<Record<string, string>> = [
        { offset: '-1' },
        { offset: '5001' },
        { offset: '1.5' },
        { offset: 'nope' },
        { count: '0' },
        { count: '51' },
        { count: '10abc' },
      ];
      for (const extra of badCases) {
        const res = await h.app.request(searchUrl({ query: 'cat', ...extra }), {
          headers: auth,
        });
        assert.equal(res.status, 400, JSON.stringify(extra));
      }
      assert.equal(h.calls.length, 0);

      const maxRes = await h.app.request(
        searchUrl({ query: 'a'.repeat(100), offset: '5000', count: '50' }),
        { headers: auth },
      );
      assert.equal(maxRes.status, 200);
      const u = new URL(h.calls[1]!.url);
      assert.equal(u.searchParams.get('offset'), '5000');
      assert.equal(u.searchParams.get('count'), '50');
    } finally {
      h.cleanup();
    }
  });

  it('rejects unsupported methods (405 + Allow) and disallowed origins (403) before upstream work', async () => {
    const h = buildSearchApp();
    try {
      const post = await h.app.request(searchUrl({ query: 'cat' }), {
        method: 'POST',
        headers: { authorization: `Bearer ${USER_TOKEN}` },
      });
      assert.equal(post.status, 405);
      assert.equal(post.headers.get('allow'), 'GET, OPTIONS');

      const okOptions = await h.app.request(
        'http://api.test/api/iconfinder/search',
        { method: 'OPTIONS', headers: { origin: 'https://app.test' } },
      );
      assert.equal(okOptions.status, 204);
      assert.equal(
        okOptions.headers.get('access-control-allow-origin'),
        'https://app.test',
      );

      const badOptions = await h.app.request(
        'http://api.test/api/iconfinder/search',
        { method: 'OPTIONS', headers: { origin: 'https://evil.test' } },
      );
      assert.equal(badOptions.status, 403);

      const badGet = await h.app.request(searchUrl({ query: 'cat' }), {
        headers: {
          origin: 'https://evil.test',
          authorization: `Bearer ${USER_TOKEN}`,
        },
      });
      assert.equal(badGet.status, 403);
      assert.equal(h.calls.length, 0);
    } finally {
      h.cleanup();
    }
  });

  it('rate limits each user independently with 429 and Retry-After', async () => {
    let current = 1_000_000;
    const h = buildSearchApp({
      rateLimitMax: 2,
      rateLimitWindowMs: 60_000,
      now: () => current,
      authVerifier: {
        async verifyIdToken(idToken: string) {
          if (idToken === 'user-b-token') {
            return {
              uid: 'user-b',
              displayName: null,
              email: null,
              phoneNumber: null,
              photoURL: null,
            };
          }
          if (idToken !== USER_TOKEN) {
            throw new Error('rejected');
          }
          return {
            uid: UID,
            displayName: null,
            email: null,
            phoneNumber: null,
            photoURL: null,
          };
        },
      },
    });
    try {
      const authA = { authorization: `Bearer ${USER_TOKEN}` };
      assert.equal((await h.app.request(searchUrl({ query: 'cat' }), { headers: authA })).status, 200);
      assert.equal((await h.app.request(searchUrl({ query: 'cat' }), { headers: authA })).status, 200);
      const third = await h.app.request(searchUrl({ query: 'cat' }), { headers: authA });
      assert.equal(third.status, 429);
      assert.equal(third.headers.get('retry-after'), '60');
      const thirdRaw = await third.text();
      assert.equal((JSON.parse(thirdRaw) as { error: string }).error, 'rate_limited');
      assertNoSecrets(thirdRaw);

      // Independent user B is not rate-limited.
      const userB = await h.app.request(searchUrl({ query: 'dog' }), {
        headers: { authorization: 'Bearer user-b-token' },
      });
      assert.equal(userB.status, 200);

      // After window resets, user A succeeds again.
      current += 60_000;
      const afterReset = await h.app.request(searchUrl({ query: 'cat' }), {
        headers: authA,
      });
      assert.equal(afterReset.status, 200);
    } finally {
      h.cleanup();
    }
  });

  it('returns safe 503 when credentials are missing', async () => {
    const logs: SafeLogEntry[] = [];
    const h = buildSearchApp({
      credentialsProvider: { async getCredentials() { return null; } },
      logs,
    });
    try {
      const res = await h.app.request(searchUrl({ query: 'cat' }), {
        headers: { authorization: `Bearer ${USER_TOKEN}` },
      });
      assert.equal(res.status, 503);
      const raw = await res.text();
      assert.equal((JSON.parse(raw) as { error: string }).error, 'service_unavailable');
      assert.equal(h.calls.length, 0);
      assert.deepEqual(logs[0], {
        event: 'iconfinder_misconfigured',
        statusCode: 503,
        reason: 'missing_credentials',
      });
      assertNoSecrets(raw);
    } finally {
      h.cleanup();
    }
  });

  it('hides echoed secrets on token failure (502), handles timeout (504), and handles invalid upstream payloads (502)', async () => {
    // 1. Token error echoing secrets -> 502, zero secrets.
    {
      const logs: SafeLogEntry[] = [];
      const fetched = createFetchMock(async () =>
        jsonResponse(400, {
          error: 'invalid_client',
          client_secret: CLIENT_SECRET,
          access_token: OAUTH_TOKEN,
        }),
      );
      const h = buildSearchApp({ fetchFn: fetched.fetchFn, logs });
      try {
        const res = await h.app.request(searchUrl({ query: 'cat' }), {
          headers: { authorization: `Bearer ${USER_TOKEN}` },
        });
        assert.equal(res.status, 502);
        const raw = await res.text();
        assert.equal((JSON.parse(raw) as { error: string }).error, 'upstream_error');
        assert.equal(logs[0]?.reason, 'oauth_non_ok_status');
        assertNoSecrets(raw);
        assertNoSecrets(logs);
      } finally {
        h.cleanup();
      }
    }

    // 2. Timeout -> 504.
    {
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
      const h = buildSearchApp({ fetchFn: fetched.fetchFn, timeoutMs: 20, logs });
      try {
        const res = await h.app.request(searchUrl({ query: 'cat' }), {
          headers: { authorization: `Bearer ${USER_TOKEN}` },
        });
        assert.equal(res.status, 504);
        const raw = await res.text();
        assert.equal((JSON.parse(raw) as { error: string }).error, 'upstream_timeout');
        assert.equal(logs[0]?.reason, 'upstream_timeout');
        assertNoSecrets(raw);
        assertNoSecrets(logs);
      } finally {
        h.cleanup();
      }
    }

    // 3. Invalid JSON, missing token, search 500, invalid search payload -> 502.
    const failureMocks = [
      createFetchMock(async () => textResponse(200, 'not-json')),
      createFetchMock(async () => jsonResponse(200, { token_type: 'Bearer' })),
      createFetchMock(async (url) =>
        url.includes('/token')
          ? jsonResponse(200, { access_token: OAUTH_TOKEN, expires_in: 3600 })
          : jsonResponse(500, {
              error: 'boom',
              access_token: OAUTH_TOKEN,
              client_secret: CLIENT_SECRET,
            }),
      ),
      createFetchMock(async (url) =>
        url.includes('/token')
          ? jsonResponse(200, { access_token: OAUTH_TOKEN, expires_in: 3600 })
          : jsonResponse(200, { icons: 'nope' }),
      ),
    ];

    for (const fetched of failureMocks) {
      const logs: SafeLogEntry[] = [];
      const h = buildSearchApp({ fetchFn: fetched.fetchFn, logs });
      try {
        const res = await h.app.request(searchUrl({ query: 'cat' }), {
          headers: { authorization: `Bearer ${USER_TOKEN}` },
        });
        assert.equal(res.status, 502);
        const raw = await res.text();
        assert.equal((JSON.parse(raw) as { error: string }).error, 'upstream_error');
        assertNoSecrets(raw);
        assertNoSecrets(logs);
      } finally {
        h.cleanup();
      }
    }
  });

  it('refreshes OAuth token once on upstream 401, caches token, and coalesces concurrent token refreshes', async () => {
    // Retry once on 401.
    {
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
          return jsonResponse(401, { error: 'invalid_token' });
        }
        return jsonResponse(200, { icons: [], total_count: 0 });
      });
      const h = buildSearchApp({ fetchFn: fetched.fetchFn });
      try {
        const res = await h.app.request(searchUrl({ query: 'cat' }), {
          headers: { authorization: `Bearer ${USER_TOKEN}` },
        });
        assert.equal(res.status, 200);
        assert.equal(
          fetched.calls.filter((c) => c.url.includes('/token')).length,
          2,
        );
        assert.equal(
          fetched.calls.filter((c) => c.url.includes('/search')).length,
          2,
        );
      } finally {
        h.cleanup();
      }
    }

    // Coalesce concurrent cold-start token refreshes and reuse cached token.
    {
      const fetched = createFetchMock(async (url) => {
        if (url.includes('/token')) {
          await new Promise((r) => setTimeout(r, 10));
          return jsonResponse(200, {
            access_token: OAUTH_TOKEN,
            expires_in: 3600,
          });
        }
        return jsonResponse(200, { icons: [{ icon_id: 1 }], total_count: 1 });
      });
      const h = buildSearchApp({ fetchFn: fetched.fetchFn });
      try {
        const [r1, r2] = await Promise.all([
          h.app.request(searchUrl({ query: 'cat' }), {
            headers: { authorization: `Bearer ${USER_TOKEN}` },
          }),
          h.app.request(searchUrl({ query: 'dog' }), {
            headers: { authorization: `Bearer ${USER_TOKEN}` },
          }),
        ]);
        assert.equal(r1.status, 200);
        assert.equal(r2.status, 200);
        assert.equal(
          fetched.calls.filter((c) => c.url.includes('/token')).length,
          1,
        );
        assert.equal(
          fetched.calls.filter((c) => c.url.includes('/search')).length,
          2,
        );
      } finally {
        h.cleanup();
      }
    }
  });

  it('never logs secrets through the default logger', async () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((arg) => String(arg)).join(' '));
    };
    const fetched = createFetchMock(async () =>
      jsonResponse(500, {
        client_secret: CLIENT_SECRET,
        access_token: OAUTH_TOKEN,
      }),
    );
    const h = buildSearchApp({
      fetchFn: fetched.fetchFn,
      useDefaultLogger: true,
    });
    try {
      const res = await h.app.request(searchUrl({ query: 'cat' }), {
        headers: { authorization: `Bearer ${USER_TOKEN}` },
      });
      assert.equal(res.status, 502);
      assert.equal(warnings.length > 0, true);
      assertNoSecrets(warnings.join('\n'));
    } finally {
      console.warn = originalWarn;
      h.cleanup();
    }
  });

  it('integrates end-to-end with localServer + loopback localIconfinderFixture including asset previews and fault injection', async () => {
    const running = await startLocalServer({
      port: 0,
      enableIconfinderFixture: true,
    });
    try {
      assert.ok(running.iconfinderFixture);
      const tokenRes = await fetch(`${running.apiOrigin}/api/local-auth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ uid: 'fixture-user' }),
      });
      const { token } = (await tokenRes.json()) as { token: string };

      const searchRes = await fetch(
        `${running.apiOrigin}/api/iconfinder/search?query=rocket&count=2&offset=0`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      assert.equal(searchRes.status, 200);
      const data = (await searchRes.json()) as {
        icons: Array<{
          raster_sizes: Array<{ formats: Array<{ preview_url: string }> }>;
          vector_sizes: Array<{ formats: Array<{ download_url: string }> }>;
        }>;
        total_count: number;
      };
      assert.equal(data.icons.length, 2);
      assert.equal(data.total_count, 5);

      // Verify fixture serves real PNG & SVG assets over loopback.
      const pngUrl = data.icons[0]!.raster_sizes[0]!.formats[0]!.preview_url;
      const svgUrl = data.icons[0]!.vector_sizes[0]!.formats[0]!.download_url;
      const pngRes = await fetch(pngUrl);
      assert.equal(pngRes.status, 200);
      assert.equal(pngRes.headers.get('content-type'), 'image/png');
      assert.equal((await pngRes.arrayBuffer()).byteLength > 0, true);

      const svgRes = await fetch(svgUrl);
      assert.equal(svgRes.status, 200);
      assert.equal(svgRes.headers.get('content-type'), 'image/svg+xml');
      assert.equal((await svgRes.text()).includes('<svg'), true);

      // Verify fault injection: search_401_once recovers cleanly on retry!
      running.iconfinderFixture.setFaultMode('search_401_once');
      const retryRes = await fetch(
        `${running.apiOrigin}/api/iconfinder/search?query=star`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      assert.equal(retryRes.status, 200);

      // Verify fault injection: search_500 -> 502 with zero secret leak.
      running.iconfinderFixture.setFaultMode('search_500');
      const failRes = await fetch(
        `${running.apiOrigin}/api/iconfinder/search?query=star`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      assert.equal(failRes.status, 502);
      const failText = await failRes.text();
      assert.equal(
        failText.includes(running.iconfinderFixture.clientSecret),
        false,
      );
    } finally {
      await running.close();
    }
  });
});

describe('window rate limiter', () => {
  it('blocks a key inside its window and bounds maxKeys', () => {
    let current = 0;
    const limiter = createWindowRateLimiter({
      maxRequests: 1,
      windowMs: 1000,
      maxKeys: 2,
      now: () => current,
    });
    assert.equal(limiter.check('user-1').allowed, true);
    assert.equal(limiter.check('user-1').allowed, false);
    assert.equal(limiter.check('user-2').allowed, true);
    // Evicts oldest key when maxKeys is reached.
    assert.equal(limiter.check('user-3').allowed, true);
    current = 1000;
    assert.equal(limiter.check('user-1').allowed, true);
  });
});

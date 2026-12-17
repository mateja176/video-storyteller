import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.ts';
import { MAX_AUTH_HEADER_LENGTH, type User } from '../src/contract.ts';
import {
  LocalAuthVerifier,
  LocalMediaStore,
  LocalStoryStore,
  registerLocalAuthRoutes,
} from '../src/local/index.ts';
import { startLocalServer } from '../src/localServer.ts';
import type { AuthVerifier } from '../src/ports.ts';

function buildTestApp(options: {
  authVerifier?: AuthVerifier;
  allowedOrigins?: readonly string[];
  now?: () => number;
} = {}) {
  const storyStore = new LocalStoryStore();
  const mediaStore = new LocalMediaStore({ now: options.now });
  const localAuth = new LocalAuthVerifier({ now: options.now });
  const app = createApp({
    authVerifier: options.authVerifier ?? localAuth,
    storyStore,
    mediaStore,
    iconfinderCredentialsProvider: { async getCredentials() { return null; } },
    allowedOrigins: options.allowedOrigins ?? ['https://allowed.test'],
    now: options.now,
  });
  return { app, localAuth, mediaStore, storyStore };
}

describe('auth, /api/me, security headers, and CORS', () => {
  it('rejects missing, malformed, tampered, and expired bearer tokens with 401', async () => {
    let nowMs = 1_700_000_000_000;
    const { app, localAuth, mediaStore } = buildTestApp({ now: () => nowMs });
    try {
      const minted = localAuth.mintToken(
        {
          uid: 'user-1',
          displayName: 'Ada Lovelace',
          email: 'ada@example.com',
          phoneNumber: null,
          photoURL: 'https://example.com/ada.png',
        },
        60,
      );

      const cases: Array<Record<string, string>> = [
        {},
        { authorization: 'Basic abc' },
        { authorization: 'Bearer ' },
        { authorization: 'Bearer not-a-jwt' },
        { authorization: `Bearer ${minted.token}tampered` },
      ];

      for (const headers of cases) {
        const res = await app.request('http://api.test/api/me', { headers });
        assert.equal(res.status, 401);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res.headers.get('vary'), 'Origin');
        const body = (await res.json()) as Record<string, unknown>;
        assert.equal(body.error, 'unauthorized');
      }

      // Advance clock past 60s expiry.
      nowMs += 61_000;
      const expiredRes = await app.request('http://api.test/api/me', {
        headers: { authorization: `Bearer ${minted.token}` },
      });
      assert.equal(expiredRes.status, 401);
    } finally {
      mediaStore.cleanup();
    }
  });

  it('rejects Authorization header longer than MAX_AUTH_HEADER_LENGTH before calling verifier', async () => {
    let verifierCalled = false;
    const { app, mediaStore } = buildTestApp({
      authVerifier: {
        async verifyIdToken() {
          verifierCalled = true;
          return {
            uid: 'user-1',
            displayName: null,
            email: null,
            phoneNumber: null,
            photoURL: null,
          };
        },
      },
    });

    try {
      const oversized = `Bearer ${'x'.repeat(MAX_AUTH_HEADER_LENGTH)}`;
      assert.equal(oversized.length > MAX_AUTH_HEADER_LENGTH, true);
      const res = await app.request('http://api.test/api/me', {
        headers: { authorization: oversized },
      });
      assert.equal(res.status, 401);
      assert.equal(verifierCalled, false);
    } finally {
      mediaStore.cleanup();
    }
  });

  it('returns only the 5 allowlisted User profile fields on GET /api/me', async () => {
    const { app, mediaStore } = buildTestApp({
      authVerifier: {
        async verifyIdToken() {
          return {
            uid: 'uid-42',
            displayName: 'Grace Hopper',
            email: 'grace@example.com',
            phoneNumber: '+15550001234',
            photoURL: 'https://example.com/grace.png',
            // Extra sensitive properties must be stripped by sanitizeUser.
            idToken: 'secret-id-token',
            refreshToken: 'secret-refresh-token',
            stsTokenManager: { accessToken: 'secret-access-token' },
          } as unknown as User;
        },
      },
    });

    try {
      const res = await app.request('http://api.test/api/me', {
        headers: { authorization: 'Bearer valid-token' },
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('vary'), 'Origin');

      const body = (await res.json()) as { user: Record<string, unknown> };
      assert.deepEqual(Object.keys(body.user).sort(), [
        'displayName',
        'email',
        'phoneNumber',
        'photoURL',
        'uid',
      ]);
      assert.deepEqual(body.user, {
        uid: 'uid-42',
        displayName: 'Grace Hopper',
        email: 'grace@example.com',
        phoneNumber: '+15550001234',
        photoURL: 'https://example.com/grace.png',
      });
    } finally {
      mediaStore.cleanup();
    }
  });

  it('returns 405 with Allow header for unsupported methods on /api/me', async () => {
    const { app, mediaStore } = buildTestApp();
    try {
      const res = await app.request('http://api.test/api/me', { method: 'POST' });
      assert.equal(res.status, 405);
      assert.equal(res.headers.get('allow'), 'GET, OPTIONS');
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.error, 'method_not_allowed');
    } finally {
      mediaStore.cleanup();
    }
  });

  it('enforces exact CORS allowlist on GET, OPTIONS, and error responses', async () => {
    const { app, localAuth, mediaStore } = buildTestApp({
      allowedOrigins: ['https://allowed.test', 'http://127.0.0.1:3000'],
    });
    try {
      const token = localAuth.mintToken({
        uid: 'u1',
        displayName: 'User One',
        email: 'u1@example.com',
        phoneNumber: null,
        photoURL: null,
      }).token;

      // No Origin header -> allowed without Access-Control-Allow-Origin.
      const noOrigin = await app.request('http://api.test/api/me', {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(noOrigin.status, 200);
      assert.equal(noOrigin.headers.get('access-control-allow-origin'), null);
      assert.equal(noOrigin.headers.get('vary'), 'Origin');

      // Disallowed Origin on GET -> 403 forbidden_origin.
      const badGet = await app.request('http://api.test/api/me', {
        headers: {
          origin: 'https://evil.test',
          authorization: `Bearer ${token}`,
        },
      });
      assert.equal(badGet.status, 403);
      assert.equal(badGet.headers.get('access-control-allow-origin'), null);
      assert.equal(badGet.headers.get('cache-control'), 'no-store');
      assert.equal(badGet.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(badGet.headers.get('vary'), 'Origin');
      assert.equal(((await badGet.json()) as { error: string }).error, 'forbidden_origin');

      // Disallowed Origin on OPTIONS -> 403 forbidden_origin.
      const badPreflight = await app.request('http://api.test/api/me', {
        method: 'OPTIONS',
        headers: { origin: 'https://evil.test' },
      });
      assert.equal(badPreflight.status, 403);
      assert.equal(badPreflight.headers.get('access-control-allow-origin'), null);

      // Allowed Origin on OPTIONS -> 204 with exact headers.
      const goodPreflight = await app.request('http://api.test/api/me', {
        method: 'OPTIONS',
        headers: { origin: 'https://allowed.test' },
      });
      assert.equal(goodPreflight.status, 204);
      assert.equal(
        goodPreflight.headers.get('access-control-allow-origin'),
        'https://allowed.test',
      );
      assert.equal(
        goodPreflight.headers.get('access-control-allow-headers'),
        'Authorization, Content-Type, Range',
      );
      assert.equal(
        goodPreflight.headers.get('access-control-expose-headers'),
        'Retry-After',
      );
      assert.equal(goodPreflight.headers.get('cache-control'), 'no-store');
      assert.equal(goodPreflight.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(goodPreflight.headers.get('vary'), 'Origin');

      // Allowed Origin on 401 error still gets CORS + security headers.
      const allowedError = await app.request('http://api.test/api/me', {
        headers: { origin: 'https://allowed.test' },
      });
      assert.equal(allowedError.status, 401);
      assert.equal(
        allowedError.headers.get('access-control-allow-origin'),
        'https://allowed.test',
      );
      assert.equal(allowedError.headers.get('cache-control'), 'no-store');
    } finally {
      mediaStore.cleanup();
    }
  });

  it('never mounts /api/local-auth/token in createApp() and refuses localServer in production', async () => {
    const prodLike = buildTestApp();
    try {
      const missingRes = await prodLike.app.request(
        'http://api.test/api/local-auth/token',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ uid: 'u1' }),
        },
      );
      assert.equal(missingRes.status, 404);
    } finally {
      prodLike.mediaStore.cleanup();
    }

    const localLike = buildTestApp();
    try {
      // Explicitly mounting local auth route works when enabled before serving requests.
      registerLocalAuthRoutes(localLike.app, localLike.localAuth);
      const tokenRes = await localLike.app.request(
        'http://api.test/api/local-auth/token',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: 'https://allowed.test',
          },
          body: JSON.stringify({
            uid: 'local-u1',
            displayName: 'Local Dev',
            email: 'dev@local.test',
          }),
        },
      );
      assert.equal(tokenRes.status, 200);
      assert.equal(tokenRes.headers.get('cache-control'), 'no-store');
      assert.equal(
        tokenRes.headers.get('access-control-allow-origin'),
        'https://allowed.test',
      );
      const minted = (await tokenRes.json()) as { token: string; user: User };
      assert.equal(minted.user.uid, 'local-u1');

      const meRes = await localLike.app.request('http://api.test/api/me', {
        headers: { authorization: `Bearer ${minted.token}` },
      });
      assert.equal(meRes.status, 200);
      assert.equal(
        ((await meRes.json()) as { user: User }).user.uid,
        'local-u1',
      );
    } finally {
      localLike.mediaStore.cleanup();
    }

    await assert.rejects(
      () => startLocalServer({ nodeEnv: 'production' }),
      /NODE_ENV=production/,
    );
  });

  it('boots src/localServer.ts via CLI with PORT=0, prints ready JSON, serves traffic, and exits on SIGTERM', async () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const entry = path.resolve(testDir, '../src/localServer.ts');
    const child = spawn(process.execPath, [entry], {
      env: { ...process.env, PORT: '0', NODE_ENV: 'development', AUTH_MODE: 'local' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    try {
      const readyLine = await new Promise<string>((resolve, reject) => {
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => {
          reject(new Error(`localServer startup timed out. stderr=${stderr}`));
        }, 5000);
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
          const nl = stdout.indexOf('\n');
          if (nl !== -1) {
            clearTimeout(timer);
            resolve(stdout.slice(0, nl).trim());
          }
        });
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`localServer exited early (${code}): ${stderr}`));
        });
      });

      const info = JSON.parse(readyLine) as {
        ready: boolean;
        apiOrigin: string;
        iconfinderOrigin: string;
        authMode: string;
      };
      assert.equal(info.ready, true);
      assert.equal(info.authMode, 'local');
      assert.match(info.apiOrigin, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.match(info.iconfinderOrigin, /^http:\/\/127\.0\.0\.1:\d+$/);

      const tokenRes = await fetch(`${info.apiOrigin}/api/local-auth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ uid: 'cli-smoke-user', displayName: 'Smoke' }),
      });
      assert.equal(tokenRes.status, 200);
      const { token } = (await tokenRes.json()) as { token: string };

      const meRes = await fetch(`${info.apiOrigin}/api/me`, {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(meRes.status, 200);
      assert.equal(
        ((await meRes.json()) as { user: User }).user.uid,
        'cli-smoke-user',
      );
    } finally {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) {
          resolve();
          return;
        }
        child.once('exit', () => resolve());
      });
    }
  });
});

/* eslint-disable camelcase */

import crypto from 'crypto';
import { resolveEnv } from '../env';
import {
  AUTH_SESSION_STORAGE_KEY,
  computeCodeChallenge,
  createAuthService,
  PKCE_STATE_STORAGE_KEY,
} from './auth';

const createNodeCryptoAdapter = (): Crypto =>
  (({
    getRandomValues: (arr: Uint8Array) => {
      const bytes = crypto.randomBytes(arr.length);
      arr.set(bytes);
      return arr;
    },
    subtle: {
      digest: async (_algo: string, data: ArrayBufferView | ArrayBuffer) => {
        const buf = ArrayBuffer.isView(data)
          ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
          : Buffer.from(data);
        const hash = crypto.createHash('sha256').update(buf).digest();
        return hash.buffer.slice(
          hash.byteOffset,
          hash.byteOffset + hash.byteLength,
        );
      },
    },
  } as unknown) as Crypto);

const createMemoryStorage = (): Storage => {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    key: (index: number) => Array.from(store.keys())[index] || null,
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };
};

const jsonResponse = (status: number, body: unknown): Response =>
  (({
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    json: async () => body,
  } as unknown) as Response);

describe('env fail-closed checks', () => {
  it('fails closed when NODE_ENV is production and REACT_APP_AUTH_MODE is local', () => {
    expect(() =>
      resolveEnv({
        NODE_ENV: 'production',
        REACT_APP_AUTH_MODE: 'local',
      }),
    ).toThrow(/forbidden in production/i);
  });

  it('defaults to cognito authMode with optional third-party keys non-fatal', () => {
    const resolved = resolveEnv({
      NODE_ENV: 'production',
    });
    expect(resolved.authMode).toBe('cognito');
    expect(resolved.apiUrl).toBe('');
    expect(resolved.logRocketId).toBe('');
    expect(resolved.mixpanelToken).toBe('');
  });
});

describe('authService PKCE and token isolation', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('computes RFC 7636 S256 code_challenge from code_verifier', async () => {
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    const challenge = await computeCodeChallenge(
      verifier,
      createNodeCryptoAdapter(),
    );
    expect(challenge).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });

  it('redirects to Cognito Hosted UI with PKCE S256 and completes /auth/callback cleanly', async () => {
    const sessionStorage = createMemoryStorage();
    const navigate = jest.fn();
    const fetchImpl = jest.fn();
    const cryptoImpl = createNodeCryptoAdapter();

    const service = createAuthService({
      env: resolveEnv({
        NODE_ENV: 'test',
        REACT_APP_API_URL: 'https://api.example.test',
        REACT_APP_AUTH_MODE: 'cognito',
        REACT_APP_COGNITO_DOMAIN: 'https://auth.example.test',
        REACT_APP_COGNITO_CLIENT_ID: 'client-123',
        REACT_APP_COGNITO_REDIRECT_URI: 'https://app.example.test/auth/callback',
      }),
      storage: sessionStorage,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      cryptoImpl,
      navigate,
      now: () => 1700000000000,
    });

    const emitted: Array<unknown> = [];
    const sub = service.authState$.subscribe(user => emitted.push(user));

    await service.signInWithGoogle('/canvas/story-1');

    expect(navigate).toHaveBeenCalledTimes(1);
    const authorizeUrl = new URL(navigate.mock.calls[0][0]);
    expect(authorizeUrl.origin + authorizeUrl.pathname).toBe(
      'https://auth.example.test/oauth2/authorize',
    );
    expect(authorizeUrl.searchParams.get('response_type')).toBe('code');
    expect(authorizeUrl.searchParams.get('client_id')).toBe('client-123');
    expect(authorizeUrl.searchParams.get('identity_provider')).toBe('Google');
    expect(authorizeUrl.searchParams.get('code_challenge_method')).toBe('S256');
    const state = authorizeUrl.searchParams.get('state')!;
    const challenge = authorizeUrl.searchParams.get('code_challenge')!;
    expect(state.length).toBeGreaterThan(10);

    const savedPkce = JSON.parse(
      sessionStorage.getItem(PKCE_STATE_STORAGE_KEY)!,
    );
    expect(await computeCodeChallenge(savedPkce.codeVerifier, cryptoImpl)).toBe(
      challenge,
    );
    expect(window.localStorage.length).toBe(0);

    fetchImpl
      .mockResolvedValueOnce(
        jsonResponse(200, {
          id_token: 'synthetic-id-jwt',
          access_token: 'synthetic-access-jwt',
          refresh_token: 'synthetic-refresh-jwt',
          expires_in: 3600,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(200, {
          user: {
            uid: 'cognito-sub-1',
            displayName: 'Ada Lovelace',
            email: 'ada@example.com',
            phoneNumber: null,
            photoURL: 'https://example.test/ada.png',
            idToken: 'should-be-stripped',
          },
        }),
      );

    const result = await service.handleCallback(`?code=auth-code-1&state=${state}`);

    expect(result).toEqual({
      returnTo: '/canvas/story-1',
      user: {
        uid: 'cognito-sub-1',
        displayName: 'Ada Lovelace',
        email: 'ada@example.com',
        phoneNumber: null,
        photoURL: 'https://example.test/ada.png',
      },
    });
    expect(Object.keys(result.user).sort()).toEqual([
      'displayName',
      'email',
      'phoneNumber',
      'photoURL',
      'uid',
    ]);
    expect(service.getBearerToken()).toBe('synthetic-id-jwt');
    expect(sessionStorage.getItem(PKCE_STATE_STORAGE_KEY)).toBeNull();
    expect(sessionStorage.getItem(AUTH_SESSION_STORAGE_KEY)).toContain(
      'synthetic-id-jwt',
    );
    expect(window.localStorage.length).toBe(0);
    expect(emitted).toEqual([result.user]);

    await service.signOut();
    expect(service.getBearerToken()).toBeNull();
    expect(sessionStorage.getItem(AUTH_SESSION_STORAGE_KEY)).toBeNull();
    expect(emitted[emitted.length - 1]).toBeNull();
    sub.unsubscribe();
  });

  it('rejects callback with mismatched state and does not exchange code', async () => {
    const sessionStorage = createMemoryStorage();
    const fetchImpl = jest.fn();
    const service = createAuthService({
      env: resolveEnv({
        NODE_ENV: 'test',
        REACT_APP_AUTH_MODE: 'cognito',
        REACT_APP_COGNITO_DOMAIN: 'https://auth.example.test',
        REACT_APP_COGNITO_CLIENT_ID: 'client-123',
      }),
      storage: sessionStorage,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      cryptoImpl: createNodeCryptoAdapter(),
      navigate: jest.fn(),
    });

    await service.signInWithGoogle('/');
    await expect(
      service.handleCallback('?code=abc&state=wrong-state'),
    ).rejects.toThrow(/state/i);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(service.getBearerToken()).toBeNull();
  });

  it('supports local auth mode in non-production and restores pre-seeded sessionStorage', async () => {
    const sessionStorage = createMemoryStorage();
    const fetchImpl = jest.fn();

    const service = createAuthService({
      env: resolveEnv({
        NODE_ENV: 'test',
        REACT_APP_API_URL: 'http://127.0.0.1:4100',
        REACT_APP_AUTH_MODE: 'local',
      }),
      storage: sessionStorage,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => 1700000000000,
    });

    fetchImpl
      .mockResolvedValueOnce(
        jsonResponse(200, { token: 'local-signed-jwt', expiresIn: 3600 }),
      )
      .mockResolvedValueOnce(
        jsonResponse(200, {
          user: {
            uid: 'local-dev-user',
            displayName: 'Local Developer',
            email: 'dev@localhost',
            phoneNumber: null,
            photoURL: null,
          },
        }),
      );

    const signedIn = await service.signInWithGoogle();
    expect(signedIn).toMatchObject({ uid: 'local-dev-user' });
    expect(service.getBearerToken()).toBe('local-signed-jwt');
    expect(window.localStorage.length).toBe(0);

    const restoredService = createAuthService({
      env: resolveEnv({
        NODE_ENV: 'test',
        REACT_APP_API_URL: 'http://127.0.0.1:4100',
        REACT_APP_AUTH_MODE: 'local',
      }),
      storage: sessionStorage,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => 1700000001000,
    });

    fetchImpl.mockResolvedValueOnce(
      jsonResponse(200, {
        user: {
          uid: 'local-dev-user',
          displayName: 'Local Developer',
          email: 'dev@localhost',
          phoneNumber: null,
          photoURL: null,
        },
      }),
    );

    const restored = await restoredService.initSession();
    expect(restored).toMatchObject({ uid: 'local-dev-user' });
  });
});

/* eslint-disable camelcase */

import { User } from 'models';
import { BehaviorSubject, Observable, ReplaySubject } from 'rxjs';
import { Env, env as defaultEnv } from '../env';

export const AUTH_SESSION_STORAGE_KEY = 'vs_auth_session';
export const PKCE_STATE_STORAGE_KEY = 'vs_auth_pkce';

export interface StoredAuthSession {
  idToken: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt: number;
}

export interface PkceState {
  codeVerifier: string;
  state: string;
  returnTo: string;
}

export interface CallbackResult {
  user: User;
  returnTo: string;
}

export interface LocalAuthUserInput {
  uid: string;
  displayName: string;
  email: string;
  photoURL?: string | null;
  phoneNumber?: string | null;
}

export interface AuthServiceConfig {
  env?: Env;
  storage?: Storage | null;
  fetchImpl?: typeof fetch;
  cryptoImpl?: Crypto;
  navigate?: (url: string) => void;
  getOrigin?: () => string;
  now?: () => number;
}

export interface AuthService {
  authState$: Observable<User | null>;
  initSession: () => Promise<User | null>;
  handleCallback: (search: string) => Promise<CallbackResult>;
  signInWithGoogle: (
    returnTo?: string,
    localUser?: LocalAuthUserInput,
  ) => Promise<User | null>;
  signOut: () => Promise<void>;
  getBearerToken: () => string | null;
  getIdToken: () => string | null;
}

const DEFAULT_LOCAL_USER: LocalAuthUserInput = {
  uid: 'local-dev-user',
  displayName: 'Local Developer',
  email: 'dev@localhost',
};

export const base64UrlEncode = (bytes: Uint8Array): string => {
  const binary = Array.from(bytes)
    .map(byte => String.fromCharCode(byte))
    .join('');
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
};

const toUtf8Bytes = (value: string): Uint8Array => {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(value);
  }
  return Uint8Array.from(value.split('').map(char => char.charCodeAt(0)));
};

export const generateRandomString = (
  byteLength = 32,
  cryptoImpl: Crypto = window.crypto,
): string => {
  const bytes = new Uint8Array(byteLength);
  cryptoImpl.getRandomValues(bytes);
  return base64UrlEncode(bytes);
};

export const computeCodeChallenge = async (
  codeVerifier: string,
  cryptoImpl: Crypto = window.crypto,
): Promise<string> => {
  const digest = await cryptoImpl.subtle.digest(
    'SHA-256',
    toUtf8Bytes(codeVerifier),
  );
  return base64UrlEncode(new Uint8Array(digest));
};

export const sanitizeUser = (raw: {
  uid: string;
  displayName?: string | null;
  email?: string | null;
  phoneNumber?: string | null;
  photoURL?: string | null;
}): User => ({
  uid: String(raw.uid),
  displayName: raw.displayName === undefined ? null : raw.displayName,
  email: raw.email === undefined ? null : raw.email,
  phoneNumber: raw.phoneNumber === undefined ? null : raw.phoneNumber,
  photoURL: raw.photoURL === undefined ? null : raw.photoURL,
});

const sanitizeReturnTo = (value?: string): string => {
  if (!value || value.charAt(0) !== '/' || value.indexOf('//') === 0) {
    return '/';
  }
  return value;
};

const getDefaultStorage = (): Storage | null => {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null;
  } catch {
    return null;
  }
};

const readStoredSession = (
  storage: Storage | null,
  now: () => number,
): StoredAuthSession | null => {
  if (!storage) {
    return null;
  }
  try {
    const raw = storage.getItem(AUTH_SESSION_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw);
    const idToken =
      parsed && (parsed.idToken || parsed.token || parsed.id_token);
    if (typeof idToken !== 'string' || !idToken) {
      return null;
    }
    const expiresAt =
      typeof parsed.expiresAt === 'number'
        ? parsed.expiresAt
        : now() + 3600 * 1000;
    if (expiresAt <= now()) {
      storage.removeItem(AUTH_SESSION_STORAGE_KEY);
      return null;
    }
    return {
      idToken,
      accessToken:
        typeof parsed.accessToken === 'string' ? parsed.accessToken : undefined,
      refreshToken:
        typeof parsed.refreshToken === 'string'
          ? parsed.refreshToken
          : undefined,
      expiresAt,
    };
  } catch {
    return null;
  }
};

const writeStoredSession = (
  storage: Storage | null,
  session: StoredAuthSession,
): void => {
  if (!storage) {
    return;
  }
  try {
    storage.setItem(AUTH_SESSION_STORAGE_KEY, JSON.stringify(session));
  } catch {
    // Session remains available in memory even if sessionStorage is restricted.
  }
};

const clearStoredAuth = (storage: Storage | null): void => {
  if (!storage) {
    return;
  }
  try {
    storage.removeItem(AUTH_SESSION_STORAGE_KEY);
    storage.removeItem(PKCE_STATE_STORAGE_KEY);
  } catch {
    // Ignore restricted storage errors on cleanup.
  }
};

const readPkceState = (storage: Storage | null): PkceState | null => {
  if (!storage) {
    return null;
  }
  try {
    const raw = storage.getItem(PKCE_STATE_STORAGE_KEY);
    storage.removeItem(PKCE_STATE_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed.codeVerifier !== 'string' ||
      typeof parsed.state !== 'string'
    ) {
      return null;
    }
    return {
      codeVerifier: parsed.codeVerifier,
      state: parsed.state,
      returnTo: sanitizeReturnTo(parsed.returnTo),
    };
  } catch {
    return null;
  }
};

const writePkceState = (storage: Storage | null, pkce: PkceState): void => {
  if (!storage) {
    return;
  }
  storage.setItem(PKCE_STATE_STORAGE_KEY, JSON.stringify(pkce));
};

export const createAuthService = (
  config: AuthServiceConfig = {},
): AuthService => {
  const activeEnv = config.env || defaultEnv;
  const storage =
    config.storage !== undefined ? config.storage : getDefaultStorage();
  const fetchImpl =
    config.fetchImpl ||
    ((input: RequestInfo, init?: RequestInit) => window.fetch(input, init));
  const cryptoImpl =
    config.cryptoImpl ||
    (typeof window !== 'undefined' ? window.crypto : (undefined as unknown as Crypto));
  const navigate =
    config.navigate || ((url: string) => window.location.assign(url));
  const getOrigin =
    config.getOrigin ||
    (() => (typeof window !== 'undefined' ? window.location.origin : ''));
  const now = config.now || (() => Date.now());

  const session$ = new BehaviorSubject<StoredAuthSession | null>(null);
  const authStateSubject = new ReplaySubject<User | null>(1);

  const getRedirectUri = (): string =>
    activeEnv.cognitoRedirectUri || `${getOrigin()}/auth/callback`;

  const setSession = (session: StoredAuthSession | null): void => {
    session$.next(session);
    if (session) {
      writeStoredSession(storage, session);
    } else {
      clearStoredAuth(storage);
    }
  };

  const getIdToken = (): string | null => {
    const current = session$.getValue();
    if (current && current.expiresAt > now()) {
      return current.idToken;
    }
    const stored = readStoredSession(storage, now);
    if (stored) {
      session$.next(stored);
      return stored.idToken;
    }
    if (current) {
      setSession(null);
    }
    return null;
  };

  const fetchCurrentUser = async (idToken: string): Promise<User> => {
    const response = await fetchImpl(`${activeEnv.apiUrl}/api/me`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${idToken}`,
      },
    });
    if (!response.ok) {
      const errorBody = await response.json().catch(() => null);
      const message =
        (errorBody && errorBody.message) || 'Failed to verify session.';
      throw new Error(message);
    }
    const payload = await response.json();
    if (!payload || !payload.user || !payload.user.uid) {
      throw new Error('Malformed user response from /api/me.');
    }
    return sanitizeUser(payload.user);
  };

  const initSession = async (): Promise<User | null> => {
    const idToken = getIdToken();
    if (!idToken) {
      authStateSubject.next(null);
      return null;
    }
    try {
      const user = await fetchCurrentUser(idToken);
      authStateSubject.next(user);
      return user;
    } catch {
      setSession(null);
      authStateSubject.next(null);
      return null;
    }
  };

  const signInWithGoogle = async (
    returnTo = '/',
    localUser: LocalAuthUserInput = DEFAULT_LOCAL_USER,
  ): Promise<User | null> => {
    if (activeEnv.authMode === 'local') {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('Local auth mode is forbidden in production.');
      }
      const existingToken = getIdToken();
      if (existingToken) {
        try {
          const existingUser = await fetchCurrentUser(existingToken);
          authStateSubject.next(existingUser);
          return existingUser;
        } catch {
          setSession(null);
        }
      }
      const response = await fetchImpl(
        `${activeEnv.apiUrl}/api/local-auth/token`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(localUser),
        },
      );
      if (!response.ok) {
        const errorBody = await response.json().catch(() => null);
        throw new Error(
          (errorBody && errorBody.message) || 'Local sign-in failed.',
        );
      }
      const data = await response.json();
      const idToken = data && (data.idToken || data.token || data.id_token);
      if (typeof idToken !== 'string' || !idToken) {
        throw new Error('Local auth endpoint did not return a token.');
      }
      const expiresInSec = Number(data.expiresIn || data.expires_in) || 3600;
      setSession({
        idToken,
        expiresAt: now() + expiresInSec * 1000,
      });
      const user = await fetchCurrentUser(idToken);
      authStateSubject.next(user);
      return user;
    }

    if (!activeEnv.cognitoDomain || !activeEnv.cognitoClientId) {
      throw new Error('Cognito authentication is not configured.');
    }

    const codeVerifier = generateRandomString(32, cryptoImpl);
    const state = generateRandomString(24, cryptoImpl);
    const codeChallenge = await computeCodeChallenge(codeVerifier, cryptoImpl);

    writePkceState(storage, {
      codeVerifier,
      state,
      returnTo: sanitizeReturnTo(returnTo),
    });

    const params = new URLSearchParams();
    params.set('response_type', 'code');
    params.set('client_id', activeEnv.cognitoClientId);
    params.set('redirect_uri', getRedirectUri());
    params.set('scope', 'openid email profile');
    params.set('identity_provider', 'Google');
    params.set('code_challenge_method', 'S256');
    params.set('code_challenge', codeChallenge);
    params.set('state', state);

    navigate(`${activeEnv.cognitoDomain}/oauth2/authorize?${params.toString()}`);
    return null;
  };

  const handleCallback = async (search: string): Promise<CallbackResult> => {
    const params = new URLSearchParams(search);
    const error = params.get('error');
    if (error) {
      const description = params.get('error_description');
      clearStoredAuth(storage);
      throw new Error(description || error);
    }

    const code = params.get('code');
    const state = params.get('state');
    if (!code || !state) {
      throw new Error('Missing authorization code or state in callback.');
    }

    const pkce = readPkceState(storage);
    if (!pkce || pkce.state !== state) {
      throw new Error('Invalid or expired OAuth state parameter.');
    }

    if (!activeEnv.cognitoDomain || !activeEnv.cognitoClientId) {
      throw new Error('Cognito authentication is not configured.');
    }

    const body = new URLSearchParams();
    body.set('grant_type', 'authorization_code');
    body.set('client_id', activeEnv.cognitoClientId);
    body.set('code', code);
    body.set('redirect_uri', getRedirectUri());
    body.set('code_verifier', pkce.codeVerifier);

    const tokenResponse = await fetchImpl(
      `${activeEnv.cognitoDomain}/oauth2/token`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: body.toString(),
      },
    );

    if (!tokenResponse.ok) {
      const errorBody = await tokenResponse.json().catch(() => null);
      throw new Error(
        (errorBody && (errorBody.error_description || errorBody.error)) ||
          'Failed to exchange authorization code.',
      );
    }

    const tokenData = await tokenResponse.json();
    if (!tokenData || typeof tokenData.id_token !== 'string') {
      throw new Error('Token endpoint did not return an id_token.');
    }

    const expiresInSec = Number(tokenData.expires_in) || 3600;
    setSession({
      idToken: tokenData.id_token,
      accessToken:
        typeof tokenData.access_token === 'string'
          ? tokenData.access_token
          : undefined,
      refreshToken:
        typeof tokenData.refresh_token === 'string'
          ? tokenData.refresh_token
          : undefined,
      expiresAt: now() + expiresInSec * 1000,
    });

    const user = await fetchCurrentUser(tokenData.id_token);
    authStateSubject.next(user);
    return {
      user,
      returnTo: pkce.returnTo,
    };
  };

  const signOut = async (): Promise<void> => {
    setSession(null);
    authStateSubject.next(null);
  };

  return {
    authState$: authStateSubject.asObservable(),
    initSession,
    handleCallback,
    signInWithGoogle,
    signOut,
    getBearerToken: getIdToken,
    getIdToken,
  };
};

export const authService: AuthService = createAuthService();

export const {
  authState$,
  initSession,
  handleCallback,
  signInWithGoogle,
  signOut,
  getBearerToken,
  getIdToken,
} = authService;

import { sanitizeLogRocketNetworkRequest } from 'App/Provider';
import LogRocket from 'logrocket';
import * as reduxDevtools from 'redux-devtools-extension';
import configureStore, {
  sanitizeLogRocketAction,
  sanitizeLogRocketState,
} from './configureStore';

const withNodeEnv = (nodeEnv: string, fn: () => void): void => {
  const originalNodeEnv = process.env.NODE_ENV;
  Object.defineProperty(process.env, 'NODE_ENV', {
    value: nodeEnv,
    configurable: true,
    writable: true,
  });
  try {
    fn();
  } finally {
    Object.defineProperty(process.env, 'NODE_ENV', {
      value: originalNodeEnv,
      configurable: true,
      writable: true,
    });
  }
};

describe('LogRocket sanitizers', () => {
  it('redacts IconFinder tokens from actions and state', () => {
    const action = sanitizeLogRocketAction({
      type: 'libraryImages/fetch/request',
      payload: {
        query: 'cat',
        token: 'synthetic-oauth-access-token',
        access_token: 'synthetic-oauth-access-token',
        headers: { Authorization: 'Bearer synthetic-firebase-id-token' },
      },
    });
    expect(action.payload).toEqual({
      query: 'cat',
      token: '[redacted]',
      access_token: '[redacted]',
      headers: { Authorization: '[redacted]' },
    });

    const state = sanitizeLogRocketState({
      imageLibrary: {
        token: 'synthetic-oauth-access-token',
        images: { 0: 'loading' },
        total: 1,
      },
    });
    expect(state.imageLibrary.token).toBe('[redacted]');
    expect(state.imageLibrary.images).toEqual({ 0: 'loading' });
  });

  it('redacts nested Firebase Auth tokens and headers in actions and arrays', () => {
    const action = sanitizeLogRocketAction({
      type: 'auth/state/change',
      payload: {
        uid: 'user-1',
        displayName: 'Ada Lovelace',
        stsTokenManager: {
          apiKey: 'synthetic-api-key',
          accessToken: 'synthetic-firebase-id-token',
          refreshToken: 'synthetic-firebase-refresh-token',
          expirationTime: 1700000000000,
        },
        credentials: [
          {
            accessToken: 'synthetic-nested-access-token',
            refreshToken: 'synthetic-nested-refresh-token',
            client_secret: 'synthetic-client-secret',
            headers: {
              authorization: 'Bearer synthetic-lowercase-header-token',
              Accept: 'application/json',
            },
            label: 'kept-entry',
          },
        ],
      },
    });

    expect(action.payload).toEqual({
      uid: 'user-1',
      displayName: 'Ada Lovelace',
      stsTokenManager: '[redacted]',
      credentials: [
        {
          accessToken: '[redacted]',
          refreshToken: '[redacted]',
          client_secret: '[redacted]',
          headers: {
            authorization: '[redacted]',
            Accept: 'application/json',
          },
          label: 'kept-entry',
        },
      ],
    });
    const serialized = JSON.stringify(action);
    expect(serialized).not.toContain('synthetic-');
  });

  it('redacts nested Firebase Auth tokens in state while keeping non-secret fields', () => {
    const state = sanitizeLogRocketState({
      auth: {
        status: 'completed',
        user: {
          uid: 'user-1',
          email: 'ada@example.com',
          stsTokenManager: {
            accessToken: 'synthetic-state-id-token',
            refreshToken: 'synthetic-state-refresh-token',
            expirationTime: 1700000000000,
          },
          accessToken: 'synthetic-direct-access-token',
          refreshToken: 'synthetic-direct-refresh-token',
        },
      },
      requests: [
        {
          id: 'req-1',
          headers: {
            AUTHORIZATION: 'Bearer synthetic-upper-header-token',
            'X-Trace': 'trace-123',
          },
        },
      ],
    });

    expect(state).toEqual({
      auth: {
        status: 'completed',
        user: {
          uid: 'user-1',
          email: 'ada@example.com',
          stsTokenManager: '[redacted]',
          accessToken: '[redacted]',
          refreshToken: '[redacted]',
        },
      },
      requests: [
        {
          id: 'req-1',
          headers: {
            AUTHORIZATION: '[redacted]',
            'X-Trace': 'trace-123',
          },
        },
      ],
    });
    expect(JSON.stringify(state)).not.toContain('synthetic-');
  });

  it('returns the original object when no secrets are present', () => {
    const cleanAction = {
      type: 'auth/set',
      payload: {
        uid: 'user-1',
        displayName: 'Ada Lovelace',
        email: 'ada@example.com',
        phoneNumber: null,
        photoURL: 'https://example.test/avatar.png',
      },
    };
    const cleanState = {
      auth: {
        status: 'completed',
        user: cleanAction.payload,
      },
    };

    expect(sanitizeLogRocketAction(cleanAction)).toBe(cleanAction);
    expect(sanitizeLogRocketState(cleanState)).toBe(cleanState);
  });

  it('strips Authorization headers from network requests', () => {
    const request = sanitizeLogRocketNetworkRequest({
      reqId: '1',
      url: 'https://example.test/iconfinderSearch?query=cat',
      headers: {
        Authorization: 'Bearer synthetic-firebase-id-token',
        Accept: 'application/json',
      },
      method: 'GET',
    });

    expect(request.headers.Authorization).toBe('[redacted]');
    expect(request.headers.Accept).toBe('application/json');
    expect(request.url).toBe('https://example.test/iconfinderSearch?query=cat');
  });
});

describe('configureStore enhancers', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('does not wrap production store middleware with composeWithDevTools', () => {
    const composeSpy = jest.spyOn(reduxDevtools, 'composeWithDevTools');
    const logRocketSpy = jest.spyOn(LogRocket, 'reduxMiddleware');

    withNodeEnv('production', () => {
      const store = configureStore();
      expect(store).toBeDefined();
    });

    expect(composeSpy).not.toHaveBeenCalled();
    expect(logRocketSpy).toHaveBeenCalledWith({
      actionSanitizer: sanitizeLogRocketAction,
      stateSanitizer: sanitizeLogRocketState,
    });
  });

  it('keeps composeWithDevTools enabled in development', () => {
    const composeSpy = jest.spyOn(reduxDevtools, 'composeWithDevTools');

    withNodeEnv('development', () => {
      const store = configureStore();
      expect(store).toBeDefined();
    });

    expect(composeSpy).toHaveBeenCalledTimes(1);
  });
});

import { sanitizeLogRocketNetworkRequest } from 'App/Provider';
import {
  sanitizeLogRocketAction,
  sanitizeLogRocketState,
} from './configureStore';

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

import { User as FirebaseUser } from 'firebase/app';
import { authStateChangeType, createAuthStateChange } from './auth';

describe('auth slice createAuthStateChange', () => {
  it('retains only the five User profile fields and strips Firebase token fields', () => {
    const toJSON = jest.fn(() => ({
      uid: 'uid-123',
      displayName: 'Ada Lovelace',
      email: 'ada@example.com',
      phoneNumber: '+15550001234',
      photoURL: 'https://example.test/ada.png',
      apiKey: 'synthetic-firebase-api-key',
      accessToken: 'synthetic-access-token',
      refreshToken: 'synthetic-refresh-token',
      stsTokenManager: {
        apiKey: 'synthetic-firebase-api-key',
        accessToken: 'synthetic-id-token',
        refreshToken: 'synthetic-refresh-token',
        expirationTime: 1700000000000,
      },
    }));

    const firebaseUser = ({
      uid: 'uid-123',
      displayName: 'Ada Lovelace',
      email: 'ada@example.com',
      phoneNumber: '+15550001234',
      photoURL: 'https://example.test/ada.png',
      providerId: 'firebase',
      apiKey: 'synthetic-firebase-api-key',
      accessToken: 'synthetic-access-token',
      refreshToken: 'synthetic-refresh-token',
      stsTokenManager: {
        apiKey: 'synthetic-firebase-api-key',
        accessToken: 'synthetic-id-token',
        refreshToken: 'synthetic-refresh-token',
        expirationTime: 1700000000000,
      },
      toJSON,
    } as unknown) as FirebaseUser;

    const action = createAuthStateChange(firebaseUser);

    expect(toJSON).not.toHaveBeenCalled();
    expect(action).toEqual({
      type: authStateChangeType,
      payload: {
        uid: 'uid-123',
        displayName: 'Ada Lovelace',
        email: 'ada@example.com',
        phoneNumber: '+15550001234',
        photoURL: 'https://example.test/ada.png',
      },
    });
    expect(Object.keys(action.payload || {}).sort()).toEqual([
      'displayName',
      'email',
      'phoneNumber',
      'photoURL',
      'uid',
    ]);
    expect(action.payload).not.toHaveProperty('stsTokenManager');
    expect(action.payload).not.toHaveProperty('accessToken');
    expect(action.payload).not.toHaveProperty('refreshToken');
    expect(action.payload).not.toHaveProperty('apiKey');
    expect(action.payload).not.toHaveProperty('providerId');
    expect(JSON.stringify(action)).not.toContain('synthetic-');
  });

  it('preserves null profile fields on signed-in users', () => {
    const firebaseUser = ({
      uid: 'uid-456',
      displayName: null,
      email: null,
      phoneNumber: null,
      photoURL: null,
      stsTokenManager: {
        accessToken: 'synthetic-id-token',
        refreshToken: 'synthetic-refresh-token',
      },
    } as unknown) as FirebaseUser;

    const action = createAuthStateChange(firebaseUser);

    expect(action).toEqual({
      type: authStateChangeType,
      payload: {
        uid: 'uid-456',
        displayName: null,
        email: null,
        phoneNumber: null,
        photoURL: null,
      },
    });
  });

  it('returns null payload when user is null', () => {
    expect(createAuthStateChange(null)).toEqual({
      type: authStateChangeType,
      payload: null,
    });
  });
});

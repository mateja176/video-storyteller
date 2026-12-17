import { CognitoJwtVerifier } from 'aws-jwt-verify';
import { sanitizeUser, type User } from '../contract.ts';
import type { AuthVerifier } from '../ports.ts';

export interface CognitoJwtVerifierLike {
  verify(token: string): Promise<Record<string, unknown>>;
}

export type CognitoAuthVerifierOptions =
  | {
      userPoolId: string;
      clientId: string;
      verifier?: CognitoJwtVerifierLike;
    }
  | {
      userPoolId?: string;
      clientId?: string;
      verifier: CognitoJwtVerifierLike;
    };

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export class CognitoAuthVerifier implements AuthVerifier {
  private readonly verifier: CognitoJwtVerifierLike;

  constructor(options: CognitoAuthVerifierOptions) {
    if (options.verifier) {
      this.verifier = options.verifier;
      return;
    }

    const userPoolId = options.userPoolId?.trim() ?? '';
    const clientId = options.clientId?.trim() ?? '';
    if (!userPoolId || !clientId) {
      throw new Error(
        'CognitoAuthVerifier requires non-empty userPoolId and clientId.',
      );
    }

    this.verifier = CognitoJwtVerifier.create({
      userPoolId,
      tokenUse: 'id',
      clientId,
    }) as unknown as CognitoJwtVerifierLike;
  }

  async verifyIdToken(idToken: string): Promise<User> {
    const payload = await this.verifier.verify(idToken);
    const sub = readNonEmptyString(payload.sub);
    if (!sub) {
      throw new Error('Verified Cognito ID token is missing required sub claim.');
    }

    const email = readNonEmptyString(payload.email);
    const displayName =
      readNonEmptyString(payload.name) ??
      readNonEmptyString(payload['cognito:username']) ??
      email;
    const phoneNumber = readNonEmptyString(payload.phone_number);
    const photoURL = readNonEmptyString(payload.picture);

    return sanitizeUser({
      uid: sub,
      displayName,
      email,
      phoneNumber,
      photoURL,
    });
  }
}

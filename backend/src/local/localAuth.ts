import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Hono } from 'hono';
import { z } from 'zod';
import { sanitizeUser, type User } from '../contract.ts';
import { jsonError, methodNotAllowed, readLimitedJsonBody } from '../http.ts';
import type { AuthVerifier } from '../ports.ts';

const LocalAuthTokenInputSchema = z.object({
  uid: z.string().trim().min(1).max(128),
  displayName: z.string().max(255).nullable().optional(),
  email: z.string().max(255).nullable().optional(),
  phoneNumber: z.string().max(64).nullable().optional(),
  photoURL: z.string().max(2048).nullable().optional(),
  ttlSeconds: z.number().int().min(1).max(86400).optional(),
});

export interface LocalAuthVerifierOptions {
  secret?: Buffer | string;
  now?: () => number;
}

export interface MintedLocalToken {
  token: string;
  expiresAt: string;
  user: User;
}

export class LocalAuthVerifier implements AuthVerifier {
  private readonly secret: Buffer;
  private readonly now: () => number;

  constructor(options: LocalAuthVerifierOptions = {}) {
    this.secret = options.secret
      ? Buffer.isBuffer(options.secret)
        ? options.secret
        : Buffer.from(options.secret, 'utf8')
      : randomBytes(32);
    this.now = options.now ?? (() => Date.now());
  }

  mintToken(input: User, ttlSeconds = 3600): MintedLocalToken {
    const user = sanitizeUser(input);
    const iat = Math.floor(this.now() / 1000);
    const exp = iat + Math.max(1, Math.floor(ttlSeconds));

    const header = Buffer.from(
      JSON.stringify({ alg: 'HS256', typ: 'JWT' }),
      'utf8',
    ).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        sub: user.uid,
        name: user.displayName,
        email: user.email,
        phone_number: user.phoneNumber,
        picture: user.photoURL,
        token_use: 'id',
        iat,
        exp,
      }),
      'utf8',
    ).toString('base64url');

    const signingInput = `${header}.${payload}`;
    const signature = createHmac('sha256', this.secret)
      .update(signingInput)
      .digest('base64url');

    return {
      token: `${signingInput}.${signature}`,
      expiresAt: new Date(exp * 1000).toISOString(),
      user,
    };
  }

  async verifyIdToken(idToken: string): Promise<User> {
    const parts = idToken.split('.');
    if (parts.length !== 3) {
      throw new Error('malformed_jwt');
    }
    const [encodedHeader, encodedPayload, encodedSig] = parts;
    if (!encodedHeader || !encodedPayload || !encodedSig) {
      throw new Error('malformed_jwt');
    }

    const signingInput = `${encodedHeader}.${encodedPayload}`;
    const expectedSig = createHmac('sha256', this.secret)
      .update(signingInput)
      .digest();

    let actualSig: Buffer;
    try {
      actualSig = Buffer.from(encodedSig, 'base64url');
    } catch {
      throw new Error('invalid_signature');
    }

    if (
      actualSig.length !== expectedSig.length ||
      !timingSafeEqual(actualSig, expectedSig)
    ) {
      throw new Error('invalid_signature');
    }

    let header: unknown;
    let payload: unknown;
    try {
      header = JSON.parse(
        Buffer.from(encodedHeader, 'base64url').toString('utf8'),
      );
      payload = JSON.parse(
        Buffer.from(encodedPayload, 'base64url').toString('utf8'),
      );
    } catch {
      throw new Error('invalid_json');
    }

    if (
      !header ||
      typeof header !== 'object' ||
      (header as Record<string, unknown>).alg !== 'HS256'
    ) {
      throw new Error('invalid_alg');
    }

    if (!payload || typeof payload !== 'object') {
      throw new Error('invalid_payload');
    }

    const claims = payload as Record<string, unknown>;
    if (claims.token_use !== 'id') {
      throw new Error('invalid_token_use');
    }

    const nowSec = Math.floor(this.now() / 1000);
    if (typeof claims.exp !== 'number' || claims.exp <= nowSec) {
      throw new Error('token_expired');
    }
    if (typeof claims.nbf === 'number' && claims.nbf > nowSec) {
      throw new Error('token_not_active');
    }

    if (typeof claims.sub !== 'string' || claims.sub.trim() === '') {
      throw new Error('missing_sub');
    }

    return sanitizeUser({
      uid: claims.sub,
      displayName: typeof claims.name === 'string' ? claims.name : null,
      email: typeof claims.email === 'string' ? claims.email : null,
      phoneNumber:
        typeof claims.phone_number === 'string' ? claims.phone_number : null,
      photoURL: typeof claims.picture === 'string' ? claims.picture : null,
    });
  }
}

export function registerLocalAuthRoutes(
  app: Hono,
  verifier: LocalAuthVerifier,
): void {
  app.post('/api/local-auth/token', async (c) => {
    const raw = await readLimitedJsonBody(c, 16 * 1024);
    if (!raw.ok) {
      if (raw.kind === 'too_large') {
        return jsonError(c, 413, 'payload_too_large', 'Request payload is too large.');
      }
      return jsonError(c, 400, 'invalid_request', 'Request body must be valid JSON.');
    }

    const parsed = LocalAuthTokenInputSchema.safeParse(raw.value);
    if (!parsed.success) {
      return jsonError(c, 400, 'invalid_request', 'Invalid local auth token request.');
    }

    const minted = verifier.mintToken(
      {
        uid: parsed.data.uid,
        displayName: parsed.data.displayName ?? null,
        email: parsed.data.email ?? null,
        phoneNumber: parsed.data.phoneNumber ?? null,
        photoURL: parsed.data.photoURL ?? null,
      },
      parsed.data.ttlSeconds,
    );

    return c.json(minted, 200);
  });

  app.all('/api/local-auth/token', (c) => methodNotAllowed(c, 'POST, OPTIONS'));
}

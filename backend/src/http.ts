import type { Context, MiddlewareHandler } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import {
  MAX_AUTH_HEADER_LENGTH,
  sanitizeUser,
  type ApiErrorBody,
  type ApiErrorCode,
  type User,
} from './contract.ts';
import type { AuthVerifier, SafeLogEntry, SafeLogger } from './ports.ts';

export const DEFAULT_LOCAL_ALLOWED_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3211',
] as const;

export function parseAllowedOrigins(
  raw?: string,
  fallback: readonly string[] = DEFAULT_LOCAL_ALLOWED_ORIGINS,
): string[] {
  if (!raw) {
    return [...fallback];
  }
  const parsed = raw
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
  return parsed.length > 0 ? parsed : [...fallback];
}

export function defaultSafeLogger(entry: SafeLogEntry): void {
  const payload: SafeLogEntry = { event: entry.event };
  if (typeof entry.statusCode === 'number') {
    payload.statusCode = entry.statusCode;
  }
  if (typeof entry.reason === 'string') {
    payload.reason = entry.reason;
  }
  console.warn(JSON.stringify(payload));
}

export function applyApiSecurityHeaders(headers: Headers): void {
  if (!headers.has('Cache-Control')) {
    headers.set('Cache-Control', 'no-store');
  }
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Vary', 'Origin');
}

export function applyApiCorsHeaders(headers: Headers, origin: string): void {
  headers.set('Access-Control-Allow-Origin', origin);
  headers.set(
    'Access-Control-Allow-Methods',
    'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS',
  );
  headers.set(
    'Access-Control-Allow-Headers',
    'Authorization, Content-Type, Range',
  );
  headers.set('Access-Control-Expose-Headers', 'Retry-After');
  headers.set('Access-Control-Max-Age', '600');
}

export function jsonError(
  c: Context,
  status: ContentfulStatusCode,
  error: ApiErrorCode,
  message: string,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    Vary: 'Origin',
  });
  if (extraHeaders) {
    for (const [name, value] of Object.entries(extraHeaders)) {
      headers.set(name, value);
    }
  }
  const body: ApiErrorBody = { error, message };
  return c.body(JSON.stringify(body), status, Object.fromEntries(headers.entries()));
}

export function methodNotAllowed(c: Context, allow: string): Response {
  return jsonError(
    c,
    405,
    'method_not_allowed',
    `Method ${c.req.method.toUpperCase()} is not allowed.`,
    { Allow: allow },
  );
}

export function createApiCorsAndSecurityMiddleware(
  allowedOriginsList: readonly string[],
): MiddlewareHandler {
  const allowedOrigins = new Set(allowedOriginsList);

  return async (c, next) => {
    const origin = c.req.header('origin');
    const originAllowed = !origin || allowedOrigins.has(origin);

    if (!originAllowed) {
      return jsonError(c, 403, 'forbidden_origin', 'Origin is not allowed.');
    }

    if (c.req.method.toUpperCase() === 'OPTIONS') {
      const headers = new Headers();
      applyApiSecurityHeaders(headers);
      if (origin) {
        applyApiCorsHeaders(headers, origin);
      }
      return new Response(null, { status: 204, headers });
    }

    await next();

    applyApiSecurityHeaders(c.res.headers);
    if (origin) {
      applyApiCorsHeaders(c.res.headers, origin);
    }
  };
}

export function extractBearerToken(authorizationHeader?: string): string | null {
  if (!authorizationHeader) {
    return null;
  }
  if (authorizationHeader.length > MAX_AUTH_HEADER_LENGTH) {
    return null;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
  return match ? (match[1] ?? null) : null;
}

export async function authenticateRequest(
  c: Context,
  authVerifier: AuthVerifier,
  options?: { logger?: SafeLogger; logEvent?: string },
): Promise<{ ok: true; user: User } | { ok: false; response: Response }> {
  const header = c.req.header('authorization');
  const token = extractBearerToken(header);
  if (!token) {
    return {
      ok: false,
      response: jsonError(c, 401, 'unauthorized', 'Authentication required.'),
    };
  }

  try {
    const verified = await authVerifier.verifyIdToken(token);
    if (!verified || typeof verified.uid !== 'string' || verified.uid.trim() === '') {
      throw new Error('missing_uid');
    }
    return { ok: true, user: sanitizeUser(verified) };
  } catch {
    if (options?.logger && options.logEvent) {
      options.logger({
        event: options.logEvent,
        statusCode: 401,
        reason: 'invalid_token',
      });
    }
    return {
      ok: false,
      response: jsonError(c, 401, 'unauthorized', 'Authentication required.'),
    };
  }
}

export type ReadJsonBodyResult =
  | { ok: true; value: unknown; byteLength: number }
  | { ok: false; kind: 'too_large' | 'invalid_json' };

export async function readLimitedJsonBody(
  c: Context,
  maxBytes: number,
): Promise<ReadJsonBodyResult> {
  const contentLengthHeader = c.req.header('content-length');
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, kind: 'too_large' };
    }
  }

  let rawText: string;
  try {
    rawText = await c.req.text();
  } catch {
    return { ok: false, kind: 'invalid_json' };
  }

  const byteLength = Buffer.byteLength(rawText, 'utf8');
  if (byteLength > maxBytes) {
    return { ok: false, kind: 'too_large' };
  }

  try {
    const value: unknown = JSON.parse(rawText);
    return { ok: true, value, byteLength };
  } catch {
    return { ok: false, kind: 'invalid_json' };
  }
}

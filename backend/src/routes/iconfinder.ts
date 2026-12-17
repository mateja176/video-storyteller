import type { Hono } from 'hono';
import {
  authenticateRequest,
  defaultSafeLogger,
  jsonError,
  methodNotAllowed,
} from '../http.ts';
import type {
  AuthVerifier,
  IconfinderCredentials,
  IconfinderCredentialsProvider,
  SafeLogger,
} from '../ports.ts';

export const UPSTREAM_TOKEN_URL = 'https://www.iconfinder.com/api/v3/oauth2/token';
export const UPSTREAM_SEARCH_URL = 'https://api.iconfinder.com/v3/icons/search';

export const MAX_QUERY_LENGTH = 100;
export const MAX_OFFSET = 5000;
export const DEFAULT_COUNT = 10;
export const MAX_COUNT = 50;
export const DEFAULT_TIMEOUT_MS = 8000;
export const DEFAULT_RATE_LIMIT_MAX = 30;
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
export const DEFAULT_TOKEN_EXPIRY_MARGIN_MS = 60_000;
export const DEFAULT_TOKEN_TTL_MS = 300_000;

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

export interface RateLimiter {
  check(key: string): RateLimitResult;
}

export function createWindowRateLimiter(
  options: {
    maxRequests?: number;
    windowMs?: number;
    maxKeys?: number;
    now?: () => number;
  } = {},
): RateLimiter {
  const maxRequests = options.maxRequests ?? DEFAULT_RATE_LIMIT_MAX;
  const windowMs = options.windowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS;
  const maxKeys = options.maxKeys ?? 5000;
  const now = options.now ?? (() => Date.now());
  const buckets = new Map<string, { count: number; resetAtMs: number }>();

  function prune(currentMs: number): void {
    for (const [key, entry] of buckets) {
      if (entry.resetAtMs <= currentMs) {
        buckets.delete(key);
      }
    }
    while (buckets.size >= maxKeys) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      buckets.delete(oldestKey);
    }
  }

  return {
    check(key: string): RateLimitResult {
      const currentMs = now();
      const existing = buckets.get(key);
      if (!existing || existing.resetAtMs <= currentMs) {
        if (buckets.size >= maxKeys) {
          prune(currentMs);
        }
        buckets.set(key, { count: 1, resetAtMs: currentMs + windowMs });
        return { allowed: true, retryAfterSeconds: 0 };
      }

      if (existing.count >= maxRequests) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((existing.resetAtMs - currentMs) / 1000),
        );
        return { allowed: false, retryAfterSeconds };
      }

      existing.count += 1;
      return { allowed: true, retryAfterSeconds: 0 };
    },
  };
}

interface CachedToken {
  accessToken: string;
  expiresAtMs: number;
}

interface ValidatedSearchParams {
  query: string;
  offset: number;
  count: number;
}

class UpstreamError extends Error {
  readonly code: 'timeout' | 'bad_gateway' | 'unauthorized';
  readonly upstreamStatus?: number;

  constructor(
    code: 'timeout' | 'bad_gateway' | 'unauthorized',
    message: string,
    upstreamStatus?: number,
  ) {
    super(message);
    this.code = code;
    this.upstreamStatus = upstreamStatus;
  }
}

function parseBoundedInteger(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
  fieldName: string,
): { ok: true; value: number } | { ok: false; message: string } {
  if (raw === undefined || raw === '') {
    return { ok: true, value: fallback };
  }
  if (!/^\d+$/.test(raw)) {
    return {
      ok: false,
      message: `${fieldName} must be an integer between ${min} and ${max}.`,
    };
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return {
      ok: false,
      message: `${fieldName} must be an integer between ${min} and ${max}.`,
    };
  }
  return { ok: true, value: parsed };
}

function validateSearchParams(
  searchParams: URLSearchParams,
): { ok: true; params: ValidatedSearchParams } | { ok: false; message: string } {
  const rawQuery = searchParams.get('query');
  if (rawQuery === null) {
    return { ok: false, message: 'query is required.' };
  }
  const query = rawQuery.trim();
  if (query.length === 0) {
    return { ok: false, message: 'query must not be empty.' };
  }
  if (query.length > MAX_QUERY_LENGTH) {
    return {
      ok: false,
      message: `query must be at most ${MAX_QUERY_LENGTH} characters.`,
    };
  }
  if (/[\u0000-\u001f\u007f]/.test(query)) {
    return {
      ok: false,
      message: 'query contains disallowed control characters.',
    };
  }

  const rawOffset = searchParams.get('offset') ?? undefined;
  const offset = parseBoundedInteger(rawOffset, 0, 0, MAX_OFFSET, 'offset');
  if (!offset.ok) {
    return offset;
  }

  const rawCount = searchParams.get('count') ?? undefined;
  const count = parseBoundedInteger(
    rawCount,
    DEFAULT_COUNT,
    1,
    MAX_COUNT,
    'count',
  );
  if (!count.ok) {
    return count;
  }

  return {
    ok: true,
    params: {
      query,
      offset: offset.value,
      count: count.value,
    },
  };
}

async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, {
      ...init,
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new UpstreamError('timeout', 'upstream_timeout');
    }
    throw new UpstreamError('bad_gateway', 'upstream_network_error');
  } finally {
    clearTimeout(timer);
  }
}

export interface IconfinderRouteDeps {
  authVerifier: AuthVerifier;
  credentialsProvider: IconfinderCredentialsProvider;
  fetchFn?: typeof fetch;
  tokenUrl?: string;
  searchUrl?: string;
  timeoutMs?: number;
  rateLimiter?: RateLimiter;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  now?: () => number;
  logger?: SafeLogger;
}

export function registerIconfinderRoutes(
  app: Hono,
  deps: IconfinderRouteDeps,
): void {
  const fetchFn = deps.fetchFn ?? fetch;
  const tokenUrl = deps.tokenUrl ?? UPSTREAM_TOKEN_URL;
  const searchUrl = deps.searchUrl ?? UPSTREAM_SEARCH_URL;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = deps.now ?? (() => Date.now());
  const logger = deps.logger ?? defaultSafeLogger;
  const rateLimiter =
    deps.rateLimiter ??
    createWindowRateLimiter({
      maxRequests: deps.rateLimitMax ?? DEFAULT_RATE_LIMIT_MAX,
      windowMs: deps.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS,
      now,
    });

  let cachedToken: CachedToken | null = null;
  let pendingTokenRequest: Promise<string> | null = null;

  async function requestNewOAuthToken(
    credentials: IconfinderCredentials,
  ): Promise<string> {
    const body = new URLSearchParams({
      grant_type: 'jwt_bearer',
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
    });

    const response = await fetchWithTimeout(
      fetchFn,
      tokenUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: body.toString(),
      },
      timeoutMs,
    );

    if (!response.ok) {
      throw new UpstreamError(
        'bad_gateway',
        'oauth_non_ok_status',
        response.status,
      );
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new UpstreamError(
        'bad_gateway',
        'oauth_invalid_json',
        response.status,
      );
    }

    if (
      !payload ||
      typeof payload !== 'object' ||
      typeof (payload as Record<string, unknown>).access_token !== 'string' ||
      (payload as Record<string, unknown>).access_token === ''
    ) {
      throw new UpstreamError(
        'bad_gateway',
        'oauth_missing_access_token',
        response.status,
      );
    }

    const record = payload as Record<string, unknown>;
    const accessToken = record.access_token as string;
    const rawExpiresIn = record.expires_in;
    const ttlMs =
      typeof rawExpiresIn === 'number' &&
      Number.isFinite(rawExpiresIn) &&
      rawExpiresIn > 0
        ? rawExpiresIn * 1000
        : DEFAULT_TOKEN_TTL_MS;

    const refreshBufferMs = Math.min(
      DEFAULT_TOKEN_EXPIRY_MARGIN_MS,
      Math.floor(ttlMs / 4),
    );
    cachedToken = {
      accessToken,
      expiresAtMs: now() + Math.max(1000, ttlMs - refreshBufferMs),
    };
    return accessToken;
  }

  async function getOAuthToken(
    credentials: IconfinderCredentials,
    forceRefresh: boolean,
  ): Promise<string> {
    if (!forceRefresh && cachedToken && cachedToken.expiresAtMs > now()) {
      return cachedToken.accessToken;
    }
    if (forceRefresh) {
      cachedToken = null;
    }
    if (!pendingTokenRequest) {
      pendingTokenRequest = requestNewOAuthToken(credentials).finally(() => {
        pendingTokenRequest = null;
      });
    }
    return pendingTokenRequest;
  }

  async function performUpstreamSearch(
    params: ValidatedSearchParams,
    accessToken: string,
  ): Promise<{ icons: unknown[]; total_count: number }> {
    const upstreamUrl = new URL(searchUrl);
    // Enforce free commercial filters server-side; client parameters cannot override these.
    upstreamUrl.searchParams.set('premium', 'false');
    upstreamUrl.searchParams.set('license', 'commercial');
    upstreamUrl.searchParams.set('size_minimum', '256');
    upstreamUrl.searchParams.set('size_maximum', '1024');
    upstreamUrl.searchParams.set('query', params.query);
    upstreamUrl.searchParams.set('offset', String(params.offset));
    upstreamUrl.searchParams.set('count', String(params.count));

    const response = await fetchWithTimeout(
      fetchFn,
      upstreamUrl.toString(),
      {
        method: 'GET',
        headers: {
          Authorization: `JWT ${accessToken}`,
          Accept: 'application/json',
        },
      },
      timeoutMs,
    );

    if (response.status === 401) {
      throw new UpstreamError('unauthorized', 'search_unauthorized', 401);
    }
    if (!response.ok) {
      throw new UpstreamError(
        'bad_gateway',
        'search_non_ok_status',
        response.status,
      );
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new UpstreamError(
        'bad_gateway',
        'search_invalid_json',
        response.status,
      );
    }

    if (
      !payload ||
      typeof payload !== 'object' ||
      !Array.isArray((payload as Record<string, unknown>).icons) ||
      typeof (payload as Record<string, unknown>).total_count !== 'number'
    ) {
      throw new UpstreamError(
        'bad_gateway',
        'search_invalid_payload',
        response.status,
      );
    }

    const record = payload as { icons: unknown[]; total_count: number };
    return {
      icons: record.icons,
      total_count: record.total_count,
    };
  }

  app.get('/api/iconfinder/search', async (c) => {
    const auth = await authenticateRequest(c, deps.authVerifier, {
      logger,
      logEvent: 'iconfinder_auth_rejected',
    });
    if (!auth.ok) {
      return auth.response;
    }

    const rate = rateLimiter.check(auth.user.uid);
    if (!rate.allowed) {
      logger({
        event: 'iconfinder_rate_limited',
        statusCode: 429,
        reason: 'user_limit',
      });
      return jsonError(
        c,
        429,
        'rate_limited',
        'Too many search requests. Please try again later.',
        { 'Retry-After': String(rate.retryAfterSeconds) },
      );
    }

    const validated = validateSearchParams(new URL(c.req.url).searchParams);
    if (!validated.ok) {
      return jsonError(c, 400, 'invalid_request', validated.message);
    }

    let credentials: IconfinderCredentials | null = null;
    try {
      credentials = await deps.credentialsProvider.getCredentials();
    } catch {
      credentials = null;
    }

    if (!credentials || !credentials.clientId || !credentials.clientSecret) {
      logger({
        event: 'iconfinder_misconfigured',
        statusCode: 503,
        reason: 'missing_credentials',
      });
      return jsonError(
        c,
        503,
        'service_unavailable',
        'Image search is temporarily unavailable.',
      );
    }

    try {
      const accessToken = await getOAuthToken(credentials, false);
      try {
        const result = await performUpstreamSearch(validated.params, accessToken);
        return c.json(result, 200);
      } catch (err) {
        if (err instanceof UpstreamError && err.code === 'unauthorized') {
          const refreshedToken = await getOAuthToken(credentials, true);
          const retried = await performUpstreamSearch(
            validated.params,
            refreshedToken,
          );
          return c.json(retried, 200);
        }
        throw err;
      }
    } catch (err) {
      if (err instanceof UpstreamError && err.code === 'timeout') {
        logger({
          event: 'iconfinder_upstream_timeout',
          statusCode: 504,
          reason: err.message,
        });
        return jsonError(
          c,
          504,
          'upstream_timeout',
          'Image search timed out. Please try again.',
        );
      }

      const upstreamStatus =
        err instanceof UpstreamError ? err.upstreamStatus : undefined;
      const reason =
        err instanceof UpstreamError ? err.message : 'unexpected_error';
      logger({
        event: 'iconfinder_upstream_error',
        statusCode: upstreamStatus ?? 502,
        reason,
      });
      return jsonError(
        c,
        502,
        'upstream_error',
        'Image search is temporarily unavailable.',
      );
    }
  });

  app.all('/api/iconfinder/search', (c) => methodNotAllowed(c, 'GET, OPTIONS'));
}

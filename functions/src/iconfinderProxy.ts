import type { IncomingMessage, ServerResponse } from 'node:http';

export const UPSTREAM_TOKEN_URL = 'https://www.iconfinder.com/api/v3/oauth2/token';
export const UPSTREAM_SEARCH_URL = 'https://api.iconfinder.com/v3/icons/search';

export const DEFAULT_ALLOWED_ORIGINS = [
  'https://video-storyteller.web.app',
  'https://video-storyteller.firebaseapp.com',
  'https://video-storyteller-dev.web.app',
  'https://video-storyteller-dev.firebaseapp.com',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
] as const;

export const MAX_QUERY_LENGTH = 100;
export const MAX_OFFSET = 5000;
export const DEFAULT_COUNT = 10;
export const MAX_COUNT = 50;
export const MAX_AUTH_HEADER_LENGTH = 8192;
export const DEFAULT_TIMEOUT_MS = 8000;
export const DEFAULT_RATE_LIMIT_MAX = 30;
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
export const DEFAULT_TOKEN_EXPIRY_MARGIN_MS = 60_000;
export const DEFAULT_TOKEN_TTL_MS = 300_000;

export interface VerifiedIdentity {
  uid: string;
}

export interface SafeLogEntry {
  event: string;
  statusCode?: number;
  reason?: string;
}

export type SafeLogger = (entry: SafeLogEntry) => void;

export interface IconfinderCredentials {
  clientId: string;
  clientSecret: string;
}

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

export interface RateLimiter {
  check(key: string): RateLimitResult;
}

export interface IconfinderProxyOptions {
  verifyIdToken: (idToken: string) => Promise<VerifiedIdentity>;
  getCredentials: () => IconfinderCredentials | null;
  fetchFn?: typeof fetch;
  allowedOrigins?: readonly string[];
  tokenUrl?: string;
  searchUrl?: string;
  timeoutMs?: number;
  rateLimiter?: RateLimiter;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  now?: () => number;
  logger?: SafeLogger;
}

export interface ProxyRequest extends IncomingMessage {
  query?: Record<string, unknown>;
}

export interface ProxyResponse extends ServerResponse {
  status?: (code: number) => ProxyResponse;
  json?: (body: unknown) => ProxyResponse;
}

interface CachedToken {
  accessToken: string;
  expiresAtMs: number;
}

export function parseAllowedOrigins(raw?: string): string[] {
  if (!raw) {
    return [...DEFAULT_ALLOWED_ORIGINS];
  }
  const parsed = raw
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
  return parsed.length > 0 ? parsed : [...DEFAULT_ALLOWED_ORIGINS];
}

export function createWindowRateLimiter(options: {
  maxRequests?: number;
  windowMs?: number;
  maxKeys?: number;
  now?: () => number;
} = {}): RateLimiter {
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

function defaultSafeLogger(entry: SafeLogEntry): void {
  const payload: SafeLogEntry = { event: entry.event };
  if (typeof entry.statusCode === 'number') {
    payload.statusCode = entry.statusCode;
  }
  if (typeof entry.reason === 'string') {
    payload.reason = entry.reason;
  }
  console.warn(JSON.stringify(payload));
}

function sendJson(
  res: ProxyResponse,
  statusCode: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (extraHeaders) {
    for (const [name, value] of Object.entries(extraHeaders)) {
      res.setHeader(name, value);
    }
  }
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

function getHeaderValue(
  req: ProxyRequest,
  headerName: string,
): string | undefined {
  const raw = req.headers[headerName.toLowerCase()];
  if (Array.isArray(raw)) {
    return raw[0];
  }
  return typeof raw === 'string' ? raw : undefined;
}

function applyCors(
  req: ProxyRequest,
  res: ProxyResponse,
  allowedOrigins: ReadonlySet<string>,
): { originAllowed: boolean; hasOrigin: boolean } {
  res.setHeader('Vary', 'Origin');
  const origin = getHeaderValue(req, 'origin');
  if (!origin) {
    return { originAllowed: true, hasOrigin: false };
  }
  if (!allowedOrigins.has(origin)) {
    return { originAllowed: false, hasOrigin: true };
  }
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Max-Age', '600');
  return { originAllowed: true, hasOrigin: true };
}

type QueryValue =
  | { kind: 'missing' }
  | { kind: 'invalid' }
  | { kind: 'value'; value: string };

function extractQueryParam(req: ProxyRequest, name: string): QueryValue {
  if (req.query && Object.prototype.hasOwnProperty.call(req.query, name)) {
    const value = req.query[name];
    const candidate = Array.isArray(value) ? value[0] : value;
    if (candidate === undefined) {
      return { kind: 'missing' };
    }
    return typeof candidate === 'string'
      ? { kind: 'value', value: candidate }
      : { kind: 'invalid' };
  }
  if (req.url) {
    const parsed = new URL(req.url, 'http://localhost');
    if (!parsed.searchParams.has(name)) {
      return { kind: 'missing' };
    }
    const value = parsed.searchParams.get(name);
    return value === null ? { kind: 'missing' } : { kind: 'value', value };
  }
  return { kind: 'missing' };
}

interface ValidatedSearchParams {
  query: string;
  offset: number;
  count: number;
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
  req: ProxyRequest,
): { ok: true; params: ValidatedSearchParams } | { ok: false; message: string } {
  const rawQuery = extractQueryParam(req, 'query');
  if (rawQuery.kind !== 'value') {
    return { ok: false, message: 'query is required.' };
  }
  const query = rawQuery.value.trim();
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
    return { ok: false, message: 'query contains disallowed control characters.' };
  }

  const rawOffset = extractQueryParam(req, 'offset');
  if (rawOffset.kind === 'invalid') {
    return {
      ok: false,
      message: `offset must be an integer between 0 and ${MAX_OFFSET}.`,
    };
  }
  const offset = parseBoundedInteger(
    rawOffset.kind === 'value' ? rawOffset.value : undefined,
    0,
    0,
    MAX_OFFSET,
    'offset',
  );
  if (!offset.ok) {
    return offset;
  }

  const rawCount = extractQueryParam(req, 'count');
  if (rawCount.kind === 'invalid') {
    return {
      ok: false,
      message: `count must be an integer between 1 and ${MAX_COUNT}.`,
    };
  }
  const count = parseBoundedInteger(
    rawCount.kind === 'value' ? rawCount.value : undefined,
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

function extractBearerToken(req: ProxyRequest): string | null {
  const header = getHeaderValue(req, 'authorization');
  if (!header || header.length > MAX_AUTH_HEADER_LENGTH) {
    return null;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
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

export function createClosedTokenHandler(): (
  req: ProxyRequest,
  res: ProxyResponse,
) => void {
  return (_req, res) => {
    sendJson(res, 410, {
      error: 'gone',
      message:
        'Public token minting has been removed. Use the authenticated iconfinderSearch endpoint.',
    });
  };
}

export function createIconfinderSearchHandler(
  options: IconfinderProxyOptions,
): (req: ProxyRequest, res: ProxyResponse) => Promise<void> {
  const fetchFn = options.fetchFn ?? fetch;
  const allowedOrigins = new Set(
    options.allowedOrigins ?? DEFAULT_ALLOWED_ORIGINS,
  );
  const tokenUrl = options.tokenUrl ?? UPSTREAM_TOKEN_URL;
  const searchUrl = options.searchUrl ?? UPSTREAM_SEARCH_URL;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = options.now ?? (() => Date.now());
  const logger = options.logger ?? defaultSafeLogger;
  const rateLimiter =
    options.rateLimiter ??
    createWindowRateLimiter({
      maxRequests: options.rateLimitMax ?? DEFAULT_RATE_LIMIT_MAX,
      windowMs: options.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS,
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
      throw new UpstreamError('bad_gateway', 'oauth_invalid_json', response.status);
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

  return async (req: ProxyRequest, res: ProxyResponse): Promise<void> => {
    const { originAllowed } = applyCors(req, res, allowedOrigins);
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'OPTIONS') {
      if (!originAllowed) {
        sendJson(res, 403, {
          error: 'forbidden_origin',
          message: 'Origin is not allowed.',
        });
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      res.statusCode = 204;
      res.end();
      return;
    }

    if (!originAllowed) {
      sendJson(res, 403, {
        error: 'forbidden_origin',
        message: 'Origin is not allowed.',
      });
      return;
    }

    if (method !== 'GET') {
      sendJson(
        res,
        405,
        { error: 'method_not_allowed', message: 'Only GET is supported.' },
        { Allow: 'GET, OPTIONS' },
      );
      return;
    }

    const bearerToken = extractBearerToken(req);
    if (!bearerToken) {
      sendJson(res, 401, {
        error: 'unauthorized',
        message: 'Authentication required.',
      });
      return;
    }

    let identity: VerifiedIdentity;
    try {
      identity = await options.verifyIdToken(bearerToken);
      if (!identity || typeof identity.uid !== 'string' || !identity.uid) {
        throw new Error('missing_uid');
      }
    } catch {
      logger({ event: 'iconfinder_auth_rejected', statusCode: 401, reason: 'invalid_token' });
      sendJson(res, 401, {
        error: 'unauthorized',
        message: 'Authentication required.',
      });
      return;
    }

    const rate = rateLimiter.check(identity.uid);
    if (!rate.allowed) {
      logger({ event: 'iconfinder_rate_limited', statusCode: 429, reason: 'user_limit' });
      sendJson(
        res,
        429,
        {
          error: 'rate_limited',
          message: 'Too many search requests. Please try again later.',
        },
        { 'Retry-After': String(rate.retryAfterSeconds) },
      );
      return;
    }

    const validated = validateSearchParams(req);
    if (!validated.ok) {
      sendJson(res, 400, {
        error: 'invalid_request',
        message: validated.message,
      });
      return;
    }

    const credentials = options.getCredentials();
    if (!credentials || !credentials.clientId || !credentials.clientSecret) {
      logger({
        event: 'iconfinder_misconfigured',
        statusCode: 503,
        reason: 'missing_credentials',
      });
      sendJson(res, 503, {
        error: 'service_unavailable',
        message: 'Image search is temporarily unavailable.',
      });
      return;
    }

    try {
      const accessToken = await getOAuthToken(credentials, false);
      try {
        const result = await performUpstreamSearch(validated.params, accessToken);
        sendJson(res, 200, result);
        return;
      } catch (err) {
        if (err instanceof UpstreamError && err.code === 'unauthorized') {
          const refreshedToken = await getOAuthToken(credentials, true);
          const retried = await performUpstreamSearch(
            validated.params,
            refreshedToken,
          );
          sendJson(res, 200, retried);
          return;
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
        sendJson(res, 504, {
          error: 'upstream_timeout',
          message: 'Image search timed out. Please try again.',
        });
        return;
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
      sendJson(res, 502, {
        error: 'upstream_error',
        message: 'Image search is temporarily unavailable.',
      });
    }
  };
}

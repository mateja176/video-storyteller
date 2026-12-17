import { Hono } from 'hono';
import {
  DEFAULT_MEDIA_URL_TTL_SECONDS,
  DEFAULT_PUBLIC_MEDIA_REDIRECT_TTL_SECONDS,
  MAX_MEDIA_URL_TTL_SECONDS,
} from './contract.ts';
import {
  applyApiCorsHeaders,
  applyApiSecurityHeaders,
  createApiCorsAndSecurityMiddleware,
  DEFAULT_LOCAL_ALLOWED_ORIGINS,
  defaultSafeLogger,
  jsonError,
} from './http.ts';
import type {
  AuthVerifier,
  IconfinderCredentialsProvider,
  MediaStore,
  SafeLogger,
  StoryStore,
} from './ports.ts';
import { registerAuthRoutes } from './routes/auth.ts';
import {
  registerIconfinderRoutes,
  type RateLimiter,
} from './routes/iconfinder.ts';
import { registerMediaRoutes } from './routes/media.ts';
import { registerStoriesRoutes } from './routes/stories.ts';

export interface CreateAppOptions {
  authVerifier: AuthVerifier;
  storyStore: StoryStore;
  mediaStore: MediaStore;
  iconfinderCredentialsProvider: IconfinderCredentialsProvider;
  allowedOrigins?: readonly string[];
  publicApiOrigin?: string | (() => string);
  mediaBucketName?: string;
  mediaUrlTtlSeconds?: number;
  publicMediaRedirectTtlSeconds?: number;
  uploadUrlTtlSeconds?: number;
  iconfinder?: {
    fetchFn?: typeof fetch;
    tokenUrl?: string;
    searchUrl?: string;
    timeoutMs?: number;
    rateLimiter?: RateLimiter;
    rateLimitMax?: number;
    rateLimitWindowMs?: number;
  };
  now?: () => number;
  logger?: SafeLogger;
}

function clampTtl(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(1, Math.min(MAX_MEDIA_URL_TTL_SECONDS, Math.floor(value)));
}

export function createApp(options: CreateAppOptions): Hono {
  const app = new Hono();
  const allowedOrigins = options.allowedOrigins ?? DEFAULT_LOCAL_ALLOWED_ORIGINS;
  const allowedOriginSet = new Set(allowedOrigins);
  const now = options.now ?? (() => Date.now());
  const logger = options.logger ?? defaultSafeLogger;
  const mediaUrlTtlSeconds = clampTtl(
    options.mediaUrlTtlSeconds,
    DEFAULT_MEDIA_URL_TTL_SECONDS,
  );
  const publicMediaRedirectTtlSeconds = clampTtl(
    options.publicMediaRedirectTtlSeconds,
    DEFAULT_PUBLIC_MEDIA_REDIRECT_TTL_SECONDS,
  );
  const uploadUrlTtlSeconds = clampTtl(
    options.uploadUrlTtlSeconds,
    DEFAULT_MEDIA_URL_TTL_SECONDS,
  );

  const getPublicApiOrigin = (requestUrl: string): string => {
    const configured =
      typeof options.publicApiOrigin === 'function'
        ? options.publicApiOrigin()
        : options.publicApiOrigin;
    if (configured && configured.trim().length > 0) {
      return configured.trim().replace(/\/+$/, '');
    }
    return new URL(requestUrl).origin;
  };

  app.use('/api/*', createApiCorsAndSecurityMiddleware(allowedOrigins));

  registerAuthRoutes(app, { authVerifier: options.authVerifier });
  registerStoriesRoutes(app, {
    authVerifier: options.authVerifier,
    storyStore: options.storyStore,
    mediaStore: options.mediaStore,
    mediaUrlTtlSeconds,
    mediaBucketName: options.mediaBucketName,
    getPublicApiOrigin,
    now,
  });
  registerMediaRoutes(app, {
    authVerifier: options.authVerifier,
    storyStore: options.storyStore,
    mediaStore: options.mediaStore,
    mediaUrlTtlSeconds,
    publicMediaRedirectTtlSeconds,
    uploadUrlTtlSeconds,
    now,
  });
  registerIconfinderRoutes(app, {
    authVerifier: options.authVerifier,
    credentialsProvider: options.iconfinderCredentialsProvider,
    fetchFn: options.iconfinder?.fetchFn,
    tokenUrl: options.iconfinder?.tokenUrl,
    searchUrl: options.iconfinder?.searchUrl,
    timeoutMs: options.iconfinder?.timeoutMs,
    rateLimiter: options.iconfinder?.rateLimiter,
    rateLimitMax: options.iconfinder?.rateLimitMax,
    rateLimitWindowMs: options.iconfinder?.rateLimitWindowMs,
    now,
    logger,
  });

  app.notFound((c) => {
    const origin = c.req.header('origin');
    const isApi = new URL(c.req.url).pathname.startsWith('/api/');
    if (isApi && origin && !allowedOriginSet.has(origin)) {
      return jsonError(c, 403, 'forbidden_origin', 'Origin is not allowed.');
    }
    const response = jsonError(c, 404, 'not_found', 'Route not found.');
    if (isApi) {
      applyApiSecurityHeaders(response.headers);
      if (origin && allowedOriginSet.has(origin)) {
        applyApiCorsHeaders(response.headers, origin);
      }
    }
    return response;
  });

  app.onError((_err, c) => {
    logger({
      event: 'unhandled_api_error',
      statusCode: 500,
      reason: 'internal_error',
    });
    const origin = c.req.header('origin');
    const headers = new Headers({
      'Content-Type': 'application/json; charset=utf-8',
    });
    applyApiSecurityHeaders(headers);
    if (origin && allowedOriginSet.has(origin)) {
      applyApiCorsHeaders(headers, origin);
    }
    return new Response(
      JSON.stringify({
        error: 'upstream_error',
        message: 'Internal server error.',
      }),
      { status: 500, headers },
    );
  });

  return app;
}

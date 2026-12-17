import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import {
  CompleteUploadInputSchema,
  CreateUploadUrlInputSchema,
  MEDIA_LIMITS,
  MediaKindSchema,
  RESOURCE_ID_REGEX,
} from '../contract.ts';
import {
  authenticateRequest,
  jsonError,
  methodNotAllowed,
  readLimitedJsonBody,
} from '../http.ts';
import type { AuthVerifier, MediaStore, StoryStore } from '../ports.ts';

const MAX_MEDIA_CONTROL_BODY_BYTES = 16 * 1024;

export interface MediaRouteDeps {
  authVerifier: AuthVerifier;
  storyStore: StoryStore;
  mediaStore: MediaStore;
  mediaUrlTtlSeconds: number;
  publicMediaRedirectTtlSeconds: number;
  uploadUrlTtlSeconds: number;
  now: () => number;
}

export function registerMediaRoutes(app: Hono, deps: MediaRouteDeps): void {
  app.post('/api/media/upload-url', async (c) => {
    const auth = await authenticateRequest(c, deps.authVerifier);
    if (!auth.ok) {
      return auth.response;
    }

    const rawBody = await readLimitedJsonBody(c, MAX_MEDIA_CONTROL_BODY_BYTES);
    if (!rawBody.ok) {
      if (rawBody.kind === 'too_large') {
        return jsonError(c, 413, 'payload_too_large', 'Request payload is too large.');
      }
      return jsonError(c, 400, 'invalid_request', 'Request body must be valid JSON.');
    }

    const parsed = CreateUploadUrlInputSchema.safeParse(rawBody.value);
    if (!parsed.success) {
      return jsonError(c, 400, 'invalid_request', 'Invalid upload request.');
    }

    const { kind, filename, contentType, size, width, height } = parsed.data;
    const limits = MEDIA_LIMITS[kind];

    if (size <= 0) {
      return jsonError(
        c,
        400,
        'invalid_request',
        'Media size must be greater than zero.',
      );
    }

    if (size > limits.maxBytes) {
      return jsonError(
        c,
        413,
        'payload_too_large',
        `Media size exceeds ${limits.maxBytes} byte limit for ${kind}.`,
      );
    }

    const normalizedContentType = contentType.trim().toLowerCase();
    if (!limits.mimeRegex.test(normalizedContentType)) {
      return jsonError(
        c,
        400,
        'invalid_request',
        `Invalid contentType for ${kind}.`,
      );
    }

    if (kind === 'image') {
      if (width === undefined || height === undefined) {
        return jsonError(
          c,
          400,
          'invalid_request',
          'Image uploads require positive integer width and height.',
        );
      }
    } else if (width !== undefined || height !== undefined) {
      return jsonError(
        c,
        400,
        'invalid_request',
        'Audio uploads must not include width or height.',
      );
    }

    const assetId = randomUUID();
    const nowIso = new Date(deps.now()).toISOString();
    const grant = await deps.mediaStore.createPendingUpload({
      ownerId: auth.user.uid,
      kind,
      assetId,
      filename,
      contentType: normalizedContentType,
      size,
      width,
      height,
      uploadUrlTtlSeconds: deps.uploadUrlTtlSeconds,
      nowIso,
    });

    return c.json(grant, 200);
  });

  app.all('/api/media/upload-url', (c) => methodNotAllowed(c, 'POST, OPTIONS'));

  app.post('/api/media/complete', async (c) => {
    const auth = await authenticateRequest(c, deps.authVerifier);
    if (!auth.ok) {
      return auth.response;
    }

    const rawBody = await readLimitedJsonBody(c, MAX_MEDIA_CONTROL_BODY_BYTES);
    if (!rawBody.ok) {
      if (rawBody.kind === 'too_large') {
        return jsonError(c, 413, 'payload_too_large', 'Request payload is too large.');
      }
      return jsonError(c, 400, 'invalid_request', 'Request body must be valid JSON.');
    }

    const parsed = CompleteUploadInputSchema.safeParse(rawBody.value);
    if (!parsed.success) {
      return jsonError(c, 400, 'invalid_request', 'Invalid complete upload payload.');
    }

    const nowIso = new Date(deps.now()).toISOString();
    const result = await deps.mediaStore.completeUpload({
      ownerId: auth.user.uid,
      kind: parsed.data.kind,
      assetId: parsed.data.assetId,
      downloadUrlTtlSeconds: deps.mediaUrlTtlSeconds,
      nowIso,
    });

    if (result.status === 'not_found') {
      return jsonError(c, 404, 'not_found', 'Media upload not found.');
    }
    if (result.status === 'payload_too_large') {
      return jsonError(c, 413, 'payload_too_large', result.reason);
    }
    if (result.status === 'invalid_object') {
      return jsonError(c, 400, 'invalid_request', result.reason);
    }

    return c.json({ item: result.item }, 201);
  });

  app.all('/api/media/complete', (c) => methodNotAllowed(c, 'POST, OPTIONS'));

  app.get('/api/media', async (c) => {
    const auth = await authenticateRequest(c, deps.authVerifier);
    if (!auth.ok) {
      return auth.response;
    }

    const kindParam = c.req.query('kind');
    const parsedKind = MediaKindSchema.safeParse(kindParam);
    if (!parsedKind.success) {
      return jsonError(
        c,
        400,
        'invalid_request',
        'Query parameter kind must be "image" or "audio".',
      );
    }

    const items = await deps.mediaStore.listReady({
      ownerId: auth.user.uid,
      kind: parsedKind.data,
      downloadUrlTtlSeconds: deps.mediaUrlTtlSeconds,
    });

    return c.json({ items }, 200);
  });

  app.all('/api/media', (c) => methodNotAllowed(c, 'GET, OPTIONS'));

  app.delete('/api/media/:kind/:id', async (c) => {
    const auth = await authenticateRequest(c, deps.authVerifier);
    if (!auth.ok) {
      return auth.response;
    }

    const parsedKind = MediaKindSchema.safeParse(c.req.param('kind'));
    const id = c.req.param('id');
    if (!parsedKind.success || !RESOURCE_ID_REGEX.test(id)) {
      return jsonError(c, 400, 'invalid_request', 'Invalid media kind or id.');
    }

    const deleted = await deps.mediaStore.deleteOwned({
      ownerId: auth.user.uid,
      kind: parsedKind.data,
      assetId: id,
    });
    if (!deleted) {
      return jsonError(c, 404, 'not_found', 'Media item not found.');
    }

    return c.body(null, 204);
  });

  app.all('/api/media/:kind/:id', (c) => methodNotAllowed(c, 'DELETE, OPTIONS'));

  app.get('/api/stories/:storyId/media/:kind/:id', async (c) => {
    const auth = await authenticateRequest(c, deps.authVerifier);
    if (!auth.ok) {
      return auth.response;
    }

    const storyId = c.req.param('storyId');
    const parsedKind = MediaKindSchema.safeParse(c.req.param('kind'));
    const id = c.req.param('id');
    if (
      !RESOURCE_ID_REGEX.test(storyId) ||
      !parsedKind.success ||
      !RESOURCE_ID_REGEX.test(id)
    ) {
      return jsonError(c, 400, 'invalid_request', 'Invalid story media parameters.');
    }

    const record = await deps.storyStore.getById(storyId);
    const mediaKey = `${parsedKind.data}/${id}`;
    if (
      !record ||
      record.story.authorId !== auth.user.uid ||
      !record.referencedMedia.includes(mediaKey)
    ) {
      return jsonError(c, 404, 'not_found', 'Story media not found.');
    }

    const signed = await deps.mediaStore.createDownloadUrl({
      ownerId: auth.user.uid,
      kind: parsedKind.data,
      assetId: id,
      ttlSeconds: deps.mediaUrlTtlSeconds,
    });

    return c.json(signed, 200);
  });

  app.all('/api/stories/:storyId/media/:kind/:id', (c) =>
    methodNotAllowed(c, 'GET, OPTIONS'),
  );

  app.on(['GET', 'HEAD'], '/api/public/stories/:storyId/media/:kind/:id', async (c) => {
    const storyId = c.req.param('storyId');
    const parsedKind = MediaKindSchema.safeParse(c.req.param('kind'));
    const id = c.req.param('id');
    if (
      !RESOURCE_ID_REGEX.test(storyId) ||
      !parsedKind.success ||
      !RESOURCE_ID_REGEX.test(id)
    ) {
      return jsonError(c, 400, 'invalid_request', 'Invalid public story media parameters.');
    }

    const record = await deps.storyStore.getById(storyId);
    const mediaKey = `${parsedKind.data}/${id}`;
    if (
      !record ||
      !record.story.isPublic ||
      !record.referencedMedia.includes(mediaKey)
    ) {
      return jsonError(c, 404, 'not_found', 'Story media not found.');
    }

    const signed = await deps.mediaStore.createDownloadUrl({
      ownerId: record.story.authorId,
      kind: parsedKind.data,
      assetId: id,
      ttlSeconds: deps.publicMediaRedirectTtlSeconds,
    });

    return new Response(null, {
      status: 302,
      headers: {
        Location: signed.url,
        'Cache-Control': 'no-store, private',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        Vary: 'Origin',
      },
    });
  });

  app.all('/api/public/stories/:storyId/media/:kind/:id', (c) =>
    methodNotAllowed(c, 'GET, HEAD, OPTIONS'),
  );
}

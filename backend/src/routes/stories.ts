import type { Hono } from 'hono';
import {
  formatMediaRef,
  inspectStoryMedia,
  MAX_STORY_JSON_BYTES,
  parseMediaKey,
  PatchStoryInputSchema,
  RESOURCE_ID_REGEX,
  UpsertStoryInputSchema,
  type StoryWithId,
} from '../contract.ts';
import {
  authenticateRequest,
  jsonError,
  methodNotAllowed,
  readLimitedJsonBody,
} from '../http.ts';
import type { AuthVerifier, MediaStore, StoryStore } from '../ports.ts';

export interface StoriesRouteDeps {
  authVerifier: AuthVerifier;
  storyStore: StoryStore;
  mediaStore: MediaStore;
  mediaUrlTtlSeconds: number;
  mediaBucketName?: string;
  getPublicApiOrigin: (requestUrl: string) => string;
  now: () => number;
}

async function resolveOwnerMediaUrls(
  mediaStore: MediaStore,
  ownerId: string,
  referencedMediaKeys: readonly string[],
  ttlSeconds: number,
): Promise<Record<string, string>> {
  const uniqueKeys = [...new Set(referencedMediaKeys)];
  const entries = await Promise.all(
    uniqueKeys.map(async (key) => {
      const parsed = parseMediaKey(key);
      if (!parsed) {
        return null;
      }
      const signed = await mediaStore.createDownloadUrl({
        ownerId,
        kind: parsed.kind,
        assetId: parsed.assetId,
        ttlSeconds,
      });
      return [formatMediaRef(parsed.kind, parsed.assetId), signed.url] as const;
    }),
  );

  const mediaUrls: Record<string, string> = {};
  for (const entry of entries) {
    if (entry) {
      mediaUrls[entry[0]] = entry[1];
    }
  }
  return mediaUrls;
}

function buildPublicMediaUrls(
  publicApiOrigin: string,
  storyId: string,
  referencedMediaKeys: readonly string[],
): Record<string, string> {
  const origin = publicApiOrigin.replace(/\/+$/, '');
  const mediaUrls: Record<string, string> = {};
  for (const key of referencedMediaKeys) {
    const parsed = parseMediaKey(key);
    if (!parsed) {
      continue;
    }
    mediaUrls[formatMediaRef(parsed.kind, parsed.assetId)] =
      `${origin}/api/public/stories/${storyId}/media/${parsed.kind}/${parsed.assetId}`;
  }
  return mediaUrls;
}

async function validateStoryMedia(
  deps: StoriesRouteDeps,
  uid: string,
  story: StoryWithId,
  requestOrigin: string,
): Promise<
  | { ok: true; referencedMedia: string[] }
  | { ok: false; status: 400 | 403; error: 'invalid_request' | 'forbidden'; message: string }
> {
  const publicOrigin = deps.getPublicApiOrigin(requestOrigin);
  const inspection = inspectStoryMedia(story, {
    mediaBucketName: deps.mediaBucketName,
    ownMediaOrigins: [requestOrigin, publicOrigin],
  });

  if (inspection.invalidMediaRefs.length > 0) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_request',
      message: 'Story contains an invalid media reference.',
    };
  }

  if (inspection.ownBucketUrls.length > 0) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_request',
      message: 'Story must reference uploaded media using media:// references.',
    };
  }

  for (const ref of inspection.parsedRefs) {
    const access = await deps.mediaStore.getAssetAccessStatus({
      requesterId: uid,
      kind: ref.kind,
      assetId: ref.assetId,
    });
    if (access === 'foreign') {
      return {
        ok: false,
        status: 403,
        error: 'forbidden',
        message: 'Cannot attach media owned by another user.',
      };
    }
    if (access !== 'ready') {
      return {
        ok: false,
        status: 400,
        error: 'invalid_request',
        message: 'Referenced media asset does not exist or is not ready.',
      };
    }
  }

  return { ok: true, referencedMedia: inspection.referencedMedia };
}

export function registerStoriesRoutes(app: Hono, deps: StoriesRouteDeps): void {
  app.get('/api/stories', async (c) => {
    const auth = await authenticateRequest(c, deps.authVerifier);
    if (!auth.ok) {
      return auth.response;
    }

    const records = await deps.storyStore.listByAuthor(auth.user.uid);
    const allMediaKeys = records.flatMap((record) => record.referencedMedia);
    const mediaUrls = await resolveOwnerMediaUrls(
      deps.mediaStore,
      auth.user.uid,
      allMediaKeys,
      deps.mediaUrlTtlSeconds,
    );

    return c.json(
      {
        stories: records.map((record) => record.story),
        mediaUrls,
      },
      200,
    );
  });

  app.all('/api/stories', (c) => methodNotAllowed(c, 'GET, OPTIONS'));

  app.get('/api/stories/:id', async (c) => {
    const auth = await authenticateRequest(c, deps.authVerifier);
    if (!auth.ok) {
      return auth.response;
    }

    const id = c.req.param('id');
    if (!RESOURCE_ID_REGEX.test(id)) {
      return jsonError(c, 400, 'invalid_request', 'Invalid story id.');
    }

    const record = await deps.storyStore.getById(id);
    if (!record || record.story.authorId !== auth.user.uid) {
      return jsonError(c, 404, 'not_found', 'Story not found.');
    }

    const mediaUrls = await resolveOwnerMediaUrls(
      deps.mediaStore,
      auth.user.uid,
      record.referencedMedia,
      deps.mediaUrlTtlSeconds,
    );

    return c.json({ story: record.story, mediaUrls }, 200);
  });

  app.put('/api/stories/:id', async (c) => {
    const auth = await authenticateRequest(c, deps.authVerifier);
    if (!auth.ok) {
      return auth.response;
    }

    const id = c.req.param('id');
    if (!RESOURCE_ID_REGEX.test(id)) {
      return jsonError(c, 400, 'invalid_request', 'Invalid story id.');
    }

    const rawBody = await readLimitedJsonBody(c, MAX_STORY_JSON_BYTES);
    if (!rawBody.ok) {
      if (rawBody.kind === 'too_large') {
        return jsonError(
          c,
          413,
          'payload_too_large',
          `Story payload exceeds ${MAX_STORY_JSON_BYTES} bytes.`,
        );
      }
      return jsonError(c, 400, 'invalid_request', 'Request body must be valid JSON.');
    }

    const parsed = UpsertStoryInputSchema.safeParse(rawBody.value);
    if (!parsed.success) {
      return jsonError(c, 400, 'invalid_request', 'Invalid story payload.');
    }

    if (parsed.data.id !== undefined && parsed.data.id !== id) {
      return jsonError(
        c,
        400,
        'invalid_request',
        'Story body id must match path id.',
      );
    }

    if (
      parsed.data.authorId !== undefined &&
      parsed.data.authorId !== auth.user.uid
    ) {
      return jsonError(
        c,
        403,
        'forbidden',
        'authorId must match the authenticated user.',
      );
    }

    const existing = await deps.storyStore.getById(id);
    if (existing && existing.story.authorId !== auth.user.uid) {
      return jsonError(
        c,
        403,
        'forbidden',
        'Cannot overwrite a story owned by another user.',
      );
    }

    const story: StoryWithId = {
      id,
      name: parsed.data.name,
      authorId: auth.user.uid,
      isPublic: parsed.data.isPublic,
      audioId: parsed.data.audioId,
      audioSrc: parsed.data.audioSrc,
      durations: parsed.data.durations,
      actions: parsed.data.actions,
    };

    if (Buffer.byteLength(JSON.stringify(story), 'utf8') > MAX_STORY_JSON_BYTES) {
      return jsonError(
        c,
        413,
        'payload_too_large',
        `Story payload exceeds ${MAX_STORY_JSON_BYTES} bytes.`,
      );
    }

    const requestOrigin = new URL(c.req.url).origin;
    const mediaCheck = await validateStoryMedia(
      deps,
      auth.user.uid,
      story,
      requestOrigin,
    );
    if (!mediaCheck.ok) {
      return jsonError(c, mediaCheck.status, mediaCheck.error, mediaCheck.message);
    }

    const nowIso = new Date(deps.now()).toISOString();
    const putResult = await deps.storyStore.putOwned({
      story,
      referencedMedia: mediaCheck.referencedMedia,
      nowIso,
    });
    if (putResult.status === 'forbidden') {
      return jsonError(
        c,
        403,
        'forbidden',
        'Cannot overwrite a story owned by another user.',
      );
    }

    const mediaUrls = await resolveOwnerMediaUrls(
      deps.mediaStore,
      auth.user.uid,
      putResult.record.referencedMedia,
      deps.mediaUrlTtlSeconds,
    );

    const status = putResult.status === 'created' ? 201 : 200;
    return c.json({ story: putResult.record.story, mediaUrls }, status);
  });

  app.patch('/api/stories/:id', async (c) => {
    const auth = await authenticateRequest(c, deps.authVerifier);
    if (!auth.ok) {
      return auth.response;
    }

    const id = c.req.param('id');
    if (!RESOURCE_ID_REGEX.test(id)) {
      return jsonError(c, 400, 'invalid_request', 'Invalid story id.');
    }

    const rawBody = await readLimitedJsonBody(c, MAX_STORY_JSON_BYTES);
    if (!rawBody.ok) {
      if (rawBody.kind === 'too_large') {
        return jsonError(
          c,
          413,
          'payload_too_large',
          `Story payload exceeds ${MAX_STORY_JSON_BYTES} bytes.`,
        );
      }
      return jsonError(c, 400, 'invalid_request', 'Request body must be valid JSON.');
    }

    const parsed = PatchStoryInputSchema.safeParse(rawBody.value);
    if (!parsed.success) {
      return jsonError(c, 400, 'invalid_request', 'Invalid story patch payload.');
    }

    const existing = await deps.storyStore.getById(id);
    if (!existing || existing.story.authorId !== auth.user.uid) {
      return jsonError(c, 404, 'not_found', 'Story not found.');
    }

    const mergedStory: StoryWithId = {
      ...existing.story,
      ...parsed.data,
      id: existing.story.id,
      authorId: existing.story.authorId,
    };

    if (
      Buffer.byteLength(JSON.stringify(mergedStory), 'utf8') >
      MAX_STORY_JSON_BYTES
    ) {
      return jsonError(
        c,
        413,
        'payload_too_large',
        `Story payload exceeds ${MAX_STORY_JSON_BYTES} bytes.`,
      );
    }

    const requestOrigin = new URL(c.req.url).origin;
    const mediaCheck = await validateStoryMedia(
      deps,
      auth.user.uid,
      mergedStory,
      requestOrigin,
    );
    if (!mediaCheck.ok) {
      return jsonError(c, mediaCheck.status, mediaCheck.error, mediaCheck.message);
    }

    const nowIso = new Date(deps.now()).toISOString();
    const updated = await deps.storyStore.updateOwned({
      storyId: id,
      authorId: auth.user.uid,
      story: mergedStory,
      referencedMedia: mediaCheck.referencedMedia,
      nowIso,
    });
    if (updated.status === 'not_found') {
      return jsonError(c, 404, 'not_found', 'Story not found.');
    }

    const mediaUrls = await resolveOwnerMediaUrls(
      deps.mediaStore,
      auth.user.uid,
      updated.record.referencedMedia,
      deps.mediaUrlTtlSeconds,
    );

    return c.json({ story: updated.record.story, mediaUrls }, 200);
  });

  app.delete('/api/stories/:id', async (c) => {
    const auth = await authenticateRequest(c, deps.authVerifier);
    if (!auth.ok) {
      return auth.response;
    }

    const id = c.req.param('id');
    if (!RESOURCE_ID_REGEX.test(id)) {
      return jsonError(c, 400, 'invalid_request', 'Invalid story id.');
    }

    const deleted = await deps.storyStore.deleteOwned({
      storyId: id,
      authorId: auth.user.uid,
    });
    if (!deleted) {
      return jsonError(c, 404, 'not_found', 'Story not found.');
    }

    return c.body(null, 204);
  });

  app.all('/api/stories/:id', (c) =>
    methodNotAllowed(c, 'GET, PUT, PATCH, DELETE, OPTIONS'),
  );

  app.get('/api/public/stories/:id', async (c) => {
    const id = c.req.param('id');
    if (!RESOURCE_ID_REGEX.test(id)) {
      return jsonError(c, 400, 'invalid_request', 'Invalid story id.');
    }

    const record = await deps.storyStore.getById(id);
    if (!record || !record.story.isPublic) {
      return jsonError(c, 404, 'not_found', 'Story not found.');
    }

    const publicApiOrigin = deps.getPublicApiOrigin(c.req.url);
    const mediaUrls = buildPublicMediaUrls(
      publicApiOrigin,
      id,
      record.referencedMedia,
    );

    return c.json({ story: record.story, mediaUrls }, 200);
  });

  app.all('/api/public/stories/:id', (c) => methodNotAllowed(c, 'GET, OPTIONS'));
}

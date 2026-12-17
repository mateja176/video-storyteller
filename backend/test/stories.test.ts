import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createApp } from '../src/app.ts';
import {
  MAX_STORY_JSON_BYTES,
  type StoryWithId,
  type User,
} from '../src/contract.ts';
import {
  LocalAuthVerifier,
  LocalMediaStore,
  LocalStoryStore,
} from '../src/local/index.ts';

const USER_A: User = {
  uid: 'author-a',
  displayName: 'Author A',
  email: 'a@example.com',
  phoneNumber: null,
  photoURL: null,
};

const USER_B: User = {
  uid: 'author-b',
  displayName: 'Author B',
  email: 'b@example.com',
  phoneNumber: null,
  photoURL: null,
};

function createHarness() {
  let nowMs = 1_700_000_000_000;
  const now = () => nowMs;
  const storyStore = new LocalStoryStore();
  const mediaStore = new LocalMediaStore({
    baseUrl: 'http://api.test',
    now,
  });
  const authVerifier = new LocalAuthVerifier({ now });
  const app = createApp({
    authVerifier,
    storyStore,
    mediaStore,
    iconfinderCredentialsProvider: { async getCredentials() { return null; } },
    allowedOrigins: ['https://app.test'],
    publicApiOrigin: 'http://api.test',
    mediaBucketName: 'vs-test-media-bucket',
    now,
  });
  mediaStore.mountRoutes(app, { allowedOrigins: ['https://app.test'] });

  const tokenA = authVerifier.mintToken(USER_A, 3600).token;
  const tokenB = authVerifier.mintToken(USER_B, 3600).token;

  async function uploadAsset(
    token: string,
    kind: 'image' | 'audio',
    filename: string,
    contentType: string,
    bytes: Buffer,
  ): Promise<{ assetId: string; mediaRef: string; downloadUrl: string }> {
    const grantRes = await app.request('http://api.test/api/media/upload-url', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(
        kind === 'image'
          ? {
              kind,
              filename,
              contentType,
              size: bytes.byteLength,
              width: 100,
              height: 100,
            }
          : {
              kind,
              filename,
              contentType,
              size: bytes.byteLength,
            },
      ),
    });
    assert.equal(grantRes.status, 200);
    const grant = (await grantRes.json()) as {
      assetId: string;
      mediaRef: string;
      uploadUrl: string;
      requiredHeaders: Record<string, string>;
    };

    const putRes = await app.request(grant.uploadUrl, {
      method: 'PUT',
      headers: grant.requiredHeaders,
      body: new Uint8Array(bytes),
    });
    assert.equal(putRes.status, 200);

    const completeRes = await app.request('http://api.test/api/media/complete', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ kind, assetId: grant.assetId }),
    });
    assert.equal(completeRes.status, 201);
    const { item } = (await completeRes.json()) as {
      item: { downloadUrl: string };
    };
    return {
      assetId: grant.assetId,
      mediaRef: grant.mediaRef,
      downloadUrl: item.downloadUrl,
    };
  }

  return {
    app,
    storyStore,
    mediaStore,
    tokenA,
    tokenB,
    uploadAsset,
    advanceTime(ms: number) {
      nowMs += ms;
    },
    cleanup() {
      mediaStore.cleanup();
    },
  };
}

describe('stories CRUD, ownership, immutability, size limits, and media refs', () => {
  it('supports full owner CRUD, updatedAt descending sort, and public read toggle', async () => {
    const h = createHarness();
    try {
      const create1 = await h.app.request('http://api.test/api/stories/story-1', {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${h.tokenA}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          name: 'First Story',
          isPublic: false,
          audioId: '',
          audioSrc: '',
          durations: [1000],
          actions: [
            {
              type: 'create',
              payload: {
                type: 'text',
                payload: { id: 'b1', top: 0, left: 0, width: 100, height: 50, block: {} },
              },
            },
          ],
        }),
      });
      assert.equal(create1.status, 201);
      const body1 = (await create1.json()) as {
        story: StoryWithId;
        mediaUrls: Record<string, string>;
      };
      assert.equal(body1.story.id, 'story-1');
      assert.equal(body1.story.authorId, USER_A.uid);
      assert.equal(body1.story.isPublic, false);
      assert.deepEqual(body1.mediaUrls, {});

      h.advanceTime(5_000);

      const create2 = await h.app.request('http://api.test/api/stories/story-2', {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${h.tokenA}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Second Story',
          isPublic: true,
        }),
      });
      assert.equal(create2.status, 201);

      // List returns newest updated first.
      const listRes = await h.app.request('http://api.test/api/stories', {
        headers: { authorization: `Bearer ${h.tokenA}` },
      });
      assert.equal(listRes.status, 200);
      const listBody = (await listRes.json()) as { stories: StoryWithId[] };
      assert.deepEqual(
        listBody.stories.map((s) => s.id),
        ['story-2', 'story-1'],
      );

      // Replacing story-1 returns 200 and moves it to the top of the list.
      h.advanceTime(5_000);
      const replace1 = await h.app.request('http://api.test/api/stories/story-1', {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${h.tokenA}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          id: 'story-1',
          authorId: USER_A.uid,
          name: 'First Story Updated',
          isPublic: false,
        }),
      });
      assert.equal(replace1.status, 200);

      const listRes2 = await h.app.request('http://api.test/api/stories', {
        headers: { authorization: `Bearer ${h.tokenA}` },
      });
      const listBody2 = (await listRes2.json()) as { stories: StoryWithId[] };
      assert.deepEqual(
        listBody2.stories.map((s) => s.id),
        ['story-1', 'story-2'],
      );

      // Private story is 404 on public endpoint; public story is 200.
      const pubPrivate = await h.app.request(
        'http://api.test/api/public/stories/story-1',
      );
      assert.equal(pubPrivate.status, 404);
      assert.equal(pubPrivate.headers.get('cache-control'), 'no-store');

      const pubOpen = await h.app.request(
        'http://api.test/api/public/stories/story-2',
      );
      assert.equal(pubOpen.status, 200);
      assert.equal(((await pubOpen.json()) as { story: StoryWithId }).story.name, 'Second Story');

      // PATCH updates name & isPublic.
      const patchRes = await h.app.request('http://api.test/api/stories/story-1', {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${h.tokenA}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ isPublic: true, name: 'Published First' }),
      });
      assert.equal(patchRes.status, 200);
      const patched = (await patchRes.json()) as { story: StoryWithId };
      assert.equal(patched.story.isPublic, true);
      assert.equal(patched.story.name, 'Published First');
      assert.equal(patched.story.authorId, USER_A.uid);

      const pubNowOpen = await h.app.request(
        'http://api.test/api/public/stories/story-1',
      );
      assert.equal(pubNowOpen.status, 200);

      // DELETE returns 204 and removes story.
      const delRes = await h.app.request('http://api.test/api/stories/story-1', {
        method: 'DELETE',
        headers: { authorization: `Bearer ${h.tokenA}` },
      });
      assert.equal(delRes.status, 204);

      const afterDelete = await h.app.request(
        'http://api.test/api/stories/story-1',
        { headers: { authorization: `Bearer ${h.tokenA}` } },
      );
      assert.equal(afterDelete.status, 404);
    } finally {
      h.cleanup();
    }
  });

  it('enforces authorId immutability, strict PATCH schema, and cross-user isolation', async () => {
    const h = createHarness();
    try {
      // Forged authorId on PUT create -> 403.
      const forgedCreate = await h.app.request(
        'http://api.test/api/stories/forged-1',
        {
          method: 'PUT',
          headers: {
            authorization: `Bearer ${h.tokenA}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ name: 'Forged', authorId: USER_B.uid }),
        },
      );
      assert.equal(forgedCreate.status, 403);

      // Mismatched body.id -> 400.
      const badId = await h.app.request('http://api.test/api/stories/story-a', {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${h.tokenA}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ id: 'different-id', name: 'Bad Id' }),
      });
      assert.equal(badId.status, 400);

      // User A creates private story.
      const created = await h.app.request('http://api.test/api/stories/story-a', {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${h.tokenA}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ name: 'Private A', isPublic: false }),
      });
      assert.equal(created.status, 201);

      // User B cannot overwrite User A's story via PUT -> 403.
      const overwriteByB = await h.app.request(
        'http://api.test/api/stories/story-a',
        {
          method: 'PUT',
          headers: {
            authorization: `Bearer ${h.tokenB}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ name: 'Hijacked' }),
        },
      );
      assert.equal(overwriteByB.status, 403);

      // User B gets 404 on GET, PATCH, DELETE for User A's story.
      const getByB = await h.app.request('http://api.test/api/stories/story-a', {
        headers: { authorization: `Bearer ${h.tokenB}` },
      });
      assert.equal(getByB.status, 404);

      const patchByB = await h.app.request(
        'http://api.test/api/stories/story-a',
        {
          method: 'PATCH',
          headers: {
            authorization: `Bearer ${h.tokenB}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ name: 'Stolen' }),
        },
      );
      assert.equal(patchByB.status, 404);

      const deleteByB = await h.app.request(
        'http://api.test/api/stories/story-a',
        {
          method: 'DELETE',
          headers: { authorization: `Bearer ${h.tokenB}` },
        },
      );
      assert.equal(deleteByB.status, 404);

      // PATCH rejecting authorId mutation, empty body, and non-boolean isPublic -> 400.
      const patchAuthorId = await h.app.request(
        'http://api.test/api/stories/story-a',
        {
          method: 'PATCH',
          headers: {
            authorization: `Bearer ${h.tokenA}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ authorId: USER_B.uid }),
        },
      );
      assert.equal(patchAuthorId.status, 400);

      const patchEmpty = await h.app.request(
        'http://api.test/api/stories/story-a',
        {
          method: 'PATCH',
          headers: {
            authorization: `Bearer ${h.tokenA}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({}),
        },
      );
      assert.equal(patchEmpty.status, 400);

      const patchStringBool = await h.app.request(
        'http://api.test/api/stories/story-a',
        {
          method: 'PATCH',
          headers: {
            authorization: `Bearer ${h.tokenA}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ isPublic: 'true' }),
        },
      );
      assert.equal(patchStringBool.status, 400);

      // Story A remains intact.
      const verifyA = await h.app.request('http://api.test/api/stories/story-a', {
        headers: { authorization: `Bearer ${h.tokenA}` },
      });
      assert.equal(verifyA.status, 200);
      const storyA = ((await verifyA.json()) as { story: StoryWithId }).story;
      assert.equal(storyA.name, 'Private A');
      assert.equal(storyA.authorId, USER_A.uid);
      assert.equal(storyA.isPublic, false);
    } finally {
      h.cleanup();
    }
  });

  it('rejects story payloads exceeding 350 KiB with 413 on PUT and PATCH', async () => {
    const h = createHarness();
    try {
      const hugeText = 'x'.repeat(MAX_STORY_JSON_BYTES + 1024);
      const putTooBig = await h.app.request('http://api.test/api/stories/big-1', {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${h.tokenA}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Too Big',
          actions: [{ type: 'update/editText', payload: { text: hugeText } }],
        }),
      });
      assert.equal(putTooBig.status, 413);
      assert.equal(((await putTooBig.json()) as { error: string }).error, 'payload_too_large');

      // Create a 200 KiB story, then PATCH an extra 200 KiB into durations/actions -> 413.
      const halfChunk = 'y'.repeat(200 * 1024);
      const putOk = await h.app.request('http://api.test/api/stories/big-2', {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${h.tokenA}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Medium',
          actions: [{ type: 'update/editText', payload: { text: halfChunk } }],
        }),
      });
      assert.equal(putOk.status, 201);

      const patchTooBig = await h.app.request(
        'http://api.test/api/stories/big-2',
        {
          method: 'PATCH',
          headers: {
            authorization: `Bearer ${h.tokenA}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            durations: Array.from({ length: 40_000 }, () => 123456),
          }),
        },
      );
      assert.equal(patchTooBig.status, 413);
    } finally {
      h.cleanup();
    }
  });

  it('validates media:// ownership, rejects foreign media (403), pending/missing media (400), and raw own-bucket URLs (400)', async () => {
    const h = createHarness();
    try {
      const imgA = await h.uploadAsset(
        h.tokenA,
        'image',
        'a.png',
        'image/png',
        Buffer.from('png-a-bytes'),
      );
      const audA = await h.uploadAsset(
        h.tokenA,
        'audio',
        'a.wav',
        'audio/wav',
        Buffer.from('wav-a-bytes'),
      );
      const imgB = await h.uploadAsset(
        h.tokenB,
        'image',
        'b.png',
        'image/png',
        Buffer.from('png-b-bytes'),
      );

      // Pending (uncompleted) asset for User A.
      const pendingGrantRes = await h.app.request(
        'http://api.test/api/media/upload-url',
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${h.tokenA}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            kind: 'image',
            filename: 'pending.png',
            contentType: 'image/png',
            size: 10,
            width: 10,
            height: 10,
          }),
        },
      );
      const pendingGrant = (await pendingGrantRes.json()) as { mediaRef: string };

      // Own ready media + external IconFinder URL succeeds and resolves mediaUrls.
      const okPut = await h.app.request('http://api.test/api/stories/media-ok', {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${h.tokenA}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Media Story',
          isPublic: true,
          audioId: audA.assetId,
          audioSrc: audA.mediaRef,
          durations: [1000, 1000, 1000],
          actions: [
            {
              type: 'create',
              payload: {
                type: 'image',
                payload: {
                  id: 'blk-1',
                  block: { name: 'a.png', downloadUrl: imgA.mediaRef },
                },
              },
            },
            {
              type: 'create',
              payload: {
                type: 'image',
                payload: {
                  id: 'blk-2',
                  block: {
                    name: 'icon.png',
                    downloadUrl: 'https://cdn1.iconfinder.com/data/icons/cat.png',
                  },
                },
              },
            },
            {
              type: 'audio/set',
              payload: { id: audA.assetId, downloadUrl: audA.mediaRef },
            },
          ],
        }),
      });
      assert.equal(okPut.status, 201);
      const okBody = (await okPut.json()) as {
        story: StoryWithId;
        mediaUrls: Record<string, string>;
      };
      assert.equal(okBody.story.audioSrc, audA.mediaRef);
      assert.equal(typeof okBody.mediaUrls[imgA.mediaRef], 'string');
      assert.equal(typeof okBody.mediaUrls[audA.mediaRef], 'string');
      assert.equal(
        okBody.mediaUrls[imgA.mediaRef]?.includes('/_local/media/download/'),
        true,
      );

      // Public story returns story-scoped redirect URLs instead of raw presigned URLs.
      const pubRes = await h.app.request(
        'http://api.test/api/public/stories/media-ok',
      );
      assert.equal(pubRes.status, 200);
      const pubBody = (await pubRes.json()) as {
        mediaUrls: Record<string, string>;
      };
      assert.equal(
        pubBody.mediaUrls[imgA.mediaRef],
        `http://api.test/api/public/stories/media-ok/media/image/${imgA.assetId}`,
      );
      assert.equal(
        pubBody.mediaUrls[audA.mediaRef],
        `http://api.test/api/public/stories/media-ok/media/audio/${audA.assetId}`,
      );

      // Foreign media attachment -> 403 forbidden on PUT and PATCH.
      const foreignPut = await h.app.request(
        'http://api.test/api/stories/foreign-ref',
        {
          method: 'PUT',
          headers: {
            authorization: `Bearer ${h.tokenA}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            name: 'Foreign Ref',
            actions: [
              {
                type: 'create',
                payload: {
                  type: 'image',
                  payload: { id: 'x', block: { name: 'b', downloadUrl: imgB.mediaRef } },
                },
              },
            ],
          }),
        },
      );
      assert.equal(foreignPut.status, 403);

      const foreignPatch = await h.app.request(
        'http://api.test/api/stories/media-ok',
        {
          method: 'PATCH',
          headers: {
            authorization: `Bearer ${h.tokenA}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            actions: [
              {
                type: 'update/renameImage',
                payload: {
                  type: 'image',
                  payload: { id: 'x', block: { name: 'b', downloadUrl: imgB.mediaRef } },
                },
              },
            ],
          }),
        },
      );
      assert.equal(foreignPatch.status, 403);

      // Pending or missing media -> 400 invalid_request.
      for (const badRef of [pendingGrant.mediaRef, 'media://image/does-not-exist']) {
        const res = await h.app.request('http://api.test/api/stories/bad-ref', {
          method: 'PUT',
          headers: {
            authorization: `Bearer ${h.tokenA}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            name: 'Bad Ref',
            actions: [
              {
                type: 'create',
                payload: {
                  type: 'image',
                  payload: { id: 'x', block: { name: 'bad', downloadUrl: badRef } },
                },
              },
            ],
          }),
        });
        assert.equal(res.status, 400, badRef);
      }

      // Raw own-bucket S3 URLs and local signed media URLs rejected with 400.
      const rawOwnUrls = [
        imgA.downloadUrl,
        'https://vs-test-media-bucket.s3.us-east-1.amazonaws.com/media/author-a/image/123?X-Amz-Signature=abc',
        'https://s3.us-east-1.amazonaws.com/vs-test-media-bucket/media/author-a/image/123',
        's3://vs-test-media-bucket/media/author-a/image/123',
        `http://api.test/api/public/stories/media-ok/media/image/${imgA.assetId}`,
      ];
      for (const rawUrl of rawOwnUrls) {
        const res = await h.app.request('http://api.test/api/stories/raw-url', {
          method: 'PUT',
          headers: {
            authorization: `Bearer ${h.tokenA}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            name: 'Raw URL',
            actions: [
              {
                type: 'create',
                payload: {
                  type: 'image',
                  payload: { id: 'x', block: { name: 'raw', downloadUrl: rawUrl } },
                },
              },
            ],
          }),
        });
        assert.equal(res.status, 400, rawUrl);
      }
    } finally {
      h.cleanup();
    }
  });
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createApp } from '../src/app.ts';
import { MEDIA_LIMITS, type MediaItem, type User } from '../src/contract.ts';
import {
  LocalAuthVerifier,
  LocalMediaStore,
  LocalStoryStore,
} from '../src/local/index.ts';
import { startLocalServer } from '../src/localServer.ts';

const OWNER: User = {
  uid: 'owner-1',
  displayName: 'Owner One',
  email: 'owner@example.com',
  phoneNumber: null,
  photoURL: null,
};

const OTHER: User = {
  uid: 'other-2',
  displayName: 'Other Two',
  email: 'other@example.com',
  phoneNumber: null,
  photoURL: null,
};

function createTestEnv(options: {
  mediaUrlTtlSeconds?: number;
  publicMediaRedirectTtlSeconds?: number;
  uploadUrlTtlSeconds?: number;
} = {}) {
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
    mediaUrlTtlSeconds: options.mediaUrlTtlSeconds ?? 300,
    publicMediaRedirectTtlSeconds: options.publicMediaRedirectTtlSeconds ?? 60,
    uploadUrlTtlSeconds: options.uploadUrlTtlSeconds ?? 300,
    now,
  });
  mediaStore.mountRoutes(app, { allowedOrigins: ['https://app.test'] });

  return {
    app,
    storyStore,
    mediaStore,
    ownerToken: authVerifier.mintToken(OWNER, 3600).token,
    otherToken: authVerifier.mintToken(OTHER, 3600).token,
    advance(ms: number) {
      nowMs += ms;
    },
    cleanup() {
      mediaStore.cleanup();
    },
  };
}

describe('media upload, validation, expiry, byte-range serving, and VS-13 unpublish revocation', () => {
  it('completes image and audio upload -> list -> delete lifecycles and isolates users', async () => {
    const env = createTestEnv();
    try {
      const pngBytes = Buffer.from('fake-png-binary-content-0123456789');
      const wavBytes = Buffer.from('RIFF----WAVEfmt-audio-bytes-0123456789abcdef');

      // Upload image.
      const imgGrantRes = await env.app.request(
        'http://api.test/api/media/upload-url',
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${env.ownerToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            kind: 'image',
            filename: 'scene.png',
            contentType: 'image/png',
            size: pngBytes.byteLength,
            width: 800,
            height: 600,
          }),
        },
      );
      assert.equal(imgGrantRes.status, 200);
      const imgGrant = (await imgGrantRes.json()) as {
        assetId: string;
        mediaRef: string;
        uploadUrl: string;
        method: string;
        requiredHeaders: Record<string, string>;
      };
      assert.equal(imgGrant.method, 'PUT');
      assert.equal(imgGrant.mediaRef, `media://image/${imgGrant.assetId}`);

      // Pending upload does not appear in GET /api/media yet.
      const beforeCompleteList = await env.app.request(
        'http://api.test/api/media?kind=image',
        { headers: { authorization: `Bearer ${env.ownerToken}` } },
      );
      assert.equal(beforeCompleteList.status, 200);
      assert.deepEqual(
        ((await beforeCompleteList.json()) as { items: MediaItem[] }).items,
        [],
      );

      // Calling complete before uploading bytes returns 404.
      const prematureComplete = await env.app.request(
        'http://api.test/api/media/complete',
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${env.ownerToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ kind: 'image', assetId: imgGrant.assetId }),
        },
      );
      assert.equal(prematureComplete.status, 404);

      // Upload bytes via PUT.
      const putImg = await env.app.request(imgGrant.uploadUrl, {
        method: 'PUT',
        headers: imgGrant.requiredHeaders,
        body: new Uint8Array(pngBytes),
      });
      assert.equal(putImg.status, 200);
      assert.ok(putImg.headers.get('etag'));

      // Other user cannot complete owner's upload -> 404.
      const completeByOther = await env.app.request(
        'http://api.test/api/media/complete',
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${env.otherToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ kind: 'image', assetId: imgGrant.assetId }),
        },
      );
      assert.equal(completeByOther.status, 404);

      // Owner completes image upload -> 201.
      const completeImg = await env.app.request(
        'http://api.test/api/media/complete',
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${env.ownerToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ kind: 'image', assetId: imgGrant.assetId }),
        },
      );
      assert.equal(completeImg.status, 201);
      const { item: imgItem } = (await completeImg.json()) as { item: MediaItem };
      assert.equal(imgItem.id, imgGrant.assetId);
      assert.equal(imgItem.name, 'scene.png');
      assert.equal(imgItem.width, 800);
      assert.equal(imgItem.height, 600);
      assert.equal(imgItem.mediaRef, imgGrant.mediaRef);

      // Download works with exact bytes.
      const imgDownload = await env.app.request(imgItem.downloadUrl);
      assert.equal(imgDownload.status, 200);
      assert.equal(imgDownload.headers.get('content-type'), 'image/png');
      assert.deepEqual(Buffer.from(await imgDownload.arrayBuffer()), pngBytes);

      // Upload audio.
      const audGrantRes = await env.app.request(
        'http://api.test/api/media/upload-url',
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${env.ownerToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            kind: 'audio',
            filename: 'narration.wav',
            contentType: 'audio/wav',
            size: wavBytes.byteLength,
          }),
        },
      );
      assert.equal(audGrantRes.status, 200);
      const audGrant = (await audGrantRes.json()) as {
        assetId: string;
        uploadUrl: string;
        requiredHeaders: Record<string, string>;
      };
      const putAud = await env.app.request(audGrant.uploadUrl, {
        method: 'PUT',
        headers: audGrant.requiredHeaders,
        body: new Uint8Array(wavBytes),
      });
      assert.equal(putAud.status, 200);
      const completeAud = await env.app.request(
        'http://api.test/api/media/complete',
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${env.ownerToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ kind: 'audio', assetId: audGrant.assetId }),
        },
      );
      assert.equal(completeAud.status, 201);
      const { item: audItem } = (await completeAud.json()) as { item: MediaItem };
      assert.equal('width' in audItem, false);
      assert.equal('height' in audItem, false);

      // List returns owner's ready items only.
      const ownerList = await env.app.request(
        'http://api.test/api/media?kind=image',
        { headers: { authorization: `Bearer ${env.ownerToken}` } },
      );
      assert.equal(ownerList.status, 200);
      assert.equal(
        ((await ownerList.json()) as { items: MediaItem[] }).items.length,
        1,
      );

      const otherList = await env.app.request(
        'http://api.test/api/media?kind=image',
        { headers: { authorization: `Bearer ${env.otherToken}` } },
      );
      assert.equal(otherList.status, 200);
      assert.equal(
        ((await otherList.json()) as { items: MediaItem[] }).items.length,
        0,
      );

      // Cross-user delete -> 404.
      const deleteByOther = await env.app.request(
        `http://api.test/api/media/image/${imgGrant.assetId}`,
        {
          method: 'DELETE',
          headers: { authorization: `Bearer ${env.otherToken}` },
        },
      );
      assert.equal(deleteByOther.status, 404);

      // Owner delete -> 204, object removed.
      const deleteByOwner = await env.app.request(
        `http://api.test/api/media/image/${imgGrant.assetId}`,
        {
          method: 'DELETE',
          headers: { authorization: `Bearer ${env.ownerToken}` },
        },
      );
      assert.equal(deleteByOwner.status, 204);

      const afterDeleteDownload = await env.app.request(imgItem.downloadUrl);
      assert.equal(afterDeleteDownload.status, 404);
    } finally {
      env.cleanup();
    }
  });

  it('rejects invalid MIME, empty size, oversized media (413), tampered PUT headers, and invalid completed objects', async () => {
    const env = createTestEnv();
    try {
      const badCases: Array<{ body: Record<string, unknown>; status: number }> = [
        {
          body: {
            kind: 'image',
            filename: 'a.txt',
            contentType: 'text/plain',
            size: 100,
            width: 10,
            height: 10,
          },
          status: 400,
        },
        {
          body: {
            kind: 'audio',
            filename: 'a.png',
            contentType: 'image/png',
            size: 100,
          },
          status: 400,
        },
        {
          body: {
            kind: 'image',
            filename: 'empty.png',
            contentType: 'image/png',
            size: 0,
            width: 10,
            height: 10,
          },
          status: 400,
        },
        {
          body: {
            kind: 'image',
            filename: 'nodims.png',
            contentType: 'image/png',
            size: 100,
          },
          status: 400,
        },
        {
          body: {
            kind: 'audio',
            filename: 'withdims.wav',
            contentType: 'audio/wav',
            size: 100,
            width: 10,
          },
          status: 400,
        },
        {
          body: {
            kind: 'image',
            filename: 'huge.png',
            contentType: 'image/png',
            size: MEDIA_LIMITS.image.maxBytes + 1,
            width: 100,
            height: 100,
          },
          status: 413,
        },
        {
          body: {
            kind: 'audio',
            filename: 'huge.wav',
            contentType: 'audio/wav',
            size: MEDIA_LIMITS.audio.maxBytes + 1,
          },
          status: 413,
        },
      ];

      for (const tc of badCases) {
        const res = await env.app.request('http://api.test/api/media/upload-url', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${env.ownerToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(tc.body),
        });
        assert.equal(res.status, tc.status, JSON.stringify(tc.body));
      }

      // Signed PUT enforces Content-Type and Content-Length match.
      const grantRes = await env.app.request(
        'http://api.test/api/media/upload-url',
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${env.ownerToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            kind: 'image',
            filename: 'strict.png',
            contentType: 'image/png',
            size: 5,
            width: 10,
            height: 10,
          }),
        },
      );
      const grant = (await grantRes.json()) as {
        assetId: string;
        uploadUrl: string;
      };

      const wrongMime = await env.app.request(grant.uploadUrl, {
        method: 'PUT',
        headers: { 'content-type': 'image/jpeg', 'content-length': '5' },
        body: new Uint8Array(Buffer.from('12345')),
      });
      assert.equal(wrongMime.status, 403);

      const wrongLength = await env.app.request(grant.uploadUrl, {
        method: 'PUT',
        headers: { 'content-type': 'image/png', 'content-length': '6' },
        body: new Uint8Array(Buffer.from('123456')),
      });
      assert.equal(wrongLength.status, 403);

      // Out-of-band tampered object detected and deleted on complete -> 400 & 413.
      env.mediaStore.writeBlobForTest({
        ownerId: OWNER.uid,
        kind: 'image',
        assetId: grant.assetId,
        contentType: 'application/javascript',
        data: Buffer.from('alert(1)'),
      });
      const badComplete = await env.app.request(
        'http://api.test/api/media/complete',
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${env.ownerToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ kind: 'image', assetId: grant.assetId }),
        },
      );
      assert.equal(badComplete.status, 400);

      env.mediaStore.writeBlobForTest({
        ownerId: OWNER.uid,
        kind: 'image',
        assetId: grant.assetId,
        contentType: 'image/png',
        data: Buffer.from('tiny'),
        reportedSize: MEDIA_LIMITS.image.maxBytes + 10,
      });
      const hugeComplete = await env.app.request(
        'http://api.test/api/media/complete',
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${env.ownerToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ kind: 'image', assetId: grant.assetId }),
        },
      );
      assert.equal(hugeComplete.status, 413);
    } finally {
      env.cleanup();
    }
  });

  it('enforces upload/download URL expiration, owner media refresh, and RFC 9110 Range/HEAD/416', async () => {
    const env = createTestEnv({
      uploadUrlTtlSeconds: 2,
      mediaUrlTtlSeconds: 2,
    });
    try {
      const payload = Buffer.from(
        '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz',
      );

      // Test expired upload URL -> 403.
      const expiredGrantRes = await env.app.request(
        'http://api.test/api/media/upload-url',
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${env.ownerToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            kind: 'audio',
            filename: 'expire.wav',
            contentType: 'audio/wav',
            size: payload.byteLength,
          }),
        },
      );
      const expiredGrant = (await expiredGrantRes.json()) as {
        uploadUrl: string;
        requiredHeaders: Record<string, string>;
      };
      env.advance(3_000);
      const expiredPut = await env.app.request(expiredGrant.uploadUrl, {
        method: 'PUT',
        headers: expiredGrant.requiredHeaders,
        body: new Uint8Array(payload),
      });
      assert.equal(expiredPut.status, 403);

      // Fresh upload -> complete -> attach to story.
      const grantRes = await env.app.request(
        'http://api.test/api/media/upload-url',
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${env.ownerToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            kind: 'audio',
            filename: 'seekable.wav',
            contentType: 'audio/wav',
            size: payload.byteLength,
          }),
        },
      );
      const grant = (await grantRes.json()) as {
        assetId: string;
        mediaRef: string;
        uploadUrl: string;
        requiredHeaders: Record<string, string>;
      };
      const putOk = await env.app.request(grant.uploadUrl, {
        method: 'PUT',
        headers: grant.requiredHeaders,
        body: new Uint8Array(payload),
      });
      assert.equal(putOk.status, 200);
      const completeRes = await env.app.request(
        'http://api.test/api/media/complete',
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${env.ownerToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ kind: 'audio', assetId: grant.assetId }),
        },
      );
      const { item } = (await completeRes.json()) as { item: MediaItem };

      // Attach to story.
      const putStory = await env.app.request(
        'http://api.test/api/stories/range-story',
        {
          method: 'PUT',
          headers: {
            authorization: `Bearer ${env.ownerToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            name: 'Range Story',
            audioId: grant.assetId,
            audioSrc: grant.mediaRef,
          }),
        },
      );
      assert.equal(putStory.status, 201);

      // RFC 9110 Range: bytes=0-9 -> 206 Partial Content.
      const r1 = await env.app.request(item.downloadUrl, {
        headers: { range: 'bytes=0-9', origin: 'https://app.test' },
      });
      assert.equal(r1.status, 206);
      assert.equal(r1.headers.get('accept-ranges'), 'bytes');
      assert.equal(
        r1.headers.get('content-range'),
        `bytes 0-9/${payload.byteLength}`,
      );
      assert.equal(r1.headers.get('content-length'), '10');
      assert.equal(r1.headers.get('access-control-allow-origin'), 'https://app.test');
      assert.equal(
        r1.headers.get('access-control-expose-headers'),
        'ETag, Accept-Ranges, Content-Range, Content-Length',
      );
      assert.equal(await r1.text(), '0123456789');

      // Open-ended range bytes=52-
      const r2 = await env.app.request(item.downloadUrl, {
        headers: { range: 'bytes=52-' },
      });
      assert.equal(r2.status, 206);
      assert.equal(await r2.text(), 'qrstuvwxyz');

      // Suffix range bytes=-6
      const r3 = await env.app.request(item.downloadUrl, {
        headers: { range: 'bytes=-6' },
      });
      assert.equal(r3.status, 206);
      assert.equal(await r3.text(), 'uvwxyz');

      // HEAD with Range -> 206, empty body.
      const headRange = await env.app.request(item.downloadUrl, {
        method: 'HEAD',
        headers: { range: 'bytes=0-15' },
      });
      assert.equal(headRange.status, 206);
      assert.equal(headRange.headers.get('content-length'), '16');
      assert.equal(await headRange.text(), '');

      // Unsatisfiable range -> 416.
      const r416 = await env.app.request(item.downloadUrl, {
        headers: { range: 'bytes=9999-10000' },
      });
      assert.equal(r416.status, 416);
      assert.equal(
        r416.headers.get('content-range'),
        `bytes */${payload.byteLength}`,
      );

      // Advance clock past download URL TTL -> 403.
      env.advance(3_000);
      const expiredDownload = await env.app.request(item.downloadUrl);
      assert.equal(expiredDownload.status, 403);

      // Owner refresh endpoint returns fresh working URL; other user gets 404.
      const otherRefresh = await env.app.request(
        `http://api.test/api/stories/range-story/media/audio/${grant.assetId}`,
        { headers: { authorization: `Bearer ${env.otherToken}` } },
      );
      assert.equal(otherRefresh.status, 404);

      const ownerRefresh = await env.app.request(
        `http://api.test/api/stories/range-story/media/audio/${grant.assetId}`,
        { headers: { authorization: `Bearer ${env.ownerToken}` } },
      );
      assert.equal(ownerRefresh.status, 200);
      assert.equal(ownerRefresh.headers.get('cache-control'), 'no-store');
      const refreshed = (await ownerRefresh.json()) as {
        url: string;
        expiresAt: string;
      };
      const refreshedFetch = await env.app.request(refreshed.url);
      assert.equal(refreshedFetch.status, 200);
      assert.deepEqual(
        Buffer.from(await refreshedFetch.arrayBuffer()),
        payload,
      );
    } finally {
      env.cleanup();
    }
  });

  it('VS-13: revokes public media per-story immediately on unpublish while keeping shared published stories and owner access intact', async () => {
    const running = await startLocalServer({
      port: 0,
      enableIconfinderFixture: false,
      allowedOrigins: ['http://127.0.0.1:3000'],
      publicMediaRedirectTtlSeconds: 60,
    });

    try {
      // Mint owner JWT via local auth endpoint.
      const authRes = await fetch(`${running.apiOrigin}/api/local-auth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          uid: 'vs13-author',
          displayName: 'VS-13 Author',
          email: 'vs13@example.com',
        }),
      });
      assert.equal(authRes.status, 200);
      const { token } = (await authRes.json()) as { token: string };

      const upload = async (
        kind: 'image' | 'audio',
        filename: string,
        contentType: string,
        bytes: Buffer,
      ) => {
        const grantRes = await fetch(`${running.apiOrigin}/api/media/upload-url`, {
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
                  width: 320,
                  height: 240,
                }
              : { kind, filename, contentType, size: bytes.byteLength },
          ),
        });
        assert.equal(grantRes.status, 200);
        const grant = (await grantRes.json()) as {
          assetId: string;
          mediaRef: string;
          uploadUrl: string;
          requiredHeaders: Record<string, string>;
        };
        const putRes = await fetch(grant.uploadUrl, {
          method: 'PUT',
          headers: grant.requiredHeaders,
          body: new Uint8Array(bytes),
        });
        assert.equal(putRes.status, 200);
        const compRes = await fetch(`${running.apiOrigin}/api/media/complete`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ kind, assetId: grant.assetId }),
        });
        assert.equal(compRes.status, 201);
        return grant;
      };

      const imageBytes = Buffer.from('PNG-SHARED-IMAGE-PAYLOAD-1234567890');
      const audioBytes = Buffer.from(
        'WAV-SHARED-AUDIO-PAYLOAD-' + 'A'.repeat(200),
      );
      const img = await upload('image', 'shared.png', 'image/png', imageBytes);
      const aud = await upload('audio', 'shared.wav', 'audio/wav', audioBytes);
      const unreferencedImg = await upload(
        'image',
        'unreferenced.png',
        'image/png',
        Buffer.from('UNREFERENCED-IMAGE'),
      );

      const storyPayload = (name: string) => ({
        name,
        isPublic: true,
        audioId: aud.assetId,
        audioSrc: aud.mediaRef,
        durations: [1000, 1000],
        actions: [
          {
            type: 'create',
            payload: {
              type: 'image',
              payload: {
                id: 'img-block',
                block: { name: 'shared.png', downloadUrl: img.mediaRef },
              },
            },
          },
          {
            type: 'audio/set',
            payload: { id: aud.assetId, downloadUrl: aud.mediaRef },
          },
        ],
      });

      // Publish Story A and Story B sharing img and aud.
      for (const [id, name] of [
        ['story-A', 'Story A'],
        ['story-B', 'Story B'],
      ] as const) {
        const res = await fetch(`${running.apiOrigin}/api/stories/${id}`, {
          method: 'PUT',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(storyPayload(name)),
        });
        assert.equal(res.status, 201);
      }

      // Anonymous viewer reads Story A and Story B and captures public media URLs.
      const pubARes = await fetch(`${running.apiOrigin}/api/public/stories/story-A`);
      assert.equal(pubARes.status, 200);
      const pubA = (await pubARes.json()) as { mediaUrls: Record<string, string> };
      const storyAImgUrl = pubA.mediaUrls[img.mediaRef]!;
      const storyAAudUrl = pubA.mediaUrls[aud.mediaRef]!;

      const pubBRes = await fetch(`${running.apiOrigin}/api/public/stories/story-B`);
      assert.equal(pubBRes.status, 200);
      const pubB = (await pubBRes.json()) as { mediaUrls: Record<string, string> };
      const storyBImgUrl = pubB.mediaUrls[img.mediaRef]!;
      const storyBAudUrl = pubB.mediaUrls[aud.mediaRef]!;

      // Unreferenced asset on public story A returns 404.
      const unrefRes = await fetch(
        `${running.apiOrigin}/api/public/stories/story-A/media/image/${unreferencedImg.assetId}`,
        { redirect: 'manual' },
      );
      assert.equal(unrefRes.status, 404);
      assert.equal(unrefRes.headers.get('cache-control'), 'no-store');

      // Story A public image returns 302 with strict headers -> follows to 200.
      const aImgRedirect = await fetch(storyAImgUrl, { redirect: 'manual' });
      assert.equal(aImgRedirect.status, 302);
      assert.equal(aImgRedirect.headers.get('cache-control'), 'no-store, private');
      assert.equal(aImgRedirect.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(aImgRedirect.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(aImgRedirect.headers.get('vary'), 'Origin');
      const aImgLocation = aImgRedirect.headers.get('location')!;
      assert.ok(aImgLocation.includes('/_local/media/download/'));

      const aImgBlob = await fetch(aImgLocation);
      assert.equal(aImgBlob.status, 200);
      assert.deepEqual(Buffer.from(await aImgBlob.arrayBuffer()), imageBytes);

      // Story A public audio HEAD -> 302; GET Range -> 302 -> 206.
      const aAudHead = await fetch(storyAAudUrl, {
        method: 'HEAD',
        redirect: 'manual',
      });
      assert.equal(aAudHead.status, 302);
      assert.equal(aAudHead.headers.get('cache-control'), 'no-store, private');

      const aAudRange = await fetch(storyAAudUrl, {
        headers: { Range: 'bytes=0-99' },
      });
      assert.equal(aAudRange.status, 206);
      assert.equal(
        aAudRange.headers.get('content-range'),
        `bytes 0-99/${audioBytes.byteLength}`,
      );
      assert.equal((await aAudRange.arrayBuffer()).byteLength, 100);

      // --- Unpublish Story A (leaving Story B published) ---
      const unpubA = await fetch(`${running.apiOrigin}/api/stories/story-A`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ isPublic: false }),
      });
      assert.equal(unpubA.status, 200);

      // Immediately: Story A public story & public media URLs return 404 (no-store).
      const aAfter = await fetch(`${running.apiOrigin}/api/public/stories/story-A`);
      assert.equal(aAfter.status, 404);
      assert.equal(aAfter.headers.get('cache-control'), 'no-store');

      const aImgAfter = await fetch(storyAImgUrl, { redirect: 'manual' });
      assert.equal(aImgAfter.status, 404);
      assert.equal(aImgAfter.headers.get('cache-control'), 'no-store');

      const aAudAfter = await fetch(storyAAudUrl, {
        headers: { Range: 'bytes=0-99' },
        redirect: 'manual',
      });
      assert.equal(aAudAfter.status, 404);
      assert.equal(aAudAfter.headers.get('cache-control'), 'no-store');

      // Story B public story & public media URLs STILL WORK!
      const bStillPublic = await fetch(
        `${running.apiOrigin}/api/public/stories/story-B`,
      );
      assert.equal(bStillPublic.status, 200);

      const bImgStillWorks = await fetch(storyBImgUrl);
      assert.equal(bImgStillWorks.status, 200);
      assert.deepEqual(Buffer.from(await bImgStillWorks.arrayBuffer()), imageBytes);

      const bAudStillWorks = await fetch(storyBAudUrl, {
        headers: { Range: 'bytes=0-99' },
      });
      assert.equal(bAudStillWorks.status, 206);
      assert.equal((await bAudStillWorks.arrayBuffer()).byteLength, 100);

      // Owner still reads unpublished Story A and plays both assets.
      const ownerA = await fetch(`${running.apiOrigin}/api/stories/story-A`, {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(ownerA.status, 200);
      const ownerABody = (await ownerA.json()) as {
        mediaUrls: Record<string, string>;
      };
      const ownerImgFetch = await fetch(ownerABody.mediaUrls[img.mediaRef]!);
      assert.equal(ownerImgFetch.status, 200);
      assert.deepEqual(Buffer.from(await ownerImgFetch.arrayBuffer()), imageBytes);

      // --- Unpublish Story B ---
      const unpubB = await fetch(`${running.apiOrigin}/api/stories/story-B`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ isPublic: false }),
      });
      assert.equal(unpubB.status, 200);

      const bImgAfter = await fetch(storyBImgUrl, { redirect: 'manual' });
      assert.equal(bImgAfter.status, 404);
      const bAudAfter = await fetch(storyBAudUrl, { redirect: 'manual' });
      assert.equal(bAudAfter.status, 404);

      // Owner still retains both media assets via GET /api/media.
      const ownerImages = await fetch(`${running.apiOrigin}/api/media?kind=image`, {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(ownerImages.status, 200);
      assert.equal(
        ((await ownerImages.json()) as { items: MediaItem[] }).items.some(
          (i) => i.id === img.assetId,
        ),
        true,
      );
      const ownerAudio = await fetch(`${running.apiOrigin}/api/media?kind=audio`, {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(ownerAudio.status, 200);
      assert.equal(
        ((await ownerAudio.json()) as { items: MediaItem[] }).items.some(
          (i) => i.id === aud.assetId,
        ),
        true,
      );
    } finally {
      await running.close();
    }
  });

  it('transient 302 Location URL from public media redirect self-expires after publicMediaRedirectTtlSeconds', async () => {
    const env = createTestEnv({ publicMediaRedirectTtlSeconds: 60 });
    try {
      const imgBytes = Buffer.from('transient-public-image-bytes');
      const grantRes = await env.app.request(
        'http://api.test/api/media/upload-url',
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${env.ownerToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            kind: 'image',
            filename: 'transient.png',
            contentType: 'image/png',
            size: imgBytes.byteLength,
            width: 64,
            height: 64,
          }),
        },
      );
      const grant = (await grantRes.json()) as {
        assetId: string;
        mediaRef: string;
        uploadUrl: string;
        requiredHeaders: Record<string, string>;
      };
      await env.app.request(grant.uploadUrl, {
        method: 'PUT',
        headers: grant.requiredHeaders,
        body: new Uint8Array(imgBytes),
      });
      await env.app.request('http://api.test/api/media/complete', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.ownerToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ kind: 'image', assetId: grant.assetId }),
      });

      await env.app.request('http://api.test/api/stories/transient-story', {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${env.ownerToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Transient Story',
          isPublic: true,
          actions: [
            {
              type: 'create',
              payload: {
                type: 'image',
                payload: {
                  id: 'b1',
                  block: { name: 'transient.png', downloadUrl: grant.mediaRef },
                },
              },
            },
          ],
        }),
      });

      const redirect = await env.app.request(
        `http://api.test/api/public/stories/transient-story/media/image/${grant.assetId}`,
      );
      assert.equal(redirect.status, 302);
      const scrapedLocation = redirect.headers.get('location')!;
      assert.ok(scrapedLocation);

      // Immediately works.
      const beforeExpiry = await env.app.request(scrapedLocation);
      assert.equal(beforeExpiry.status, 200);

      // After 61s, even a scraped transient Location URL expires (403).
      env.advance(61_000);
      const afterExpiry = await env.app.request(scrapedLocation);
      assert.equal(afterExpiry.status, 403);
    } finally {
      env.cleanup();
    }
  });
});

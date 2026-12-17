const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');

const PROJECT_ID = 'demo-video-storyteller';
const BUCKET = `${PROJECT_ID}.appspot.com`;

function getEmulatorOrigin() {
  const raw =
    process.env.STORAGE_EMULATOR_HOST ||
    process.env.FIREBASE_STORAGE_EMULATOR_HOST;
  assert.ok(
    raw,
    'STORAGE_EMULATOR_HOST or FIREBASE_STORAGE_EMULATOR_HOST must be set',
  );
  const origin = raw.startsWith('http://') || raw.startsWith('https://')
    ? raw.replace(/\/+$/, '')
    : `http://${raw.replace(/\/+$/, '')}`;
  const url = new URL(origin);
  assert.ok(
    url.hostname === '127.0.0.1' || url.hostname === 'localhost',
    `Refusing to run against non-local Storage host: ${origin}`,
  );
  return origin;
}

function makeAuthToken(uid) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  return [
    encode({ alg: 'none', typ: 'JWT' }),
    encode({
      iss: `https://securetoken.google.com/${PROJECT_ID}`,
      aud: PROJECT_ID,
      sub: uid,
      user_id: uid,
      auth_time: now,
      iat: now,
      exp: now + 3600,
    }),
    '',
  ].join('.');
}

function authHeader(identity) {
  if (!identity) return {};
  if (identity === 'admin') return { Authorization: 'Bearer owner' };
  return { Authorization: `Bearer ${makeAuthToken(identity)}` };
}

function objectUrl(origin, path, query = {}) {
  const url = new URL(
    `${origin}/v0/b/${encodeURIComponent(BUCKET)}/o/${encodeURIComponent(path)}`,
  );
  for (const [key, value] of Object.entries(query)) {
    url.searchParams.set(key, value);
  }
  return url;
}

function collectionUrl(origin, query = {}) {
  const url = new URL(`${origin}/v0/b/${encodeURIComponent(BUCKET)}/o`);
  for (const [key, value] of Object.entries(query)) {
    url.searchParams.set(key, value);
  }
  return url;
}

async function uploadObject(
  origin,
  identity,
  path,
  body,
  contentType = 'application/octet-stream',
  metadata = null,
) {
  if (metadata) {
    const boundary = `vs7-${randomUUID()}`;
    const payload = [
      `--${boundary}`,
      'Content-Type: application/json; charset=UTF-8',
      '',
      JSON.stringify({ name: path, contentType, metadata }),
      `--${boundary}`,
      `Content-Type: ${contentType}`,
      '',
      body,
      `--${boundary}--`,
      '',
    ].join('\r\n');
    return fetch(collectionUrl(origin, { name: path }), {
      method: 'POST',
      headers: {
        ...authHeader(identity),
        'X-Goog-Upload-Protocol': 'multipart',
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body: payload,
    });
  }

  return fetch(collectionUrl(origin, { name: path }), {
    method: 'POST',
    headers: {
      ...authHeader(identity),
      'Content-Type': contentType,
    },
    body,
  });
}

async function getMetadata(origin, identity, path) {
  return fetch(objectUrl(origin, path), {
    method: 'GET',
    headers: authHeader(identity),
  });
}

async function updateMetadata(origin, identity, path, metadata) {
  return fetch(objectUrl(origin, path), {
    method: 'PATCH',
    headers: {
      ...authHeader(identity),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ metadata }),
  });
}

async function downloadObject(origin, identity, path, token) {
  const query = { alt: 'media' };
  if (token !== undefined) query.token = token;
  return fetch(objectUrl(origin, path, query), {
    method: 'GET',
    headers: authHeader(identity),
  });
}

async function listObjects(origin, identity, prefix) {
  const query = { delimiter: '/' };
  if (prefix) query.prefix = prefix;
  return fetch(collectionUrl(origin, query), {
    method: 'GET',
    headers: authHeader(identity),
  });
}

async function deleteObject(origin, identity, path) {
  return fetch(objectUrl(origin, path), {
    method: 'DELETE',
    headers: authHeader(identity),
  });
}

function assertDenied(response, label) {
  assert.ok(
    response.status === 401 || response.status === 403,
    `${label}: expected 401 or 403, got ${response.status}`,
  );
}

test('owner can upload, list, read metadata, download, update and delete own images and audio', async () => {
  const origin = getEmulatorOrigin();
  const suffix = randomUUID();
  const author = `author-${suffix}`;
  const imageId = `img-${suffix}`;
  const audioId = `aud-${suffix}`;
  const imagePath = `images/${author}/${imageId}`;
  const audioPath = `audio/${author}/${audioId}`;

  const imageUpload = await uploadObject(
    origin,
    author,
    imagePath,
    'fake-png-bytes',
    'image/png',
    { name: 'scene.png', id: imageId, width: '640', height: '480' },
  );
  assert.equal(imageUpload.status, 200, 'owner image upload should succeed');
  const imageMeta = await imageUpload.json();
  assert.equal(imageMeta.name, imagePath);
  assert.equal(imageMeta.metadata.name, 'scene.png');

  const audioUpload = await uploadObject(
    origin,
    author,
    audioPath,
    'fake-audio-bytes',
    'audio/mpeg',
    { name: 'track.mp3', id: audioId },
  );
  assert.equal(audioUpload.status, 200, 'owner audio upload should succeed');
  const audioMeta = await audioUpload.json();
  assert.equal(audioMeta.name, audioPath);

  const imageListRes = await listObjects(origin, author, `images/${author}/`);
  assert.equal(imageListRes.status, 200, 'owner image listAll should succeed');
  const imageList = await imageListRes.json();
  assert.ok(
    imageList.items.some((item) => item.name === imagePath),
    'owner image listAll should contain uploaded image',
  );

  const audioListRes = await listObjects(origin, author, `audio/${author}/`);
  assert.equal(audioListRes.status, 200, 'owner audio listAll should succeed');
  const audioList = await audioListRes.json();
  assert.ok(
    audioList.items.some((item) => item.name === audioPath),
    'owner audio listAll should contain uploaded audio',
  );

  const metaRes = await getMetadata(origin, author, imagePath);
  assert.equal(metaRes.status, 200, 'owner getMetadata should succeed');

  const downloadRes = await downloadObject(origin, author, imagePath);
  assert.equal(downloadRes.status, 200, 'owner SDK download should succeed');
  assert.equal(await downloadRes.text(), 'fake-png-bytes');

  const patchRes = await updateMetadata(origin, author, imagePath, {
    name: 'scene-renamed.png',
    id: imageId,
    width: '640',
    height: '480',
  });
  assert.equal(patchRes.status, 200, 'owner metadata update should succeed');

  const overwriteRes = await uploadObject(
    origin,
    author,
    audioPath,
    'updated-audio-bytes',
    'audio/mpeg',
  );
  assert.equal(overwriteRes.status, 200, 'owner overwrite should succeed');

  assert.equal(
    (await deleteObject(origin, author, imagePath)).status,
    204,
    'owner image delete should succeed',
  );
  assert.equal(
    (await deleteObject(origin, author, audioPath)).status,
    204,
    'owner audio delete should succeed',
  );
});

test('non-owner and anonymous identities cannot read, list, write or delete another user media', async () => {
  const origin = getEmulatorOrigin();
  const suffix = randomUUID();
  const author = `author-${suffix}`;
  const viewer = `viewer-${suffix}`;
  const imagePath = `images/${author}/img-${suffix}`;
  const audioPath = `audio/${author}/aud-${suffix}`;

  const imageUpload = await uploadObject(
    origin,
    author,
    imagePath,
    'private-image-bytes',
    'image/png',
  );
  assert.equal(imageUpload.status, 200);
  const audioUpload = await uploadObject(
    origin,
    author,
    audioPath,
    'private-audio-bytes',
    'audio/mpeg',
  );
  assert.equal(audioUpload.status, 200);

  for (const [label, identity] of [
    ['viewer', viewer],
    ['anonymous', null],
  ]) {
    for (const [kind, targetPath, prefix] of [
      ['image', imagePath, `images/${author}/`],
      ['audio', audioPath, `audio/${author}/`],
    ]) {
      assertDenied(
        await getMetadata(origin, identity, targetPath),
        `${label} getMetadata on author ${kind}`,
      );
      assertDenied(
        await downloadObject(origin, identity, targetPath),
        `${label} SDK download on author ${kind}`,
      );
      assertDenied(
        await listObjects(origin, identity, prefix),
        `${label} listAll on author ${kind}`,
      );
      assertDenied(
        await uploadObject(
          origin,
          identity,
          `${prefix}forged-${suffix}`,
          'forged',
          'text/plain',
        ),
        `${label} upload into author ${kind} path`,
      );
      assertDenied(
        await uploadObject(origin, identity, targetPath, 'overwritten'),
        `${label} overwrite author ${kind}`,
      );
      assertDenied(
        await updateMetadata(origin, identity, targetPath, { hacked: 'true' }),
        `${label} updateMetadata on author ${kind}`,
      );
      assertDenied(
        await deleteObject(origin, identity, targetPath),
        `${label} delete author ${kind}`,
      );
    }
  }

  // Viewer can still manage their own media paths independently.
  const viewerImagePath = `images/${viewer}/own-${suffix}`;
  assert.equal(
    (await uploadObject(origin, viewer, viewerImagePath, 'viewer-img', 'image/png')).status,
    200,
    'viewer upload to own image path should succeed',
  );
  assert.equal(
    (await downloadObject(origin, viewer, viewerImagePath)).status,
    200,
    'viewer read of own image should succeed',
  );
});

test('published tokenized download URLs remain readable while invalid or missing tokens are denied', async () => {
  const origin = getEmulatorOrigin();
  const suffix = randomUUID();
  const author = `author-${suffix}`;
  const viewer = `viewer-${suffix}`;
  const imagePath = `images/${author}/pub-${suffix}`;
  const audioPath = `audio/${author}/pub-${suffix}`;

  const imageUpload = await uploadObject(
    origin,
    author,
    imagePath,
    'published-image-bytes',
    'image/png',
  );
  assert.equal(imageUpload.status, 200);
  const { downloadTokens: imageTokens } = await imageUpload.json();
  const imageToken = String(imageTokens).split(',')[0];
  assert.ok(imageToken, 'uploaded image should receive a download token');

  const audioUpload = await uploadObject(
    origin,
    author,
    audioPath,
    'published-audio-bytes',
    'audio/mpeg',
  );
  assert.equal(audioUpload.status, 200);
  const { downloadTokens: audioTokens } = await audioUpload.json();
  const audioToken = String(audioTokens).split(',')[0];
  assert.ok(audioToken, 'uploaded audio should receive a download token');

  const anonImage = await downloadObject(origin, null, imagePath, imageToken);
  assert.equal(anonImage.status, 200, 'anonymous fetch with valid image token should succeed');
  assert.equal(await anonImage.text(), 'published-image-bytes');

  const viewerAudio = await downloadObject(origin, viewer, audioPath, audioToken);
  assert.equal(viewerAudio.status, 200, 'viewer fetch with valid audio token should succeed');
  assert.equal(await viewerAudio.text(), 'published-audio-bytes');

  assertDenied(
    await downloadObject(origin, null, imagePath, 'invalid-token'),
    'anonymous fetch with invalid token',
  );
  assertDenied(
    await downloadObject(origin, viewer, audioPath, 'invalid-token'),
    'viewer fetch with invalid token',
  );
  assertDenied(
    await downloadObject(origin, null, imagePath),
    'anonymous fetch without token',
  );
});

test('unknown, top-level, and nested paths are denied for all identities', async () => {
  const origin = getEmulatorOrigin();
  const suffix = randomUUID();
  const author = `author-${suffix}`;
  const viewer = `viewer-${suffix}`;

  const disallowedPaths = [
    `root-${suffix}.txt`,
    `other/${author}/file-${suffix}.txt`,
    `images/orphan-${suffix}.png`,
    `audio/orphan-${suffix}.mp3`,
    `images/${author}`,
    `audio/${author}`,
    `images/${author}/nested/file-${suffix}.png`,
    `audio/${author}/nested/file-${suffix}.mp3`,
  ];

  // Seed disallowed paths via admin to also verify reads/deletes are denied.
  for (const path of disallowedPaths) {
    const seeded = await uploadObject(origin, 'admin', path, 'seeded-bytes');
    assert.equal(seeded.status, 200, `admin seed for ${path} should succeed`);
  }

  for (const [label, identity] of [
    ['author', author],
    ['viewer', viewer],
    ['anonymous', null],
  ]) {
    for (const path of disallowedPaths) {
      assertDenied(
        await uploadObject(origin, identity, `${path}-new`, 'nope'),
        `${label} upload to disallowed path ${path}-new`,
      );
      assertDenied(
        await getMetadata(origin, identity, path),
        `${label} getMetadata on disallowed path ${path}`,
      );
      assertDenied(
        await downloadObject(origin, identity, path),
        `${label} download on disallowed path ${path}`,
      );
      assertDenied(
        await deleteObject(origin, identity, path),
        `${label} delete on disallowed path ${path}`,
      );
    }

    for (const prefix of ['', 'images/', 'audio/', 'other/', `images/${author}/nested/`]) {
      assertDenied(
        await listObjects(origin, identity, prefix),
        `${label} list on disallowed prefix "${prefix}"`,
      );
    }
  }
});

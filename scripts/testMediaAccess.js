const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const firebase = require('@firebase/testing');

const PROJECT_ID = 'demo-video-storyteller';

function localOrigin(host, name) {
  assert.ok(host, `${name} emulator host must be set`);
  const url = new URL(host.includes('://') ? host : `http://${host}`);
  assert.equal(url.protocol, 'http:');
  assert.ok(['localhost', '127.0.0.1'].includes(url.hostname));
  assert.ok(url.port, `${name} emulator port must be set`);
  return url.origin;
}

function ownerHeaders(uid) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = encode({ alg: 'none', typ: 'JWT' });
  const claims = encode({
    iss: `https://securetoken.google.com/${PROJECT_ID}`,
    aud: PROJECT_ID,
    sub: uid,
    user_id: uid,
    auth_time: now,
    iat: now,
    exp: now + 3600,
  });
  return { Authorization: `Bearer ${header}.${claims}.` };
}

function storageRequest(url, options) {
  return fetch(url, { ...options, redirect: 'error' });
}

async function upload(origin, uid, kind, contentType) {
  const id = randomUUID();
  const body = `synthetic ${kind} ${id}`;
  const objectPath = `${kind}/${uid}/${id}`;
  const collection = `${origin}/v0/b/${PROJECT_ID}.appspot.com/o`;
  const path = encodeURIComponent(objectPath);
  const boundary = `media-access-${randomUUID()}`;
  const preamble = [
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    JSON.stringify({ name: objectPath, contentType, metadata: {} }),
    `--${boundary}`,
    `Content-Type: ${contentType}`,
    '',
  ].join('\r\n');
  const response = await storageRequest(`${collection}?name=${path}`, {
    method: 'POST',
    headers: {
      ...ownerHeaders(uid),
      'X-Goog-Upload-Protocol': 'multipart',
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body: Buffer.concat([
      Buffer.from(`${preamble}\r\n`),
      Buffer.from(body),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  });
  assert.equal(response.status, 200, `owner uploads ${kind}`);
  const {
    downloadTokens,
    contentType: storedContentType,
  } = await response.json();
  assert.equal(storedContentType, contentType, `stored ${kind} MIME type`);
  assert.match(downloadTokens, /^[a-f\d-]+$/i);
  const object = `${collection}/${path}`;
  const raw = `${object}?alt=media`;
  return { id, body, object, raw, url: `${raw}&token=${downloadTokens}` };
}

function story(id, authorId, image, audio) {
  return {
    id,
    authorId,
    name: 'Synthetic story',
    isPublic: false,
    audioId: audio.id,
    audioSrc: audio.url,
    durations: [1000],
    actions: [
      {
        type: 'create',
        payload: {
          type: 'image',
          payload: {
            id: randomUUID(),
            top: 0,
            left: 0,
            width: 1,
            height: 1,
            block: { name: 'Synthetic image', downloadUrl: image.url },
          },
        },
      },
    ],
  };
}

function mediaUrls(snapshot) {
  const { actions, audioSrc } = snapshot.data();
  return [actions[0].payload.payload.block.downloadUrl, audioSrc];
}

async function assertBytes(url, body, label, headers) {
  const response = await storageRequest(url, { headers });
  assert.equal(response.status, 200, label);
  assert.equal(await response.text(), body, label);
}

test('current access after unpublish and the effect of object-wide token revocation', async (t) => {
  localOrigin(process.env.FIRESTORE_EMULATOR_HOST, 'Firestore');
  const origin = localOrigin(
    process.env.FIREBASE_STORAGE_EMULATOR_HOST ||
      process.env.STORAGE_EMULATOR_HOST,
    'Storage',
  );
  const uid = `vs13-${randomUUID()}`;
  const apps = [{ uid }, { uid: `viewer-${uid}` }, null].map((auth) =>
    firebase.initializeTestApp({ projectId: PROJECT_ID, auth }),
  );
  t.after(() => Promise.all(apps.map((app) => app.delete())));
  const [owner, viewer, anonymous] = apps.map((app) =>
    app.firestore().collection('stories'),
  );
  const image = await upload(origin, uid, 'images', 'image/png');
  const audio = await upload(origin, uid, 'audio', 'audio/mpeg');
  const assets = [image, audio];
  const first = owner.doc();
  const shared = owner.doc();
  const read = (ref) => ref.get({ source: 'server' });
  const setPublic = (ref, isPublic) =>
    ref.set({ id: ref.id, isPublic }, { merge: true });

  await first.set(story(first.id, uid, image, audio));
  await shared.set(story(shared.id, uid, image, audio));
  await assert.rejects(read(anonymous.doc(first.id)), {
    code: 'permission-denied',
  });

  await setPublic(first, true);
  await setPublic(shared, true);
  const copied = mediaUrls(await read(anonymous.doc(first.id)));
  assert.deepEqual(
    copied,
    assets.map(({ url }) => url),
  );
  assert.deepEqual(mediaUrls(await read(anonymous.doc(shared.id))), copied);
  for (const [index, asset] of assets.entries()) {
    await assertBytes(copied[index], asset.body, 'anonymous published media');
  }

  await setPublic(first, false);
  await assert.rejects(read(anonymous.doc(first.id)), {
    code: 'permission-denied',
  });
  await assert.rejects(read(viewer.doc(first.id)), {
    code: 'permission-denied',
  });
  const privateStory = await read(first);
  assert.equal(privateStory.data().isPublic, false);
  assert.deepEqual(mediaUrls(privateStory), copied);
  const stillPublished = await read(anonymous.doc(shared.id));
  assert.equal(stillPublished.data().isPublic, true);
  assert.deepEqual(mediaUrls(stillPublished), copied);

  for (const [index, asset] of assets.entries()) {
    await assertBytes(
      asset.raw,
      asset.body,
      'owner reads private media',
      ownerHeaders(uid),
    );
    assert.equal(
      (await storageRequest(asset.raw)).status,
      403,
      'anonymous raw read',
    );
    await assertBytes(copied[index], asset.body, 'shared media still resolves');
  }
  t.diagnostic(
    'Unpublishing denies story reads and leaves the shared media URLs unchanged.',
  );

  await setPublic(shared, false);
  await assert.rejects(read(anonymous.doc(shared.id)), {
    code: 'permission-denied',
  });
  const lastPrivateStory = await read(shared);
  assert.equal(lastPrivateStory.data().isPublic, false);
  assert.deepEqual(mediaUrls(lastPrivateStory), copied);
  for (const [index, asset] of assets.entries()) {
    await assertBytes(
      copied[index],
      asset.body,
      'current behavior after both stories are private',
    );
    await assertBytes(
      asset.raw,
      asset.body,
      'owner reads media after the last unpublish',
      ownerHeaders(uid),
    );
  }
  t.diagnostic(
    'Both copied media URLs still resolve after both stories become private.',
  );

  await setPublic(shared, true);
  for (const [index, asset] of assets.entries()) {
    const url = new URL(asset.object);
    url.searchParams.set(
      'delete_token',
      new URL(copied[index]).searchParams.get('token'),
    );
    const rotation = await storageRequest(url, {
      method: 'POST',
      headers: { Authorization: 'Bearer owner' },
    });
    assert.equal(rotation.status, 200, 'emulator admin revokes object token');
    assert.equal(
      (await storageRequest(copied[index])).status,
      403,
      'copied URL is revoked',
    );
    await assertBytes(
      asset.raw,
      asset.body,
      'owner retains the object',
      ownerHeaders(uid),
    );
  }

  const publishedAfterRotation = await read(anonymous.doc(shared.id));
  assert.equal(publishedAfterRotation.data().isPublic, true);
  assert.deepEqual(mediaUrls(publishedAfterRotation), copied);
  for (const url of mediaUrls(publishedAfterRotation)) {
    assert.equal(
      (await storageRequest(url)).status,
      403,
      'published story references a revoked URL',
    );
  }
  t.diagnostic(
    'Object-wide rotation preserves the objects and invalidates URLs in the remaining published story.',
  );
});

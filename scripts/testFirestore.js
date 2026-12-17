const assert = require('node:assert/strict');
const { afterEach, beforeEach, test } = require('node:test');
const firebase = require('@firebase/testing');

const PROJECT_ID = 'demo-video-storyteller';

function assertLocalEmulator() {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  assert.ok(host, 'FIRESTORE_EMULATOR_HOST must be set');
  assert.ok(
    host.startsWith('localhost:') || host.startsWith('127.0.0.1:'),
    `Refusing to run against non-local Firestore host: ${host}`,
  );
}

function getDb(auth) {
  return firebase
    .initializeTestApp({
      projectId: PROJECT_ID,
      auth,
    })
    .firestore();
}

function getAdminDb() {
  return firebase.initializeAdminApp({ projectId: PROJECT_ID }).firestore();
}

function makeStory(id, authorId, overrides = {}) {
  return {
    id,
    authorId,
    name: 'Draft',
    actions: [
      {
        type: 'update/move',
        payload: { payload: { id: 'a', left: 10, top: 20 } },
      },
    ],
    durations: [1000],
    audioId: '',
    audioSrc: '',
    isPublic: false,
    ...overrides,
  };
}

beforeEach(async () => {
  assertLocalEmulator();
  await firebase.clearFirestoreData({ projectId: PROJECT_ID });
});

afterEach(async () => {
  await Promise.all(firebase.apps().map((app) => app.delete()));
});

test('author can create, save, reopen, rename, publish, unpublish and delete a story', async () => {
  const authorStories = getDb({ uid: 'author' }).collection('stories');
  const viewerStories = getDb({ uid: 'viewer' }).collection('stories');
  const anonStories = getDb(null).collection('stories');

  const ref = authorStories.doc();
  const story = makeStory(ref.id, 'author');

  await firebase.assertSucceeds(ref.set(story));

  const saved = await firebase.assertSucceeds(
    authorStories.where('authorId', '==', 'author').get(),
  );
  assert.deepEqual(
    saved.docs.map((doc) => doc.data()),
    [story],
  );

  // Full overwrite save without merge (matches Canvas Save button).
  const edited = { ...story, name: 'Edited', durations: [1000, 500] };
  await firebase.assertSucceeds(ref.set(edited));

  // Partial merge rename and publish (matches Canvas Rename and Public switch).
  const publishedChanges = { name: 'Published', isPublic: true };
  await firebase.assertSucceeds(ref.set(publishedChanges, { merge: true }));

  const viewerDoc = await firebase.assertSucceeds(viewerStories.doc(ref.id).get());
  assert.deepEqual(viewerDoc.data(), { ...edited, ...publishedChanges });

  const anonDoc = await firebase.assertSucceeds(anonStories.doc(ref.id).get());
  assert.deepEqual(anonDoc.data(), { ...edited, ...publishedChanges });

  // Unpublish immediately revokes viewer and anonymous reads.
  await firebase.assertSucceeds(
    ref.set({ id: ref.id, isPublic: false }, { merge: true }),
  );
  await firebase.assertFails(viewerStories.doc(ref.id).get());
  await firebase.assertFails(anonStories.doc(ref.id).get());

  const authorAfterUnpublish = await firebase.assertSucceeds(ref.get());
  assert.equal(authorAfterUnpublish.data().isPublic, false);

  // Owner can delete their own story.
  await firebase.assertSucceeds(ref.delete());
});

test('creation requires authenticated matching authorId and rejects forged ownership', async () => {
  const authorStories = getDb({ uid: 'author' }).collection('stories');
  const viewerStories = getDb({ uid: 'viewer' }).collection('stories');
  const anonStories = getDb(null).collection('stories');

  await firebase.assertFails(
    anonStories.doc('anon-story').set(makeStory('anon-story', 'author')),
  );
  await firebase.assertFails(
    anonStories.doc('anon-empty').set(makeStory('anon-empty', '')),
  );
  await firebase.assertFails(
    viewerStories.doc('forged-1').set(makeStory('forged-1', 'author')),
  );
  await firebase.assertFails(
    viewerStories
      .doc('forged-merge')
      .set(makeStory('forged-merge', 'author'), { merge: true }),
  );
  await firebase.assertFails(
    authorStories
      .doc('bad-ispublic')
      .set(makeStory('bad-ispublic', 'author', { isPublic: 'true' })),
  );
  await firebase.assertFails(
    authorStories.doc('missing-author').set({
      id: 'missing-author',
      name: 'No Author',
      isPublic: false,
    }),
  );
  await firebase.assertFails(
    authorStories.doc('null-author').set(makeStory('null-author', null)),
  );
  await firebase.assertFails(
    authorStories.doc('numeric-author').set(makeStory('numeric-author', 42)),
  );
});

test('authorId is immutable across update, merge set, full overwrite and field delete', async () => {
  const authorStories = getDb({ uid: 'author' }).collection('stories');
  const ref = authorStories.doc('immutable-story');
  const story = makeStory('immutable-story', 'author');
  await firebase.assertSucceeds(ref.set(story));

  await firebase.assertFails(ref.update({ authorId: 'viewer' }));
  await firebase.assertFails(ref.set({ authorId: 'viewer' }, { merge: true }));
  await firebase.assertFails(ref.set({ ...story, authorId: 'viewer' }));
  await firebase.assertFails(
    ref.update({ authorId: firebase.firestore.FieldValue.delete() }),
  );
  const { authorId: _omitted, ...withoutAuthor } = story;
  await firebase.assertFails(ref.set(withoutAuthor));

  const unchanged = await firebase.assertSucceeds(ref.get());
  assert.equal(unchanged.data().authorId, 'author');
});

test('private draft isolation and query boundaries across author, viewer and anonymous', async () => {
  const authorStories = getDb({ uid: 'author' }).collection('stories');
  const viewerStories = getDb({ uid: 'viewer' }).collection('stories');
  const anonStories = getDb(null).collection('stories');

  const draft = makeStory('private-draft', 'author', { isPublic: false });
  const pub = makeStory('public-story', 'author', {
    name: 'Public Story',
    isPublic: true,
  });
  await firebase.assertSucceeds(authorStories.doc(draft.id).set(draft));
  await firebase.assertSucceeds(authorStories.doc(pub.id).set(pub));

  // Private draft is readable only by its owner.
  await firebase.assertSucceeds(authorStories.doc(draft.id).get());
  await firebase.assertFails(viewerStories.doc(draft.id).get());
  await firebase.assertFails(anonStories.doc(draft.id).get());

  // Author query succeeds for own uid, fails for another uid or anonymous.
  const ownList = await firebase.assertSucceeds(
    authorStories.where('authorId', '==', 'author').get(),
  );
  assert.equal(ownList.size, 2);

  await firebase.assertFails(
    viewerStories.where('authorId', '==', 'author').get(),
  );
  await firebase.assertFails(
    anonStories.where('authorId', '==', 'author').get(),
  );

  // Unfiltered collection reads are denied for everyone.
  await firebase.assertFails(authorStories.get());
  await firebase.assertFails(viewerStories.get());
  await firebase.assertFails(anonStories.get());

  // Public query succeeds for viewer and anonymous and returns only public stories.
  const viewerPublic = await firebase.assertSucceeds(
    viewerStories.where('isPublic', '==', true).get(),
  );
  assert.deepEqual(
    viewerPublic.docs.map((doc) => doc.id),
    [pub.id],
  );
  const anonPublic = await firebase.assertSucceeds(
    anonStories.where('isPublic', '==', true).get(),
  );
  assert.deepEqual(
    anonPublic.docs.map((doc) => doc.id),
    [pub.id],
  );
});

test('non-owner and anonymous cannot update or delete private or public stories', async () => {
  const authorStories = getDb({ uid: 'author' }).collection('stories');
  const viewerStories = getDb({ uid: 'viewer' }).collection('stories');
  const anonStories = getDb(null).collection('stories');

  const draft = makeStory('target-draft', 'author', { isPublic: false });
  const pub = makeStory('target-public', 'author', { isPublic: true });
  await firebase.assertSucceeds(authorStories.doc(draft.id).set(draft));
  await firebase.assertSucceeds(authorStories.doc(pub.id).set(pub));

  for (const stories of [viewerStories, anonStories]) {
    for (const target of [draft, pub]) {
      const ref = stories.doc(target.id);
      await firebase.assertFails(ref.update({ name: 'Hijacked' }));
      await firebase.assertFails(
        ref.set({ name: 'Hijacked' }, { merge: true }),
      );
      await firebase.assertFails(
        ref.set({ ...target, authorId: 'viewer', name: 'Hijacked' }),
      );
      await firebase.assertFails(ref.delete());
    }
  }
});

test('persisted legacy story documents remain compatible and default to private', async () => {
  const adminDb = getAdminDb();
  const authorStories = getDb({ uid: 'author' }).collection('stories');
  const viewerStories = getDb({ uid: 'viewer' }).collection('stories');
  const anonStories = getDb(null).collection('stories');

  // Legacy document missing newer optional fields (isPublic, audioId, audioSrc) and with extra field.
  await adminDb.collection('stories').doc('legacy-private').set({
    id: 'legacy-private',
    authorId: 'author',
    name: 'Legacy Story',
    actions: [],
    durations: [],
    legacyVersion: 1,
  });

  // Malformed non-boolean isPublic must not grant public read access.
  await adminDb.collection('stories').doc('legacy-string-flag').set({
    id: 'legacy-string-flag',
    authorId: 'author',
    name: 'String Flag',
    isPublic: 'true',
  });

  const ownLegacy = await firebase.assertSucceeds(
    authorStories.doc('legacy-private').get(),
  );
  assert.equal(ownLegacy.data().legacyVersion, 1);

  await firebase.assertFails(viewerStories.doc('legacy-private').get());
  await firebase.assertFails(anonStories.doc('legacy-private').get());
  await firebase.assertFails(viewerStories.doc('legacy-string-flag').get());
  await firebase.assertFails(anonStories.doc('legacy-string-flag').get());

  // Owner cannot change isPublic to a non-boolean, but can still rename a legacy doc without touching isPublic.
  await firebase.assertFails(
    authorStories
      .doc('legacy-private')
      .set({ isPublic: 'true' }, { merge: true }),
  );
  await firebase.assertSucceeds(
    authorStories
      .doc('legacy-string-flag')
      .set({ name: 'Legacy String Renamed' }, { merge: true }),
  );
  await firebase.assertSucceeds(
    authorStories
      .doc('legacy-private')
      .set({ name: 'Legacy Renamed' }, { merge: true }),
  );
  await firebase.assertSucceeds(
    authorStories
      .doc('legacy-private')
      .set({ isPublic: true }, { merge: true }),
  );
  await firebase.assertSucceeds(anonStories.doc('legacy-private').get());
});

test('counts collection is isolated per authenticated owner', async () => {
  const authorCounts = getDb({ uid: 'author' }).collection('counts');
  const viewerCounts = getDb({ uid: 'viewer' }).collection('counts');
  const anonCounts = getDb(null).collection('counts');

  await firebase.assertSucceeds(authorCounts.doc('author').set({ value: 1 }));
  const own = await firebase.assertSucceeds(authorCounts.doc('author').get());
  assert.equal(own.data().value, 1);
  await firebase.assertSucceeds(authorCounts.doc('author').set({ value: 2 }));

  await firebase.assertSucceeds(viewerCounts.doc('viewer').set({ value: 10 }));

  // Cross-user and anonymous access is denied.
  await firebase.assertFails(viewerCounts.doc('author').get());
  await firebase.assertFails(viewerCounts.doc('author').set({ value: 99 }));
  await firebase.assertFails(viewerCounts.doc('author').update({ value: 99 }));
  await firebase.assertFails(viewerCounts.doc('author').delete());

  await firebase.assertFails(anonCounts.doc('author').get());
  await firebase.assertFails(anonCounts.doc('author').set({ value: 99 }));
  await firebase.assertFails(anonCounts.doc('author').delete());

  // Unfiltered collection list is denied.
  await firebase.assertFails(authorCounts.get());
  await firebase.assertFails(viewerCounts.get());
  await firebase.assertFails(anonCounts.get());

  await firebase.assertSucceeds(authorCounts.doc('author').delete());
});

test('unknown top-level collections and nested subcollections are denied for all identities', async () => {
  const adminDb = getAdminDb();
  await adminDb.collection('unknown').doc('secret').set({ secret: true });
  await adminDb
    .collection('stories')
    .doc('parent-story')
    .set(makeStory('parent-story', 'author', { isPublic: true }));
  await adminDb
    .collection('stories')
    .doc('parent-story')
    .collection('comments')
    .doc('c1')
    .set({ text: 'hidden' });
  await adminDb
    .collection('counts')
    .doc('author')
    .collection('history')
    .doc('h1')
    .set({ value: 1 });

  for (const auth of [{ uid: 'author' }, { uid: 'viewer' }, null]) {
    const db = getDb(auth);
    const paths = [
      db.collection('unknown').doc('secret'),
      db.collection('stories').doc('parent-story').collection('comments').doc('c1'),
      db.collection('counts').doc('author').collection('history').doc('h1'),
    ];
    for (const ref of paths) {
      await firebase.assertFails(ref.get());
      await firebase.assertFails(ref.set({ forged: true }));
      await firebase.assertFails(ref.delete());
    }
  }
});

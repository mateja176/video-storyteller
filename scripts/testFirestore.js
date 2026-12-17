const assert = require('node:assert/strict');
const { test } = require('node:test');
const { initializeTestApp } = require('@firebase/testing');

test('an author can save, reopen, rename and publish a story', async (t) => {
  assert.equal(process.env.FIRESTORE_EMULATOR_HOST, 'localhost:8080');
  const stories = (uid) => {
    const app = initializeTestApp({
      projectId: 'demo-video-storyteller',
      auth: { uid },
    });
    t.after(() => app.delete());
    return app.firestore().collection('stories');
  };

  const author = stories('author');
  const viewer = stories('viewer');
  const ref = author.doc();
  const story = {
    id: ref.id,
    authorId: 'author',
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
  };

  await ref.set(story);
  const saved = await author.where('authorId', '==', 'author').get();
  assert.deepEqual(
    saved.docs.map((doc) => doc.data()),
    [story],
  );
  const changes = { name: 'Published', isPublic: true };
  await ref.set(changes, { merge: true });
  const reopened = await viewer.doc(ref.id).get();
  assert.deepEqual(reopened.data(), { ...story, ...changes });
});

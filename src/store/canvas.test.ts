import { initialStoryState, StoryWithId } from 'pages/Canvas/CanvasContext';
import { ActionsObservable, StateObservable } from 'redux-observable';
import { of, Subject } from 'rxjs';
import { toArray } from 'rxjs/operators';
import { api, authService } from 'services';
import {
  Action,
  State,
  createAddStory,
  createFetchAuthState,
  createFetchStory,
  createMergeMediaUrls,
  createSaveStory,
  createSetCurrentStoryId,
  createSetOne,
  createSetUser,
  createUpdateStory,
  initialState,
  initialUser,
  reducer,
  resolveMediaUrl,
  selectAreThereNoStories,
  subscribeToStories,
} from 'store';
import {
  fetchStory,
  saveStory,
  subscribeAfterSignin,
  subscribeToStoriesEpic,
  updateStory,
} from './epic/canvas';

afterEach(() => {
  jest.restoreAllMocks();
});

test('story loading waits for a signed-in user', () => {
  const state$ = new StateObservable(new Subject<State>(), initialState);
  const actions = new Subject<Action>();
  const requests$ = subscribeAfterSignin(
    new ActionsObservable(actions),
    state$,
    undefined,
  );
  const onRequest = jest.fn();
  requests$.subscribe(onRequest);
  actions.next(createFetchAuthState.success());
  expect(onRequest).not.toHaveBeenCalled();
  actions.next(createSetUser({ ...initialUser, uid: 'author' }));
  expect(onRequest).toHaveBeenCalledWith(subscribeToStories.request());
  actions.complete();
});

test('the dashboard stays accessible after the first story is saved', () => {
  const empty = reducer(initialState, subscribeToStories.success());
  expect(selectAreThereNoStories(empty)).toBe(true);
  const added = reducer(
    empty,
    createAddStory({ ...initialStoryState, id: 'a' }),
  );
  const saved = reducer(added, createSaveStory.success());

  expect(selectAreThereNoStories(saved)).toBe(false);
});

const subscribe = (
  stories: StoryWithId[],
  mediaUrls: { [ref: string]: string } = {},
) => {
  const state = reducer(
    initialState,
    createSetUser({ ...initialUser, uid: 'author' }),
  );
  const state$ = new StateObservable(new Subject<State>(), state);
  const requests = new ActionsObservable<Action>(
    of(subscribeToStories.request()),
  );
  jest.spyOn(api, 'listStories').mockResolvedValueOnce({ stories, mediaUrls });
  return subscribeToStoriesEpic(requests, state$, undefined)
    .pipe(toArray())
    .toPromise();
};

test('existing stories are loaded and mediaUrls merged without creating a bootstrap story', async () => {
  const story = { ...initialStoryState, id: 'existing', authorId: 'author' };
  const mediaUrls = {
    'media://image/img-1': 'https://s3.example.test/img-1',
  };
  const actions = await subscribe([story], mediaUrls);
  expect(actions).toEqual([
    createMergeMediaUrls(mediaUrls),
    createAddStory(story),
    subscribeToStories.success(),
  ]);
});

test('an empty story list bootstraps a private My First Story', async () => {
  const actions = await subscribe([]);
  expect(actions).toEqual([
    createSetCurrentStoryId({ currentStoryId: expect.any(String) }),
    createSaveStory.request({
      ...initialStoryState,
      id: expect.any(String),
      authorId: 'author',
      name: 'My First Story',
    }),
    subscribeToStories.success(),
  ]);
  const state = actions.reduce(reducer, initialState);
  expect(actions[1]).toMatchObject({
    payload: { id: state.canvas.currentStoryId },
  });
});

test('saveStory and updateStory immediately update Redux story state and mediaUrls', async () => {
  const story: StoryWithId = {
    ...initialStoryState,
    id: 'story-1',
    name: 'First',
    authorId: 'author',
    audioId: 'aud-1',
    audioSrc: 'media://audio/aud-1',
  };
  const mediaUrls = {
    'media://audio/aud-1': 'https://s3.example.test/aud-1',
  };
  jest.spyOn(api, 'putStory').mockResolvedValueOnce({ story, mediaUrls });
  const state$ = new StateObservable(new Subject<State>(), initialState);
  const saveActions = await saveStory(
    new ActionsObservable<Action>(of(createSaveStory.request(story))),
    state$,
    undefined,
  )
    .pipe(toArray())
    .toPromise();

  expect(saveActions).toEqual([
    createMergeMediaUrls(mediaUrls),
    createAddStory(story),
    createSaveStory.success(),
  ]);

  const updatedStory: StoryWithId = { ...story, isPublic: true };
  jest
    .spyOn(api, 'patchStory')
    .mockResolvedValueOnce({ story: updatedStory, mediaUrls });
  const patchActions = await updateStory(
    new ActionsObservable<Action>(
      of(createUpdateStory.request({ id: 'story-1', isPublic: true })),
    ),
    state$,
    undefined,
  )
    .pipe(toArray())
    .toPromise();

  expect(patchActions).toEqual([
    createMergeMediaUrls(mediaUrls),
    createSetOne(updatedStory),
    createUpdateStory.success(),
  ]);
});

test('fetchStory calls getPublicStory when unauthenticated and merges mediaUrls', async () => {
  const publicStory: StoryWithId = {
    ...initialStoryState,
    id: 'pub-1',
    name: 'Public Story',
    authorId: 'other-author',
    isPublic: true,
  };
  const mediaUrls = {
    'media://image/img-1': '/api/public/stories/pub-1/media/image/img-1',
  };
  jest.spyOn(authService, 'getBearerToken').mockReturnValue(null);
  const getPublicSpy = jest
    .spyOn(api, 'getPublicStory')
    .mockResolvedValueOnce({ story: publicStory, mediaUrls });
  const getPrivateSpy = jest.spyOn(api, 'getStory');

  const state$ = new StateObservable(new Subject<State>(), initialState);
  const actions = await fetchStory(
    new ActionsObservable<Action>(of(createFetchStory.request('pub-1'))),
    state$,
    undefined,
  )
    .pipe(toArray())
    .toPromise();

  expect(getPrivateSpy).not.toHaveBeenCalled();
  expect(getPublicSpy).toHaveBeenCalledWith('pub-1');
  expect(actions).toEqual([
    createMergeMediaUrls(mediaUrls),
    createFetchStory.success(publicStory),
  ]);
});

test('resolveMediaUrl resolves media:// refs and passes external HTTPS URLs through', () => {
  const map = {
    'media://image/a': 'https://media.example.test/signed-a',
    'media://audio/b': '/api/public/stories/s1/media/audio/b',
  };

  expect(resolveMediaUrl('media://image/a', map)).toBe(
    'https://media.example.test/signed-a',
  );
  expect(resolveMediaUrl('media://audio/b', map)).toBe(
    '/api/public/stories/s1/media/audio/b',
  );
  expect(resolveMediaUrl('media://image/missing', map)).toBe('');
  expect(
    resolveMediaUrl('https://cdn1.iconfinder.com/data/icons/cat.png', map),
  ).toBe('https://cdn1.iconfinder.com/data/icons/cat.png');
  expect(resolveMediaUrl('', map)).toBe('');
});

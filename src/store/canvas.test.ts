import { initialStoryState } from 'pages/Canvas/CanvasContext';
import { ActionsObservable, StateObservable } from 'redux-observable';
import { fromCollectionRef } from 'rxfire/firestore';
import { from, of, Subject } from 'rxjs';
import { toArray } from 'rxjs/operators';
import {
  Action,
  State,
  createAddStory,
  createFetchAuthState,
  createSaveStory,
  createSetCurrentStoryId,
  createSetUser,
  initialState,
  initialUser,
  reducer,
  selectAreThereNoStories,
  subscribeToStories,
} from 'store';
import { subscribeAfterSignin, subscribeToStoriesEpic } from './epic/canvas';

jest.mock('rxfire/firestore', () => ({
  ...jest.requireActual('rxfire/firestore'),
  fromCollectionRef: jest.fn(),
}));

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

const emptySnapshot = (fromCache: boolean) => ({
  metadata: { fromCache },
  empty: true,
  docChanges: () => [],
});

const subscribe = (snapshots: object[]) => {
  const state = reducer(
    initialState,
    createSetUser({ ...initialUser, uid: 'author' }),
  );
  const state$ = new StateObservable(new Subject<State>(), state);
  const requests = new ActionsObservable<Action>(
    of(subscribeToStories.request()),
  );
  (fromCollectionRef as jest.Mock).mockReturnValueOnce(from(snapshots));
  return subscribeToStoriesEpic(requests, state$, undefined)
    .pipe(toArray())
    .toPromise();
};

test('an empty cache does not create a story before the server responds', async () => {
  const story = { ...initialStoryState, id: 'existing' };
  const actions = await subscribe([
    emptySnapshot(true),
    {
      metadata: { fromCache: false },
      empty: false,
      docChanges: () => [{ type: 'added', doc: { data: () => story } }],
    },
  ]);
  expect(actions).toEqual([
    createAddStory(story),
    subscribeToStories.success(),
  ]);
});

test('only the first confirmed empty snapshot creates a private story', async () => {
  const actions = await subscribe([
    emptySnapshot(true),
    emptySnapshot(false),
    emptySnapshot(false),
  ]);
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

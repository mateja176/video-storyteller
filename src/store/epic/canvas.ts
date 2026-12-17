/* eslint-disable indent */

import 'firebase/firestore';
import { storiesCollection } from 'models';
import { StoryWithId } from 'pages/Canvas/CanvasContext';
import { Epic, ofType } from 'redux-observable';
import { collectionData, docData, fromCollectionRef } from 'rxfire/firestore';
import { from } from 'rxjs';
import {
  catchError,
  first,
  map,
  mergeMap,
  skipWhile,
  switchMap,
  withLatestFrom,
} from 'rxjs/operators';
import { createSetUser, SetUserAction } from 'store/slices';
import { ActionType, getType } from 'typesafe-actions';
import { v4 } from 'uuid';
import { Action, State } from '../reducer';
import { selectCurrentStoryId, selectUid } from '../selectors';
import {
  createAddStory,
  createDeleteStory,
  CreateFetchStories,
  createFetchStories,
  CreateFetchStory,
  createFetchStory,
  createSaveStory,
  CreateSaveStory,
  createSetCurrentStoryId,
  createSetOne,
  CreateUpdateStory,
  createUpdateStory,
  FetchStoriesAction,
  fetchStoriesType,
  FetchStoryAction,
  fetchStoryType,
  subscribeToStories,
  SubscribeToStoriesRequest,
} from '../slices/canvas';
import { createSetErrorSnackbar, SetSnackbarAction } from '../slices/snackbar';
import {
  selectState,
  setStory,
  SetStoryConfig,
  takeUntilSignedOut,
} from './operators';

const createSetStory = ({
  setOptions,
  asyncActionCreator,
}: SetStoryConfig): Epic<
  Action,
  ActionType<CreateSaveStory | CreateUpdateStory> | SetSnackbarAction,
  State
> => (action$) =>
  action$.pipe(
    ofType<Action, ReturnType<SetStoryConfig['asyncActionCreator']['request']>>(
      getType(asyncActionCreator.request),
    ),
    setStory({ setOptions, asyncActionCreator }),
  );

export const saveStory = createSetStory({
  asyncActionCreator: createSaveStory,
});

export const updateStory = createSetStory({
  asyncActionCreator: createUpdateStory,
  setOptions: {
    merge: true,
  },
});

export const fetchStory: Epic<
  Action,
  FetchStoryAction | SetSnackbarAction,
  State
> = (action$) =>
  action$.pipe(
    ofType<Action, ReturnType<CreateFetchStory['request']>>(
      fetchStoryType['canvas/stories/fetchOne/request'],
    ),
    switchMap(({ payload: storyId }) =>
      docData<StoryWithId>(storiesCollection.doc(storyId)).pipe(
        first(),
        map(createFetchStory.success),
        catchError(({ message }: Error) =>
          from([
            createFetchStory.failure(),
            createSetErrorSnackbar({ message }),
          ]),
        ),
      ),
    ),
  );

export const fetchStories: Epic<
  Action,
  FetchStoriesAction | SetSnackbarAction,
  State
> = (action$, state$) =>
  action$.pipe(
    ofType<Action, ReturnType<CreateFetchStories['request']>>(
      fetchStoriesType['canvas/fetchStories/request'],
    ),
    selectState(selectUid)(state$),
    switchMap((uid) =>
      collectionData<StoryWithId>(
        storiesCollection.where('authorId', '==', uid),
      ).pipe(
        first(),
        map((stories) => ({ stories })),
        map(createFetchStories.success),
        catchError(({ message }: Error) =>
          from([
            createFetchStories.failure(),
            createSetErrorSnackbar({ message }),
          ]),
        ),
      ),
    ),
  );

export const subscribeAfterSignin: Epic<
  Action,
  SubscribeToStoriesRequest,
  State
> = (action$) =>
  action$.pipe(
    ofType<Action, SetUserAction>(getType(createSetUser)),
    map(() => subscribeToStories.request()),
  );

export const subscribeToStoriesEpic: Epic<Action, Action, State> = (
  action$,
  state$,
) =>
  action$.pipe(
    ofType<Action, SubscribeToStoriesRequest>(
      getType(subscribeToStories.request),
    ),
    selectState(selectUid)(state$),
    switchMap((uid) =>
      fromCollectionRef(storiesCollection.where('authorId', '==', uid), {
        includeMetadataChanges: true,
      }).pipe(
        takeUntilSignedOut(state$),
        skipWhile((snapshot) => snapshot.metadata.fromCache && snapshot.empty),
        withLatestFrom(state$.pipe(map(selectCurrentStoryId))),
        mergeMap(([snapshot, currentStoryId], index) => {
          const actions: Action[] = snapshot.docChanges().map((change) => {
            const story = change.doc.data() as StoryWithId;
            switch (change.type) {
              case 'removed':
                return createDeleteStory({ id: story.id });
              case 'modified':
                return createSetOne(story);
              default:
                return createAddStory(story);
            }
          });

          if (index === 0) {
            if (snapshot.empty) {
              const id = v4();
              if (!currentStoryId) {
                actions.push(createSetCurrentStoryId({ currentStoryId: id }));
              }
              actions.push(
                createSaveStory.request({
                  id,
                  name: 'My First Story',
                  actions: [],
                  durations: [],
                  isPublic: false,
                  authorId: uid,
                  audioId: '',
                  audioSrc: '',
                }),
              );
            }
            actions.push(subscribeToStories.success());
          }
          return from(actions);
        }),
        catchError(({ message }: Error) =>
          from([
            subscribeToStories.failure(),
            createSetErrorSnackbar({ message }),
          ]),
        ),
      ),
    ),
  );

export default [
  saveStory,
  updateStory,
  fetchStory,
  fetchStories,
  subscribeAfterSignin,
  subscribeToStoriesEpic,
];

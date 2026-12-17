/* eslint-disable indent */

import { Epic, ofType } from 'redux-observable';
import { defer, from } from 'rxjs';
import {
  catchError,
  map,
  mergeMap,
  switchMap,
  withLatestFrom,
} from 'rxjs/operators';
import { api, authService, isApiError } from 'services';
import { createSetUser, SetUserAction } from 'store/slices';
import { ActionType, getType } from 'typesafe-actions';
import { v4 } from 'uuid';
import { Action, State } from '../reducer';
import {
  selectCurrentStoryId,
  selectIsSignedIn,
  selectUid,
} from '../selectors';
import {
  AddStoryAction,
  createAddStory,
  CreateFetchStories,
  createFetchStories,
  CreateFetchStory,
  createFetchStory,
  createMergeMediaUrls,
  createSaveStory,
  CreateSaveStory,
  createSetCurrentStoryId,
  CreateUpdateStory,
  createUpdateStory,
  FetchStoriesAction,
  fetchStoriesType,
  FetchStoryAction,
  fetchStoryType,
  MergeMediaUrlsAction,
  SetOneAction,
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
  mode,
  asyncActionCreator,
}: SetStoryConfig): Epic<
  Action,
  | ActionType<CreateSaveStory | CreateUpdateStory>
  | AddStoryAction
  | SetOneAction
  | MergeMediaUrlsAction
  | SetSnackbarAction,
  State
> => (action$) =>
  action$.pipe(
    ofType<Action, ReturnType<SetStoryConfig['asyncActionCreator']['request']>>(
      getType(asyncActionCreator.request),
    ),
    setStory({ mode, asyncActionCreator }),
  );

export const saveStory = createSetStory({
  mode: 'put',
  asyncActionCreator: createSaveStory,
});

export const updateStory = createSetStory({
  mode: 'patch',
  asyncActionCreator: createUpdateStory,
});

const fetchStoryForCurrentViewer = async (
  storyId: string,
  isSignedIn: boolean,
) => {
  if (isSignedIn || authService.getBearerToken()) {
    try {
      return await api.getStory(storyId);
    } catch (error) {
      if (isApiError(error) && error.status === 404) {
        return api.getPublicStory(storyId);
      }
      throw error;
    }
  }
  return api.getPublicStory(storyId);
};

export const fetchStory: Epic<
  Action,
  FetchStoryAction | MergeMediaUrlsAction | SetSnackbarAction,
  State
> = (action$, state$) =>
  action$.pipe(
    ofType<Action, ReturnType<CreateFetchStory['request']>>(
      fetchStoryType['canvas/stories/fetchOne/request'],
    ),
    withLatestFrom(state$.pipe(map(selectIsSignedIn))),
    switchMap(([{ payload: storyId }, isSignedIn]) =>
      defer(() => fetchStoryForCurrentViewer(storyId, isSignedIn)).pipe(
        mergeMap(({ story, mediaUrls }) => {
          const mediaActions =
            mediaUrls && Object.keys(mediaUrls).length > 0
              ? [createMergeMediaUrls(mediaUrls)]
              : [];
          return from([...mediaActions, createFetchStory.success(story)]);
        }),
        catchError((error: Error) => {
          if (isApiError(error) && error.status === 404) {
            return from([createFetchStory.failure()]);
          }
          return from([
            createFetchStory.failure(),
            createSetErrorSnackbar({ message: error.message }),
          ]);
        }),
      ),
    ),
  );

export const fetchStories: Epic<
  Action,
  FetchStoriesAction | MergeMediaUrlsAction | SetSnackbarAction,
  State
> = (action$) =>
  action$.pipe(
    ofType<Action, ReturnType<CreateFetchStories['request']>>(
      fetchStoriesType['canvas/fetchStories/request'],
    ),
    switchMap(() =>
      defer(() => api.listStories()).pipe(
        mergeMap(({ stories, mediaUrls }) => {
          const mediaActions =
            mediaUrls && Object.keys(mediaUrls).length > 0
              ? [createMergeMediaUrls(mediaUrls)]
              : [];
          return from([
            ...mediaActions,
            createFetchStories.success({ stories }),
          ]);
        }),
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
      defer(() => api.listStories()).pipe(
        takeUntilSignedOut(state$),
        withLatestFrom(state$.pipe(map(selectCurrentStoryId))),
        mergeMap(([{ stories, mediaUrls }, currentStoryId]) => {
          const mediaActions: Action[] =
            mediaUrls && Object.keys(mediaUrls).length > 0
              ? [createMergeMediaUrls(mediaUrls)]
              : [];
          const storyActions: Action[] = stories
            .slice()
            .reverse()
            .map(createAddStory);

          const bootstrapActions: Action[] = (() => {
            if (stories.length > 0) {
              return [];
            }
            const id = v4();
            const setCurrent = currentStoryId
              ? []
              : [createSetCurrentStoryId({ currentStoryId: id })];
            return [
              ...setCurrent,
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
            ];
          })();

          return from([
            ...mediaActions,
            ...storyActions,
            ...bootstrapActions,
            subscribeToStories.success(),
          ]);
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

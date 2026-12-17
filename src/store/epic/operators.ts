/* eslint-disable indent */

import { FilterActionByType, SimpleAction } from 'models';
import { StoryWithId } from 'pages/Canvas/CanvasContext';
import { Selector } from 'react-redux';
import { ofType as actionOfType, StateObservable } from 'redux-observable';
import { defer, from, Observable, pipe } from 'rxjs';
import {
  catchError,
  filter,
  first,
  map,
  mergeMap,
  switchMap,
  takeUntil,
  tap,
} from 'rxjs/operators';
import { analytics, api, PatchStoryInput } from 'services';
import {
  createAddStory,
  createMergeMediaUrls,
  CreateSaveStory,
  createSetErrorSnackbar,
  createSetOne,
  CreateUpdateStory,
  selectIsSignedIn,
  State,
} from 'store';

export const selectState = <R>(selector: Selector<State, R>) => (
  state$: StateObservable<State>,
) =>
  pipe(
    mergeMap(() => state$.pipe(first())),
    map(selector),
  );

export const takeUntilSignedOut = <T>(state$: StateObservable<State>) =>
  pipe<Observable<T>, Observable<T>>(
    takeUntil(
      state$.pipe(
        map(selectIsSignedIn),
        filter((signedIn) => !signedIn),
      ),
    ),
  );

export const ofType = <
  Action extends SimpleAction,
  ActionType extends Action['type']
>(
  actionType: ActionType,
) =>
  pipe(
    actionOfType<Action, FilterActionByType<Action, ActionType>>(actionType),
  );

export interface SetStoryConfig {
  mode: 'put' | 'patch';
  asyncActionCreator: CreateSaveStory | CreateUpdateStory;
}

export const setStory = ({ asyncActionCreator, mode }: SetStoryConfig) =>
  pipe(
    switchMap(
      ({
        payload: storyState,
      }: ReturnType<SetStoryConfig['asyncActionCreator']['request']>) =>
        defer(() => {
          if (mode === 'patch') {
            const { id, ...patch } = storyState;
            return api.patchStory(id, patch as PatchStoryInput);
          }
          return api.putStory(storyState as StoryWithId);
        }).pipe(
          tap(() => {
            if (storyState.name) {
              analytics.logEvent({
                type: 'createStory',
                payload: { id: storyState.id, name: storyState.name },
              });
            } else {
              analytics.logEvent({
                type: 'saveStory',
                payload: { id: storyState.id },
              });
            }
          }),
          mergeMap(({ story, mediaUrls }) => {
            const mediaActions =
              mediaUrls && Object.keys(mediaUrls).length > 0
                ? [createMergeMediaUrls(mediaUrls)]
                : [];
            const storyAction =
              mode === 'patch' ? createSetOne(story) : createAddStory(story);
            return from([
              ...mediaActions,
              storyAction,
              asyncActionCreator.success(),
            ]);
          }),
          catchError((error: Error) =>
            from([
              asyncActionCreator.failure(),
              createSetErrorSnackbar({ message: error.message }),
            ]),
          ),
        ),
    ),
  );
